#!/usr/bin/env node
'use strict';
/**
 * The floating panel's change cards (PR 3, G7), against a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-mathis-actions-g7-sql.js
 *      (schema applied: auth-schema.sql then neon-schema.sql)
 *
 * Driven through the real handlers, in-process: api/ai/mathis.js with a
 * stand-in model, api/ai/mathis-actions.js, api/procurement.js,
 * api/supplier-contacts.js and api/purchase-orders.js, with the neon driver
 * swapped for this pool. The stand-in model never reaches the network; the
 * key below is a placeholder the stub ignores.
 *
 * The panel on a page that lists what it reads again (FCT_RECORDS_LISTENS)
 * claims 'action' and sends that list as `listens`. Held here:
 *   - a panel's turn on the Turf page is offered the Procurement and contact
 *     tools, and no tool of a kind the page does not read again; the card is
 *     the server's, from stored data, at the asker's level (level 2: no
 *     money); a double confirm writes once, exactly the card; the result
 *     names the records it touched, for the page; the audit rows; Undo; a
 *     stale card refused, nothing written, a fresh card back;
 *   - a delete from the panel: only for a delete request, red, the typed name
 *     checked on the server (a wrong one refused, nothing deleted), Undo by
 *     the owner's rule;
 *   - questions offer nothing; a Turf level 1 is offered no Procurement
 *     change whatever the page lists;
 *   - the Fuel page's panel: a timesheet request offers no tool, the model is
 *     told the change is made in the Mathis console or on its own page's
 *     panel, and a timesheet tool the model calls anyway makes no card; a
 *     fuel request offers the fuel tools only;
 *   - a page listing only Documents gets Documents tools only;
 *   - the console (no list) is offered every kind as before, an m15 and an
 *     m12 console too, and the m16 and m17 consoles already pushed (the file
 *     preview's and the site plan's); their panel, like any on a page with
 *     no list, claims nothing and is offered nothing; a page with no list
 *     claims nothing and is offered
 *     nothing, a list sent without the claim grants nothing, a panel is never
 *     offered the filing tools, and an empty or unknown list offers nothing.
 *
 * Every check that reads G7's behaviour fails on the code before it (a panel
 * turn there is never offered a change tool, or a console-only filter
 * ignores `listens`).
 *
 * Company MATHPANEL; invented jobs, suppliers and people. Every row it stores
 * is deleted at the end.
 */

const path   = require('path');
const Module = require('module');
const { Pool } = require('pg');

const ROOT = path.resolve(__dirname, '..');
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'mathis-actions-g7-secret';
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

const jwt         = require('jsonwebtoken');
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

const CO = 'MATHPANEL';
const TOKENS = {};
const IDS = {};
const TODAY = '2026-12-18';
const NF1 = 'Northfield Park – Field 1';

// What the widget sends: the console (m18 and m19) claims files; the panel on
// a listening page claims action and multi, never files, and sends its list.
// The widgets pushed before them (the file preview's m16 and the site plan's
// m17) claim 'preview', and 'action' and 'files' in the console only.
const PANEL = ['query', 'library', 'open', 'action', 'multi'];
const CONSOLE = ['query', 'library', 'open', 'action', 'files', 'multi'];
const M15 = ['query', 'library', 'open', 'action', 'files'];
const M12 = ['query', 'library', 'open', 'action'];
const OLD = ['query', 'library', 'open'];
const M17 = ['query', 'library', 'open', 'preview', 'action', 'files'];
const M17_PANEL = ['query', 'library', 'open', 'preview'];
const TRACKER = ['doc', 'po', 'procurement', 'supplier-contact', 'deadline', 'equipment-hours', 'custom-report', 'report-contact', 'branding'];
const FUEL = ['fuel'];

async function cleanUp() {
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
  'alex.r':   { roles: { turf: 'admin', paving: 'admin', timesheet: 'level1', fuel: 'level1' } },
  'jordan.m': { roles: { turf: 'level2' } },
  'lee.k':    { roles: { turf: 'level1' } },
  'field.f':  { roles: { timesheet: 'level1', fuel: 'level1' } },
};

// A bid line carries money the cards must never show.
const BID = [
  { id: 'b-stone', cost_code: '02-200', sub_code: '10', description: 'Stone Base', quantity: 900, unit: 'TON', unit_cost: 31.25, bid_unit_cost: 31.25, budget: 28125 },
];
const MONEY = /bid_unit_cost|unit_cost|budget|31\.25|28,?125|\$/;

async function setUp() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Panel Co', '{turf,paving,timesheet,fuel}')", [CO]);
  for (const [username, p] of Object.entries(PEOPLE)) {
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
                         VALUES ($1, $2, 'x', 'level1', $3, false) RETURNING id`, [username, CO, JSON.stringify(p.roles)]))[0].id;
    IDS[username] = id;
    TOKENS[username] = jwt.sign({ userId: id, username, name: username, companyCode: CO, role: 'level1', divisionRoles: p.roles }, process.env.JWT_SECRET);
  }
  const blob = (k, v) => q('INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb)', [`${CO}:${k}`, JSON.stringify(v)]);
  await blob('fct_projects_index', ['nf1']);
  await blob('fct_project_nf1', { id: 'nf1', 'project-name': NF1, 'job-number': '24-101', bidItems: BID });
  await blob('fct_lists', { suppliers: [{ name: 'Northwind Rebar' }, { name: 'Copperline Supply' }], employees: [] });
}

function fakeRes() {
  return { statusCode: 200, body: null, headers: {}, chunks: [],
    setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; },
    writeHead(c) { this.statusCode = c; return this; }, write(s) { this.chunks.push(String(s)); return true; } };
}
async function call(h, method, url, body, as) {
  const u = new URL(url, 'http://x');
  const res = fakeRes();
  await h({ method, query: Object.fromEntries(u.searchParams), body: body == null ? {} : body,
    headers: { authorization: 'Bearer ' + TOKENS[as || 'alex.r'], 'x-fct-page-rev': '99' } }, res);
  return res;
}
const act = (method, url, body, as) => call(actHandler, method, url, body, as);
const proc = (method, url, body, as) => call(procHandler, method, url, body, as);
const contactsApi = (method, url, body, as) => call(scHandler, method, url, body, as);
const confirm = (user, card, extra) => act('POST', '/api/ai/mathis-actions', Object.assign({ op: 'confirm', id: card.id, thread: card.thread, caps: ['multi'] }, extra || {}), user);
const undo = (user, card) => act('POST', '/api/ai/mathis-actions', { op: 'undo', id: card.id, thread: card.thread, caps: ['multi'] }, user);
const cancel = (user, card) => card ? act('POST', '/api/ai/mathis-actions', { op: 'cancel', id: card.id, thread: card.thread, caps: ['multi'] }, user) : null;
async function logOf(id) { return q('SELECT event, user_id, username, division, detail FROM mathis_action_log WHERE action_id = $1 ORDER BY id', [id]); }
async function rowsOf(project) {
  const r = await proc('GET', `/api/procurement?division=turf&project_id=${project}&include_deleted=1`);
  return (r.body && r.body.items) || [];
}
async function rowNamed(project, description) { return (await rowsOf(project)).find(r => r.description === description) || null; }
async function contactsNow() {
  const r = await contactsApi('GET', '/api/supplier-contacts?division=turf');
  return (r.body && r.body.contacts) || [];
}
const blockRow = (card, key) => (card.blocks || []).flatMap(b => b.rows || []).find(r => r.key === key) || null;
const shown = card => flat({ blocks: card.blocks, sections: card.sections, notes: card.notes, confirm: card.confirm, title: card.title });
// The same JSON with its keys in order (the database keeps them its own way).
const canon = j => JSON.stringify(JSON.parse(j), (k, v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort().map(x => [x, v[x]])) : v));
const actionsOf = user => q('SELECT id, status, kind FROM mathis_actions WHERE company_code = $1 AND user_id = $2', [CO, IDS[user]]);

let turnSeq = 0;
const turnId = () => `g7-${Date.now().toString(36)}-${++turnSeq}`;
/** One question, as the widget sends it. `as`: who; `o`: the body's parts. */
async function ask(as, o) {
  sent.length = 0; callIndex = 0;
  const body = { message: o.message, division: o.division || 'turf', renders: o.renders, turnId: o.turnId === undefined ? turnId() : o.turnId,
    today: TODAY, threadId: o.threadId };
  if (o.listens !== undefined) body.listens = o.listens;
  return call(askHandler, 'POST', '/api/ai/mathis', body, as);
}
const offered = () => (sent[0] && sent[0].tools || []).map(t => t.name).filter(n => /^propose_/.test(n));
// What the server told the model about this turn (the question's preamble).
const told = () => {
  const m = sent[0] && sent[0].messages ? sent[0].messages[sent[0].messages.length - 1] : null;
  const c = m && m.content;
  return typeof c === 'string' ? c : Array.isArray(c) ? c.filter(x => x && x.type === 'text').map(x => x.text).join('\n') : '';
};
const NOTE = /made in the Mathis console \(the Mathis page\), or from the Mathis panel on the page that shows/;
/** The model calls `tool` with `input` when it is offered; then answers. */
const callsTool = (tool, input) => (body, i) => (i === 0 && (body.tools || []).some(t => t.name === tool)
  ? { tools: [{ name: tool, input }], stop: 'tool_use' } : { text: 'The card is ready to confirm.', stop: 'end_turn' });
const forcesTool = (tool, input) => (body, i) => (i === 0 ? { tools: [{ name: tool, input }], stop: 'tool_use' } : { text: 'Done.', stop: 'end_turn' });

// ── Seed ────────────────────────────────────────────────────────────────────
async function seed() {
  for (const item of [
    { id: 'pi-rebar', description: 'Rebar #4', quantity: 200, unit: 'EA', vendor: 'Northwind Rebar', cost_code: '02-200', sub_code: '10' },
    { id: 'pi-mesh', description: 'Wire Mesh', quantity: 60, unit: 'EA', vendor: 'Northwind Rebar', cost_code: '02-200', sub_code: '10' },
  ]) {
    const r = await proc('POST', '/api/procurement?division=turf', { item: Object.assign({ project_id: 'nf1' }, item) }, 'alex.r');
    if (!(r.body && r.body.item)) ok(`(setup) row ${item.description}`, false, r.body);
  }
  const dana = await contactsApi('POST', '/api/supplier-contacts?division=turf', { supplier_name: 'Northwind Rebar', name: 'Dana Lee', email: 'dana@northwind.example', phone: '555-0101' }, 'alex.r');
  ok('(setup) two Procurement rows and a supplier contact', (await rowsOf('nf1')).length === 2 && dana.statusCode < 300, dana.body);
}

// ── The Turf page's panel ───────────────────────────────────────────────────
async function turfPanel() {
  section('The Turf page\'s panel: a change request, through the model, to a card');
  const message = `set the SCA status on the Rebar #4 line on ${NF1} to Executed`;
  const input = { job: NF1, row: 'Rebar #4', set: { sca_status: 'Executed' } };
  script = callsTool('propose_procurement_row_change', input);
  const before = await rowNamed('nf1', 'Rebar #4');
  const r = await ask('jordan.m', { message, renders: PANEL, listens: TRACKER });
  const got = offered();
  ok('a level 2 panel turn on the Turf page is offered the Procurement row change', got.includes('propose_procurement_row_change'), got);
  ok('  and only tools of kinds the page reads again (no timesheet, fuel, vacation or safety tool)', got.length > 0
    && got.every(n => !/timesheet|fuel|vacation|safety|board|sale_draft|haul|payroll|precode|lunch/.test(n)), got);
  ok('  no delete tool for a change request', !got.some(n => /_delete$/.test(n)), got);
  ok('  the panel draws cards of several rows, so it is offered the list form', ((sent[0].tools || []).find(t => t.name === 'propose_procurement_row_change') || { input_schema: {} })
    .input_schema.properties && Boolean((sent[0].tools || []).find(t => t.name === 'propose_procurement_row_change').input_schema.properties.rows));
  const card = r.body && r.body.proposals && r.body.proposals[0];
  ok('the card comes back with the answer', r.statusCode === 200 && card && card.kind === 'procurement.row.edit' && card.status === 'proposed', r.body);
  if (!card) return;
  ok('  built by the server from the stored row: the SCA status from Pending to Executed, nothing else', blockRow(card, 'sca_status')
    && blockRow(card, 'sca_status').before === 'Pending' && blockRow(card, 'sca_status').after === 'Executed' && !blockRow(card, 'quantity'), card.blocks);
  ok('  at level 2: no bid money anywhere on it', !MONEY.test(shown(card)), shown(card));
  const stored = (await q('SELECT card, thread_id, turn_id, division FROM mathis_actions WHERE id = $1', [card.id]))[0];
  ok('  stored as drawn, in the panel\'s own conversation (Turf), filed under Turf', stored && canon(shown(stored.card)) === canon(shown(card))
    && String(stored.thread_id) === String(r.body.threadId) && stored.division === 'turf', stored && { thread: stored.thread_id, division: stored.division });
  ok('  nothing written before the confirm', (await rowNamed('nf1', 'Rebar #4')).sca_status === before.sca_status);
  const [c1, c2] = await Promise.all([confirm('jordan.m', card), confirm('jordan.m', card)]);
  ok('two confirms at once both end done', c1.statusCode === 200 && c2.statusCode === 200 && c1.body.card.status === 'done' && c2.body.card.status === 'done',
    [c1.statusCode, c1.body, c2.statusCode, c2.body]);
  const after = await rowNamed('nf1', 'Rebar #4');
  ok('  the row is written once, exactly as the card showed', after.sca_status === 'Executed' && Number(after.version) === Number(before.version) + 1
    && Number(after.quantity) === 200 && after.vendor === 'Northwind Rebar', after);
  ok('  and nothing else on it moved', JSON.stringify(Object.assign({}, before, { sca_status: null, version: null, updated_at: null, updated_by: null }))
    === JSON.stringify(Object.assign({}, after, { sca_status: null, version: null, updated_at: null, updated_by: null })), [before, after]);
  const done = c1.body.card;
  if (!done || !done.result) return;
  ok('  the result names the row it touched, for the page under the panel (procurement, turf)', done.result.touched && done.result.touched.kind === 'procurement'
    && done.result.touched.divisions.join() === 'turf' && done.result.touched.ids.join() === String(after.id), done.result);
  const ev = (await logOf(card.id)).map(e => e.event);
  ok('the log holds proposed, one confirmed and executed', ev.includes('proposed') && ev.filter(e => e === 'confirmed').length === 1 && ev.includes('executed'), ev);
  const ex = (await logOf(card.id)).find(e => e.event === 'executed');
  ok('  executed names the page\'s own handler, the confirmer and the typed request', ex && ex.detail.handler === 'procurement' && ex.detail.confirmer === 'jordan.m'
    && ex.detail.source_text === message, ex && ex.detail);
  ok('Undo is offered (level 2 may change the row back)', done.result.undo && done.result.undo.offered, done.result.undo);
  const u = await undo('jordan.m', card);
  ok('  it opens a change card back', u.statusCode === 200 && u.body.card && u.body.card.kind === 'procurement.row.edit'
    && blockRow(u.body.card, 'sca_status').after === 'Pending', u.body);
  const ub = u.body.card ? await confirm('jordan.m', u.body.card) : null;
  ok('  and its confirm puts the status back', ub && ub.body.card.status === 'done' && (await rowNamed('nf1', 'Rebar #4')).sca_status === 'Pending', ub && ub.body);

  section('The Turf page\'s panel: a stale card');
  script = callsTool('propose_procurement_row_change', { job: NF1, row: 'Wire Mesh', set: { quantity: 75 } });
  const s = await ask('alex.r', { message: `change the quantity of the Wire Mesh row on ${NF1} procurement to 75`, renders: PANEL, listens: TRACKER });
  const st = s.body && s.body.proposals && s.body.proposals[0];
  ok('(setup) a panel change card', st && st.status === 'proposed', s.body);
  if (!st) return;
  const cur = await rowNamed('nf1', 'Wire Mesh');
  const pg = await proc('PATCH', `/api/procurement?division=turf&id=${cur.id}`, { fields: { quote_number: 'Q-310' }, expect: { quote_number: '' } }, 'jordan.m');
  ok('(setup) a colleague types a quote # on the page', pg.statusCode === 200, pg.body);
  const sr = await confirm('alex.r', st);
  ok('the confirm is refused as changed, and the card is stale', sr.statusCode === 409 && sr.body.card.status === 'stale', sr.body);
  ok('  nothing written', Number((await rowNamed('nf1', 'Wire Mesh')).quantity) === 60);
  ok('  a fresh card from the new read comes back', sr.body.next && sr.body.next.status === 'proposed' && sr.body.next.follows === st.id, sr.body.next);
  if (sr.body.next) await cancel('alex.r', sr.body.next);
}

async function turfPanelDelete() {
  section('The Turf page\'s panel: a delete');
  await ask('alex.r', { message: 'add Dana Lee as a contact for Copperline Supply', renders: PANEL, listens: TRACKER });
  ok('"add Dana Lee as a contact for Copperline Supply": the add, never a delete tool', offered().includes('propose_supplier_contact')
    && !offered().some(n => /_delete$/.test(n)), offered());
  script = callsTool('propose_supplier_contact_delete', { supplier: 'Northwind Rebar', contact: 'Dana Lee' });
  const r = await ask('alex.r', { message: 'delete the Dana Lee contact at Northwind Rebar', renders: PANEL, listens: TRACKER });
  ok('"delete the Dana Lee contact at Northwind Rebar": the contact delete is offered', offered().includes('propose_supplier_contact_delete'), offered());
  const card = r.body && r.body.proposals && r.body.proposals[0];
  ok('  a red card, the name to type', card && card.danger && card.kind === 'supplier-contacts.delete' && card.confirm.typed === 'Dana Lee', r.body);
  if (!card) return;
  const wrong = await confirm('alex.r', card, { confirmText: 'Dana' });
  ok('the wrong name typed: refused by the server, nothing deleted', wrong.statusCode === 400 && (await contactsNow()).some(c => c.name === 'Dana Lee'), [wrong.statusCode, wrong.body]);
  const none = await confirm('alex.r', card, {});
  ok('nothing typed: refused', none.statusCode === 400, [none.statusCode, none.body]);
  const good = await confirm('alex.r', card, { confirmText: ' dana  lee ' });
  ok('the name typed: deleted', good.statusCode === 200 && good.body.card.status === 'done' && !(await contactsNow()).some(c => c.name === 'Dana Lee'), good.body);
  ok('  the result names the contact, for the page (supplier-contact, turf)', good.body.card.result.touched && good.body.card.result.touched.kind === 'supplier-contact'
    && good.body.card.result.touched.divisions.join() === 'turf', good.body.card.result);
  ok('  Undo is offered (an admin may save the contact again)', good.body.card.result.undo.offered, good.body.card.result.undo);
  const u = await undo('alex.r', card);
  const uc = u.body.card ? await confirm('alex.r', u.body.card) : null;
  ok('  and brings Dana Lee back', uc && uc.body.card.status === 'done' && (await contactsNow()).some(c => c.name === 'Dana Lee'), uc && uc.body);
}

async function questions() {
  section('Questions on the panel offer nothing');
  script = null;
  for (const m of ['what deadlines are coming up?', 'how do I add a contact?', 'how does procurement work?', 'who is the contact for Northwind Rebar?',
    'Do we have a lead time set for the rebar?']) {
    await ask('alex.r', { message: m, renders: PANEL, listens: TRACKER });
    ok(`"${m}": no change tools`, sent.length > 0 && offered().length === 0, offered());
  }
  await ask('lee.k', { message: 'set the SCA status on the Rebar #4 line to Executed', renders: PANEL, listens: TRACKER });
  ok('a Turf level 1 on the Turf page\'s panel: no Procurement change (the list never widens a level)', sent.length > 0
    && !offered().some(n => /procurement/.test(n)), offered());
}

// ── The Fuel page's panel ───────────────────────────────────────────────────
async function fuelPanel() {
  section('The Fuel page\'s panel: only fuel changes');
  script = null;
  const ts = 'add 8 hours on Northfield for today to my timesheet';
  await ask('field.f', { message: ts, division: 'fuel', renders: PANEL, listens: FUEL });
  ok('a timesheet request on the Fuel page\'s panel: no change tools', sent.length > 0 && offered().length === 0, offered());
  ok('  and the model is told the change is made in the Mathis console or on its own page\'s panel', NOTE.test(told()) && /timesheet entries/.test(told())
    && /a page that shows fuel entries/.test(told()), told().slice(0, 1500));
  await ask('field.f', { message: ts, division: 'all', renders: CONSOLE });
  ok('  (the console offers the same login the timesheet tool, and says nothing of a panel)', offered().includes('propose_timesheet_entry') && !NOTE.test(told()), offered());
  const n = (await actionsOf('field.f')).length;
  script = forcesTool('propose_timesheet_entry', { date: TODAY, hours: 8, job: NF1 });
  const forced = await ask('field.f', { message: ts, division: 'fuel', renders: PANEL, listens: FUEL });
  const result = flat(sent[1] && sent[1].messages && sent[1].messages[sent[1].messages.length - 1]);
  ok('a timesheet tool the model calls anyway on that panel is refused, and no card is made', !(forced.body.proposals || []).length
    && (await actionsOf('field.f')).length === n && /There is no tool called propose_timesheet_entry here/.test(result), [forced.body.proposals, result.slice(0, 300)]);
  script = null;
  await ask('field.f', { message: 'add a fuel entry: truck 412, 38 gallons, today', division: 'fuel', renders: PANEL, listens: FUEL });
  ok('a fuel request on the Fuel page\'s panel: the fuel entry tool, fuel tools only, and no word of the console', offered().includes('propose_fuel_entry')
    && offered().every(n2 => /fuel/.test(n2)) && !NOTE.test(told()), offered());

  section('A page that lists Documents only');
  await ask('alex.r', { message: 'rename the file Geotech Report to Geotech Report Rev B', renders: PANEL, listens: ['doc'] });
  ok('a Documents request: Documents tools only', offered().length > 0 && offered().every(n2 => /document/.test(n2)), offered());
  await ask('alex.r', { message: 'add a deadline for the Northfield submittals on 1/15', renders: PANEL, listens: ['doc'] });
  ok('a deadline request: nothing, and the model is told where deadlines are changed', offered().length === 0 && NOTE.test(told()) && /deadlines/.test(told()), offered());
  await ask('alex.r', { message: 'add a deadline for the Northfield submittals on 1/15', renders: PANEL, listens: TRACKER });
  ok('  (the Turf page\'s panel offers the deadline tool)', offered().includes('propose_deadline') && !NOTE.test(told()), offered());
}

// ── The console and every other copy ───────────────────────────────────────
async function consoleAndOthers() {
  section('The console is offered every kind, as before');
  script = null;
  const phrases = ['set the SCA status on the Rebar #4 line to Executed', 'add a deadline for the Northfield submittals on 1/15',
    'add 8 hours on Northfield for today to my timesheet', 'delete the Dana Lee contact', 'make a PO for sand on Northfield Park – Field 1'];
  for (const m of phrases) {
    await ask('alex.r', { message: m, division: 'all', renders: CONSOLE });
    const now = offered();
    await ask('alex.r', { message: m, division: 'all', renders: M15 });
    const m15 = offered();
    await ask('alex.r', { message: m, division: 'all', renders: M12 });
    const m12 = offered();
    await ask('alex.r', { message: m, division: 'all', renders: M17 });
    const m17 = offered();
    ok(`"${m}": the console offers tools, and an m15, an m12 and an m16 or m17 console the same ones`, now.length > 0 && JSON.stringify(m15) === JSON.stringify(now)
      && JSON.stringify(m12) === JSON.stringify(now) && JSON.stringify(m17) === JSON.stringify(now), [now, m15, m12, m17]);
  }
  await ask('alex.r', { message: 'add 8 hours on Northfield for today to my timesheet', division: 'all', renders: CONSOLE });
  ok('the console\'s timesheet request is offered the timesheet tool (no list, no panel note)', offered().includes('propose_timesheet_entry') && !NOTE.test(told()), offered());

  section('Every other copy');
  await ask('alex.r', { message: 'set the SCA status on the Rebar #4 line to Executed', renders: OLD, turnId: null });
  ok('a panel on a page with no list (an old page, or an old widget): no claim, no tools, told to use the console', offered().length === 0
    && /This screen cannot prepare changes/.test(told()), offered());
  await ask('alex.r', { message: 'set the SCA status on the Rebar #4 line to Executed', renders: OLD, listens: TRACKER });
  ok('  a list sent without the claim grants nothing', offered().length === 0, offered());
  await ask('alex.r', { message: 'set the SCA status on the Rebar #4 line to Executed', renders: M17_PANEL, turnId: null });
  ok('  the panel of the m16 or m17 widget (it claims previews, never action) on a page that lists what it reads again: no tools', offered().length === 0
    && /This screen cannot prepare changes/.test(told()), offered());
  await ask('alex.r', { message: 'file the attached quote on PO-0042', division: 'all', renders: CONSOLE });
  const consoleFiles = offered().filter(n => /attach_to_purchase_order|file_to_documents/.test(n));
  await ask('alex.r', { message: 'file the attached quote on PO-0042', renders: PANEL.concat(['files']), listens: TRACKER });
  ok('the panel is never offered the filing tools, even claiming files (the console is)', consoleFiles.length > 0
    && !offered().some(n => /attach_to_purchase_order|file_to_documents/.test(n)), [consoleFiles, offered()]);
  await ask('alex.r', { message: 'set the SCA status on the Rebar #4 line to Executed', renders: PANEL, listens: [] });
  ok('a panel whose list is empty: no tools, and told where the change is made', offered().length === 0 && NOTE.test(told())
    && /Procurement rows/.test(told()), [offered(), told().slice(0, 600)]);
  await ask('alex.r', { message: 'set the SCA status on the Rebar #4 line to Executed', renders: PANEL, listens: ['every-record', 'payroll-everything'] });
  ok('a panel listing only names the server does not know: no tools', offered().length === 0, offered());
  await ask('alex.r', { message: 'set the SCA status on the Rebar #4 line to Executed', renders: PANEL, listens: ['every-record', 'procurement'] });
  ok('  beside a known one, that one counts', offered().includes('propose_procurement_row_change') && offered().every(n => /procurement/.test(n)), offered());
}

(async () => {
  try {
    await setUp();
    await seed();
    await turfPanel();
    await turfPanelDelete();
    await questions();
    await fuelPanel();
    await consoleAndOthers();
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
