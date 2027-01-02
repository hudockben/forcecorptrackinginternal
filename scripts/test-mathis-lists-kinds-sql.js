#!/usr/bin/env node
'use strict';
/**
 * Mathis change cards on a division's Manage Lists lists and its supplier
 * list (PR 5, G6: api/lib/mathis-actions/kinds/lists.js), against a real
 * Postgres: an entry added, changed (several of one list on one card) or
 * deleted; a supplier added, changed, deleted or renamed (its contacts,
 * Procurement rows and purchase orders with it, or merged into another).
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-mathis-lists-kinds-sql.js
 *      (schema applied: auth-schema.sql then neon-schema.sql)
 *
 * Driven through the real handlers, in-process: api/ai/mathis.js with a
 * stand-in model, api/ai/mathis-actions.js, and the page's own endpoint
 * (POST /api/data/<key>, api/lib/list-entries.js) with the neon driver
 * swapped for this pool. The stand-in model never reaches the network; the
 * key below is a placeholder the stub ignores.
 *
 * Covers T1 to T9 for every kind (who may, at each tier in each division,
 * and the endpoint's own refusals; what each tier's card shows; the card
 * equal to what is stored; stale cards, the endpoint's expect and a
 * colleague's write between the preflight and the write; one write for a
 * double confirm, an interrupted attempt found by its receipt, the receipt
 * kept while its card is interrupted; Undo by the owner's rules; which turns
 * are offered these tools; the readers of the lists after Mathis's writes),
 * G6's own tests 1 to 6 (a rename finished after its composite failed part
 * way; a merge red with no Undo; a Paving rename moving purchase orders only;
 * renames other than a supplier's refused with their pointers; a change of
 * case only; a duplicate machine's delete with no Undo), the typed record of
 * a blank entry, the page build Mathis's calls carry (8) with a job save and
 * a purchase-order change still landing with it, and a guard that the kinds,
 * tools and families before G6 are as they were (against the commit before
 * the one that added kinds/lists.js, found from the history).
 *
 * The review's findings (reviewFixes), each failing on the code before its
 * fix: deleted Procurement rows counted at preview; another division's
 * contacts and rows counted, moved and named; a job class from the Job
 * Classes list only; a merge guarded against its target going in between; a
 * duplicate's rename with no Undo; a receipt not the card's own never settles
 * it; a page refused a card's rid; Undo of a delete puts back only its own
 * delete; a finish names the old name in the user's words; a landed attempt
 * settled after the login is lowered; an Undo card refused after its 24
 * hours; the model told nothing of a card hidden at the login's level; and a
 * Turf level 2 told where it adds a supplier.
 */

const fs     = require('fs');
const os     = require('os');
const path   = require('path');
const { yieldsToQuarryWords } = require('./lib/quarry-words-aside');
const Module = require('module');
const { execFileSync } = require('child_process');
const { Pool } = require('pg');

const ROOT = path.resolve(__dirname, '..');
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'mathis-lists-kinds-secret';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://stub/neondb';
// The model is stubbed below; this placeholder only gets the handler past its
// "configured?" check. Nothing here reaches the network.
process.env.ANTHROPIC_API_KEY = 'sk-ant-test-stub';

const pool = new Pool({ connectionString: URL_, max: 8 });
// A database fault, once: the next statement matching failOnce throws (an
// attempt that dies part way, leaving an interrupted card). `stand` (when
// set) may answer a statement in its place ({ rows }).
let failOnce = null;
let stand = null;
const statements = [];
const makeSql = c => async (strings, ...values) => {
  if (typeof strings === 'string') return c.query(strings, values[0] || []).then(r => r.rows);
  let text = '';
  strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
  statements.push({ text, values });
  if (failOnce && failOnce.test(text)) { failOnce = null; throw new Error('injected fault'); }
  if (stand) { const r = await stand(text, values); if (r) return r.rows; }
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
const PR       = require(path.join(ROOT, 'api/lib/page-rev.js'));
// Modules G6 adds or changes: missing on the code before it, so each check
// that needs them fails there rather than the whole run.
const opt = p => { try { return require(path.join(ROOT, p)); } catch (err) { if (err.code === 'MODULE_NOT_FOUND') return null; throw err; } };
const actions  = require(path.join(ROOT, 'api/lib/mathis-actions'));
const registry = require(path.join(ROOT, 'api/lib/mathis-actions/registry.js'));
const rowKinds = require(path.join(ROOT, 'api/lib/mathis-actions/kinds'));
const intent   = require(path.join(ROOT, 'api/lib/mathis-actions/intent.js'));
const invokeM  = require(path.join(ROOT, 'api/lib/mathis-actions/invoke.js'));
const LE       = require(path.join(ROOT, 'api/lib/list-entries.js'));
const LK       = opt('api/lib/mathis-actions/kinds/lists.js');
const dataH    = require(path.join(ROOT, 'api/data/[key].js'));
const actHandler = require(path.join(ROOT, 'api/ai/mathis-actions.js'));
const askHandler = require(path.join(ROOT, 'api/ai/mathis.js'));
const sweepCron  = require(path.join(ROOT, 'api/cron/mathis-actions-sweep.js'));
const poCatalog  = require(path.join(ROOT, 'api/po-catalog.js'));
const { readDivisionLists, listEquipmentRate } = require(path.join(ROOT, 'api/lib/division-lists.js'));
const { readEmployeeRoster } = require(path.join(ROOT, 'api/lib/roster.js'));
const { readEquipmentRoster } = require(path.join(ROOT, 'api/lib/equipment.js'));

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
const CONSOLE_OUT = { warn: console.warn, error: console.error };
const quiet = async fn => {
  console.warn = () => {}; console.error = () => {};
  try { return await fn(); } finally { Object.assign(console, CONSOLE_OUT); }
};

const CO = 'MATHLISTSTEST';
const S = key => `${CO}:${key}`;
const TOKENS = {};
const IDS = {};
const TODAY = '2026-12-18';
const DIVS = ['turf', 'paving', 'kiewit', 'mansio'];
const KEY = { turf: 'fct_lists', paving: 'fct_paving_lists', kiewit: 'fct_kiewit_lists', mansio: 'fct_mansio_lists' };
const DLABEL = { turf: 'Turf Management', paving: 'Paving', kiewit: 'Kiewit Pinetree', mansio: 'Kiewit Mansio' };
const TIERS = ['sales', 'level1', 'level2', 'level3', 'admin', 'no_access'];

async function cleanUp() {
  for (const t of ['supplier_contacts', 'procurement_items', 'purchase_orders', 'employees', 'equipment_list', 'equipment_aliases', 'suppliers',
    'record_tombstones', 'record_tombstone_rejects']) {
    await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]).catch(() => {});
  }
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

// One login per tier in each division (`turf.level3`...), a login holding
// admin in all four (all.admin), a platform admin, a login whose account
// role is admin and who holds no Turf role (role.admin), and a Turf level 3
// who is level 1 in Paving (mixed).
const PEOPLE = {};
for (const d of DIVS) for (const t of TIERS) PEOPLE[`${d}.${t}`] = { roles: { [d]: t } };
Object.assign(PEOPLE, {
  'all.admin': { roles: { turf: 'admin', paving: 'admin', kiewit: 'admin', mansio: 'admin' } },
  'plat.a': { roles: null, platform: true },
  'role.admin': { roles: { paving: 'level1' }, role: 'admin' },
  'mixed': { roles: { turf: 'level3', paving: 'level1' } },
});

async function setUp() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Fieldline Lists Co', '{turf,paving,kiewit,mansio}')", [CO]);
  for (const [username, p] of Object.entries(PEOPLE)) {
    const role = p.platform ? 'admin' : (p.role || 'level1');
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
const act = (method, url, body, as) => call(actHandler, method, url, body, as);
// The page's own requests: a build 8 page.
let ridN = 0;
const pageRid = () => `page${process.pid}.${++ridN}`;
const pagePost = (as, key, ops, extra) => quiet(() => call(dataH, 'POST', `/api/data/${key}?key=${key}`, Object.assign({ rid: pageRid(), ops }, extra || {}), as));
const R0 = r => (r.body && Array.isArray(r.body.results) ? r.body.results[0] : undefined) || {};
const pool_sql = makeSql(pool);

const seedKey = (key, value, ago = '1 minute') => q(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, clock_timestamp() - $3::interval)
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`, [S(key), JSON.stringify(value), ago]);
const blob = async key => { const r = await q('SELECT value FROM app_data WHERE key = $1', [S(key)]); return r.length ? r[0].value : undefined; };
const listOf = async (d, list) => ((await blob(KEY[d])) || {})[list] || [];
const tombOf = async (scope, id) => (await q(`SELECT * FROM record_tombstones WHERE company_code = $1 AND kind = 'list_entry' AND scope = $2 AND record_id = $3`,
  [CO, scope, id]))[0];
const receiptOf = async rid => (await q(`SELECT * FROM record_tombstones WHERE company_code = $1 AND kind = 'list_req' AND record_id = $2`, [CO, rid]))[0];
const listWrites = () => statements.filter(s => /WITH w AS \(\s*(UPDATE app_data|INSERT INTO app_data)/.test(s.text)).length;

async function authzOf(user) {
  const payload = await auth.requireAuth({ headers: { authorization: 'Bearer ' + TOKENS[user] } }, fakeRes());
  return mctx.authzFrom(payload);
}
async function newThread(user) {
  return Number((await q("INSERT INTO mathis_threads (company_code, user_id, division) VALUES ($1, $2, 'all') RETURNING id", [CO, IDS[user]]))[0].id);
}
let turnSeq = 0;
const turnId = () => `g6l-${Date.now().toString(36)}-${++turnSeq}`;
async function propose(user, tool, input, o = {}) {
  const authz = await authzOf(user);
  const thread = o.thread || await newThread(user);
  const openNeeds = await actions.store.openNeeds(pool_sql, { companyCode: CO, userId: IDS[user], threadId: thread });
  const out = await quiet(() => actions.propose({
    sql: pool_sql, authz, authorization: 'Bearer ' + TOKENS[user], threadId: thread, turnId: o.turnId || turnId(),
    message: o.message, today: TODAY, attachments: [], openNeeds, multi: o.multi !== false,
  }, tool, input));
  return Object.assign(out, { thread });
}
// The m18 console's caps (files and several records on one card).
const M18 = ['files', 'multi'];
const confirm = (user, card, extra) => quiet(() => act('POST', '/api/ai/mathis-actions', Object.assign({ op: 'confirm', id: card.id, thread: card.thread, caps: M18 }, extra || {}), user));
const undo = (user, card) => quiet(() => act('POST', '/api/ai/mathis-actions', { op: 'undo', id: card.id, thread: card.thread, caps: M18 }, user));
const cancel = (user, card) => card ? act('POST', '/api/ai/mathis-actions', { op: 'cancel', id: card.id, thread: card.thread, caps: M18 }, user) : null;
async function logOf(id) { return q('SELECT event, user_id, username, division, detail FROM mathis_action_log WHERE action_id = $1 ORDER BY id', [id]); }
async function itemsOfCard(id) { return q('SELECT * FROM mathis_action_items WHERE action_id = $1 ORDER BY seq', [id]); }
async function statusOf(id) { return ((await q('SELECT status FROM mathis_actions WHERE id = $1', [id]))[0] || {}).status; }
async function setRoles(user, roles) { await q('UPDATE users SET division_roles = $1 WHERE id = $2', [JSON.stringify(roles), IDS[user]]); }
async function age(card, hours) { await q(`UPDATE mathis_actions SET finished_at = NOW() - make_interval(hours => $2::int) WHERE id = $1`, [card.id, hours]); }
const rowsOf = card => (card.blocks || []).flatMap(b => b.rows || []);
const blockRow = (card, key) => rowsOf(card).find(r => r.key === key) || null;
const rowKeys = card => rowsOf(card).map(r => r.key);
const sectionText = (card, key) => (((card.sections || []).find(s => s.key === key) || {}).items || []).join('\n');
const shown = card => flat({ blocks: card.blocks, sections: card.sections, notes: card.notes, warnings: card.warnings, confirm: card.confirm, title: card.title, summary: card.summary });
const executedOnce = async id => (await logOf(id)).filter(e => e.event === 'executed').length === 1;
const undoOffered = c => Boolean(c && c.body && c.body.card && c.body.card.result && c.body.card.result.undo && c.body.card.result.undo.offered);
async function fresh() {
  await q(`UPDATE mathis_action_log SET created_at = created_at - INTERVAL '2 hours'
           WHERE company_code = $1 AND event IN ('proposed', 'confirmed', 'refused', 'stale')`, [CO]);
}
const isCard = r => Boolean(r && r.card && r.card.status === 'proposed');

// ── The lists ───────────────────────────────────────────────────────────────

const LISTS = () => ({
  field_types: ['Natural', 'Synthetic', '', 'Hybrid'],
  job_classes: ['Laborer', 'Operator'],
  infill_types: ['Crumb rubber', 'Cork'],
  employees: [
    { name: 'Sam Reed', job_class: 'Laborer', prevailing_rate: 48, non_prevailing_rate: 30 },
    { name: 'Ava Lund', job_class: 'Laborer', prevailing_rate: 48, non_prevailing_rate: 30 },
    { name: 'Noor Hale', job_class: 'Operator', prevailing_rate: 61.25, non_prevailing_rate: 44 },
  ],
  equipment: [
    { name: 'Loader 7', unit_cost: 85 },
    { name: 'Roller 2', unit_cost: 40, register: true },
    { name: 'Loader 9', unit_cost: 70 },
    { name: 'Loader 9', unit_cost: 72 },
  ],
  cost_codes: [{ value: '02-100', description: 'Excavation' }, { value: '03-200', description: 'Concrete' }],
  suppliers: [
    { name: 'Acme Sand', state: 'PA', phone: '555-0100' },
    { name: 'Birch Stone', address: '1 Quarry Rd', website: 'birch.example', notes: 'net 30' },
    { name: 'Cobalt Pipe' },
  ],
});
async function seedAll() { for (const d of DIVS) await seedKey(KEY[d], LISTS()); }

let contactN = 0;
const contact = (supplier, name, email, division = 'turf') => q(
  `INSERT INTO supplier_contacts (id, company_code, division, supplier_name, name, email) VALUES ($1, $2, $3, $4, $5, $6)`,
  [`g6c${++contactN}`, CO, division, supplier, name, email]);
const liveContacts = (supplier, division = 'turf') => q(
  `SELECT name, email, supplier_name FROM supplier_contacts WHERE company_code = $1 AND division = $2 AND deleted_at IS NULL
    AND lower(supplier_name) = lower($3) ORDER BY email`, [CO, division, supplier]);
const PO = (id, supplier) => ({ id, po_number: id.toUpperCase(), title: 'Pipe', supplier, status: 'pending', date_created: '2026-12-01',
  project_id: 'p1', cost_code: 'Storm', sub_code: 'Pipe', notes: '', lines: [] });
let procN = 0;
const procRow = (vendor, division = 'turf') => q(`INSERT INTO procurement_items (id, company_code, division, project_id, vendor) VALUES ($1, $2, $3, 'job-1', $4)`,
  [`g6p${++procN}`, CO, division, vendor]);
const vendorOf = async id => ((await q('SELECT vendor FROM procurement_items WHERE id = $1', [id]))[0] || {}).vendor;

// ── Wiring ──────────────────────────────────────────────────────────────────

const G6_KINDS = ['list.entry.add', 'list.entry.edit', 'list.entry.delete', 'list.entry.restore',
  'supplier.add', 'supplier.edit', 'supplier.delete', 'supplier.restore', 'supplier.rename'];
const G6_TOOLS = { propose_list_entry: 'list.entry.add', propose_list_entry_change: 'list.entry.edit', propose_list_entry_delete: 'list.entry.delete',
  propose_supplier: 'supplier.add', propose_supplier_change: 'supplier.edit', propose_supplier_delete: 'supplier.delete', propose_supplier_rename: 'supplier.rename' };

async function wiring() {
  section('Wiring: the G6 kinds and tools');
  ok('kinds/lists.js is registered: every G6 kind is a row kind of records "lists"', Boolean(LK) && G6_KINDS.every(k => rowKinds.isRowKind(k)
    && rowKinds.spec(k).records === 'lists'), G6_KINDS.filter(k => !rowKinds.isRowKind(k)));
  ok('…families pick-list and supplier', G6_KINDS.every(k => rowKinds.isRowKind(k) && rowKinds.spec(k).family === (k.startsWith('supplier.') ? 'supplier' : 'pick-list')));
  ok('…the page listens for "lists" (the console\'s record kinds hold it)', registry.RECORDS_KINDS.includes('lists'), registry.RECORDS_KINDS);
  const tools = registry.ROW_TOOLS.filter(t => G6_TOOLS[t.name]);
  ok('seven tools, each for its kind, homed in all four divisions', tools.length === 7 && tools.every(t => t.kind === G6_TOOLS[t.name]
    && same((t.homes || []).slice().sort(), DIVS.slice().sort())), tools.map(t => [t.name, t.kind, t.homes]));
  ok('…only the two deletes are red (typed)', tools.every(t => t.danger === /_delete$/.test(t.name)) && registry.DANGER.has('list.entry.delete')
    && registry.DANGER.has('supplier.delete') && !registry.DANGER.has('supplier.rename'));
  ok('…the restores have no tool of their own (an Undo only)', !registry.ROW_TOOLS.some(t => /restore/.test(t.kind) && /^(list|supplier)\./.test(t.kind)));
  ok('…multi for list entry edits only (D: never a multi delete)', G6_KINDS.filter(k => rowKinds.isRowKind(k) && rowKinds.spec(k).multi).join() === 'list.entry.edit');
  const desc = registry.ROW_TOOLS.find(t => t.name === 'propose_list_entry_change');
  ok('…the change tool\'s one-at-a-time description (an old console) drops entries', desc && desc.oneDescription && !/entries/.test(desc.oneDescription));

  section('The page build Mathis sends (invoke.js): 8, the list endpoint\'s floor; a job save and a purchase-order change still land');
  const seen = [];
  const was = invokeM.HANDLERS['data/[key]'];
  invokeM.HANDLERS['data/[key]'] = () => async (req, res) => { seen.push(req.headers['x-fct-page-rev']); res.status(200).json({ ok: true }); };
  try { await invokeM.invoke('data/[key]', { method: 'POST', query: { key: 'fct_lists' }, body: {}, authorization: 'Bearer x' }); }
  finally { invokeM.HANDLERS['data/[key]'] = was; }
  ok(`a call through invoke carries X-FCT-Page-Rev ${Math.max(PR.MIN_PAGE_REV, PR.MIN_LIST_REV)} (before: ${PR.MIN_PAGE_REV}, which the list endpoint refuses)`,
    seen[0] === String(Math.max(PR.MIN_PAGE_REV, PR.MIN_LIST_REV)) && seen[0] === '8', seen);
  // A job's save through invoke directly (the job floor is 5): taken at 8.
  // (PR 4 G5: a Mathis whole save of a job is a Turf job's archive or
  // restore alone, so the save is an archive.)
  await seedKey('fct_projects_index', ['g6j1']);
  await seedKey('fct_project_g6j1', { id: 'g6j1', name: 'Northfield Fields', status: 'In Progress', division: 'turf', notes: 'a' });
  const jv = (await q(`SELECT to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS v FROM app_data WHERE key = $1`, [S('fct_project_g6j1')]))[0].v;
  const jr = await quiet(() => invokeM.invoke('data/[key]', { method: 'PUT', query: { key: 'fct_project_g6j1', versions: '1' },
    body: { value: { id: 'g6j1', name: 'Northfield Fields', status: 'In Progress', division: 'turf', notes: 'a', archived: true, archivedAt: '2026-01-01T00:00:00.000Z', archivedBy: 'Test' }, baseVersion: jv },
    authorization: 'Bearer ' + TOKENS['turf.admin'] }));
  ok('a job\'s save made through invoke at build 8 lands (the job floor is 5)', jr.status === 200 && ((await blob('fct_project_g6j1')) || {}).archived === true,
    [jr.status, jr.body]);
  // A PR 3 kind's write: a purchase order's change, confirmed from a card.
  const po = await poCardLands();
  ok('a purchase order\'s change (a PR 3 kind) still lands from its card', po.ok, po.detail);
  // The list endpoint at build 8 through invoke, as a G6 card sends.
  await seedKey(KEY.turf, LISTS());
  const lr = await quiet(() => invokeM.invoke('data/[key]', { method: 'POST', query: { key: 'fct_lists' },
    body: { rid: 'g6.invoke.1', ops: [{ op: 'add', list: 'field_types', entry: 'Clay' }], atomic: true }, authorization: 'Bearer ' + TOKENS['turf.admin'] }));
  ok('…and a list change through invoke lands (before: 409 Reload, an old page\'s build)', lr.status === 200 && (await listOf('turf', 'field_types')).includes('Clay'),
    [lr.status, lr.body]);
}

/** A purchase order's status change from a Mathis card (PR 3's po.edit), confirmed: lands? */
async function poCardLands() {
  const key = 'fct_purchase_orders:turf';
  await seedKey(key, [Object.assign(PO('g6po1', 'Cobalt Pipe'), { status: 'pending' })]);
  await q(`INSERT INTO purchase_orders (id, company_code, division, po_num, supplier, status) VALUES ('g6po1', $1, 'turf', 'G6PO1', 'Cobalt Pipe', 'pending')
           ON CONFLICT DO NOTHING`, [CO]).catch(() => {});
  const p = await propose('turf.admin', 'propose_purchase_order_change', { division: 'turf', po: 'G6PO1', set: { notes: 'Call before delivery' } },
    { message: 'set the notes on PO G6PO1 to Call before delivery' });
  if (!isCard(p)) return { ok: false, detail: p.error || (p.card && { status: p.card.status, needs: p.card.needs }) };
  const c = await confirm('turf.admin', p.card);
  const now = ((await blob(key)) || [])[0] || {};
  return { ok: c.statusCode === 200 && c.body.card && c.body.card.status === 'done' && now.notes === 'Call before delivery', detail: [c.statusCode, c.body && c.body.card && c.body.card.status, now.notes, c.body && c.body.error] };
}

// ── T1: who may, at each tier in each division ─────────────────────────────

const ASKS = {
  propose_list_entry: d => [{ division: DLABEL[d], list: 'field_types', name: 'Clay' }, `add Clay to the field types in ${DLABEL[d]}`],
  propose_list_entry_change: d => [{ division: DLABEL[d], list: 'employees', entry: 'Sam Reed', set: { prevailing_rate: 52.1 } },
    `set Sam Reed's prevailing rate to 52.10 in ${DLABEL[d]}`],
  propose_list_entry_delete: d => [{ division: DLABEL[d], list: 'job_classes', entry: 'Operator' }, `delete Operator from the job classes in ${DLABEL[d]}`],
  propose_supplier: d => [{ division: DLABEL[d], name: 'Delta Gravel', state: 'PA' }, `add Delta Gravel as a supplier in ${DLABEL[d]}, state PA`],
  propose_supplier_change: d => [{ division: DLABEL[d], supplier: 'Acme Sand', set: { phone: '555-0199' } },
    `change Acme Sand's phone on the supplier list to 555-0199 in ${DLABEL[d]}`],
  propose_supplier_delete: d => [{ division: DLABEL[d], supplier: 'Cobalt Pipe' }, `delete the supplier Cobalt Pipe in ${DLABEL[d]}`],
  propose_supplier_rename: d => [{ division: DLABEL[d], supplier: 'Cobalt Pipe', new_name: 'Cobalt Pipe Co' },
    `rename the supplier Cobalt Pipe to Cobalt Pipe Co in ${DLABEL[d]}`],
};
// What each tier got, for the report: tiers[tool][division][tier] = 'card' | 'refused'.
const TIER_SEEN = {};
const REFUSED_WORDS = /level 3 and admin only|do not have access/;

async function whoMay() {
  section('T1: who may, at each tier in each division (level 3, admin and platform only, all four divisions)');
  await seedAll();
  for (const [tool, ask] of Object.entries(ASKS)) {
    TIER_SEEN[tool] = {};
    for (const d of DIVS) {
      TIER_SEEN[tool][d] = {};
      const [input, message] = ask(d);
      for (const who of TIERS.map(t => `${d}.${t}`).concat(['plat.a'])) {
        await fresh();
        const tier = who === 'plat.a' ? 'platform' : who.split('.')[1];
        const r = await propose(who, tool, input, { message });
        const want = ['level3', 'admin', 'platform'].includes(tier);
        TIER_SEEN[tool][d][tier] = isCard(r) ? 'card' : 'refused';
        if (want) ok(`${tool} ${d} ${tier}: a card`, isCard(r), r.error || (r.card && { status: r.card.status, needs: r.card.needs }));
        else ok(`${tool} ${d} ${tier}: no card, refused in words`, !isCard(r) && !(r.card) && REFUSED_WORDS.test(r.error || ''), r.error || (r.card && r.card.status));
        if (r.card) await cancel(who, r.card);
      }
    }
  }
  await fresh();
  const ra = await propose('role.admin', 'propose_list_entry', ASKS.propose_list_entry('turf')[0], { message: ASKS.propose_list_entry('turf')[1] });
  ok('an account role of admin with no Turf role: refused Turf (the division check first)', !isCard(ra) && /do not have access to Turf Management/.test(ra.error || ''), ra.error);
  const mx = await propose('mixed', 'propose_supplier_change', ASKS.propose_supplier_change('paving')[0], { message: ASKS.propose_supplier_change('paving')[1] });
  ok('Turf level 3 who is level 1 in Paving: refused Paving\'s suppliers', !isCard(mx) && /level 3 and admin only/.test(mx.error || ''), mx.error);
  const mt = await propose('mixed', 'propose_supplier_change', ASKS.propose_supplier_change('turf')[0], { message: ASKS.propose_supplier_change('turf')[1] });
  ok('…and given Turf\'s', isCard(mt), mt.error);
  if (mt.card) await cancel('mixed', mt.card);
  const l2 = await propose('turf.level2', 'propose_supplier', ASKS.propose_supplier('turf')[0], { message: ASKS.propose_supplier('turf')[1] });
  ok('D3: no Mathis supplier add at Turf level 2, and the card says where a level 2 adds one (the Procurement sheet)', !isCard(l2)
    && /Procurement sheet/.test(l2.error || ''), l2.error);

  section('T1: the endpoint refuses the same calls by LIST_LEVELS (one per row of 2.12 that G6 uses)');
  const ep = async (who, d, ops) => pagePost(who, KEY[d], ops);
  let r = await ep('turf.level2', 'turf', [{ op: 'add', list: 'field_types', entry: 'Gravel' }]);
  ok('Manage Lists at level 2: 403 with the page\'s words', r.statusCode === 403 && /Manage Lists is changed by level 3 and admin only/.test(r.body.detail || ''), [r.statusCode, r.body]);
  r = await ep('paving.sales', 'paving', [{ op: 'set', list: 'employees', match: 'sam reed', fields: { prevailing_rate: 1 }, expect: { prevailing_rate: 48 } }]);
  ok('…a rate at sales: 403', r.statusCode === 403, [r.statusCode, r.body]);
  r = await ep('turf.level2', 'turf', [{ op: 'add', list: 'suppliers', entry: { name: 'Elm Aggregate' } }]);
  ok('a supplier add of only a name at Turf level 2: taken by the endpoint (Procurement\'s), though Mathis offers none', r.statusCode === 200 && R0(r).status === 'ok', [r.statusCode, r.body]);
  r = await ep('turf.level2', 'turf', [{ op: 'add', list: 'suppliers', entry: { name: 'Fir Supply', phone: '1' } }]);
  ok('…with a detail: only the name is kept (2.12: a level 2 add can never set a supplier\'s details)', r.statusCode === 200
    && same((await listOf('turf', 'suppliers')).find(x => x && x.name === 'Fir Supply'), { name: 'Fir Supply' }), [r.statusCode, r.body]);
  r = await ep('paving.level2', 'paving', [{ op: 'add', list: 'suppliers', entry: { name: 'Elm Aggregate' } }]);
  ok('…the same add at Paving level 2: 403', r.statusCode === 403, [r.statusCode, r.body]);
  r = await ep('turf.level2', 'turf', [{ op: 'rename', list: 'suppliers', match: 'cobalt pipe', to: 'Cobalt' }]);
  ok('a supplier rename at Turf level 2: 403', r.statusCode === 403, [r.statusCode, r.body]);
  r = await ep('kiewit.level3', 'kiewit', [{ op: 'set', list: 'suppliers', match: 'acme sand', fields: { phone: '2' }, expect: { phone: '555-0100' } }]);
  ok('a supplier change at Kiewit level 3: taken', r.statusCode === 200 && R0(r).status === 'ok', [r.statusCode, r.body]);
  await seedAll();
}

// ── Manage Lists entries ────────────────────────────────────────────────────

const common = require(path.join(ROOT, 'api/lib/mathis-actions/kinds/common.js'));
const printFor = (key, list, entry, entryKey, nth, of, extra) => common.printOf(Object.assign({ key, list, entryKey, nth, of, entry }, extra || {}));
async function cardItem(card) { return (await itemsOfCard(card.id))[0]; }

async function entryAdd() {
  section('list.entry.add: an employee with job class and rates (Turf, level 3)');
  await seedAll();
  const msg = 'add Iris Vale to the employee list as an Operator, prevailing rate 55, non-prevailing rate 0';
  const input = { list: 'employees', name: 'Iris Vale', job_class: 'Operator', prevailing_rate: 55, non_prevailing_rate: 0 };
  const bad = await propose('turf.level3', 'propose_list_entry', Object.assign({}, input, { prevailing_rate: 56 }), { message: msg });
  ok('a rate the user did not type: no card', !isCard(bad) && /56 is not in what they typed/.test(bad.error || ''), bad.error);
  const p = await propose('turf.level3', 'propose_list_entry', input, { message: msg });
  ok('a card', isCard(p), p.error || (p.card && p.card.needs));
  if (!isCard(p)) return;
  const c0 = p.card;
  ok('  C: the list, the entry and every field it is given, 0 shown as $0.00 (the user said 0)', blockRow(c0, 'list').after === 'Employees'
    && blockRow(c0, 'entry').after === 'Iris Vale' && blockRow(c0, 'job_class').after === 'Operator' && blockRow(c0, 'prevailing_rate').after === '$55.00'
    && blockRow(c0, 'non_prevailing_rate').after === '$0.00', rowsOf(c0));
  ok('  green, not typed', !c0.danger && !(c0.confirm && c0.confirm.typed), c0.confirm);
  const item0 = await cardItem(c0);
  ok('  F: the print names the key, the list, the new key and the entry before it (the predecessor)', item0.base_print
    === printFor('fct_lists', 'employees', null, 'iris vale', 0, 0, { predecessor: 'noor hale' }), item0.base_print);
  ok('  nothing written before the confirm', !(await listOf('turf', 'employees')).some(e => e.name === 'Iris Vale'));
  const w0 = listWrites();
  const [c1, c2] = await Promise.all([confirm('turf.level3', c0), confirm('turf.level3', c0)]);
  ok('T5: two confirms at once: both done, written once', c1.body.card && c1.body.card.status === 'done' && c2.body.card && c2.body.card.status === 'done'
    && await executedOnce(c0.id) && listWrites() - w0 === 1, [c1.statusCode, c1.body.card && c1.body.card.status, c2.statusCode, listWrites() - w0]);
  const stored = (await listOf('turf', 'employees')).find(e => e.name === 'Iris Vale');
  ok('T3: stored as the card said, last on the list', same(stored, { name: 'Iris Vale', job_class: 'Operator', prevailing_rate: 55, non_prevailing_rate: 0 })
    && (await listOf('turf', 'employees')).length === 4, stored);
  const rec = await receiptOf(`mathis.${c0.id}`);
  ok('  one request, its receipt named for the card (rid mathis.<card id>) and via mathis', rec && rec.via === 'mathis' && rec.scope === 'fct_lists', rec);
  const item = await cardItem(c0);
  ok('T6: afterPrint is the entry as stored and the key before it', item.after_print === printFor('fct_lists', 'employees', stored, 'iris vale', 1, 1, { predecessor: 'noor hale' }),
    item.after_print);
  const res = c1.body.card.result || {};
  ok('  R: the page is told the lists changed (lists, turf, employees)', same(res.touched, { kind: 'lists', divisions: ['turf'], ids: ['employees'] }), res.touched);
  ok('  the result says it, Undo offered', /Added Iris Vale to Employees in Turf Management/.test(res.message || '') && undoOffered(c1), res);
  const ex = (await logOf(c0.id)).find(e => e.event === 'executed');
  ok('  the log names data/[key] POST, turf.level3 confirming, under turf', ex && ex.detail.handler === 'data/[key]' && ex.detail.method === 'POST'
    && ex.detail.confirmer === 'turf.level3' && ex.division === 'turf', ex);
  const u = await undo('turf.level3', c0);
  const uc = u.body && u.body.card;
  ok('T6: its Undo is the delete card, typed, red', u.statusCode === 200 && uc && uc.kind === 'list.entry.delete' && uc.danger === true
    && uc.confirm.typed === 'Iris Vale' && /^Undo: /.test(uc.title || ''), [u.statusCode, uc && { kind: uc.kind, confirm: uc.confirm, title: uc.title }, u.body && u.body.error]);
  if (uc) {
    uc.thread = c0.thread;
    const n1 = await confirm('turf.level3', uc);
    ok('  confirmed without the typed name: refused, nothing removed', !(n1.body.card && n1.body.card.status === 'done')
      && (await listOf('turf', 'employees')).some(e => e.name === 'Iris Vale'), [n1.statusCode, n1.body && (n1.body.error || n1.body.card.status)]);
    const n2 = await confirm('turf.level3', uc, { confirmText: 'iris  vale' });
    ok('  typed (any case and spacing): removed', n2.body.card && n2.body.card.status === 'done' && !(await listOf('turf', 'employees')).some(e => e.name === 'Iris Vale'),
      [n2.statusCode, n2.body && (n2.body.error || n2.body.card.status)]);
  }

  section('list.entry.add: a field type (Paving), a cost code (Kiewit), a machine at $0 (Mansio)');
  const pv = await propose('paving.admin', 'propose_list_entry', { list: 'field_types', name: 'Clay' }, { message: 'add Clay to the field types' });
  const pc = isCard(pv) ? await confirm('paving.admin', pv.card) : null;
  ok('Paving: Clay added at the end of the field types', pc && pc.body.card.status === 'done' && same(await listOf('paving', 'field_types'), ['Natural', 'Synthetic', '', 'Hybrid', 'Clay']),
    pv.error || (pc && pc.body));
  if (pc) {
    // The entry before it goes: the add's Undo is withdrawn (its print names its predecessor).
    await pagePost('paving.admin', KEY.paving, [{ op: 'remove', list: 'field_types', match: 'hybrid' }]);
    const u2 = await undo('paving.admin', pv.card);
    ok('T6: the entry before it removed since: Undo withdrawn', !(u2.statusCode === 200 && u2.body.card && u2.body.card.id !== pv.card.id), [u2.statusCode, u2.body && u2.body.error]);
  }
  const kc = await propose('kiewit.level3', 'propose_list_entry', { list: 'cost_codes', name: '04-300', description: 'Paving base' },
    { message: 'add cost code 04-300 Paving base' });
  ok('Kiewit: a cost code with its description', isCard(kc) && blockRow(kc.card, 'entry').after === '04-300' && blockRow(kc.card, 'description').after === 'Paving base', kc.error);
  const kcc = isCard(kc) ? await confirm('kiewit.level3', kc.card) : null;
  ok('  stored', kcc && kcc.body.card.status === 'done' && same((await listOf('kiewit', 'cost_codes'))[2], { value: '04-300', description: 'Paving base' }), kcc && kcc.body);
  const ms = await propose('mansio.admin', 'propose_list_entry', { list: 'equipment', name: 'Skid 3', unit_cost: 0 }, { message: 'add Skid 3 to the equipment list at a unit cost of 0' });
  const msc = isCard(ms) ? await confirm('mansio.admin', ms.card) : null;
  const skid = (await listOf('mansio', 'equipment')).slice(-1)[0];
  ok('Mansio: a machine at a unit cost of 0, as said', msc && msc.body.card.status === 'done' && blockRow(ms.card, 'unit_cost').after === '$0.00'
    && same(skid, { name: 'Skid 3', unit_cost: 0 }), [ms.error, skid, msc && msc.body.card && msc.body.card.status]);
  const dup = await propose('turf.admin', 'propose_list_entry', { list: 'job_classes', name: 'laborer' }, { message: 'add laborer to the job classes' });
  ok('an entry already listed: no card, said', !isCard(dup) && /already on the Job Classes list/.test(dup.error || ''), dup.error);
  const many = await propose('all.admin', 'propose_list_entry', { list: 'field_types', name: 'Gravel' }, { message: 'add Gravel to the field types' });
  ok('a login in all four divisions, none named: asked which division', many.card && many.card.status === 'needs'
    && flat(many.card.needs).includes('Kiewit Pinetree'), many.error || (many.card && many.card.needs));
  if (many.card) await cancel('all.admin', many.card);
}

async function entryEdit() {
  section('list.entry.edit: an employee\'s rate (Turf), shown before and after; Undo sets it back');
  await seedAll();
  const msg = 'set Sam Reed\'s prevailing rate to 52.10';
  const p = await propose('turf.level3', 'propose_list_entry_change', { list: 'employees', entry: 'Sam Reed', set: { prevailing_rate: 52.1 } }, { message: msg });
  ok('a card', isCard(p), p.error || (p.card && p.card.needs));
  if (!isCard(p)) return;
  const r = blockRow(p.card, 'prevailing_rate');
  ok('  C: the rate before and after', r && r.before === '$48.00' && r.after === '$52.10' && !blockRow(p.card, 'non_prevailing_rate'), rowsOf(p.card));
  ok('  says days already priced keep their rates', /Days already priced keep their rates/.test(flat(p.card.notes)), p.card.notes);
  const item = await cardItem(p.card);
  ok('  H: a set with expect = the shown value it changes', same(item.request.call.body, { ops: [{ op: 'set', list: 'employees', match: 'sam reed',
    fields: { prevailing_rate: 52.1 }, expect: { prevailing_rate: 48 } }], atomic: true }), item.request.call);
  const c = await confirm('turf.level3', p.card);
  const sam = (await listOf('turf', 'employees'))[0];
  ok('T3: stored as the card said, nothing else on the entry changed', c.body.card && c.body.card.status === 'done'
    && same(sam, { name: 'Sam Reed', job_class: 'Laborer', prevailing_rate: 52.1, non_prevailing_rate: 30 }), [c.body.card && c.body.card.status, sam]);
  ok('  Undo offered', undoOffered(c), c.body.card && c.body.card.result);
  const u = await undo('turf.level3', p.card);
  const uc = u.body && u.body.card;
  ok('T6: Undo is an edit card setting it back, not typed', uc && uc.kind === 'list.entry.edit' && blockRow(uc, 'prevailing_rate').after === '$48.00'
    && blockRow(uc, 'prevailing_rate').before === '$52.10' && !(uc.confirm && uc.confirm.typed), uc || u.body);
  if (uc) {
    uc.thread = p.card.thread;
    const uitem = await cardItem(uc);
    ok('  …its set expects the card\'s after-value', same(uitem.request.call.body.ops[0].expect, { prevailing_rate: 52.1 }), uitem.request.call.body);
    const cu = await confirm('turf.level3', uc);
    ok('  confirmed: back to $48.00', cu.body.card && cu.body.card.status === 'done' && (await listOf('turf', 'employees'))[0].prevailing_rate === 48, cu.body);
  }

  section('list.entry.edit: values the user gave, 0 and clears; Undo withdrawn after a change');
  const nt = await propose('turf.admin', 'propose_list_entry_change', { list: 'employees', entry: 'Ava Lund', set: { prevailing_rate: 99 } }, { message: 'raise Ava Lund\'s prevailing rate' });
  ok('a figure the user did not give: no card', !isCard(nt) && /99 is not in what they typed/.test(nt.error || ''), nt.error);
  const z = await propose('turf.admin', 'propose_list_entry_change', { list: 'employees', entry: 'Ava Lund', set: { non_prevailing_rate: 0 } },
    { message: 'set Ava Lund\'s non-prevailing rate to 0' });
  ok('a rate set to 0, as said: shown as $0.00', isCard(z) && blockRow(z.card, 'non_prevailing_rate').after === '$0.00', z.error);
  const zc = isCard(z) ? await confirm('turf.admin', z.card) : null;
  ok('  stored as 0', zc && zc.body.card.status === 'done' && (await listOf('turf', 'employees'))[1].non_prevailing_rate === 0, zc && zc.body);
  const nc = await propose('turf.admin', 'propose_list_entry_change', { list: 'employees', entry: 'Noor Hale', clear: ['job_class'] }, { message: 'Noor Hale is an Operator no more, fix it' });
  ok('a clear the user did not ask for: no card', !isCard(nc) && /Clear a field only when the user asked/.test(nc.error || ''), nc.error);
  const cl = await propose('turf.admin', 'propose_list_entry_change', { list: 'employees', entry: 'Noor Hale', clear: ['job_class'] }, { message: 'clear Noor Hale\'s job class' });
  ok('a clear asked for: shown as Blank', isCard(cl) && blockRow(cl.card, 'job_class').after === 'Blank' && blockRow(cl.card, 'job_class').before === 'Operator', cl.error);
  const clc = isCard(cl) ? await confirm('turf.admin', cl.card) : null;
  ok('  stored blank', clc && clc.body.card.status === 'done' && (await listOf('turf', 'employees'))[2].job_class === '', clc && clc.body);
  if (clc) {
    await pagePost('turf.admin', KEY.turf, [{ op: 'set', list: 'employees', match: 'noor hale', fields: { non_prevailing_rate: 45 }, expect: { non_prevailing_rate: 44 } }]);
    const u2 = await undo('turf.admin', cl.card);
    ok('T6: another field of the entry changed since: Undo withdrawn', !(u2.statusCode === 200 && u2.body.card && u2.body.card.id !== cl.card.id), [u2.statusCode, u2.body && u2.body.error]);
  }
  const cc = await propose('kiewit.admin', 'propose_list_entry_change', { list: 'cost_codes', entry: '03-200', set: { description: 'Concrete flatwork' } },
    { message: 'change cost code 03-200 description to Concrete flatwork' });
  const ccc = isCard(cc) ? await confirm('kiewit.admin', cc.card) : null;
  ok('Kiewit: a cost code\'s description', ccc && ccc.body.card.status === 'done' && same((await listOf('kiewit', 'cost_codes'))[1], { value: '03-200', description: 'Concrete flatwork' }),
    cc.error || (ccc && ccc.body));
  const eq = await propose('mansio.level3', 'propose_list_entry_change', { list: 'equipment', entry: 'Loader 7', set: { unit_cost: 90 } }, { message: 'set Loader 7 unit cost to 90' });
  const eqc = isCard(eq) ? await confirm('mansio.level3', eq.card) : null;
  ok('Mansio: a machine\'s unit cost', eqc && eqc.body.card.status === 'done' && (await listOf('mansio', 'equipment'))[0].unit_cost === 90, eq.error || (eqc && eqc.body));
  const reg = await propose('turf.admin', 'propose_list_entry_change', { list: 'equipment', entry: 'Roller 2', set: { unit_cost: 45 } }, { message: 'set Roller 2 unit cost to 45' });
  ok('P: a machine from the equipment register: refused with the Equipment Rename pointer', !isCard(reg) && /Equipment Rename page/.test(reg.error || ''), reg.error);

  section('G6 test 4: renames other than a supplier\'s are refused with their pointers (section 4, D8)');
  const rn = [
    ['equipment', 'Loader 7', 'Loader 7B', /Equipment Rename page/],
    ['employees', 'Sam Reed', 'Samuel Reed', /Rename it in Manage Lists/],
    ['cost_codes', '02-100', '02-110', /Rename it in Manage Lists/],
    ['field_types', 'Hybrid', 'Hybrid turf', /Rename it in Manage Lists/],
  ];
  for (const [list, entry, to, want] of rn) {
    const r2 = await propose('turf.admin', 'propose_list_entry_change', { list, entry, new_name: to }, { message: `rename ${entry} to ${to} on the ${list.replace('_', ' ')} list` });
    ok(`${list}: "${entry}" renamed: refused, ${want.source.replace(/\\/g, '')}`, !isCard(r2) && want.test(r2.error || ''), r2.error);
    if (list !== 'equipment') {
      const noun = { employees: 'employees', cost_codes: 'cost codes', field_types: 'field types' }[list];
      ok(`  …in plain words: "Mathis does not rename ${noun} from chat" (B-VA-6)`, (r2.error || '').startsWith(`Mathis does not rename ${noun} from chat:`), r2.error);
    }
  }
  ok('…nothing renamed', (await listOf('turf', 'equipment'))[0].name === 'Loader 7' && (await listOf('turf', 'employees'))[0].name === 'Sam Reed');

  section('Multi: one change to several entries of one list on one card (edits only, at most 25)');
  await seedAll();
  const mm = 'set Sam Reed and Ava Lund\'s prevailing rate to 52.10';
  const m = await propose('turf.admin', 'propose_list_entry_change', { list: 'employees', entry: 'Sam Reed', entries: ['Sam Reed', 'Ava Lund'], set: { prevailing_rate: 52.1 } }, { message: mm });
  const mi = isCard(m) ? await itemsOfCard(m.card.id) : [];
  ok('one card, two records', isCard(m) && mi.length === 2 && mi.every(i => i.kind === 'list.entry.edit'), m.error || mi.length);
  const mc = isCard(m) ? await confirm('turf.admin', m.card) : null;
  const emps = await listOf('turf', 'employees');
  ok('  confirmed: both at $52.10, the third as it was', mc && mc.body.card.status === 'done' && emps[0].prevailing_rate === 52.1 && emps[1].prevailing_rate === 52.1
    && emps[2].prevailing_rate === 61.25, [mc && mc.body.card && mc.body.card.status, emps]);
  ok('  each record its own request: rid mathis.<card> and mathis.<card>.item.2', Boolean(await receiptOf(`mathis.${m.card.id}`))
    && Boolean(await receiptOf(`mathis.${m.card.id}.item.2`)));
  if (!isCard(m)) return;
  const mu = await undo('turf.admin', m.card);
  const muc = mu.body && mu.body.card;
  ok('  Undo: one card setting both back', muc && muc.kind === 'list.entry.edit' && (await itemsOfCard(muc.id)).length === 2, muc || mu.body);
  if (muc) {
    muc.thread = m.card.thread;
    const muz = await confirm('turf.admin', muc);
    const emps2 = await listOf('turf', 'employees');
    ok('  …confirmed: both back at $48.00', muz.body.card && muz.body.card.status === 'done' && emps2[0].prevailing_rate === 48 && emps2[1].prevailing_rate === 48, [muz.body, emps2]);
  }
  // All or nothing: the second entry changed by the page between the
  // preflight and its write; the first, landed, is put back under its own rid.
  const m2 = await propose('turf.admin', 'propose_list_entry_change', { list: 'employees', entry: 'Sam Reed', entries: ['Sam Reed', 'Ava Lund'], set: { non_prevailing_rate: 33 } },
    { message: 'set Sam Reed and Ava Lund\'s non-prevailing rate to 33' });
  if (isCard(m2)) {
    let n = 0;
    LE.hooks._beforeWrite = async () => {
      if (++n !== 2) return;
      LE.hooks._beforeWrite = null;
      await pagePost('turf.admin', KEY.turf, [{ op: 'set', list: 'employees', match: 'ava lund', fields: { non_prevailing_rate: 31 }, expect: { non_prevailing_rate: 30 } }]);
    };
    let m2c;
    try { m2c = await confirm('turf.admin', m2.card); } finally { LE.hooks._beforeWrite = null; }
    const e3 = await listOf('turf', 'employees');
    ok('  a colleague\'s change to the second between its read and its write: nothing kept, the first put back', m2c.body.card && m2c.body.card.status !== 'done'
      && e3[0].non_prevailing_rate === 30 && e3[1].non_prevailing_rate === 31, [m2c.statusCode, m2c.body.card && m2c.body.card.status, e3]);
    ok('  …the put-back under its own rid (mathis.<card>.back.1)', Boolean(await receiptOf(`mathis.${m2.card.id}.back.1`)));
  } else ok('(setup) a second multi card', false, m2.error);
  const tooMany = await propose('turf.admin', 'propose_list_entry_change', { list: 'employees', entry: 'x', entries: Array.from({ length: 26 }, (_, i) => `E${i}`), set: { prevailing_rate: 1 } },
    { message: 'set these 26 prevailing rate to 1' });
  ok('26 entries: no card', !isCard(tooMany), tooMany.card && tooMany.card.status);
}

async function entryDelete() {
  section('list.entry.delete: red and typed; Undo puts it back where it was (a restore, not typed)');
  await seedAll();
  const p = await propose('turf.admin', 'propose_list_entry_delete', { list: 'job_classes', entry: 'Operator' }, { message: 'delete Operator from the job classes' });
  ok('a red card asking for "Operator"', isCard(p) && p.card.danger === true && p.card.confirm.typed === 'Operator' && p.card.confirm.label === 'Delete', p.error || (p.card && p.card.confirm));
  if (!isCard(p)) return;
  const item = await cardItem(p.card);
  ok('  H: a remove with expect = the entry as read', same(item.request.call.body.ops[0], { op: 'remove', list: 'job_classes', match: 'operator', expect: 'Operator' }), item.request.call.body);
  let c = await confirm('turf.admin', p.card);
  ok('  confirmed without the name: refused, nothing removed', !(c.body.card && c.body.card.status === 'done') && (await listOf('turf', 'job_classes')).includes('Operator'), [c.statusCode, c.body && c.body.error]);
  c = await confirm('turf.admin', p.card, { confirmText: 'Laborer' });
  ok('  another name typed: refused', !(c.body.card && c.body.card.status === 'done') && (await listOf('turf', 'job_classes')).includes('Operator'), [c.statusCode, c.body && c.body.error]);
  c = await confirm('turf.admin', p.card, { confirmText: 'operator' });
  const t = await tombOf('fct_lists/job_classes', 'operator');
  ok('  typed: removed, a tombstone holding it and the entry before it', c.body.card && c.body.card.status === 'done' && same(await listOf('turf', 'job_classes'), ['Laborer'])
    && t && t.reason === 'deleted' && t.snapshot === 'Operator' && t.parent_id === 'laborer' && t.via === 'mathis', [c.body.card && c.body.card.status, t]);
  const u = await undo('turf.admin', p.card);
  const uc = u.body && u.body.card;
  ok('T6: Undo is a restore card with nothing to type', uc && uc.kind === 'list.entry.restore' && !(uc.confirm && uc.confirm.typed) && !uc.danger, uc || u.body);
  if (uc) {
    uc.thread = p.card.thread;
    const cu = await confirm('turf.admin', uc);
    ok('  confirmed: back where it was', cu.body.card && cu.body.card.status === 'done' && same(await listOf('turf', 'job_classes'), ['Laborer', 'Operator'])
      && !(await tombOf('fct_lists/job_classes', 'operator')), cu.body);
  }

  section('The typed chain: a blank entry still gets a typeable confirm (ENTRY <position>)');
  const b1 = await propose('turf.admin', 'propose_list_entry_delete', { list: 'field_types', entry: 'the blank one' }, { message: 'delete the blank field type' });
  const choices = b1.card && b1.card.needs ? b1.card.needs.choices.map(x => x.label) : [];
  ok('a blank entry cannot be named: asked which, its choice ENTRY 3', b1.card && b1.card.status === 'needs' && choices.includes('ENTRY 3'), b1.error || choices);
  const b2 = await propose('turf.admin', 'propose_list_entry_delete', { list: 'field_types', entry: 'ENTRY 3' }, { message: 'ENTRY 3', thread: b1.thread });
  ok('  the choice answered: a red card asking for ENTRY 3', isCard(b2) && b2.card.confirm.typed === 'ENTRY 3', b2.error || (b2.card && b2.card.confirm));
  if (isCard(b2)) {
    const bc = await confirm('turf.admin', b2.card, { confirmText: 'entry 3' });
    ok('  typed: the blank entry removed, the others kept', bc.body.card && bc.body.card.status === 'done' && same(await listOf('turf', 'field_types'), ['Natural', 'Synthetic', 'Hybrid']), bc.body);
  }
  const typedOf = LK ? LK._test.typedOf : () => null;
  ok('a blank supplier: SUPPLIER <position>', LK && typedOf('suppliers', { norm: { name: ' ' }, pos: 4 }) === 'SUPPLIER 4' && typedOf('cost_codes', { norm: { value: '', description: 'x' }, pos: 2 }) === 'ENTRY 2'
    && typedOf('cost_codes', { norm: { value: '02-100' }, pos: 1 }) === '02-100');

  section('A register machine; G6 test 6: a duplicate machine\'s delete has no Undo, and says why');
  const rg = await propose('turf.admin', 'propose_list_entry_delete', { list: 'equipment', entry: 'Roller 2' }, { message: 'delete Roller 2 from the equipment list' });
  ok('a register machine: refused with the Equipment Rename pointer', !isCard(rg) && /Equipment Rename page/.test(rg.error || ''), rg.error);
  const d1 = await propose('turf.admin', 'propose_list_entry_delete', { list: 'equipment', entry: 'Loader 9' }, { message: 'delete Loader 9 from the equipment list' });
  const dch = d1.card && d1.card.needs ? d1.card.needs.choices.map(x => x.label) : [];
  ok('two machines of one name: asked which, by number', d1.card && d1.card.status === 'needs' && same(dch, ['Loader 9 #1', 'Loader 9 #2']), d1.error || dch);
  const d2 = await propose('turf.admin', 'propose_list_entry_delete', { list: 'equipment', entry: 'Loader 9 #2' }, { message: 'Loader 9 #2', thread: d1.thread });
  ok('  the second chosen: a red card, typed "Loader 9", that says it has no Undo and why', isCard(d2) && d2.card.confirm.typed === 'Loader 9'
    && /has no Undo: the other one keeps the name/.test(flat(d2.card.notes)), d2.error || (d2.card && d2.card.notes));
  if (isCard(d2)) {
    const ditem = await cardItem(d2.card);
    ok('  addressed by its place among those of its name (nth 2 of 2)', same(ditem.request.call.body.ops[0].match, { key: 'loader 9', nth: 2, of: 2 }), ditem.request.call.body);
    const dc = await confirm('turf.admin', d2.card, { confirmText: 'Loader 9' });
    const eq = await listOf('turf', 'equipment');
    ok('  typed: the second removed, the first kept', dc.body.card && dc.body.card.status === 'done' && eq.filter(e => e.name === 'Loader 9').length === 1
      && eq.find(e => e.name === 'Loader 9').unit_cost === 70, [dc.body.card && dc.body.card.status, eq]);
    ok('  no Undo offered, and the card says why', !undoOffered(dc) && /another entry of the same name keeps its place/.test(flat(dc.body.card.result)), dc.body.card && dc.body.card.result);
    const dt = await tombOf('fct_lists/equipment', ditem.request.tombId);
    ok('  the tombstone the endpoint wrote is the one the card names (tombId, the duplicate\'s own id)', ditem.request.tombId !== 'loader 9'
      && Boolean(dt) && dt.reason === 'deleted' && dt.snapshot.unit_cost === 72, [ditem.request.tombId, dt]);
  }
}

// ── Suppliers ───────────────────────────────────────────────────────────────

async function supplierLife() {
  section('supplier.add: a name and the details given (the state upper-cased, as the page stores it)');
  await seedAll();
  const p = await propose('turf.level3', 'propose_supplier', { name: 'Delta Gravel', state: 'pa', phone: '555-0142' },
    { message: 'add Delta Gravel to the supplier list, state pa, phone 555-0142' });
  ok('a card with the supplier, its state and phone', isCard(p) && blockRow(p.card, 'supplier').after === 'Delta Gravel' && blockRow(p.card, 'state').after === 'PA'
    && blockRow(p.card, 'phone').after === '555-0142' && !blockRow(p.card, 'website'), p.error || (p.card && rowsOf(p.card)));
  if (!isCard(p)) return;
  ok('  Afterwards: the supplier pickers list it', /Procurement and purchase-order supplier pickers/.test(sectionText(p.card, 'afterwards')), p.card.sections);
  const c = await confirm('turf.level3', p.card);
  ok('T3: stored as the card said, at the end', c.body.card && c.body.card.status === 'done' && same((await listOf('turf', 'suppliers')).slice(-1)[0], { name: 'Delta Gravel', state: 'PA', phone: '555-0142' }),
    c.body.card && c.body.card.status);
  const u = await undo('turf.level3', p.card);
  ok('T6: its Undo is the supplier\'s delete card, typed', u.body.card && u.body.card.kind === 'supplier.delete' && u.body.card.confirm.typed === 'Delta Gravel', u.body);
  if (u.body.card) await cancel('turf.level3', Object.assign(u.body.card, { thread: p.card.thread }));

  section('supplier.edit: a phone, before and after; Undo sets it back');
  const e = await propose('paving.level3', 'propose_supplier_change', { supplier: 'Acme Sand', set: { phone: '555-0199' } }, { message: 'change Acme Sand\'s phone to 555-0199' });
  ok('a card, the phone before and after', isCard(e) && blockRow(e.card, 'phone').before === '555-0100' && blockRow(e.card, 'phone').after === '555-0199', e.error || (e.card && rowsOf(e.card)));
  const ec = isCard(e) ? await confirm('paving.level3', e.card) : null;
  ok('  stored, nothing else changed', ec && ec.body.card.status === 'done' && same((await listOf('paving', 'suppliers'))[0], { name: 'Acme Sand', state: 'PA', phone: '555-0199' }), ec && ec.body);
  const eu = isCard(e) ? await undo('paving.level3', e.card) : null;
  if (eu && eu.body.card) {
    const euc = await confirm('paving.level3', Object.assign(eu.body.card, { thread: e.card.thread }));
    ok('  Undo confirmed: the phone back', euc.body.card && euc.body.card.status === 'done' && (await listOf('paving', 'suppliers'))[0].phone === '555-0100', euc.body);
  } else ok('  Undo offered', false, eu && eu.body);
  const nm = await propose('paving.level3', 'propose_supplier_change', { supplier: 'Acme Sand', set: { phone: '555-0100' } }, { message: 'set Acme Sand\'s phone to 555-0100' });
  ok('a change to what it already holds: no card', !isCard(nm) && /Nothing would change/.test(nm.error || ''), nm.error);

  section('supplier.delete: typed; Turf says its saved contacts stay, and they do (D15)');
  await contact('Birch Stone', 'Rae Holt', 'rae@birch.example');
  await contact('birch stone', 'Lou Park', 'lou@birch.example');
  const d = await propose('turf.admin', 'propose_supplier_delete', { supplier: 'Birch Stone' }, { message: 'delete the supplier Birch Stone' });
  ok('a red card asking for "Birch Stone"', isCard(d) && d.card.danger === true && d.card.confirm.typed === 'Birch Stone', d.error || (d.card && d.card.confirm));
  if (!isCard(d)) return;
  ok('  "2 saved contacts stay under this name; they come off the list of suppliers but not off the contacts"',
    /2 saved contacts stay under this name; they come off the list of suppliers but not off the contacts/.test(sectionText(d.card, 'stays')), d.card.sections);
  ok('  its details shown; a field the card does not show (notes) is not', blockRow(d.card, 'address').after === '1 Quarry Rd' && !/net 30/.test(shown(d.card)), rowsOf(d.card));
  const dc = await confirm('turf.admin', d.card, { confirmText: 'birch stone' });
  ok('T4: a delete whose card shows fewer fields than the entry holds lands (expect is the whole entry as read)', dc.body.card && dc.body.card.status === 'done'
    && !(await listOf('turf', 'suppliers')).some(x => x.name === 'Birch Stone'), dc.body);
  ok('  the contacts are still there, under the name', (await liveContacts('Birch Stone')).length === 2);
  const du = await undo('turf.admin', d.card);
  if (du.body.card) {
    const duc = await confirm('turf.admin', Object.assign(du.body.card, { thread: d.card.thread }));
    ok('T6: Undo (a restore) puts it back where it was, with the field the card did not show', duc.body.card && duc.body.card.status === 'done'
      && same((await listOf('turf', 'suppliers'))[1], { name: 'Birch Stone', address: '1 Quarry Rd', website: 'birch.example', notes: 'net 30' }), duc.body);
  } else ok('T6: Undo offered', false, du.body);
  const pd = await propose('paving.admin', 'propose_supplier_delete', { supplier: 'Cobalt Pipe' }, { message: 'delete the supplier Cobalt Pipe' });
  ok('Paving: no contacts line (contacts are Turf\'s)', isCard(pd) && !(pd.card.sections || []).some(x => x.key === 'stays'), pd.error || (pd.card && pd.card.sections));
  if (isCard(pd)) await cancel('paving.admin', pd.card);
}

async function supplierRename() {
  section('supplier.rename (Turf): its contacts, Procurement rows and purchase orders move with it; counted at preview and after');
  await seedAll();
  await contact('Acme Sand', 'Al Moss', 'al@acme.example');
  await contact('acme sand', 'Amy Rook', 'amy@acme.example');
  await procRow('ACME  SAND');
  const prOther = `g6p${procN}`;
  await procRow('Cobalt Pipe');
  await seedKey('fct_purchase_orders:turf', [PO('g6r1', 'Acme Sand'), PO('g6r2', 'Cobalt Pipe'), PO('g6r3', 'acme sand')]);
  const msg = 'rename the supplier Acme Sand to Acme Sand and Gravel';
  const p = await propose('turf.admin', 'propose_supplier_rename', { supplier: 'Acme Sand', new_name: 'Acme Sand and Gravel' }, { message: msg });
  ok('a green card: From, To, Merge No', isCard(p) && !p.card.danger && blockRow(p.card, 'from').after === 'Acme Sand' && blockRow(p.card, 'to').after === 'Acme Sand and Gravel'
    && blockRow(p.card, 'merge').after === 'No', p.error || (p.card && rowsOf(p.card)));
  if (!isCard(p)) return;
  const mv = sectionText(p.card, 'moves');
  ok('  counted at preview: 2 contacts, 1 Procurement row, 2 purchase orders', /2 saved contacts now under/.test(mv) && /1 Procurement row naming/.test(mv) && /2 purchase orders naming/.test(mv), mv);
  const c = await confirm('turf.admin', p.card);
  const res = (c.body.card && c.body.card.result) || {};
  const pos = await blob('fct_purchase_orders:turf');
  ok('T3: renamed on the list, and every record with it', c.body.card && c.body.card.status === 'done' && (await listOf('turf', 'suppliers'))[0].name === 'Acme Sand and Gravel'
    && (await liveContacts('Acme Sand and Gravel')).length === 2 && await vendorOf(prOther) === 'Acme Sand and Gravel'
    && pos[0].supplier === 'Acme Sand and Gravel' && pos[1].supplier === 'Cobalt Pipe' && pos[2].supplier === 'Acme Sand and Gravel', [c.body.card && c.body.card.status, pos]);
  const lines = flat(res.lines);
  ok('  the result\'s counts are the composite\'s own: 2 contacts, 1 row, 2 orders', /2 saved contacts moved/.test(lines) && /1 Procurement row renamed/.test(lines)
    && /2 purchase orders renamed/.test(lines) && !/Left/.test(lines), res.lines);
  ok('  R: lists, plus supplier-contact, procurement and po (the two orders) so open pages read again', same(res.touched, { kind: 'lists', divisions: ['turf'], ids: ['suppliers'],
    also: [{ kind: 'supplier-contact', divisions: ['turf'], ids: [] }, { kind: 'procurement', divisions: ['turf'], ids: [] }, { kind: 'po', divisions: ['turf'], ids: ['g6r1', 'g6r3'] }] }), res.touched);
  ok('  a moved tombstone to the new name', ((await tombOf('fct_lists/suppliers', 'acme sand')) || {}).moved_to === 'acme sand and gravel');
  const u = await undo('turf.admin', p.card);
  const uc = u.body && u.body.card;
  ok('T6: Undo is a rename back, with its records', uc && uc.kind === 'supplier.rename' && blockRow(uc, 'from').after === 'Acme Sand and Gravel' && blockRow(uc, 'to').after === 'Acme Sand', uc || u.body);
  if (uc) {
    const cu = await confirm('turf.admin', Object.assign(uc, { thread: p.card.thread }));
    const pos2 = await blob('fct_purchase_orders:turf');
    ok('  confirmed: the name and every record back', cu.body.card && cu.body.card.status === 'done' && (await listOf('turf', 'suppliers'))[0].name === 'Acme Sand'
      && (await liveContacts('Acme Sand')).length === 2 && await vendorOf(prOther) === 'Acme Sand' && pos2[0].supplier === 'Acme Sand' && pos2[2].supplier === 'Acme Sand', [cu.body.card && cu.body.card.status, pos2]);
  }
  // Undo withdrawn once another supplier is merged into the new name.
  const p2 = await propose('turf.admin', 'propose_supplier_rename', { supplier: 'Cobalt Pipe', new_name: 'Cobalt Supply' }, { message: 'rename the supplier Cobalt Pipe to Cobalt Supply' });
  const c2 = isCard(p2) ? await confirm('turf.admin', p2.card) : null;
  await pagePost('turf.admin', KEY.turf, [{ op: 'add', list: 'suppliers', entry: { name: 'Cobalt Co' } }]);
  await pagePost('turf.admin', KEY.turf, [{ op: 'rename', list: 'suppliers', match: 'cobalt co', to: 'Cobalt Supply', merge: true }]);
  const u2 = c2 ? await undo('turf.admin', p2.card) : null;
  ok('T6: another supplier merged into the new name since: Undo withdrawn', c2 && c2.body.card.status === 'done' && u2 && !(u2.statusCode === 200 && u2.body.card && u2.body.card.id !== p2.card.id),
    [c2 && c2.body.card && c2.body.card.status, u2 && u2.statusCode, u2 && u2.body && u2.body.error]);

  section('G6 test 2: a merge is red, typed, and has no Undo');
  await seedAll();
  await contact('Cobalt Pipe', 'Cy Vance', 'cy@cobalt.example');
  const m = await propose('turf.admin', 'propose_supplier_rename', { supplier: 'Cobalt Pipe', new_name: 'Birch Stone' }, { message: 'merge the supplier Cobalt Pipe into Birch Stone' });
  ok('a red card: Merge Yes, typed "Cobalt Pipe", and it says a merge cannot be undone', isCard(m) && m.card.danger === true && m.card.confirm.label === 'Merge'
    && m.card.confirm.typed === 'Cobalt Pipe' && blockRow(m.card, 'merge').after === 'Yes' && /A merge cannot be undone/.test(flat(m.card.notes)), m.error || (m.card && { danger: m.card.danger, confirm: m.card.confirm, notes: m.card.notes }));
  if (isCard(m)) {
    const mi = await cardItem(m.card);
    const mops = mi.request.call.body.ops;
    ok('  H: the rename carries merge:true, all or nothing', mops[mops.length - 1].op === 'rename' && mops[mops.length - 1].merge === true
      && mi.request.call.body.atomic === true, mi.request.call.body);
    ok('  …after a guard on "Birch Stone" as read (T-M1): a set of its own fields to what they are, expecting them', mops.length === 2 && mops[0].op === 'set'
      && mops[0].match === 'birch stone' && same(mops[0].fields, { state: '', address: '1 Quarry Rd', phone: '', website: 'birch.example' })
      && same(mops[0].expect, mops[0].fields), mops);
    const mc0 = await confirm('turf.admin', m.card);
    ok('  not typed: refused', !(mc0.body.card && mc0.body.card.status === 'done') && (await listOf('turf', 'suppliers')).some(x => x.name === 'Cobalt Pipe'), mc0.body && mc0.body.error);
    const mc = await confirm('turf.admin', m.card, { confirmText: 'Cobalt Pipe' });
    ok('  typed: merged; the contact under the other name', mc.body.card && mc.body.card.status === 'done' && !(await listOf('turf', 'suppliers')).some(x => x.name === 'Cobalt Pipe')
      && (await liveContacts('Birch Stone')).some(x => x.email === 'cy@cobalt.example'), mc.body);
    ok('  no Undo, and the card says why', !undoOffered(mc) && /No Undo for a merge/.test(flat(mc.body.card && mc.body.card.result)), mc.body.card && mc.body.card.result);
  }

  section('G6 test 3: a Paving rename moves its purchase orders only (no contacts or rows there)');
  await contact('Acme Sand', 'Tess Nord', 'tess@acme.example');
  const turfAcme = (await liveContacts('Acme Sand')).length;
  await seedKey('fct_purchase_orders:paving', [PO('g6v1', 'Acme Sand'), PO('g6v2', 'Acme Sand')]);
  const pv = await propose('paving.level3', 'propose_supplier_rename', { supplier: 'Acme Sand', new_name: 'Acme Aggregates' }, { message: 'rename the supplier Acme Sand to Acme Aggregates' });
  ok('the card counts purchase orders only', isCard(pv) && /2 purchase orders naming/.test(sectionText(pv.card, 'moves')) && !/contact|Procurement/.test(sectionText(pv.card, 'moves')),
    pv.error || (pv.card && pv.card.sections));
  const pvc = isCard(pv) ? await confirm('paving.level3', pv.card) : null;
  ok('  confirmed: Paving\'s orders renamed; Turf\'s contacts as they were', pvc && pvc.body.card.status === 'done'
    && (await blob('fct_purchase_orders:paving')).every(o => o.supplier === 'Acme Aggregates') && (await liveContacts('Acme Sand')).length === turfAcme
    && /2 purchase orders renamed/.test(flat(pvc.body.card.result.lines)) && !/contact/.test(flat(pvc.body.card.result.lines)), pvc && pvc.body.card && pvc.body.card.result);
  ok('  R: lists and po only', pvc && same(pvc.body.card.result.touched.also, [{ kind: 'po', divisions: ['paving'], ids: ['g6v1', 'g6v2'] }]), pvc && pvc.body.card.result.touched);

  section('G6 test 5: a change of case only: no Merge, "the same supplier, renamed", every contact live after');
  await pagePost('turf.admin', KEY.turf, [{ op: 'add', list: 'suppliers', entry: { name: 'elm aggregate' } }]);
  await contact('elm aggregate', 'Ed Fay', 'ed@elm.example');
  await contact('Elm Aggregate', 'Eve Gill', 'eve@elm.example');
  const cs = await propose('turf.admin', 'propose_supplier_rename', { supplier: 'elm aggregate', new_name: 'Elm Aggregate' }, { message: 'rename the supplier elm aggregate to Elm Aggregate' });
  ok('no Merge row, and says "the same supplier, renamed"', isCard(cs) && !blockRow(cs.card, 'merge') && /The same supplier, renamed/.test(flat(cs.card.notes)) && !cs.card.danger,
    cs.error || (cs.card && rowsOf(cs.card)));
  const csc = isCard(cs) ? await confirm('turf.admin', cs.card) : null;
  const elm = await liveContacts('Elm Aggregate');
  ok('  confirmed: renamed, every contact live and named as the list', csc && csc.body.card.status === 'done' && (await listOf('turf', 'suppliers')).some(x => x.name === 'Elm Aggregate')
    && elm.length === 2 && elm.every(x => x.supplier_name === 'Elm Aggregate'), [csc && csc.body.card && csc.body.card.status, elm]);

  section('G6 test 1: a rename whose composite fails part way; "Finish the rename" runs it again');
  await seedAll();
  await contact('Cobalt Pipe', 'Cy Vance', 'cy2@cobalt.example');
  await seedKey('fct_purchase_orders:turf', [PO('g6f1', 'Cobalt Pipe')]);
  const f = await propose('turf.admin', 'propose_supplier_rename', { supplier: 'Cobalt Pipe', new_name: 'Cobalt Pipe Co' }, { message: 'rename the supplier Cobalt Pipe to Cobalt Pipe Co' });
  if (!isCard(f)) { ok('(setup) a rename card', false, f.error); return; }
  // The orders' list cannot be written (busy) while the rename lands.
  stand = (text, values) => (/UPDATE app_data/.test(text) && /updated_at = \$\d+::timestamptz/.test(text) && !/WITH w AS/.test(text)
    && values.includes(S('fct_purchase_orders:turf')) ? { rows: [] } : null);
  let fc;
  try { fc = await confirm('turf.admin', f.card); } finally { stand = null; }
  const fl = ((fc.body.card && fc.body.card.result && fc.body.card.result.lines) || []).join('\n');
  ok('the done card says what is left, and how to finish it', fc.body.card && fc.body.card.status === 'done' && /Left: the purchase orders naming "Cobalt Pipe" still say "Cobalt Pipe"/.test(fl)
    && /Finish the rename: ask Mathis to "finish the supplier rename from Cobalt Pipe to Cobalt Pipe Co"/.test(fl), [fc.body.card && fc.body.card.status, fl]);
  ok('  the list and the contact renamed, the order not', (await listOf('turf', 'suppliers'))[2].name === 'Cobalt Pipe Co' && (await liveContacts('Cobalt Pipe Co')).length === 1
    && (await blob('fct_purchase_orders:turf'))[0].supplier === 'Cobalt Pipe');
  const fin = await propose('turf.admin', 'propose_supplier_rename', { supplier: 'Cobalt Pipe', new_name: 'Cobalt Pipe Co', finish: true },
    { message: 'finish the supplier rename from Cobalt Pipe to Cobalt Pipe Co' });
  ok('"finish the supplier rename": a Finish card naming the one order still left', isCard(fin) && /^Finish a supplier rename/.test(fin.card.title)
    && /1 purchase order still naming "Cobalt Pipe"/.test(sectionText(fin.card, 'moves')), fin.error || (fin.card && { title: fin.card.title, s: fin.card.sections }));
  if (isCard(fin)) {
    const fi = await cardItem(fin.card);
    ok('  it sends the same rename again (Cobalt Pipe to Cobalt Pipe Co), not all-or-nothing', same(fi.request.call.body, { ops: [{ op: 'rename', list: 'suppliers', match: 'Cobalt Pipe', to: 'Cobalt Pipe Co' }] }),
      fi.request.call.body);
    const fic = await confirm('turf.admin', fin.card);
    ok('  confirmed: the order renamed too', fic.body.card && fic.body.card.status === 'done' && (await blob('fct_purchase_orders:turf'))[0].supplier === 'Cobalt Pipe Co'
      && /1 purchase order renamed/.test(flat(fic.body.card.result.lines)), fic.body.card && fic.body.card.result);
  }
  const none = await propose('turf.admin', 'propose_supplier_rename', { supplier: 'Acme Sand', new_name: 'Zed Supply', finish: true }, { message: 'finish the supplier rename from Acme Sand to Zed Supply' });
  ok('a finish asked of a rename never made: no card', !isCard(none) && /no rename of Acme Sand to Zed Supply left to finish/.test(none.error || ''), none.error);
}

// ── T4: stale ───────────────────────────────────────────────────────────────

async function stale() {
  section('T4: a change to a shown field before the confirm is stale; to another entry, the write lands');
  await seedAll();
  const mk = () => propose('turf.admin', 'propose_list_entry_change', { list: 'employees', entry: 'Sam Reed', set: { prevailing_rate: 52.1 } },
    { message: 'set Sam Reed\'s prevailing rate to 52.10' });
  let p = await mk();
  await pagePost('turf.admin', KEY.turf, [{ op: 'set', list: 'employees', match: 'sam reed', fields: { prevailing_rate: 50 }, expect: { prevailing_rate: 48 } }]);
  let c = await confirm('turf.admin', p.card);
  ok('the rate changed on the page since: stale at the preflight, a fresh card, nothing written over it', c.body.card && c.body.card.status === 'stale'
    && (await listOf('turf', 'employees'))[0].prevailing_rate === 50 && Boolean(c.body.fresh || (c.body.card && c.body.card.follows) || c.body.next), [c.statusCode, c.body.card && c.body.card.status, Object.keys(c.body)]);
  await seedAll();
  p = await mk();
  await pagePost('turf.admin', KEY.turf, [{ op: 'set', list: 'employees', match: 'ava lund', fields: { prevailing_rate: 50 }, expect: { prevailing_rate: 48 } }]);
  c = await confirm('turf.admin', p.card);
  ok('another entry of the same list changed since: the write lands', c.body.card && c.body.card.status === 'done' && (await listOf('turf', 'employees'))[0].prevailing_rate === 52.1
    && (await listOf('turf', 'employees'))[1].prevailing_rate === 50, c.body.card && c.body.card.status);

  section('T4: a colleague\'s write between the preflight and the write (the endpoint\'s expect answers Conflict)');
  const between = async (cardP, user, ops) => {
    LE.hooks._beforeWrite = async () => { LE.hooks._beforeWrite = null; await pagePost('turf.admin', KEY.turf, ops); };
    try { return await confirm(user, cardP.card, cardP.typed ? { confirmText: cardP.typed } : undefined); } finally { LE.hooks._beforeWrite = null; }
  };
  await seedAll();
  p = await mk();
  c = await between(p, 'turf.admin', [{ op: 'set', list: 'employees', match: 'sam reed', fields: { prevailing_rate: 50 }, expect: { prevailing_rate: 48 } }]);
  ok('the same field: Conflict, the card stale with a fresh one, the colleague\'s value stands (each set sends expect)', c.body.card && c.body.card.status === 'stale'
    && (await listOf('turf', 'employees'))[0].prevailing_rate === 50, [c.statusCode, c.body.card && c.body.card.status, (await listOf('turf', 'employees'))[0]]);
  await seedAll();
  p = await mk();
  c = await between(p, 'turf.admin', [{ op: 'rename', list: 'employees', match: 'sam reed', to: 'Samuel Reed' }]);
  ok('a rename of the entry between: Conflict (the followed tombstone), stale, not a done card', c.body.card && c.body.card.status === 'stale'
    && same((await listOf('turf', 'employees'))[0], { name: 'Samuel Reed', job_class: 'Laborer', prevailing_rate: 48, non_prevailing_rate: 30 }), [c.body.card && c.body.card.status, (await listOf('turf', 'employees'))[0]]);
  await seedAll();
  p = await propose('turf.admin', 'propose_supplier_delete', { supplier: 'Birch Stone' }, { message: 'delete the supplier Birch Stone' });
  p.typed = 'Birch Stone';
  c = await between(p, 'turf.admin', [{ op: 'set', list: 'suppliers', match: 'birch stone', fields: { phone: '555-0177' }, expect: { phone: '' } }]);
  ok('a delete, the entry changed between: Conflict, stale, the entry kept with the change (a remove sends expect)', c.body.card && c.body.card.status === 'stale'
    && (await listOf('turf', 'suppliers')).some(x => x.name === 'Birch Stone' && x.phone === '555-0177'), [c.body.card && c.body.card.status, await listOf('turf', 'suppliers')]);
  await seedAll();
  p = await propose('turf.admin', 'propose_list_entry_delete', { list: 'job_classes', entry: 'Operator' }, { message: 'delete Operator from the job classes' });
  await pagePost('turf.admin', KEY.turf, [{ op: 'remove', list: 'job_classes', match: 'operator' }]);
  c = await confirm('turf.admin', p.card, { confirmText: 'Operator' });
  ok('a delete of an entry already deleted: done as already gone, nothing more deleted', c.body.card && ['done'].includes(c.body.card.status)
    && /already deleted/.test(flat(c.body.card.result)), [c.statusCode, c.body.card && c.body.card.status, c.body.card && c.body.card.result]);
  await seedAll();
  p = await mk();
  await pagePost('turf.admin', KEY.turf, [{ op: 'remove', list: 'employees', match: 'sam reed' }]);
  c = await confirm('turf.admin', p.card);
  ok('a change to an entry deleted since: not done, said gone', c.body.card && c.body.card.status !== 'stale' && /someone deleted it/.test(flat(c.body.card.result))
    && !(await listOf('turf', 'employees')).some(x => x.name === 'Sam Reed'), [c.body.card && c.body.card.status, c.body.card && c.body.card.result]);
  await seedAll();
  p = await propose('turf.admin', 'propose_list_entry', { list: 'job_classes', name: 'Foreman' }, { message: 'add Foreman to the job classes' });
  await pagePost('turf.admin', KEY.turf, [{ op: 'add', list: 'job_classes', entry: 'foreman' }]);
  c = await confirm('turf.admin', p.card);
  ok('an add of an entry the page added since: stale, said, nothing added twice', c.body.card && c.body.card.status === 'stale'
    && (await listOf('turf', 'job_classes')).filter(x => /foreman/i.test(x)).length === 1, [c.body.card && c.body.card.status, await listOf('turf', 'job_classes')]);
}

// ── T5: idempotency, an interrupted attempt, receipts and the sweep ─────────

/** The endpoint's answer lost once it has written (a connection dropped after the write): run `fn` with that so. */
async function answerLost(fn) {
  const was = invokeM.HANDLERS['data/[key]'];
  let once = true;
  invokeM.HANDLERS['data/[key]'] = () => async (req, res) => {
    await was()(req, res);
    if (once && req.method === 'POST') { once = false; throw new Error('connection lost after the write'); }
  };
  try { return await fn(); } finally { invokeM.HANDLERS['data/[key]'] = was; }
}

async function idempotent() {
  section('T5: the same turn writes once; an interrupted attempt is found by its receipt; a re-run writes nothing');
  await seedAll();
  const tid = turnId();
  const a = await propose('turf.admin', 'propose_list_entry', { list: 'job_classes', name: 'Foreman' }, { message: 'add Foreman to the job classes', turnId: tid });
  const b = await propose('turf.admin', 'propose_list_entry', { list: 'job_classes', name: 'Foreman' }, { message: 'add Foreman to the job classes', turnId: tid, thread: a.thread });
  ok('the same turnId: the same card', isCard(a) && b.card && b.card.id === a.card.id, [a.card && a.card.id, b.card && b.card.id]);
  if (!isCard(a)) return;
  const w0 = listWrites();
  const c1 = await answerLost(() => confirm('turf.admin', a.card));
  ok('(setup) the write landed and the attempt died after it: interrupted', c1.body.card && c1.body.card.status === 'interrupted'
    && (await listOf('turf', 'job_classes')).includes('Foreman') && listWrites() - w0 === 1, [c1.statusCode, c1.body.card && c1.body.card.status, listWrites() - w0]);
  const rid = `mathis.${a.card.id}`;
  // The sweep run 3 days after the receipt was written, the card still
  // interrupted: kept. Its finished_at (the interrupted attempt's end) is put
  // 3 days back too, so only its being interrupted keeps it (T-T1).
  await q(`UPDATE record_tombstones SET deleted_at = NOW() - INTERVAL '3 days' WHERE company_code = $1 AND kind = 'list_req' AND record_id = $2`, [CO, rid]);
  await q(`UPDATE mathis_actions SET finished_at = NOW() - INTERVAL '3 days' WHERE id = $1`, [a.card.id]);
  await LE.sweepListRows(pool_sql);
  await q(`UPDATE mathis_actions SET finished_at = NULL WHERE id = $1 AND status = 'interrupted'`, [a.card.id]);
  ok('the receipt of an interrupted card outlives the 2-day sweep', Boolean(await receiptOf(rid)));
  const c2 = await confirm('turf.admin', a.card);
  ok('Confirm again: done from the receipt (landed()), nothing written again', c2.body.card && c2.body.card.status === 'done' && listWrites() - w0 === 1
    && (await listOf('turf', 'job_classes')).filter(x => x === 'Foreman').length === 1, [c2.statusCode, c2.body.card && c2.body.card.status, listWrites() - w0]);
  await age(a.card, 72);
  await LE.sweepListRows(pool_sql);
  ok('once the card is done, the next sweep after 2 days removes the receipt', !(await receiptOf(rid)));
  // The rule's other halves: a rid naming no card is a page's; a page's receipt is kept 2 days.
  for (const [rid, ago] of [['mathis.fedcba9876543210fedcba9876543210', '3 days'], ['page.g6.old', '3 days'], ['page.g6.new', '1 day']]) {
    await q(`INSERT INTO record_tombstones (company_code, kind, scope, record_id, deleted_by, snapshot, division, via, deleted_at)
             VALUES ($1, 'list_req', 'fct_lists', $2, 'turf.admin', '{"results":[],"ops":"x"}'::jsonb, 'turf', 'page', NOW() - $3::interval)`, [CO, rid, ago]);
  }
  await LE.sweepListRows(pool_sql);
  ok('a Mathis rid naming no card is swept after 2 days, as a page\'s; a page\'s receipt of a day is kept', !(await receiptOf('mathis.fedcba9876543210fedcba9876543210'))
    && !(await receiptOf('page.g6.old')) && Boolean(await receiptOf('page.g6.new')));
  // The same request sent again under its rid (through the action layer, as
  // a card sends it: a page may not use a card's rid): answered from the receipt.
  await seedAll();
  const viaInvoke = () => quiet(() => invokeM.invoke('data/[key]', { method: 'POST', query: { key: KEY.turf }, authorization: 'Bearer ' + TOKENS['turf.admin'],
    body: { rid: 'mathis.0123456789abcdef0123456789abcdef', atomic: true, ops: [{ op: 'add', list: 'job_classes', entry: 'Gaffer' }] } }));
  const r1 = await viaInvoke();
  const w1 = listWrites();
  const r2 = await viaInvoke();
  ok('a re-run under the same rid is answered from its receipt and writes nothing', R0(r1).status === 'ok' && r2.body.replayed === true && listWrites() === w1, [r2.status, r2.body]);

  section('T5: a rename interrupted after it landed: Confirm again sends it again under its rid, and its records\' half finishes');
  await seedAll();
  await seedKey('fct_purchase_orders:turf', [PO('g6i1', 'Cobalt Pipe')]);
  const rn = await propose('turf.admin', 'propose_supplier_rename', { supplier: 'Cobalt Pipe', new_name: 'Cobalt Fittings' }, { message: 'rename the supplier Cobalt Pipe to Cobalt Fittings' });
  stand = (text, values) => (/UPDATE app_data/.test(text) && /updated_at = \$\d+::timestamptz/.test(text) && !/WITH w AS/.test(text)
    && values.includes(S('fct_purchase_orders:turf')) ? { rows: [] } : null);
  let rc;
  try { rc = await answerLost(() => confirm('turf.admin', rn.card)); } finally { stand = null; }
  ok('(setup) interrupted, the list renamed, the order not', rc.body.card && rc.body.card.status === 'interrupted' && (await listOf('turf', 'suppliers'))[2].name === 'Cobalt Fittings'
    && (await blob('fct_purchase_orders:turf'))[0].supplier === 'Cobalt Pipe', rc.body.card && rc.body.card.status);
  const wr = listWrites();
  const rc2 = await confirm('turf.admin', rn.card);
  ok('Confirm again: replayed from the receipt (no list write), the order renamed, done', rc2.body.card && rc2.body.card.status === 'done' && listWrites() === wr
    && (await blob('fct_purchase_orders:turf'))[0].supplier === 'Cobalt Fittings', [rc2.body.card && rc2.body.card.status, listWrites() - wr, rc2.body.card && rc2.body.card.result]);

  section('T5: a Refused answer is shown as refused, never as stale');
  await seedAll();
  const rf = await propose('turf.admin', 'propose_list_entry', { list: 'job_classes', name: 'Gaffer' }, { message: 'add Gaffer to the job classes' });
  // Another login's request already holds this card's rid (a receipt not theirs).
  await q(`INSERT INTO record_tombstones (company_code, kind, scope, record_id, deleted_by, snapshot, division, via)
           VALUES ($1, 'list_req', 'fct_lists', $2, 'paving.admin', '{"results":[],"ops":"x"}'::jsonb, 'turf', 'page')`, [CO, `mathis.${rf.card.id}`]).catch(err => console.log('    (insert)', err.message));
  const rfc = await confirm('turf.admin', rf.card);
  ok('refused with the endpoint\'s words, nothing added', rfc.body.card && rfc.body.card.status === 'refused' && /could not be saved/.test(flat(rfc.body.card.result))
    && !(await listOf('turf', 'job_classes')).includes('Gaffer'), [rfc.statusCode, rfc.body.card && rfc.body.card.status, rfc.body.card && rfc.body.card.result]);

  section('T1: a grant taken away before the confirm; T6: Undo at its own tier');
  await seedAll();
  const dm = await propose('turf.level3', 'propose_supplier_change', { supplier: 'Acme Sand', set: { phone: '555-0101' } }, { message: 'change Acme Sand\'s phone to 555-0101' });
  await setRoles('turf.level3', { turf: 'level2' });
  let dc;
  try { dc = await confirm('turf.level3', dm.card); } finally { await setRoles('turf.level3', PEOPLE['turf.level3'].roles); }
  ok('moved to level 2 before the confirm: refused, nothing written', dc.statusCode === 403 && dc.body.card && dc.body.card.status === 'refused'
    && (await listOf('turf', 'suppliers'))[0].phone === '555-0100', [dc.statusCode, dc.body.card && dc.body.card.status]);
  const up = await propose('turf.level3', 'propose_supplier_change', { supplier: 'Acme Sand', set: { phone: '555-0102' } }, { message: 'change Acme Sand\'s phone to 555-0102' });
  const upc = await confirm('turf.level3', up.card);
  await setRoles('turf.level3', { turf: 'level2' });
  let uu;
  try { uu = await undo('turf.level3', up.card); } finally { await setRoles('turf.level3', PEOPLE['turf.level3'].roles); }
  ok('Undo by the same login now at level 2: refused at its own tier', upc.body.card.status === 'done' && !(uu.statusCode === 200 && uu.body.card && uu.body.card.id !== up.card.id)
    && (await listOf('turf', 'suppliers'))[0].phone === '555-0102', [uu.statusCode, uu.body && uu.body.error]);
  await age(up.card, 25);
  const late = await undo('turf.level3', up.card);
  ok('Undo after 25 hours: refused', !(late.statusCode === 200 && late.body.card && late.body.card.id !== up.card.id), [late.statusCode, late.body && late.body.error]);
}

// ── T2: what each tier's card shows ─────────────────────────────────────────

const MONEY = /\$|\d+\.\d\d|prevailing|unit cost|555-|Quarry Rd|birch\.example/i;
async function tiers() {
  section('T2: a card shows only its tier\'s fields; below level 3 there is no card, and no rate or supplier detail anywhere');
  await seedAll();
  const TIER_OF = { 'turf.level3': 'level3', 'turf.admin': 'admin', 'plat.a': 'platform' };
  const sees = (K, card, who) => {
    const allow = rowKinds.spec(K).cardFields[TIER_OF[who]];
    return Boolean(allow) && rowKeys(card).length > 0 && rowKeys(card).every(k => allow.rows.includes(k)) && (card.sections || []).every(x => allow.sections.includes(x.key));
  };
  const cards = [];
  for (const [tool, ask] of Object.entries(ASKS)) {
    const [input, message] = ask('turf');
    for (const who of ['turf.level3', 'turf.admin', 'plat.a']) {
      const r = await propose(who, tool, input, { message });
      if (isCard(r)) cards.push([tool, who, r.card]);
      ok(`${tool} ${who}: a card, every row and section in its tier's allow-list`, isCard(r) && sees(G6_TOOLS[tool], r.card, who), r.error || (r.card && rowKeys(r.card)));
    }
    for (const who of ['turf.sales', 'turf.level1', 'turf.level2', 'turf.no_access']) {
      const r = await propose(who, tool, input, { message });
      ok(`${tool} ${who}: no card, and the refusal names no rate or supplier detail`, !isCard(r) && !MONEY.test(r.error || '') && !MONEY.test(flat(r.card || {})), r.error);
    }
    await fresh();
  }
  ok('every G6 kind: no card fields for sales, level 1, level 2 or none', G6_KINDS.every(k => ['sales', 'level1', 'level2', 'none'].every(t => {
    const a = rowKinds.spec(k).cardFields[t] || { rows: [], sections: [] };
    return !a.rows.length && !a.sections.length;
  })));
  const refusedLog = await q(`SELECT l.detail FROM mathis_action_log l WHERE l.company_code = $1 AND l.username IN ('turf.sales', 'turf.level1', 'turf.level2', 'turf.no_access')`, [CO]);
  ok('the change log holds no rate or supplier detail of those refusals', refusedLog.every(r => !MONEY.test(flat(r.detail))), refusedLog.slice(0, 2));

  section('T2: a later reader at another tier');
  const [, , ref] = cards.find(([t, w]) => t === 'propose_list_entry_change' && w === 'turf.level3') || [];
  if (ref) await confirm('turf.level3', ref);
  const log = await act('GET', '/api/ai/mathis-actions?log=division&division=turf', null, 'turf.admin');
  const mine = ref && ((log.body && log.body.actions) || []).find(x => x.id === ref.id);
  ok('the division admin reads the level 3\'s card in the change log, at their own tier (the rate rows shown)', mine && blockRow(mine.card, 'prevailing_rate')
    && rowKeys(mine.card).every(k => LK && rowKinds.spec('list.entry.edit').cardFields.admin.rows.includes(k)), mine ? rowKeys(mine.card) : log.body);
  const l2 = await act('GET', '/api/ai/mathis-actions?log=division&division=turf', null, 'turf.level2');
  ok('a level 2 cannot read the change log', l2.statusCode === 403, l2.statusCode);
  if (ref) {
    await setRoles('turf.level3', { turf: 'level2' });
    let own;
    try { own = await act('GET', `/api/ai/mathis-actions?id=${ref.id}&thread=${ref.thread}`, null, 'turf.level3'); } finally { await setRoles('turf.level3', PEOPLE['turf.level3'].roles); }
    const oc = own.body && own.body.card;
    ok('its own maker, now level 2: sees nothing of the rates card (no rows, no rate)', oc && !rowsOf(oc).length && !MONEY.test(shown(oc)), oc);
    ok('…readerSees is false for a level 1 or 2 reader, true for the division admin', LK && !rowKinds.readerSees({ kind: 'list.entry.edit', division: 'turf' }, await authzOf('turf.level2'))
      && !rowKinds.readerSees({ kind: 'supplier.edit', division: 'turf' }, await authzOf('turf.level1'))
      && rowKinds.readerSees({ kind: 'list.entry.edit', division: 'turf' }, await authzOf('turf.admin')));
  }
  for (const [, who, c] of cards) await cancel(who, c);
}

// ── T7: which turns are offered these tools ─────────────────────────────────

const CONSOLE = ['query', 'library', 'open', 'action'];
const OLD = ['query', 'library', 'open'];
async function ask(user, body) {
  sent.length = 0; callIndex = 0;
  return quiet(() => call(askHandler, 'POST', '/api/ai/mathis', Object.assign({ division: 'all' }, body), user));
}
const offered = () => (sent[0] && sent[0].tools || []).map(t => t.name).filter(n => /^propose_/.test(n));
const G6_TOOL = /^propose_(list_entry|supplier)/;
async function chat() {
  section('T7: the chat turn offers these tools to their phrases, and stays shut on questions and the collisions');
  await seedAll();
  script = () => ({ text: 'Noted.', stop: 'end_turn' });
  const cases = [
    // [message, user, renders, wanted (all offered), unwanted (none may be); null: no G6 tool at all]
    ['add Clay to the field types', 'turf.admin', CONSOLE, ['propose_list_entry', 'propose_list_entry_change'], ['propose_list_entry_delete', 'propose_supplier']],
    ['add a job class Foreman', 'paving.level3', CONSOLE, ['propose_list_entry'], ['propose_list_entry_delete']],
    ['add cost code 04-300 Paving base', 'kiewit.admin', CONSOLE, ['propose_list_entry'], []],
    ['set Sam Reed\'s prevailing rate to 52.10', 'turf.admin', CONSOLE, ['propose_list_entry_change'], ['propose_list_entry_delete']],
    ['set Loader 7 unit cost on the equipment list to 90', 'mansio.level3', CONSOLE, ['propose_list_entry_change'], []],
    ['remove Operator from the job classes', 'turf.admin', CONSOLE, ['propose_list_entry_delete'], ['propose_supplier_delete']],
    ['delete Sam Reed from the employee list', 'turf.admin', CONSOLE, ['propose_list_entry_delete'], []],
    ['add Delta Gravel as a supplier', 'turf.admin', CONSOLE, ['propose_supplier', 'propose_supplier_rename'], ['propose_supplier_delete', 'propose_list_entry']],
    ['change Acme Sand\'s phone on the supplier list to 555-0199', 'turf.admin', CONSOLE, ['propose_supplier_change'], ['propose_supplier_delete']],
    ['delete the supplier Cobalt Pipe', 'turf.admin', CONSOLE, ['propose_supplier_delete'], ['propose_list_entry_delete']],
    ['merge the vendor Cobalt Pipe into Birch Stone', 'turf.admin', CONSOLE, ['propose_supplier_rename'], ['propose_supplier_delete']],
    ['rename the supplier Cobalt Pipe to Cobalt Supply', 'paving.admin', CONSOLE, ['propose_supplier_rename'], []],
    // Below level 3: none of these tools.
    ['add Clay to the field types', 'turf.level2', CONSOLE, [], null],
    ['add Delta Gravel as a supplier', 'turf.level2', CONSOLE, [], null],
    ['delete the supplier Cobalt Pipe', 'paving.sales', CONSOLE, [], null],
    // Questions: none of these tools.
    ['what field types do we have?', 'turf.admin', CONSOLE, [], null],
    ['which suppliers are in Pennsylvania?', 'turf.admin', CONSOLE, [], null],
    ['how do I add a cost code?', 'turf.admin', CONSOLE, [], null],
    // The collisions: none of these open a G6 family.
    ['add Sam Reed to the crew list', 'turf.admin', CONSOLE, [], null],
    ['change my rate on my timesheet for Tuesday', 'turf.admin', CONSOLE, [], null],
    ['rename the CAT 320 to CAT 320B', 'turf.admin', CONSOLE, [], null],
    ['change the cost code on bid line 4 to 02-100', 'turf.admin', CONSOLE, [], null],
    ['add Dana Price as a contact for the Acme Sand supplier', 'turf.admin', CONSOLE, [], ['propose_supplier', 'propose_supplier_change']],
    // A contact's own phrases that name the supplier list: the contact's, not a supplier's (T-T2).
    ['delete the Acme Sand contact from the supplier list', 'turf.admin', CONSOLE, [], ['propose_supplier_delete', 'propose_supplier_change', 'propose_supplier']],
    ['add Dana Price as a contact for Acme Sand on the supplier list', 'turf.admin', CONSOLE, [], ['propose_supplier', 'propose_supplier_change', 'propose_supplier_delete']],
    // A detail cleared: the change tool, never the delete (B-VA-3).
    ['clear the website of Birch Stone on the supplier list', 'turf.admin', CONSOLE, ['propose_supplier_change'], ['propose_supplier_delete']],
    ['remove the website of Birch Stone from the supplier list', 'turf.admin', CONSOLE, ['propose_supplier_change'], ['propose_supplier_delete']],
    ['remove the web site of Birch Stone from the supplier list', 'turf.admin', CONSOLE, ['propose_supplier_change'], ['propose_supplier_delete']],
    // …but a supplier whose name ends in such a word is still deleted by name.
    ['remove Riverside Site from the supplier list', 'turf.admin', CONSOLE, ['propose_supplier_delete'], []],
    ['blank the phone of Acme Sand on the supplier list', 'paving.admin', CONSOLE, ['propose_supplier_change'], ['propose_supplier_delete']],
    ['clear Sam Reed\'s prevailing rate on the employee list', 'turf.admin', CONSOLE, ['propose_list_entry_change'], ['propose_list_entry_delete']],
    ['remove the unit cost of Loader 7 from the equipment list', 'mansio.level3', CONSOLE, ['propose_list_entry_change'], ['propose_list_entry_delete']],
    ['clear the description of cost code 02-100', 'kiewit.admin', CONSOLE, ['propose_list_entry_change'], ['propose_list_entry_delete']],
    ['change the vendor on the Rebar row to Acme Sand', 'turf.admin', CONSOLE, [], null],
    ['change the supplier on PO-0042 to Acme Sand', 'turf.admin', CONSOLE, [], null],
    ['delete the Supplier Invoices folder', 'turf.admin', CONSOLE, [], ['propose_supplier_delete']],
    // An older widget: none.
    ['add Clay to the field types', 'turf.admin', OLD, [], null],
    ['delete the supplier Cobalt Pipe', 'turf.admin', OLD, [], null],
  ];
  for (const [message, user, renders, want, unwanted] of cases) {
    await ask(user, { message, renders, turnId: turnId() });
    const got = offered();
    const mine = got.filter(n => G6_TOOL.test(n));
    const label = `${user} "${message}"${renders === OLD ? ' (an older widget)' : ''}`;
    if (unwanted === null) ok(`${label}: none of these tools`, mine.length === 0, got);
    else ok(`${label}: ${want.length ? want.join(', ') : 'not ' + unwanted.join(', ')}`, want.every(n => got.includes(n)) && unwanted.every(n => !got.includes(n)), got);
  }
  // A panel that lists what its page reads again: one that lists no "lists" is offered none.
  await ask('turf.admin', { message: 'add Clay to the field types', renders: CONSOLE, listens: ['po', 'procurement'], turnId: turnId() });
  ok('a panel whose page does not read the lists again: none of these tools', !offered().some(n => G6_TOOL.test(n)), offered());
  await ask('turf.admin', { message: 'add Clay to the field types', renders: CONSOLE, listens: ['po', 'lists'], turnId: turnId() });
  ok('…one whose page does: offered', offered().includes('propose_list_entry'), offered());
  // Several records on one card only for a console that draws them.
  await ask('turf.admin', { message: 'set Sam Reed and Ava Lund\'s prevailing rate to 52.10', renders: CONSOLE.concat(['files', 'multi']), turnId: turnId() });
  const m18 = (sent[0] && sent[0].tools || []).find(t => t.name === 'propose_list_entry_change');
  ok('m18 (renders "multi"): the change tool takes entries', m18 && m18.input_schema.properties.entries && m18.input_schema.properties.entries.maxItems === 25, m18 && Object.keys(m18.input_schema.properties));
  await ask('turf.admin', { message: 'set Sam Reed and Ava Lund\'s prevailing rate to 52.10', renders: CONSOLE.concat(['files']), turnId: turnId() });
  const m17 = (sent[0] && sent[0].tools || []).find(t => t.name === 'propose_list_entry_change');
  ok('an older console (no "multi"): the one-entry form only', m17 && !m17.input_schema.properties.entries, m17 && Object.keys(m17.input_schema.properties));

  section('T7: a card through the model');
  script = (body, i) => i === 0 ? { tools: [{ name: 'propose_supplier', input: { name: 'Delta Gravel', state: 'PA' } }], stop: 'tool_use' } : { text: 'The card is ready.', stop: 'end_turn' };
  const before = flat(await blob(KEY.turf));
  const r1 = await ask('turf.admin', { message: 'add Delta Gravel as a supplier, state PA', renders: CONSOLE, turnId: turnId(), today: TODAY });
  ok('the card comes back with the answer, nothing written', r1.statusCode === 200 && r1.body.proposals && r1.body.proposals[0] && r1.body.proposals[0].kind === 'supplier.add'
    && r1.body.proposals[0].status === 'proposed' && flat(await blob(KEY.turf)) === before, r1.body);
  if (r1.body.proposals && r1.body.proposals[0]) await act('POST', '/api/ai/mathis-actions', { op: 'cancel', id: r1.body.proposals[0].id, thread: r1.body.threadId }, 'turf.admin');
  script = null;
}

// ── T9: the readers of the lists after Mathis's writes ──────────────────────

async function readers() {
  section('T9: every reader of the lists reads what Mathis wrote');
  await seedAll();
  const steps = [
    ['propose_list_entry', { list: 'employees', name: 'Iris Vale', job_class: 'Operator', prevailing_rate: 55, non_prevailing_rate: 40 }, 'add Iris Vale to the employee list as an Operator, prevailing rate 55, non-prevailing rate 40'],
    ['propose_list_entry', { list: 'equipment', name: 'Skid 3', unit_cost: 65 }, 'add Skid 3 to the equipment list at a unit cost of 65'],
    ['propose_list_entry_change', { list: 'employees', entry: 'Sam Reed', set: { prevailing_rate: 52.1 } }, 'set Sam Reed\'s prevailing rate to 52.10'],
    ['propose_supplier', { name: 'Delta Gravel', state: 'PA' }, 'add Delta Gravel as a supplier, state PA'],
    // An employee added with no rates (T-N2): the readers take it with none.
    ['propose_list_entry', { list: 'employees', name: 'Jon Ash', job_class: 'Laborer' }, 'add Jon Ash to the employee list as a Laborer'],
  ];
  for (const [tool, input, message] of steps) {
    const p = await propose('turf.admin', tool, input, { message });
    const c = isCard(p) ? await confirm('turf.admin', p.card) : null;
    ok(`(setup) ${message}: done`, c && c.body.card.status === 'done', p.error || (c && c.body));
  }
  const dl = await readDivisionLists(pool_sql, CO, 'turf');
  ok('division-lists.js: the lists as stored, the employee with its rates, the machine\'s rate', dl && dl.employees.some(e => e.name === 'Iris Vale' && e.prevailing_rate === 55)
    && listEquipmentRate(dl, 'Skid 3') === '65' && dl.suppliers.some(x => x.name === 'Delta Gravel'), dl && [listEquipmentRate(dl, 'Skid 3'), dl.suppliers]);
  const roster = await readEmployeeRoster(pool_sql, CO, []);
  const iris = (roster || []).find(e => e.name === 'Iris Vale');
  const sam = (roster || []).find(e => e.name === 'Sam Reed');
  const rates = await q(`SELECT name, job_class, pw_rate::float8 AS pw, non_pw_rate::float8 AS npw FROM employees WHERE company_code = $1 AND name IN ('Iris Vale', 'Sam Reed') ORDER BY name`, [CO]);
  ok('the roster (the employees table the normalized mirror keeps): the new employee, its job class and rates, and the new rate', iris && sam && iris.job_class === 'Operator'
    && same(rates, [{ name: 'Iris Vale', job_class: 'Operator', pw: 55, npw: 40 }, { name: 'Sam Reed', job_class: 'Laborer', pw: 52.1, npw: 30 }]), [iris, rates]);
  const eqr = await readEquipmentRoster(pool_sql, CO, []);
  ok('the equipment roster: the new machine and its cost', (eqr || []).some(e => e.name === 'Skid 3' && Number(e.unit_cost) === 65), eqr);
  // T-N2: the readers the first round left out.
  const jon = await q(`SELECT name, job_class, pw_rate, non_pw_rate FROM employees WHERE company_code = $1 AND name = 'Jon Ash'`, [CO]);
  const jonR = (roster || []).find(e => e.name === 'Jon Ash') || ((await readEmployeeRoster(pool_sql, CO, [])) || []).find(e => e.name === 'Jon Ash');
  ok('an employee Mathis added with no rates: on the roster and in the employees table, its rates empty (not 0 made up)', Boolean(jonR) && jon.length === 1
    && jon[0].job_class === 'Laborer' && jon[0].pw_rate == null && jon[0].non_pw_rate == null && !('prevailing_rate' in ((await listOf('turf', 'employees')).find(e => e.name === 'Jon Ash') || {})),
    [jonR, jon]);
  const supT = await q(`SELECT name FROM suppliers WHERE company_code = $1 AND name = 'Delta Gravel'`, [CO]);
  ok('the suppliers table (synced from the list on each write): the supplier Mathis added', supT.length === 1, supT);
  const cat = await quiet(() => call(poCatalog, 'GET', '/api/po-catalog', null, 'turf.level2'));
  const vend = ((cat.body && cat.body.vendors) || []).find(v => v.name === 'Delta Gravel');
  ok('the purchase-order catalog (the order\'s vendor box, any level): the supplier Mathis added, by its name alone', cat.statusCode === 200 && vend
    && same(Object.keys(vend).sort(), ['divisions', 'name']) && vend.divisions.includes('turf'), [cat.statusCode, vend]);
}

// ── Guard: the kinds, tools and families before G6 are as they were ────────

/**
 * The code before G6: the parent of the commit that added
 * kinds/lists.js (HEAD while G6 is not yet committed), found from the
 * history, so the guard holds wherever G6 lands (cherry-picked onto a later
 * G5, or merged). Null, with why, where it cannot be read (no git, or a
 * shallow clone that lacks that commit): the guard then says so and is
 * skipped rather than failed, as nothing could be compared.
 */
function baseRev() {
  const git = args => execFileSync('git', ['-C', ROOT].concat(args), { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  let rev;
  try {
    const added = git(['log', '--diff-filter=A', '--format=%H', '--', 'api/lib/mathis-actions/kinds/lists.js']).split('\n').filter(Boolean).pop();
    rev = added ? `${added}^` : 'HEAD';
  } catch (err) { return { rev: null, why: 'git could not be run here' }; }
  try { git(['cat-file', '-e', `${rev}:api/lib/mathis-actions/registry.js`]); } catch (err) {
    return { rev: null, why: `the commit before G6 (${rev}) is not in this clone (a shallow clone?)` };
  }
  return { rev, why: '' };
}
function baseTree(rev) {
  const dir = fs.mkdtempSync(path.join(ROOT, '.g6-base-'));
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
});
async function guard() {
  const { rev, why } = baseRev();
  section(`Guard: every kind, tool and family before G6 is as it was (${rev || 'not readable'})`);
  if (!rev) { console.log(`  - skipped: ${why}; nothing to compare`); return; }
  let dir = null;
  try {
    dir = baseTree(rev);
    const reqBase = p => require(path.join(dir, p));
    const base = summaryOf(reqBase('api/lib/mathis-actions/registry.js'), reqBase('api/lib/mathis-actions/kinds'));
    const now = summaryOf(registry, rowKinds);
    const changedK = Object.keys(base.kinds).filter(k => base.kinds[k] !== now.kinds[k]);
    const addedK = Object.keys(now.kinds).filter(k => !(k in base.kinds));
    ok('every kind before G6 unchanged (family, records, verb, red, tool, multi, card fields)', !changedK.length, changedK);
    ok('…and G6\'s kinds are added (none of them there before)', G6_KINDS.every(k => addedK.includes(k)), addedK);
    const changedT = Object.keys(base.tools).filter(t => base.tools[t] !== now.tools[t]);
    const addedT = Object.keys(now.tools).filter(t => !(t in base.tools));
    ok('every row tool before G6 unchanged (kind, family, homes, description, schema)', !changedT.length, changedT);
    ok('…and G6\'s tools are added', Object.keys(G6_TOOLS).every(t => addedT.includes(t)), addedT);
    ok('the families: those before, then pick-list and supplier', same(now.families.slice(0, base.families.length + 2), base.families.concat(['pick-list', 'supplier'])), now.families);
    ok('the purchase-order tools unchanged', same(now.poTools, base.poTools));

    // The intent reader: every phrase the Mathis suites type reads as before,
    // the families added since aside.
    const baseIntent = reqBase('api/lib/mathis-actions/intent.js');
    const corpus = new Set();
    // G7's CRM suites type CRM phrases its intent reads as the CRM's on purpose
    // (their own guard holds them): the phrases before them are the ones held here.
    for (const f of fs.readdirSync(path.join(ROOT, 'scripts')).filter(f => /^test-mathis/.test(f) && f.endsWith('.js') && f !== path.basename(__filename)
      && !/^test-mathis-crm-kinds-/.test(f))) {
      if (/^test-mathis-jobs-kinds-/.test(f)) continue;   // G2's: they type F0's and the CRM's phrases on purpose (G2's guard holds them)
      const t = fs.readFileSync(path.join(ROOT, 'scripts', f), 'utf8');
      const re = /'((?:[^'\\\n]|\\.){6,200})'|"((?:[^"\\\n]|\\.){6,200})"|`((?:[^`\\$]|\\.){6,200})`/g;
      let x;
      while ((x = re.exec(t))) { const str = (x[1] || x[2] || x[3] || ''); if (/\s/.test(str) && /[a-z]/i.test(str)) corpus.add(str.replace(/\\'/g, '\'').replace(/\\"/g, '"')); }
    }
    const OLDF = new Set(base.families);
    const strip = r => Object.assign({}, r, { families: r.families.filter(f => OLDF.has(f)), delFamilies: r.delFamilies.filter(f => OLDF.has(f)),
      ...(r.delKinds ? { delKinds: Object.fromEntries(Object.entries(r.delKinds).filter(([f]) => OLDF.has(f))) } : {}),
      change: r.poChange || r.families.filter(f => OLDF.has(f)).length > 0 });
    const diff = [];
    for (const str of corpus) {
      let a;
      try { a = baseIntent.readIntent(str); } catch (err) { continue; }
      const r = strip(intent.readIntent(str));
      if (flat(a) !== flat(r) && !yieldsToQuarryWords(str, a, r)) diff.push(str);   // 7B-0's quarry words aside
    }
    ok(`the intent reader: ${corpus.size} phrases from the Mathis suites read as before, the families added since aside`, corpus.size > 5000 && !diff.length, diff.slice(0, 5));
    ok('…and the delete kinds before G6 are all still there, G6\'s two added', baseIntent.DELETE_KINDS.every(k => intent.DELETE_KINDS.includes(k))
      && ['list.entry.delete', 'supplier.delete'].every(k => !baseIntent.DELETE_KINDS.includes(k) && intent.DELETE_KINDS.includes(k)));
  } catch (err) {
    ok('the code before G6 could be read for the guard', false, err.message);
  } finally {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ── The review's findings (round 2): each check fails on the code before its fix ──

const promptOf = () => flat(sent[0] || {});
const cardLines = () => promptOf().match(/Change card \d+:.*?(?=\\n|")/g) || [];

const clearRecords = async () => {
  for (const t of ['supplier_contacts', 'procurement_items']) await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]);
  await seedKey('fct_purchase_orders:turf', []);
  await seedKey('fct_purchase_orders:paving', []);
};
async function reviewFixes() {
  section('B-VA-1: a rename counts the deleted Procurement rows it renames too, and says so');
  await seedAll();
  await clearRecords();
  await procRow('Acme Sand');
  const liveRow = `g6p${procN}`;
  await procRow('acme sand');
  const goneRow = `g6p${procN}`;
  await q('UPDATE procurement_items SET deleted_at = NOW() WHERE id = $1', [goneRow]);
  const r1 = await propose('turf.admin', 'propose_supplier_rename', { supplier: 'Acme Sand', new_name: 'Acme Sand Co' }, { message: 'rename the supplier Acme Sand to Acme Sand Co' });
  const mv1 = isCard(r1) ? sectionText(r1.card, 'moves') : '';
  ok('the card: 2 Procurement rows, 1 of them deleted (renamed so it comes back under the new name)',
    /2 Procurement rows naming "Acme Sand" are renamed \(1 of them deleted, renamed so they come back under the new name/.test(mv1), r1.error || mv1);
  const c1 = isCard(r1) ? await confirm('turf.admin', r1.card) : null;
  ok('  confirmed: both rows renamed, as the card said', c1 && c1.body.card.status === 'done' && await vendorOf(liveRow) === 'Acme Sand Co' && await vendorOf(goneRow) === 'Acme Sand Co',
    c1 && c1.body.card && c1.body.card.result);

  section('B-VA-2: outside Turf, a rename and a delete count the contacts and Procurement rows held there (made outside the pages), and move them');
  await seedAll();
  await clearRecords();
  await contact('Acme Sand', 'Pia Lane', 'pia@acme.example', 'paving');
  await procRow('Acme Sand', 'paving');
  const pRow = `g6p${procN}`;
  await seedKey('fct_purchase_orders:paving', [PO('g6x1', 'Acme Sand')]);
  const r2 = await propose('paving.admin', 'propose_supplier_rename', { supplier: 'Acme Sand', new_name: 'Acme Aggregates' }, { message: 'rename the supplier Acme Sand to Acme Aggregates' });
  const mv2 = isCard(r2) ? sectionText(r2.card, 'moves') : '';
  ok('the Paving card counts its contact, its Procurement row and its purchase order', /1 saved contact now under "Acme Sand" moves/.test(mv2)
    && /1 Procurement row naming "Acme Sand" is renamed/.test(mv2) && /1 purchase order naming/.test(mv2), r2.error || mv2);
  const c2 = isCard(r2) ? await confirm('paving.admin', r2.card) : null;
  const res2 = (c2 && c2.body.card && c2.body.card.result) || {};
  const lines2 = flat(res2.lines);
  ok('  confirmed: each moved, and the result says so', c2 && c2.body.card.status === 'done' && (await liveContacts('Acme Aggregates', 'paving')).length === 1
    && await vendorOf(pRow) === 'Acme Aggregates' && /1 saved contact moved/.test(lines2) && /1 Procurement row renamed/.test(lines2), [c2 && c2.body.card && c2.body.card.status, lines2]);
  ok('  R: supplier-contact and procurement (Paving) as well as po, so open pages read them again', same(res2.touched && res2.touched.also,
    [{ kind: 'supplier-contact', divisions: ['paving'], ids: [] }, { kind: 'procurement', divisions: ['paving'], ids: [] }, { kind: 'po', divisions: ['paving'], ids: ['g6x1'] }]), res2.touched);
  await contact('Birch Stone', 'Kit Moor', 'kit@birch.example', 'kiewit');
  const d2 = await propose('kiewit.admin', 'propose_supplier_delete', { supplier: 'Birch Stone' }, { message: 'delete the supplier Birch Stone' });
  ok('a Kiewit Pinetree delete says its saved contact stays (D15)', isCard(d2) && /1 saved contact stays under this name/.test(sectionText(d2.card, 'stays')),
    d2.error || (d2.card && d2.card.sections));
  if (isCard(d2)) await cancel('kiewit.admin', d2.card);

  section('B-VA-5: an employee\'s job class is one of the Job Classes list, as Manage Lists offers it');
  await seedAll();
  const j1 = await propose('turf.admin', 'propose_list_entry', { list: 'employees', name: 'Rex Pike', job_class: 'Welder' }, { message: 'add Rex Pike to the employee list as a Welder' });
  ok('a job class not on the list: no card, and says it is not on the Job Classes list', !isCard(j1) && /"Welder" is not on the Job Classes list in Turf Management/.test(j1.error || ''),
    j1.error || (j1.card && rowsOf(j1.card)));
  const j2 = await propose('turf.admin', 'propose_list_entry_change', { list: 'employees', entry: 'Sam Reed', set: { job_class: 'Pilot' } }, { message: 'set Sam Reed\'s job class to Pilot' });
  ok('…nor as a change', !isCard(j2) && /not on the Job Classes list/.test(j2.error || ''), j2.error || (j2.card && rowsOf(j2.card)));
  const j3 = await propose('turf.admin', 'propose_list_entry_change', { list: 'employees', entry: 'Sam Reed', set: { job_class: 'operator' } }, { message: 'set Sam Reed\'s job class to operator' });
  ok('…one on it, typed in other letters: the list\'s own spelling', isCard(j3) && blockRow(j3.card, 'job_class') && blockRow(j3.card, 'job_class').after === 'Operator',
    j3.error || (j3.card && rowsOf(j3.card)));
  if (isCard(j3)) await cancel('turf.admin', j3.card);

  section('T-M1: a merge whose target is deleted or renamed after the confirm\'s read: nothing merged or renamed onto its name, the card stale');
  for (const [what, ops] of [
    ['deleted', [{ op: 'remove', list: 'suppliers', match: 'birch stone' }]],
    ['renamed', [{ op: 'rename', list: 'suppliers', match: 'birch stone', to: 'Birch Quarry' }]],
  ]) {
    await seedAll();
    const m = await propose('turf.admin', 'propose_supplier_rename', { supplier: 'Cobalt Pipe', new_name: 'Birch Stone' }, { message: 'merge the supplier Cobalt Pipe into Birch Stone' });
    if (!isCard(m)) { ok(`(setup) a merge card (${what})`, false, m.error); continue; }
    LE.hooks._beforeWrite = async () => { LE.hooks._beforeWrite = null; await pagePost('turf.level3', KEY.turf, ops); };
    let mc;
    try { mc = await confirm('turf.admin', m.card, { confirmText: 'Cobalt Pipe' }); } finally { LE.hooks._beforeWrite = null; }
    const sup = (await listOf('turf', 'suppliers')).map(x => x.name);
    ok(`"Birch Stone" ${what} meanwhile: Cobalt Pipe kept, nothing named "Birch Stone", the card stale`, mc.body.card && mc.body.card.status === 'stale'
      && sup.includes('Cobalt Pipe') && !sup.includes('Birch Stone'), [mc.statusCode, mc.body.card && mc.body.card.status, sup]);
  }

  section('T-M2: one of two suppliers of a name renamed: no Undo (the other keeps the name), and the card says so');
  await seedKey(KEY.turf, Object.assign(LISTS(), { suppliers: [{ name: 'Acme Sand', phone: '555-0100' }, { name: 'Acme Sand', phone: '555-0111' }, { name: 'Cobalt Pipe' }] }));
  const w1 = await propose('turf.admin', 'propose_supplier_rename', { supplier: 'Acme Sand', new_name: 'Acme Sand West' }, { message: 'rename the supplier Acme Sand to Acme Sand West' });
  const w2 = await propose('turf.admin', 'propose_supplier_rename', { supplier: 'Acme Sand #2', new_name: 'Acme Sand West' },
    { message: 'Acme Sand #2, renamed to Acme Sand West', thread: w1.thread });
  ok('the second chosen: a card that says its rename has no Undo, and why', isCard(w2) && /has no Undo: the other one keeps the name/.test(flat(w2.card.notes))
    && /No Undo/.test(sectionText(w2.card, 'afterwards')), w2.error || (w2.card && { status: w2.card.status, notes: w2.card.notes, s: w2.card.sections }));
  if (isCard(w2)) {
    const wi = await cardItem(w2.card);
    const wc = await confirm('turf.admin', w2.card);
    const sup = await listOf('turf', 'suppliers');
    ok('  confirmed: the second renamed, the first keeps the name', wc.body.card && wc.body.card.status === 'done' && sup[0].name === 'Acme Sand' && sup[1].name === 'Acme Sand West',
      [wc.body.card && wc.body.card.status, sup]);
    ok('  no Undo offered, and the result says why', !undoOffered(wc) && /another supplier still has the old name/.test(flat(wc.body.card.result)), wc.body.card && wc.body.card.result);
    const mt = await tombOf('fct_lists/suppliers', wi.request.tombId);
    ok('  the moved tombstone the endpoint wrote is the one the card names (its tombId, the duplicate\'s own id)', wi.request.tombId !== 'acme sand' && Boolean(mt)
      && mt.reason === 'moved' && mt.moved_to === 'acme sand west', [wi.request.tombId, mt && mt.reason]);
  }

  section('P-A1: a receipt under the card\'s rid that is not the card\'s own never settles it as done');
  for (const [who, why] of [['paving.admin', 'another login\'s'], ['turf.admin', 'its own login\'s, for other operations']]) {
    await seedAll();
    const f = await propose('turf.admin', 'propose_supplier', { name: 'Delta Rock' }, { message: 'add Delta Rock to the supplier list' });
    if (!isCard(f)) { ok('(setup) a card', false, f.error); continue; }
    // The first attempt dies at its write: interrupted, nothing written.
    failOnce = /WITH w AS \(\s*UPDATE app_data/;
    let f1;
    try { f1 = await confirm('turf.admin', f.card); } finally { failOnce = null; }
    ok(`(setup, ${why}) the first attempt died before its write: interrupted`, f1.body.card && f1.body.card.status === 'interrupted'
      && !(await listOf('turf', 'suppliers')).some(x => x.name === 'Delta Rock'), f1.body.card && f1.body.card.status);
    await q(`INSERT INTO record_tombstones (company_code, kind, scope, record_id, deleted_by, snapshot, division, via)
             VALUES ($1, 'list_req', 'fct_lists', $2, $3, '{"results":[{"status":"ok","list":"suppliers","key":"zzz forged"}],"ops":"0000000000000000"}'::jsonb, 'turf', 'mathis')`,
      [CO, `mathis.${f.card.id}`, who]);
    const fc = await confirm('turf.admin', f.card);
    ok(`${why} receipt, then Confirm again: not settled as done from it; refused, Delta Rock not on the list`, fc.body.card && fc.body.card.status === 'refused'
      && !(await listOf('turf', 'suppliers')).some(x => x.name === 'Delta Rock'), [fc.statusCode, fc.body.card && fc.body.card.status, fc.body.card && fc.body.card.result]);
  }

  section('P-A8: a page may not send a Mathis card\'s rid (it would file its write as the card\'s)');
  await seedAll();
  const fakeRid = `mathis.${'ab'.repeat(16)}`;
  const pv = await pagePost('turf.level3', KEY.turf, [{ op: 'add', list: 'suppliers', entry: { name: 'Zzz Via' } }], { rid: fakeRid });
  ok('refused 400, nothing written, no receipt', pv.statusCode === 400 && pv.body && pv.body.error === 'Invalid' && !(await listOf('turf', 'suppliers')).some(x => x.name === 'Zzz Via')
    && !(await receiptOf(fakeRid)), [pv.statusCode, pv.body]);

  section('P-A2: Undo of a delete puts back only what that card deleted');
  await seedAll();
  const rd = await propose('turf.admin', 'propose_supplier_delete', { supplier: 'Birch Stone' }, { message: 'delete the supplier Birch Stone' });
  const rdc = isCard(rd) ? await confirm('turf.admin', rd.card, { confirmText: 'Birch Stone' }) : null;
  await pagePost('turf.admin', KEY.turf, [{ op: 'add', list: 'suppliers', entry: { name: 'Birch Stone', phone: '555-0999' } }]);
  const again = (await listOf('turf', 'suppliers')).find(x => x.name === 'Birch Stone');
  await pagePost('turf.admin', KEY.turf, [{ op: 'remove', list: 'suppliers', match: 'birch stone', expect: again }], { atomic: true });
  const ru = rdc ? await undo('turf.admin', rd.card) : null;
  ok('re-added with other details and deleted again on the page: Undo withdrawn, nothing of the later copy offered', rdc && rdc.body.card.status === 'done'
    && ru && !(ru.statusCode === 200 && ru.body.card && ru.body.card.id !== rd.card.id) && !/555-0999/.test(flat(ru.body)), ru && [ru.statusCode, ru.body.error]);
  await seedAll();
  const rd2 = await propose('turf.admin', 'propose_supplier_delete', { supplier: 'Birch Stone' }, { message: 'delete the supplier Birch Stone' });
  const rdc2 = isCard(rd2) ? await confirm('turf.admin', rd2.card, { confirmText: 'Birch Stone' }) : null;
  const ru2 = rdc2 ? await undo('turf.admin', rd2.card) : null;
  ok('…while its own delete stands: offered as before', ru2 && ru2.statusCode === 200 && ru2.body.card && ru2.body.card.kind === 'supplier.restore', ru2 && [ru2.statusCode, ru2.body.error]);
  if (ru2 && ru2.body.card) await cancel('turf.admin', Object.assign(ru2.body.card, { thread: rd2.card.thread }));

  section('P-A3: "Finish the rename" takes the old name from the user\'s own words');
  await seedAll();
  await pagePost('turf.admin', KEY.turf, [{ op: 'rename', list: 'suppliers', match: 'cobalt pipe', to: 'Cobalt Fittings' }], { atomic: true });
  const ff = await propose('turf.admin', 'propose_supplier_rename', { supplier: 'Cobalt Pipe', new_name: 'Cobalt Fittings', finish: true },
    { message: 'finish the supplier rename to Cobalt Fittings' });
  ok('an old name the user did not type: no card, asked in their words', !isCard(ff) && /Use the user's own words for the supplier's old name/.test(ff.error || ''),
    ff.error || (ff.card && ff.card.title));

  section('P-A6: an attempt that landed is settled as done even after the login is lowered (nothing written again)');
  await seedAll();
  const ia = await propose('turf.level3', 'propose_supplier_change', { supplier: 'Acme Sand', set: { phone: '555-0123' } }, { message: 'change Acme Sand\'s phone on the supplier list to 555-0123' });
  const ic1 = isCard(ia) ? await answerLost(() => confirm('turf.level3', ia.card)) : null;
  ok('(setup) the write landed, the attempt lost its answer: interrupted', ic1 && ic1.body.card && ic1.body.card.status === 'interrupted'
    && (await listOf('turf', 'suppliers'))[0].phone === '555-0123', ic1 && ic1.body.card && ic1.body.card.status);
  await setRoles('turf.level3', { turf: 'level2' });
  const w0 = listWrites();
  let ic2;
  try { ic2 = ic1 ? await confirm('turf.level3', ia.card) : null; } finally { await setRoles('turf.level3', PEOPLE['turf.level3'].roles); }
  ok('Confirm again at level 2: done (not refused), nothing written, the card shows nothing of the supplier and offers no Undo', ic2 && ic2.statusCode === 200
    && ic2.body.card && ic2.body.card.status === 'done' && listWrites() === w0 && !rowsOf(ic2.body.card).length && !/555-01/.test(flat(ic2.body)) && !undoOffered(ic2),
    ic2 && [ic2.statusCode, ic2.body.card && ic2.body.card.status, listWrites() - w0]);

  section('P-A7: an Undo card is confirmed within the 24 hours of the change it undoes');
  await seedAll();
  const ua = await propose('turf.level3', 'propose_supplier_change', { supplier: 'Acme Sand', set: { phone: '555-0131' } }, { message: 'change Acme Sand\'s phone on the supplier list to 555-0131' });
  const uac = isCard(ua) ? await confirm('turf.level3', ua.card) : null;
  await q(`UPDATE mathis_actions SET finished_at = NOW() - INTERVAL '23 hours 59 minutes' WHERE id = $1`, [ua.card && ua.card.id]);
  const uu = uac ? await undo('turf.level3', ua.card) : null;
  ok('(setup) the Undo card made at 23 h 59', uu && uu.statusCode === 200 && uu.body.card && uu.body.card.status === 'proposed', uu && [uu.statusCode, uu.body.error]);
  if (uu && uu.body.card) {
    await q(`UPDATE mathis_actions SET finished_at = NOW() - INTERVAL '24 hours 20 minutes' WHERE id = $1`, [ua.card.id]);
    const uuc = await confirm('turf.level3', Object.assign(uu.body.card, { thread: ua.card.thread }));
    ok('confirmed at 24 h 20: refused, the phone as the change left it', uuc.statusCode === 409 && uuc.body.card && uuc.body.card.status === 'refused'
      && /Undo was offered for 24 hours/.test(flat(uuc.body)) && (await listOf('turf', 'suppliers'))[0].phone === '555-0131', [uuc.statusCode, uuc.body.card && uuc.body.card.status]);
  }

  section('P-A5: the model is told nothing of a card the login\'s level no longer shows');
  await seedAll();
  script = () => ({ text: 'Noted.', stop: 'end_turn' });
  const th = await newThread('turf.level3');
  const sa = await propose('turf.level3', 'propose_supplier_change', { supplier: 'Birch Stone', set: { phone: '555-0166' } }, { message: 'change Birch Stone\'s phone on the supplier list to 555-0166', thread: th });
  if (isCard(sa)) await confirm('turf.level3', sa.card);
  await propose('turf.level3', 'propose_list_entry_change', { list: 'employees', entry: 'Noor Hale', set: { prevailing_rate: 63 } }, { message: 'set Noor Hale\'s prevailing rate to 63', thread: th });
  await setRoles('turf.level3', { turf: 'level2' });
  try { await ask('turf.level3', { message: 'what have I asked you to do today?', threadId: th, renders: CONSOLE, turnId: turnId() }); }
  finally { await setRoles('turf.level3', PEOPLE['turf.level3'].roles); }
  const cl = cardLines();
  ok('the cards are listed by state and division only: no supplier, employee, rate or phone', cl.length === 2 && cl.every(l => /a change card the user made in Turf Management/.test(l))
    && !/Birch Stone|Noor Hale|555-0166|63/.test(cl.join(' ')), cl);
  script = null;

  section('B-VA-4: a Turf level 2 asking to add a supplier is told where it adds one (the Procurement sheet)');
  script = () => ({ text: 'Noted.', stop: 'end_turn' });
  await ask('turf.level2', { message: 'add Delta Gravel as a supplier', renders: CONSOLE, turnId: turnId() });
  ok('turf.level2: no supplier tool, and the turn says a new supplier is added by typing its name on the Procurement sheet',
    !offered().some(n => G6_TOOL.test(n)) && /At level 2 a new supplier is added by typing its name on the Procurement sheet/.test(promptOf()), offered());
  for (const who of ['paving.level2', 'turf.admin']) {
    await ask(who, { message: 'add Delta Gravel as a supplier', renders: CONSOLE, turnId: turnId() });
    ok(`${who}: not told so`, !/new supplier is added by typing its name/.test(promptOf()), offered());
  }
  await ask('turf.level2', { message: 'what suppliers do we have?', renders: CONSOLE, turnId: turnId() });
  ok('…nor on a question', !/new supplier is added by typing its name/.test(promptOf()));
  script = null;
}

// ── T8 (the endpoint's half): a current page's requests beside Mathis's ─────

async function pages() {
  section('T8 (server half): a page\'s change to one entry and Mathis\'s to another both stand; a page\'s set on an entry Mathis deleted is Deleted');
  await seedAll();
  const p = await propose('turf.admin', 'propose_list_entry_change', { list: 'employees', entry: 'Sam Reed', set: { prevailing_rate: 52.1 } }, { message: 'set Sam Reed\'s prevailing rate to 52.10' });
  const c = await confirm('turf.admin', p.card);
  const pg = await pagePost('turf.level3', KEY.turf, [{ op: 'set', list: 'employees', match: 'ava lund', fields: { prevailing_rate: 49 }, expect: { prevailing_rate: 48 } }]);
  const e = await listOf('turf', 'employees');
  ok('entry A (the page\'s) and entry B (Mathis\'s): both stored', c.body.card.status === 'done' && R0(pg).status === 'ok' && e[0].prevailing_rate === 52.1 && e[1].prevailing_rate === 49, e);
  const d = await propose('turf.admin', 'propose_list_entry_delete', { list: 'employees', entry: 'Noor Hale' }, { message: 'delete Noor Hale from the employee list' });
  await confirm('turf.admin', d.card, { confirmText: 'Noor Hale' });
  const late = await pagePost('turf.level3', KEY.turf, [{ op: 'set', list: 'employees', match: 'noor hale', fields: { job_class: 'Foreman' }, expect: { job_class: 'Operator' } }]);
  ok('the page\'s set on the entry Mathis removed: Deleted, and it stays removed', R0(late).status === 'Deleted' && !(await listOf('turf', 'employees')).some(x => x.name === 'Noor Hale'), [late.statusCode, late.body]);
  section('T8 (server half): Mathis edits an entry while a page\'s remove of it is on its way: the remove answers Conflict; one made after lands');
  await seedAll();
  const was = (await listOf('turf', 'employees'))[1];
  const m = await propose('turf.admin', 'propose_list_entry_change', { list: 'employees', entry: 'Ava Lund', set: { non_prevailing_rate: 33 } }, { message: 'set Ava Lund\'s non-prevailing rate to 33' });
  await confirm('turf.admin', m.card);
  const rm = await pagePost('turf.level3', KEY.turf, [{ op: 'remove', list: 'employees', match: 'ava lund', expect: was }], { atomic: true });
  ok('the page\'s remove (made before Mathis\'s edit): Conflict, the entry stays with Mathis\'s edit', rm.statusCode === 409 && !(R0(rm).status === 'ok')
    && (await listOf('turf', 'employees'))[1].non_prevailing_rate === 33, [rm.statusCode, rm.body]);
  const now = (await listOf('turf', 'employees'))[1];
  const rm2 = await pagePost('turf.level3', KEY.turf, [{ op: 'remove', list: 'employees', match: 'ava lund', expect: now }], { atomic: true });
  ok('a remove made after Mathis\'s edit lands', R0(rm2).status === 'ok' && !(await listOf('turf', 'employees')).some(x => x.name === 'Ava Lund'), [rm2.statusCode, rm2.body]);
}

const STEPS = [wiring, whoMay, entryAdd, entryEdit, entryDelete, supplierLife, supplierRename, stale, idempotent, reviewFixes, pages, tiers, chat, readers, guard];
(async () => {
  try {
    await setUp();
    await seedAll();
    // Each step on its own: one that throws is counted and the next still runs.
    for (const f of (process.env.G6L_ONLY ? process.env.G6L_ONLY.split(',') : STEPS.map(s => s.name))) {
      try { await STEPS.find(s => s.name === f)(); }
      catch (err) { ok(`${f} ran to the end`, false, (err && err.stack || String(err)).split('\n').slice(0, 4).join(' | ')); }
      LE.hooks._beforeWrite = null; stand = null; failOnce = null;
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
