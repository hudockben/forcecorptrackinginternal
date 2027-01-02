#!/usr/bin/env node
'use strict';
/**
 * Mathis and the job cards' two lists (F0), against a real Postgres: Manage
 * Lists' Field Types, which the Field Type on a Turf or Paving job's card
 * offers (Project Details) as Daily Tracking's rows do, and Manage Lists'
 * Scope of Work, which the card's Scope of Work offers (Turf and Paving
 * only). api/lib/mathis-actions/kinds/lists.js (list.entry.add / .delete /
 * .restore) and intent.js (the pick-list family's words and its delete's
 * container).
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-mathis-card-lists-sql.js
 *      (schema applied: auth-schema.sql then neon-schema.sql)
 *
 * Driven through the real handlers, in-process: api/ai/mathis.js with a
 * stand-in model (it never reaches the network; the key below is a
 * placeholder the stub ignores), api/ai/mathis-actions.js, and the page's own
 * endpoint (POST /api/data/<key>, api/lib/list-entries.js) with the neon
 * driver swapped for this pool.
 *
 * Covers: the Field Types cards' words by division (an add: Daily Tracking
 * rows will offer it, and in Turf and Paving the job cards' Field Type on
 * pages opened since the 22 December update; a delete: the jobs and rows
 * that hold it keep it, a job card showing it "(not on the list)"); the job
 * or project field types, the field types for jobs and the Field Type
 * dropdown on the job card are Field Types, and nothing reaches the
 * project_field_types list PR 664 first used; one job's own Field Type opens
 * no list delete, however the job is named (its number, a name before "job",
 * "this job") or the box itself is said with no value ("remove the field
 * type from the Marigold job"); and the same for a job's scopes of work. The
 * Scope of Work: T1 who may at each tier in each
 * division (level 3, admin and platform in Turf and Paving; level 2 and
 * sales refused; Kiewit Pinetree and Mansio refused in words once access is
 * checked, a login without access told that first); T2 each tier's card
 * fields; T3 the card equal to what is stored; T4 stale; T5 one write for a
 * double confirm, its receipt under the card's rid; T6 Undo (an add's is the
 * typed delete, a delete's the restore, within 24 hours only); a delete
 * leaves every job's Scope of Work as it is, and says so; no rename from
 * chat; the page told the lists changed; T7 which turns are offered the
 * tools ("add X to the scope of work", the scope of work list, dropdown,
 * choices or options, and "the scopes of work" open the list; "remove X from
 * the scope of work" alone, a job's own scope and a bare "scope" do not);
 * T9 the readers; and guards: every kind, tool and intent reading before F0
 * is as it was (against the commit before the one that taught kinds/lists.js
 * the Scope of Work, found from the history).
 *
 * Fails on the code before F0 (e62aa17b): Mathis knew no Scope of Work list
 * (a card for it was refused, "Name the list"), the chat opened nothing for
 * its words, the Field Types cards said nothing of the job cards, and a value
 * taken off "the Field Type dropdown on the job card" opened no delete.
 */

const fs     = require('fs');
const path   = require('path');
const { yieldsToQuarryWords } = require('./lib/quarry-words-aside');
const Module = require('module');
const { execFileSync } = require('child_process');
const { Pool } = require('pg');

const ROOT = path.resolve(__dirname, '..');
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'mathis-card-lists-secret';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://stub/neondb';
// The model is stubbed below; this placeholder only gets the handler past its
// "configured?" check. Nothing here reaches the network.
process.env.ANTHROPIC_API_KEY = 'sk-ant-test-stub';

const pool = new Pool({ connectionString: URL_, max: 8 });
const statements = [];
const makeSql = c => async (strings, ...values) => {
  if (typeof strings === 'string') return c.query(strings, values[0] || []).then(r => r.rows);
  let text = '';
  strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
  statements.push({ text, values });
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
const registry = require(path.join(ROOT, 'api/lib/mathis-actions/registry.js'));
const rowKinds = require(path.join(ROOT, 'api/lib/mathis-actions/kinds'));
const intent   = require(path.join(ROOT, 'api/lib/mathis-actions/intent.js'));
const LE       = require(path.join(ROOT, 'api/lib/list-entries.js'));
const LK       = require(path.join(ROOT, 'api/lib/mathis-actions/kinds/lists.js'));
const dataH    = require(path.join(ROOT, 'api/data/[key].js'));
const actHandler = require(path.join(ROOT, 'api/ai/mathis-actions.js'));
const askHandler = require(path.join(ROOT, 'api/ai/mathis.js'));
const { readDivisionLists } = require(path.join(ROOT, 'api/lib/division-lists.js'));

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

const SOW = 'scope_of_work';
// The list PR 664 first gave the job card's Field Type, which Mathis does not offer.
const GONE = 'project_field_types';
const CO = 'MATHCLTEST';
const S = key => `${CO}:${key}`;
const TOKENS = {};
const IDS = {};
const TODAY = '2026-12-22';
const DIVS = ['turf', 'paving', 'kiewit', 'mansio'];
const KEY = { turf: 'fct_lists', paving: 'fct_paving_lists', kiewit: 'fct_kiewit_lists', mansio: 'fct_mansio_lists' };
const DLABEL = { turf: 'Turf Management', paving: 'Paving', kiewit: 'Kiewit Pinetree', mansio: 'Kiewit Mansio' };
const TIERS = ['sales', 'level1', 'level2', 'level3', 'admin', 'no_access'];

async function cleanUp() {
  for (const t of ['record_tombstones', 'record_tombstone_rejects']) await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]).catch(() => {});
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM mathis_action_items WHERE action_id IN (SELECT id FROM mathis_actions WHERE company_code = $1)', [CO]);
  await q('DELETE FROM mathis_action_log WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_actions WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_messages WHERE thread_id IN (SELECT id FROM mathis_threads WHERE company_code = $1)', [CO]);
  await q('DELETE FROM mathis_threads WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_usage WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM mathis_gaps WHERE company_code = $1', [CO]).catch(() => {});
  for (const t of ['employees', 'equipment_list', 'equipment_aliases', 'suppliers']) await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]).catch(() => {});
  await q('DELETE FROM users WHERE company_code = $1', [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}

// One login per tier in each division, a login holding admin in all four, a
// platform admin, an account role of admin holding no Turf role, and a Turf
// level 3 who is level 1 in Paving.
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
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Marigold Card Lists Co', '{turf,paving,kiewit,mansio}')", [CO]);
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
let ridN = 0;
const pagePost = (as, key, ops, extra) => quiet(() => call(dataH, 'POST', `/api/data/${key}?key=${key}`,
  Object.assign({ rid: `pagecl${process.pid}.${++ridN}`, ops }, extra || {}), as));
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
const turnId = () => `cl-${Date.now().toString(36)}-${++turnSeq}`;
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
const M18 = ['files', 'multi'];
const confirm = (user, card, extra) => quiet(() => act('POST', '/api/ai/mathis-actions', Object.assign({ op: 'confirm', id: card.id, thread: card.thread, caps: M18 }, extra || {}), user));
const undo = (user, card) => quiet(() => act('POST', '/api/ai/mathis-actions', { op: 'undo', id: card.id, thread: card.thread, caps: M18 }, user));
const cancel = (user, card) => card ? act('POST', '/api/ai/mathis-actions', { op: 'cancel', id: card.id, thread: card.thread, caps: M18 }, user) : null;
async function logOf(id) { return q('SELECT event, detail FROM mathis_action_log WHERE action_id = $1 ORDER BY id', [id]); }
async function age(card, hours) { await q(`UPDATE mathis_actions SET finished_at = NOW() - make_interval(hours => $2::int) WHERE id = $1`, [card.id, hours]); }
async function fresh() {
  await q(`UPDATE mathis_action_log SET created_at = created_at - INTERVAL '2 hours'
           WHERE company_code = $1 AND event IN ('proposed', 'confirmed', 'refused', 'stale')`, [CO]);
}
const rowsOf = card => (card.blocks || []).flatMap(b => b.rows || []);
const blockRow = (card, key) => rowsOf(card).find(r => r.key === key) || null;
const rowKeys = card => rowsOf(card).map(r => r.key);
const sectionText = (card, key) => (((card.sections || []).find(s => s.key === key) || {}).items || []).join('\n');
const executedOnce = async id => (await logOf(id)).filter(e => e.event === 'executed').length === 1;
const undoOffered = c => Boolean(c && c.body && c.body.card && c.body.card.result && c.body.card.result.undo && c.body.card.result.undo.offered);
const isCard = r => Boolean(r && r.card && r.card.status === 'proposed');
const done = c => Boolean(c && c.body && c.body.card && c.body.card.status === 'done');

// ── The lists, and a job holding one of each ───────────────────────────────

const LISTS = d => Object.assign({
  field_types: ['Natural', 'Synthetic', 'Hybrid'],
  job_classes: ['Laborer', 'Operator'],
  infill_types: ['Crumb rubber'],
  employees: [{ name: 'Wren Okafor', job_class: 'Laborer', prevailing_rate: 48, non_prevailing_rate: 30 }],
  equipment: [{ name: 'Loader 7', unit_cost: 85 }],
  cost_codes: [{ value: '02-100', description: 'Excavation' }],
  suppliers: [{ name: 'Acme Sand' }],
}, ['turf', 'paving'].includes(d) ? { [SOW]: ['Tear Out and Replace', 'Full Conversion', 'Resurface'] } : {});
const SOW0 = ['Tear Out and Replace', 'Full Conversion', 'Resurface'];
const JOB = d => ({ id: `cl-${d}-1`, 'project-name': 'Marigold Hollow Fields', 'job-number': '26-777', status: 'In Progress',
  'field-type': 'Hybrid', 'scope-of-work': 'Resurface', scope: 'Resurface the infield and add two goals' });
const JOB_KEY = d => (d === 'turf' ? 'fct_project_' : 'fct_paving_project_') + `cl-${d}-1`;
async function seedAll() {
  for (const d of DIVS) await seedKey(KEY[d], LISTS(d));
  for (const d of ['turf', 'paving']) await seedKey(JOB_KEY(d), JOB(d));
}
const goneNowhere = async () => { for (const d of DIVS) if (Object.prototype.hasOwnProperty.call((await blob(KEY[d])) || {}, GONE)) return false; return true; };

// ── Wiring ──────────────────────────────────────────────────────────────────

const LIST_TOOLS = ['propose_list_entry', 'propose_list_entry_change', 'propose_list_entry_delete'];
const BEFORE = ['employees', 'equipment', 'cost_codes', 'field_types', 'job_classes', 'infill_types'];
async function wiring() {
  section('Wiring: the Manage Lists tools know the Scope of Work, after Field Types; nothing of project_field_types');
  const tools = registry.ROW_TOOLS.filter(t => LIST_TOOLS.includes(t.name));
  const listProp = t => (t.schema(DIVS).properties || {}).list || {};
  ok('the three Manage Lists tools take scope_of_work, after field_types, the other lists in their order', tools.length === 3 && tools.every(t => same(listProp(t).enum,
    ['employees', 'equipment', 'cost_codes', 'field_types', SOW, 'job_classes', 'infill_types'])), tools.map(t => listProp(t).enum));
  ok('…the list\'s own sentence first, as before, then the two job card lists\' words', tools.every(t => {
    const w = listProp(t).description || '';
    return w.startsWith('The Manage Lists list: employees, equipment (machines), cost_codes, field_types, job_classes or infill_types. ')
      && /field_types is also the choices for a job card's Field Type \(the job or project field types, the Field Type dropdown on the job card\)/.test(w)
      && /scope_of_work is Turf's and Paving's Scope of Work: the choices for a job card's Scope of Work/.test(w)
      && /never a job's own Project Scope \/ Description/.test(w);
  }), listProp(tools[0]).description);
  ok('(guard) no tool names project_field_types', !registry.ROW_TOOLS.some(t => flat(t.schema(DIVS)).includes(GONE) || (t.description || '').includes(GONE)));
  ok('kinds/lists.js names the list as Manage Lists\' tab keeps it, Turf and Paving only', LK.SOW === SOW && same(LK.CARD_DIVISIONS, ['turf', 'paving'])
    && LK.MANAGE.includes(SOW) && !LK.MANAGE.includes(GONE) && LE.LIST_SHAPES[SOW] && LE.LIST_SHAPES[SOW].kind === 'strings', LK.MANAGE);
  ok('(guard) no new kind, tool or family: the Scope of Work is list.entry.* cards of the pick-list family', ['list.entry.add', 'list.entry.delete', 'list.entry.restore']
    .every(k => rowKinds.spec(k).family === 'pick-list') && !registry.ROW_TOOLS.some(t => /scope|project_field/.test(t.name)));
}

// ── Field Types: the cards' words by division; nothing of project_field_types

async function fieldTypes() {
  section('Field Types: the add and delete cards say where it is offered and who keeps it, by division');
  await seedAll();
  for (const d of DIVS) {
    await fresh();
    const a = await propose(`${d}.admin`, 'propose_list_entry', { division: DLABEL[d], list: 'field_types', name: 'Clay' }, { message: `add Clay to the field types in ${DLABEL[d]}` });
    const after = isCard(a) ? sectionText(a.card, 'afterwards') : '';
    const card = ['turf', 'paving'].includes(d);
    ok(`${d}: add, a green card on Field Types; Afterwards: Manage Lists lists it, ${card ? 'Daily Tracking rows and the job cards\' Field Type (pages opened since the 22 December update) offer it'
      : 'Daily Tracking rows offer it, nothing of job cards'}`, isCard(a) && a.card.title === 'Add to Field Types · Clay' && !a.card.danger
      && after.split('\n')[0] === `Manage Lists in ${DLABEL[d]} lists it`
      && (card ? after.split('\n').includes(`Daily Tracking rows in ${DLABEL[d]} will offer it, and so will the job cards' Field Type on pages opened since the 22 December update`)
        : after.split('\n').includes(`Daily Tracking rows in ${DLABEL[d]} will offer it`) && !/job card/i.test(after))
      && /^Undo/m.test(after), a.error || after);
    if (a.card) await cancel(`${d}.admin`, a.card);
    await fresh();
    const r = await propose(`${d}.admin`, 'propose_list_entry_delete', { division: DLABEL[d], list: 'field_types', entry: 'Hybrid' }, { message: `delete Hybrid from the field types in ${DLABEL[d]}` });
    const stays = isCard(r) ? sectionText(r.card, 'stays') : '';
    ok(`${d}: delete, red and typed on its own card; Stays: ${card ? 'the jobs and Daily Tracking rows that hold it keep it, job cards show it "(not on the list)"' : 'the Daily Tracking rows that hold it keep it'}`,
      isCard(r) && r.card.title === 'Delete from Field Types · Hybrid' && r.card.danger === true && r.card.confirm.typed === 'Hybrid'
      && stays === (card ? 'Jobs and Daily Tracking rows whose Field Type is Hybrid keep it; job cards on pages opened since the 22 December update show it as "Hybrid (not on the list)"'
        : 'Daily Tracking rows whose Field Type is Hybrid keep it'), r.error || stays || (r.card && r.card.sections));
    if (r.card) await cancel(`${d}.admin`, r.card);
  }
  const p = await propose('turf.admin', 'propose_list_entry_delete', { list: 'field_types', entry: 'Hybrid' }, { message: 'Remove Hybrid from the Field Type dropdown on the job card' });
  const c = isCard(p) ? await confirm('turf.admin', p.card, { confirmText: 'Hybrid' }) : null;
  ok('(guard) the Field Type dropdown on the job card: Field Types\' delete; confirmed, off Turf\'s Field Types, the job keeps Hybrid', done(c)
    && same(await listOf('turf', 'field_types'), ['Natural', 'Synthetic']) && (await blob(JOB_KEY('turf')))['field-type'] === 'Hybrid', p.error || (c && c.body));

  section('Field Types: the job or project field types are Field Types; nothing reaches project_field_types');
  await seedAll();
  for (const message of ['add Gopher Polo to the project field types', 'add Gopher Polo to the job field types', 'add Gopher Polo as a field type for jobs',
    'add Gopher Polo to the Field Type dropdown on the job card']) {
    await fresh();
    const r = await propose('turf.admin', 'propose_list_entry', { list: 'field_types', name: 'Gopher Polo' }, { message });
    ok(`(guard) "${message}" (the model: field_types): a card on Field Types`, isCard(r) && r.card.title === 'Add to Field Types · Gopher Polo'
      && blockRow(r.card, 'list').after === 'Field Types', r.error || (r.card && r.card.title));
    if (r.card) await cancel('turf.admin', r.card);
  }
  for (const [tool, input] of [['propose_list_entry', { list: GONE, name: 'Gopher Polo' }], ['propose_list_entry_delete', { list: GONE, entry: 'Hybrid' }],
    ['propose_list_entry_change', { list: GONE, entry: 'Hybrid', new_name: 'Box Hybrid' }]]) {
    const r = await propose('turf.admin', tool, input, { message: 'change the project field types' });
    ok(`(guard) the model names ${GONE} (${tool}): no card, not one of the lists the tool takes`, !isCard(r) && !r.card
      && /input\.list is not one of the allowed values/.test(r.error || ''), r.error || (r.card && r.card.status));
  }
  // Past the tool's shape (the builder called as it is), the list named is one the tools offer.
  const named = await LK.BUILDERS.propose_list_entry({ authz: await authzOf('turf.admin'), sql: pool_sql, typed: ['add Gopher Polo'], today: TODAY }, { list: GONE, name: 'Gopher Polo' }).catch(e => ({ error: e.message }));
  ok('the builder asked for a list it does not keep: told to name one, scope_of_work among them', named && named.error
    === 'Name the list: employees, equipment, cost_codes, field_types, job_classes, infill_types or scope_of_work.', named);
  ok('(guard) …and no division\'s lists hold a project_field_types list', await goneNowhere());
}

// ── T1: who may change the Scope of Work, at each tier in each division ────

const ASKS = {
  add: d => ['propose_list_entry', { division: DLABEL[d], list: SOW, name: 'Comet Resurface' }, `add Comet Resurface to the scope of work list in ${DLABEL[d]}`],
  delete: d => ['propose_list_entry_delete', { division: DLABEL[d], list: SOW, entry: 'Resurface' }, `delete Resurface from the scopes of work in ${DLABEL[d]}`],
};
const TIER_SEEN = {};
const REFUSED_WORDS = /level 3 and admin only|do not have access/;
// The card layer adds its own "Nothing was prepared." after a refusal.
const NO_LIST = d => new RegExp(`^${DLABEL[d]}'s job cards have no Scope of Work, so there is no Scope of Work list to change there\\.(?: Nothing was prepared\\.)?$`);

async function whoMay() {
  section('T1: who may change the Scope of Work (level 3, admin and platform in Turf and Paving; Kiewit Pinetree and Mansio have no such list)');
  await seedAll();
  for (const [what, ask] of Object.entries(ASKS)) {
    TIER_SEEN[what] = {};
    for (const d of DIVS) {
      TIER_SEEN[what][d] = {};
      const [tool, input, message] = ask(d);
      for (const who of TIERS.map(t => `${d}.${t}`).concat(['plat.a'])) {
        await fresh();
        const tier = who === 'plat.a' ? 'platform' : who.split('.')[1];
        const r = await propose(who, tool, input, { message });
        TIER_SEEN[what][d][tier] = isCard(r) ? 'card' : 'refused';
        if (['turf', 'paving'].includes(d)) {
          if (['level3', 'admin', 'platform'].includes(tier)) ok(`${what} ${d} ${tier}: a card on the Scope of Work`, isCard(r) && blockRow(r.card, 'list')
            && blockRow(r.card, 'list').after === 'Scope of Work', r.error || (r.card && { status: r.card.status, needs: r.card.needs }));
          else ok(`${what} ${d} ${tier}: no card, refused in words`, !isCard(r) && !r.card && REFUSED_WORDS.test(r.error || ''), r.error || (r.card && r.card.status));
        } else if (tier === 'no_access' || tier === 'sales') {
          // No access is said first (a sales setting outside Turf and Paving is no access: the owner's call).
          ok(`${what} ${d} ${tier}: refused, no access (said before anything of the list)`, !isCard(r) && /do not have access/.test(r.error || '')
            && !/Scope of Work/.test(r.error || ''), r.error);
        } else {
          ok(`${what} ${d} ${tier}: refused in words, the division's job cards have no Scope of Work (nothing changed)`, !isCard(r) && NO_LIST(d).test(r.error || ''),
            r.error || (r.card && r.card.status));
        }
        if (r.card) await cancel(who, r.card);
      }
    }
  }
  ok('(guard) …and Kiewit\'s and Mansio\'s lists untouched (no Scope of Work made there)', !((await blob(KEY.kiewit)) || {})[SOW] && !((await blob(KEY.mansio)) || {})[SOW]);
  await fresh();
  const kn = await propose('kiewit.admin', 'propose_list_entry', { list: SOW, name: 'Comet Resurface' }, { message: 'add Comet Resurface to the scope of work list' });
  ok('a Kiewit admin, no division named: refused with the same words', !isCard(kn) && NO_LIST('kiewit').test(kn.error || ''), kn.error || (kn.card && kn.card.needs));
  const many = await propose('all.admin', 'propose_list_entry', { list: SOW, name: 'Comet Resurface' }, { message: 'add Comet Resurface to the scope of work list' });
  const choices = many.card && many.card.needs ? flat(many.card.needs) : '';
  ok('an admin of all four, no division named: asked Turf or Paving only', many.card && many.card.status === 'needs' && /Turf Management/.test(choices)
    && /Paving/.test(choices) && !/Kiewit/.test(choices), many.error || choices);
  if (many.card) await cancel('all.admin', many.card);
  const one = await propose('all.admin', 'propose_list_entry_delete', { list: SOW, entry: 'Resurface' }, { message: 'delete Resurface from the scopes of work' });
  ok('…a delete of a scope both hold: asked Turf or Paving too', one.card && one.card.status === 'needs' && !/Kiewit/.test(flat(one.card.needs)), one.error || (one.card && one.card.needs));
  if (one.card) await cancel('all.admin', one.card);
  const ra = await propose('role.admin', ...ASKS.add('turf').slice(0, 2), { message: ASKS.add('turf')[2] });
  ok('an account role of admin with no Turf role: refused Turf (the division check first)', !isCard(ra) && /do not have access to Turf Management/.test(ra.error || ''), ra.error);
  const mx = await propose('mixed', ...ASKS.add('paving').slice(0, 2), { message: ASKS.add('paving')[2] });
  ok('Turf level 3 who is level 1 in Paving: refused Paving\'s', !isCard(mx) && /level 3 and admin only/.test(mx.error || ''), mx.error);
  const mt = await propose('mixed', ...ASKS.add('turf').slice(0, 2), { message: ASKS.add('turf')[2] });
  ok('…and given Turf\'s', isCard(mt), mt.error);
  if (mt.card) await cancel('mixed', mt.card);

  section('T1: the endpoint refuses the same calls by LIST_LEVELS (its Manage Lists row)');
  let r = await pagePost('turf.level2', KEY.turf, [{ op: 'add', list: SOW, entry: 'Comet Resurface' }]);
  ok('(guard) a scope of work added at level 2: 403 with the page\'s words', r.statusCode === 403 && /Manage Lists is changed by level 3 and admin only/.test(r.body.detail || ''), [r.statusCode, r.body]);
  r = await pagePost('paving.sales', KEY.paving, [{ op: 'remove', list: SOW, match: 'resurface' }]);
  ok('(guard) …removed at sales: 403', r.statusCode === 403, [r.statusCode, r.body]);
  await seedAll();
}

// ── The Scope of Work cards: add, delete, Undo ─────────────────────────────

async function addCard() {
  section('list.entry.add on the Scope of Work (Turf, level 3)');
  await seedAll();
  const p = await propose('turf.level3', 'propose_list_entry', { list: SOW, name: 'Comet Resurface' }, { message: 'add Comet Resurface to the scope of work' });
  ok('a green card, not typed', isCard(p) && !p.card.danger && !(p.card.confirm && p.card.confirm.typed), p.error || (p.card && p.card.confirm));
  if (!isCard(p)) return;
  const c0 = p.card;
  ok('  C: titled by the list as Manage Lists\' tab names it; the list and the new scope of work', c0.title === 'Add to Scope of Work · Comet Resurface'
    && same(rowKeys(c0), ['list', 'entry']) && blockRow(c0, 'entry').after === 'Comet Resurface' && blockRow(c0, 'entry').label === 'Scope of work', rowsOf(c0));
  ok('  Afterwards: Manage Lists lists it; the job cards\' Scope of Work will offer it; Undo deletes it again', same(sectionText(c0, 'afterwards').split('\n').slice(0, 2),
    ['Manage Lists in Turf Management lists it', 'Job cards\' Scope of Work in Turf Management will offer it']) && /^Undo .*deletes it again$/m.test(sectionText(c0, 'afterwards')),
  sectionText(c0, 'afterwards'));
  ok('  no dollar amount on the card', !/\$/.test(flat({ blocks: c0.blocks, sections: c0.sections, notes: c0.notes })));
  ok('  nothing written before the confirm', !(await listOf('turf', SOW)).includes('Comet Resurface'));
  const w0 = listWrites();
  const [c1, c2] = await Promise.all([confirm('turf.level3', c0), confirm('turf.level3', c0)]);
  ok('T5: two confirms at once: both done, written once', done(c1) && done(c2) && await executedOnce(c0.id) && listWrites() - w0 === 1,
    [c1.statusCode, c1.body.card && c1.body.card.status, c2.body.card && c2.body.card.status, listWrites() - w0]);
  ok('T3: stored as the card said, last on the Scope of Work; Field Types untouched', same(await listOf('turf', SOW), SOW0.concat(['Comet Resurface']))
    && same(await listOf('turf', 'field_types'), ['Natural', 'Synthetic', 'Hybrid']), [await listOf('turf', SOW), await listOf('turf', 'field_types')]);
  const rec = await receiptOf(`mathis.${c0.id}`);
  ok('  one request, its receipt named for the card (rid mathis.<card id>), via mathis', rec && rec.via === 'mathis' && rec.scope === 'fct_lists', rec);
  const res = c1.body.card.result || {};
  ok('  R: the page is told the lists changed (lists, turf, scope_of_work)', same(res.touched, { kind: 'lists', divisions: ['turf'], ids: [SOW] }), res.touched);
  ok('  the result says it, Undo offered', /Added Comet Resurface to Scope of Work in Turf Management/.test(res.message || '') && undoOffered(c1), res);
  ok('  the job\'s own Scope of Work and Project Scope / Description as they were', (await blob(JOB_KEY('turf')))['scope-of-work'] === 'Resurface'
    && (await blob(JOB_KEY('turf'))).scope === JOB('turf').scope);
  const u = await undo('turf.level3', c0);
  const uc = u.body && u.body.card;
  ok('T6: its Undo is the delete card, typed, red', u.statusCode === 200 && uc && uc.kind === 'list.entry.delete' && uc.danger === true
    && uc.confirm.typed === 'Comet Resurface' && /^Undo: /.test(uc.title || ''), [u.statusCode, uc && { kind: uc.kind, confirm: uc.confirm, title: uc.title }, u.body && u.body.error]);
  if (uc) {
    uc.thread = c0.thread;
    const n1 = await confirm('turf.level3', uc);
    ok('  confirmed without the typed name: refused, nothing removed', !done(n1) && (await listOf('turf', SOW)).includes('Comet Resurface'), [n1.statusCode, n1.body && n1.body.error]);
    const n2 = await confirm('turf.level3', uc, { confirmText: 'comet  resurface' });
    ok('  typed (any case and spacing): removed', done(n2) && !(await listOf('turf', SOW)).includes('Comet Resurface'), [n2.statusCode, n2.body && (n2.body.error || n2.body.card.status)]);
  }
  const dup = await propose('paving.admin', 'propose_list_entry', { list: SOW, name: 'full conversion' }, { message: 'add full conversion to the scope of work options' });
  ok('a scope already on the list: no card, said', !isCard(dup) && /already on the Scope of Work list/.test(dup.error || ''), dup.error);
  const fresh2 = await propose('paving.admin', 'propose_list_entry', { list: SOW, name: 'Comet Resurface' }, { message: 'add Comet Resurface to the scopes of work' });
  const fc = isCard(fresh2) ? await confirm('paving.admin', fresh2.card) : null;
  ok('Paving: added at the end of Paving\'s Scope of Work, Turf\'s untouched', done(fc) && same(await listOf('paving', SOW), SOW0.concat(['Comet Resurface']))
    && same(await listOf('turf', SOW), SOW0), fresh2.error || (fc && fc.body));
  ok('  its Afterwards names Paving', isCard(fresh2) && sectionText(fresh2.card, 'afterwards').split('\n').includes('Job cards\' Scope of Work in Paving will offer it'),
    isCard(fresh2) && sectionText(fresh2.card, 'afterwards'));
}

async function deleteCard() {
  section('list.entry.delete on the Scope of Work: red and typed; jobs keep their Scope of Work; Undo puts it back where it was');
  await seedAll();
  const p = await propose('turf.admin', 'propose_list_entry_delete', { list: SOW, entry: 'Resurface' }, { message: 'Remove Resurface from the Scope of Work dropdown' });
  ok('a red card on its own, asking for "Resurface"', isCard(p) && p.card.danger === true && p.card.confirm.typed === 'Resurface' && p.card.confirm.label === 'Delete'
    && p.card.title === 'Delete from Scope of Work · Resurface', p.error || (p.card && { title: p.card.title, confirm: p.card.confirm }));
  if (!isCard(p)) return;
  ok('  Stays: jobs whose Scope of Work is Resurface keep it, shown "(not on the list)"', sectionText(p.card, 'stays')
    === 'Jobs whose Scope of Work is Resurface keep it; their job card shows it as "Resurface (not on the list)"', sectionText(p.card, 'stays') || (p.card.sections || []).map(s => s.key));
  let c = await confirm('turf.admin', p.card);
  ok('  confirmed without the name: refused, nothing removed', !done(c) && (await listOf('turf', SOW)).includes('Resurface'), [c.statusCode, c.body && c.body.error]);
  c = await confirm('turf.admin', p.card, { confirmText: 'Full Conversion' });
  ok('  another name typed: refused', !done(c) && (await listOf('turf', SOW)).includes('Resurface'), [c.statusCode, c.body && c.body.error]);
  c = await confirm('turf.admin', p.card, { confirmText: 'resurface' });
  const t = await tombOf(`fct_lists/${SOW}`, 'resurface');
  ok('  typed: removed, a tombstone holding it and the entry before it', done(c) && same(await listOf('turf', SOW), ['Tear Out and Replace', 'Full Conversion'])
    && t && t.reason === 'deleted' && t.snapshot === 'Resurface' && t.parent_id === 'full conversion' && t.via === 'mathis', [c.body.card && c.body.card.status, t]);
  ok('  the jobs whose Scope of Work it was keep it (Turf\'s and Paving\'s)', (await blob(JOB_KEY('turf')))['scope-of-work'] === 'Resurface'
    && (await blob(JOB_KEY('paving')))['scope-of-work'] === 'Resurface');
  ok('  Paving\'s Scope of Work and Turf\'s Field Types untouched', same(await listOf('paving', SOW), SOW0)
    && same(await listOf('turf', 'field_types'), ['Natural', 'Synthetic', 'Hybrid']));
  ok('  R: the page is told the lists changed', same((c.body.card.result || {}).touched, { kind: 'lists', divisions: ['turf'], ids: [SOW] }), c.body.card.result);
  const u = await undo('turf.admin', p.card);
  const uc = u.body && u.body.card;
  ok('T6: Undo is a restore card with nothing to type', uc && uc.kind === 'list.entry.restore' && !(uc.confirm && uc.confirm.typed) && !uc.danger
    && /Put back on Scope of Work · Resurface$/.test(uc.title || ''), uc || u.body);
  if (uc) {
    uc.thread = p.card.thread;
    const cu = await confirm('turf.admin', uc);
    ok('  confirmed: back where it was', done(cu) && same(await listOf('turf', SOW), SOW0) && !(await tombOf(`fct_lists/${SOW}`, 'resurface')), cu.body);
  }
  // Undo within 24 hours only, and only while the list is as the card left it.
  await seedAll();
  const p2 = await propose('paving.level3', 'propose_list_entry_delete', { list: SOW, entry: 'Full Conversion' }, { message: 'delete Full Conversion from the scopes of work' });
  const c2 = isCard(p2) ? await confirm('paving.level3', p2.card, { confirmText: 'Full Conversion' }) : null;
  ok('(setup) Paving level 3 deletes Full Conversion', done(c2), p2.error || (c2 && c2.body));
  if (done(c2)) {
    await pagePost('paving.admin', KEY.paving, [{ op: 'add', list: SOW, entry: 'Full Conversion' }]);
    const u2 = await undo('paving.level3', p2.card);
    ok('T6: put back on the page since: Undo withdrawn', !(u2.statusCode === 200 && u2.body.card && u2.body.card.id !== p2.card.id), [u2.statusCode, u2.body && u2.body.error]);
  }
  await seedAll();
  const p3 = await propose('paving.level3', 'propose_list_entry_delete', { list: SOW, entry: 'Tear Out and Replace' }, { message: 'delete Tear Out and Replace from the scopes of work' });
  const c3 = isCard(p3) ? await confirm('paving.level3', p3.card, { confirmText: 'Tear Out and Replace' }) : null;
  if (done(c3)) {
    // The card and its tombstone, both as of 23 hours ago (the restore is
    // offered only for the tombstone the card's delete wrote, no later than it).
    // Both moved back by the same hours, so the tombstone stays no later than the card.
    const ageDelete = async hours => {
      await q(`UPDATE mathis_actions SET finished_at = finished_at - make_interval(hours => $2::int) WHERE id = $1`, [p3.card.id, hours]);
      await q(`UPDATE record_tombstones SET deleted_at = deleted_at - make_interval(hours => $3::int) WHERE company_code = $1 AND kind = 'list_entry' AND scope = $2`,
        [CO, `fct_paving_lists/${SOW}`, hours]);
    };
    await ageDelete(23);
    const at23 = await undo('paving.level3', p3.card);
    ok('T6: Undo still offered at 23 hours', at23.statusCode === 200 && at23.body.card && at23.body.card.kind === 'list.entry.restore', [at23.statusCode, at23.body && at23.body.error]);
    if (at23.body && at23.body.card) await cancel('paving.level3', Object.assign({}, at23.body.card, { thread: p3.card.thread }));
    await ageDelete(2);   // 25 hours in all
    const late = await undo('paving.level3', p3.card);
    ok('T6: Undo after 25 hours: refused, for the 24 hours', !(late.statusCode === 200 && late.body.card && late.body.card.id !== p3.card.id)
      && /24 hours/.test(flat(late.body)), [late.statusCode, late.body && late.body.error]);
  } else ok('(setup) Paving level 3 deletes Tear Out and Replace', false, p3.error || (c3 && c3.body));
}

async function noChange() {
  section('No rename or change of a scope of work from chat (Manage Lists renames it)');
  await seedAll();
  const r = await propose('turf.admin', 'propose_list_entry_change', { list: SOW, entry: 'Resurface', new_name: 'Full Resurface' }, { message: 'rename Resurface on the scope of work list to Full Resurface' });
  ok('a rename: refused, pointing to Manage Lists (jobs keep it by name)', !isCard(r) && /Mathis does not rename scopes of work from chat/.test(r.error || '')
    && /jobs keep them by name/.test(r.error || '') && /Rename it in Manage Lists/.test(r.error || ''), r.error);
  const s = await propose('turf.admin', 'propose_list_entry_change', { list: SOW, entry: 'Resurface', set: { description: 'x' } }, { message: 'change Resurface on the scope of work list' });
  ok('a change of anything else: refused, nothing written', !isCard(s) && /Mathis does not rename scopes of work from chat/.test(s.error || '') && same(await listOf('turf', SOW), SOW0), s.error);
  ok('the refusal names only jobs as keeping a scope of work (before: daily rows, timesheets and bid lines too, which never hold one)',
    !/daily rows|timesheets|bid lines/.test(r.error || '') && /on their cards' Scope of Work/.test(r.error || ''), r.error);
}

// ── T4 stale; T5 the same turn ─────────────────────────────────────────────

async function stale() {
  section('T4: the list changed on the page before the confirm');
  await seedAll();
  let p = await propose('turf.admin', 'propose_list_entry', { list: SOW, name: 'Comet Resurface' }, { message: 'add Comet Resurface to the scope of work' });
  await pagePost('turf.admin', KEY.turf, [{ op: 'add', list: SOW, entry: 'comet resurface' }]);
  let c = await confirm('turf.admin', p.card);
  ok('an add of a scope the page added since: stale, said, nothing added twice', c.body.card && c.body.card.status === 'stale'
    && (await listOf('turf', SOW)).filter(x => /comet resurface/i.test(x)).length === 1, [c.body.card && c.body.card.status, await listOf('turf', SOW)]);
  await seedAll();
  p = await propose('turf.admin', 'propose_list_entry_delete', { list: SOW, entry: 'Full Conversion' }, { message: 'delete Full Conversion from the scopes of work' });
  await pagePost('turf.admin', KEY.turf, [{ op: 'remove', list: SOW, match: 'full conversion' }]);
  c = await confirm('turf.admin', p.card, { confirmText: 'Full Conversion' });
  ok('a delete of a scope already deleted: done as already gone, nothing more deleted', done(c) && /already deleted/.test(flat(c.body.card.result))
    && same(await listOf('turf', SOW), ['Tear Out and Replace', 'Resurface']), [c.body.card && c.body.card.status, c.body.card && c.body.card.result]);
  await seedAll();
  p = await propose('turf.admin', 'propose_list_entry', { list: SOW, name: 'Comet Resurface' }, { message: 'add Comet Resurface to the scope of work' });
  await pagePost('turf.admin', KEY.turf, [{ op: 'add', list: 'field_types', entry: 'Clay' }]);
  c = await confirm('turf.admin', p.card);
  ok('another list changed since (Field Types): the write lands', done(c) && (await listOf('turf', SOW)).includes('Comet Resurface') && (await listOf('turf', 'field_types')).includes('Clay'),
    c.body.card && c.body.card.status);

  section('T5: the same turn is the same card');
  await seedAll();
  const tid = turnId();
  const a = await propose('turf.admin', 'propose_list_entry', { list: SOW, name: 'Comet Resurface' }, { message: 'add Comet Resurface to the scope of work', turnId: tid });
  const b = await propose('turf.admin', 'propose_list_entry', { list: SOW, name: 'Comet Resurface' }, { message: 'add Comet Resurface to the scope of work', turnId: tid, thread: a.thread });
  ok('the same turnId: the same card', isCard(a) && b.card && b.card.id === a.card.id, [a.card && a.card.id, b.card && b.card.id]);
  if (a.card) await cancel('turf.admin', a.card);
}

// ── T2: what each tier's card shows ─────────────────────────────────────────

async function tiers() {
  section('T2: a card shows only its tier\'s fields; below level 3 no card');
  await seedAll();
  const TIER_OF = { 'turf.level3': 'level3', 'turf.admin': 'admin', 'plat.a': 'platform' };
  for (const [what, ask] of Object.entries(ASKS)) {
    const [tool, input, message] = ask('turf');
    const K = what === 'add' ? 'list.entry.add' : 'list.entry.delete';
    for (const who of Object.keys(TIER_OF)) {
      await fresh();
      const r = await propose(who, tool, input, { message });
      const allow = rowKinds.spec(K).cardFields[TIER_OF[who]];
      ok(`${what} ${who}: every row and section in its tier's allow-list`, isCard(r) && rowKeys(r.card).every(k => allow.rows.includes(k))
        && (r.card.sections || []).every(x => allow.sections.includes(x.key)), r.error || (r.card && [rowKeys(r.card), (r.card.sections || []).map(x => x.key)]));
      if (r.card) await cancel(who, r.card);
    }
  }
  ok('(guard) no card fields for sales, level 1, level 2 or none', ['list.entry.add', 'list.entry.delete', 'list.entry.restore'].every(k => ['sales', 'level1', 'level2', 'none']
    .every(t => { const a = rowKinds.spec(k).cardFields[t] || { rows: [], sections: [] }; return !a.rows.length && !a.sections.length; })));
  ok('(guard) …and the delete\'s Stays section is one the delete card shows (level 3, admin, platform)', ['level3', 'admin', 'platform']
    .every(t => rowKinds.spec('list.entry.delete').cardFields[t].sections.includes('stays')));
}

// ── T7: which turns are offered these tools ─────────────────────────────────

const CONSOLE = ['query', 'library', 'open', 'action'];
async function ask(user, body) {
  sent.length = 0; callIndex = 0;
  return quiet(() => call(askHandler, 'POST', '/api/ai/mathis', Object.assign({ division: 'all' }, body), user));
}
const offered = () => (sent[0] && sent[0].tools || []).map(t => t.name).filter(n => /^propose_/.test(n));
const LIST_TOOL = /^propose_list_entry/;
// [words, login, tools wanted, tools not wanted (null: none of the list tools), a guard (reads so before F0 too)]
const CHAT = [
  // The Scope of Work list, by its words.
  ['add Comet Resurface to the scope of work', 'turf.admin', ['propose_list_entry'], ['propose_list_entry_delete']],
  ['add Comet Resurface to the scopes of work', 'paving.level3', ['propose_list_entry'], ['propose_list_entry_delete']],
  ['add Comet Resurface to the Scope of Work list in Paving', 'paving.admin', ['propose_list_entry'], ['propose_list_entry_delete']],
  ['add Comet Resurface to the scope of work choices', 'turf.admin', ['propose_list_entry'], ['propose_list_entry_delete']],
  ['add Comet Resurface to the scope of work options in Turf', 'turf.level3', ['propose_list_entry'], ['propose_list_entry_delete']],
  ['remove Resurface from the scopes of work', 'turf.admin', ['propose_list_entry_delete'], []],
  ['remove Resurface from the Scope of Work dropdown', 'paving.admin', ['propose_list_entry_delete'], []],
  ['delete Full Conversion from the scope of work list', 'turf.admin', ['propose_list_entry_delete'], []],
  // The singular alone is not the list (a job has one Scope of Work), nor a bare "scope", nor a job's own.
  ['remove Resurface from the scope of work', 'turf.admin', [], null, true],
  ['add Comet Resurface to the scope', 'turf.admin', [], null, true],
  ['remove Resurface from the scope', 'turf.admin', [], null, true],
  ['change the scope on the Marigold job', 'turf.admin', [], null, true],
  ['set the scope of work on the Marigold job to Full Conversion', 'turf.admin', [], null, true],
  ['add Comet Resurface to the scope of work on the Marigold job', 'turf.admin', [], null, true],
  ['what is the scope of work on the Marigold job?', 'turf.admin', [], null, true],
  // Field Types by the job card's words (before F0: no delete for the dropdown).
  ['add Gopher Polo to the job field types', 'turf.admin', ['propose_list_entry'], ['propose_list_entry_delete'], true],
  ['add Gopher Polo to the project field types', 'paving.level3', ['propose_list_entry'], ['propose_list_entry_delete'], true],
  ['add Gopher Polo as a field type', 'turf.admin', ['propose_list_entry'], ['propose_list_entry_delete'], true],
  ['add Gopher Polo to the field types for jobs', 'turf.admin', ['propose_list_entry'], ['propose_list_entry_delete'], true],
  ['Remove Hybrid from the Field Type dropdown on the job card', 'turf.admin', ['propose_list_entry_delete'], []],
  ['delete Hybrid from the Field Type box on the job cards', 'paving.admin', ['propose_list_entry_delete'], []],
  ['delete Hybrid from the project field types', 'turf.admin', ['propose_list_entry_delete'], [], true],
  ['delete Hybrid from the field types', 'turf.admin', ['propose_list_entry_delete'], [], true],
  // A job's own Field Type: not a value taken off the list.
  ['remove Hybrid from the Field Type on the Marigold job card', 'turf.admin', [], ['propose_list_entry_delete'], true],
  ["Remove Hybrid from the Marigold job's field type in Turf Management", 'turf.admin', [], ['propose_list_entry_delete'], true],
  ["Delete Hybrid from the job's field type", 'paving.admin', [], ['propose_list_entry_delete'], true],
  // …however it is said: the job by its number, by a name before "job", or the
  // box itself with no value. (Before: each was offered the list delete.)
  ['remove the Hybrid field type from the Pinwheel Park Field job in Turf Management', 'turf.admin', [], ['propose_list_entry_delete']],
  ['remove the field type from the Marigold job', 'turf.admin', [], ['propose_list_entry_delete']],
  ['delete the field type on the Marigold job', 'turf.admin', [], ['propose_list_entry_delete']],
  ['erase the field type on job MR-101', 'paving.admin', [], ['propose_list_entry_delete']],
  ["delete the Marigold job's field type", 'turf.admin', [], ['propose_list_entry_delete']],
  ['remove Hybrid as the field type on job MR-101', 'turf.admin', [], ['propose_list_entry_delete']],
  ['remove Hybrid from the field types for the Marigold job', 'turf.admin', [], ['propose_list_entry_delete']],
  ["remove Hybrid from MR-101's field types", 'turf.admin', [], ['propose_list_entry_delete']],
  ['remove the field type for Marigold Park', 'turf.admin', [], ['propose_list_entry_delete']],
  ["remove Resurface from the Marigold job's scopes of work", 'turf.admin', [], ['propose_list_entry_delete']],
  // The list's own deletes stay.
  ['delete the Hybrid field type', 'turf.admin', ['propose_list_entry_delete'], [], true],
  ['remove Hybrid from the Field Types list', 'paving.admin', ['propose_list_entry_delete'], [], true],
  // Below level 3, questions: none.
  ['add Comet Resurface to the scope of work list', 'turf.level2', [], null, true],
  ['remove Resurface from the scopes of work', 'paving.sales', [], null, true],
  ['what scopes of work do we have?', 'turf.admin', [], null, true],
];
async function chat() {
  section('T7: the chat turn offers the Manage Lists tools to the two lists\' words, and not to a job\'s own boxes');
  await seedAll();
  script = () => ({ text: 'Noted.', stop: 'end_turn' });
  for (const [message, user, want, unwanted, isGuard] of CHAT) {
    await ask(user, { message, renders: CONSOLE, turnId: turnId() });
    const got = offered();
    const mine = got.filter(n => LIST_TOOL.test(n));
    const g = isGuard ? '(guard) ' : '';
    if (unwanted === null) ok(`${g}${user} "${message}": none of these tools`, mine.length === 0, got);
    else ok(`${g}${user} "${message}": ${want.length ? want.join(', ') : 'not ' + unwanted.join(', ')}`, want.every(n => got.includes(n)) && unwanted.every(n => !got.includes(n)), got);
  }
  await ask('turf.admin', { message: 'add Comet Resurface to the scope of work', renders: ['query', 'library', 'open'], turnId: turnId() });
  ok('(guard) an older widget (no "action"): none of these tools', !offered().some(n => LIST_TOOL.test(n)), offered());
  await ask('turf.admin', { message: 'add Comet Resurface to the scope of work', renders: CONSOLE, listens: ['po', 'procurement'], turnId: turnId() });
  ok('(guard) a panel whose page does not read the lists again: none of these tools', !offered().some(n => LIST_TOOL.test(n)), offered());

  section('T7: the intent reader on the Scope of Work\'s words');
  const R = s => intent.readIntent(s);
  const fam = (s, f) => R(s).families.includes(f);
  const del = (s, f) => R(s).delFamilies.includes(f);
  ok('"add Comet Resurface to the scope of work": the pick-list family', fam('add Comet Resurface to the scope of work', 'pick-list'), R('add Comet Resurface to the scope of work'));
  ok('"add Comet Resurface to the scopes of work": the pick-list family', fam('add Comet Resurface to the scopes of work', 'pick-list'), R('add Comet Resurface to the scopes of work'));
  ok('"remove Resurface from the scopes of work": the pick-list family, with its delete', fam('remove Resurface from the scopes of work', 'pick-list')
    && del('remove Resurface from the scopes of work', 'pick-list'), R('remove Resurface from the scopes of work'));
  ok('"remove Resurface from the Scope of Work dropdown": the pick-list family, with its delete', del('remove Resurface from the Scope of Work dropdown', 'pick-list'),
    R('remove Resurface from the Scope of Work dropdown'));
  ok('(guard) "remove Resurface from the scope of work": no family at all', same(R('remove Resurface from the scope of work').families, []), R('remove Resurface from the scope of work'));
  // One job's own Field Type or scopes of work: never the list's delete (before: each opened it).
  for (const s of ['remove the Hybrid field type from the Pinwheel Park Field job in Turf Management', 'remove the field type from the Maple job',
    'delete the field type on the Maple job', 'erase the field type on the Maple job', 'delete the field type of job MR-101',
    'delete the field type Hybrid from job MR-101', "remove Hybrid from MR-101's field types", 'remove Hybrid from the Maple job field types',
    'remove Hybrid as the field type on job MR-101', 'remove the field type from job MR-101', "delete the Maple job's field type",
    'remove the Marigold job\'s field type', 'delete the field type of the Marigold job', 'remove the field type on job MG-101',
    'remove the field type for Marigold Park', 'remove Hybrid from the field types for the Marigold job', 'delete the field type from the Maple Run Fields job',
    "remove job MR-101's field type", 'delete this job\'s field type', "remove Resurface from the Marigold job's scopes of work"]) {
    ok(`"${s}": no delete from the list`, !del(s, 'pick-list'), R(s));
  }
  for (const s of ['delete the Hybrid field type', 'remove Hybrid from the field types', 'remove Lacrosse from the job field types',
    'remove Hybrid from the Field Types list', 'Remove Hybrid from the Field Type dropdown on the job card', 'delete Hybrid from the project field types',
    'remove Resurface from the scopes of work', 'delete Hybrid from the field types on the Marigold job\'s list']) {
    ok(`(guard) "${s}": the list's delete`, del(s, 'pick-list'), R(s));
  }
  for (const s of ['add Comet Resurface to the scope', 'remove Resurface from the scope', 'change the scope on the Marigold job',
    'set the scope of work on the Marigold job to Full Conversion', 'add Comet Resurface to the scope of work on the Marigold job', 'update the project scope']) {
    ok(`(guard) "${s}": not the pick-list family`, !fam(s, 'pick-list') && !del(s, 'pick-list'), R(s));
  }

  section('T7: a card through the model, on the Scope of Work');
  script = (body, i) => i === 0 ? { tools: [{ name: 'propose_list_entry', input: { list: SOW, name: 'Comet Resurface' } }], stop: 'tool_use' } : { text: 'The card is ready.', stop: 'end_turn' };
  const before = flat(await blob(KEY.turf));
  const r1 = await ask('turf.admin', { message: 'add Comet Resurface to the scope of work list in Turf', renders: CONSOLE, turnId: turnId(), today: TODAY });
  const pr = r1.body && r1.body.proposals && r1.body.proposals[0];
  ok('the card comes back with the answer, on the Scope of Work, nothing written', r1.statusCode === 200 && pr && pr.kind === 'list.entry.add'
    && pr.status === 'proposed' && pr.title === 'Add to Scope of Work · Comet Resurface' && flat(await blob(KEY.turf)) === before, r1.body);
  if (pr) await act('POST', '/api/ai/mathis-actions', { op: 'cancel', id: pr.id, thread: r1.body.threadId }, 'turf.admin');
  script = null;
}

// ── T9: the readers of the lists after Mathis's writes ──────────────────────

async function readers() {
  section('T9: every reader of the lists reads what Mathis wrote');
  await seedAll();
  const p = await propose('turf.admin', 'propose_list_entry', { list: SOW, name: 'Comet Resurface' }, { message: 'add Comet Resurface to the scope of work' });
  const c = isCard(p) ? await confirm('turf.admin', p.card) : null;
  ok('(setup) Comet Resurface added', done(c), p.error || (c && c.body));
  const dl = await readDivisionLists(pool_sql, CO, 'turf');
  ok('division-lists.js: the Scope of Work as stored', dl && same(dl[SOW], SOW0.concat(['Comet Resurface'])), dl && dl[SOW]);
  for (const who of ['turf.level1', 'turf.level2', 'turf.level3']) {
    const r = await quiet(() => call(dataH, 'GET', `/api/data/fct_lists?key=fct_lists`, null, who));
    ok(`the page's read at ${who.split('.')[1]} (GET /api/data/fct_lists): the new scope on the Scope of Work, which every job card's Scope of Work offers`,
      r.statusCode === 200 && same(r.body.value[SOW], SOW0.concat(['Comet Resurface'])), [r.statusCode, r.body && r.body.value && r.body.value[SOW]]);
  }
}

/**
 * The commit before F0: the parent of the one that taught kinds/lists.js the
 * Scope of Work (found from the history), or HEAD while F0 is not yet
 * committed; `f0` is F0's own commit once commits are stacked on it, else
 * null. Null, with why, where it cannot be read.
 */
function baseRev() {
  const git = args => execFileSync('git', ['-C', ROOT].concat(args), { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  let rev, f0 = null;
  try {
    const added = git(['log', '--format=%H', '-S', 'SOW_WORDS', '--', 'api/lib/mathis-actions/kinds/lists.js']).split('\n').filter(Boolean).pop();
    rev = added ? `${added}^` : 'HEAD';
    if (added && git(['rev-parse', 'HEAD']) !== added) f0 = added;
  } catch (err) { return { rev: null, why: 'git could not be run here' }; }
  try { git(['cat-file', '-e', `${rev}:api/lib/mathis-actions/kinds/lists.js`]); } catch (err) {
    return { rev: null, why: `the commit before F0 (${rev}) is not in this clone (a shallow clone?)` };
  }
  return { rev, f0, why: '' };
}
function baseTree(rev) {
  const dir = fs.mkdtempSync(path.join(ROOT, '.card-lists-base-'));
  try {
    const tar = execFileSync('git', ['-C', ROOT, 'archive', rev, 'api'], { maxBuffer: 256 * 1024 * 1024 });
    execFileSync('tar', ['-x', '-C', dir], { input: tar });
    return dir;
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}
// The Manage Lists tools as before F0: the list's enum without the Scope of
// Work, its words without the two lists' (exact strings, nothing else).
const beforeF0 = (name, s) => (LIST_TOOLS.includes(name) && LK.SOW_WORDS
  ? s.split(JSON.stringify(' ' + LK.SOW_WORDS).slice(1, -1)).join('').split(`,"${SOW}"`).join('') : s);
const newerOf = (list, later) => list.filter(k => !later.includes(k));
const summaryOf = (reg, kinds) => ({
  kinds: Object.fromEntries(Object.keys(kinds.KINDS).map(k => {
    const K = kinds.KINDS[k];
    return [k, flat({ family: K.family, records: K.records, verb: K.verb, danger: K.danger, tool: K.tool, multi: K.multi || null,
      cardFields: K.cardFields, confirm: typeof K.confirmText })];
  })),
  tools: Object.fromEntries(reg.ROW_TOOLS.map(t => [t.name, flat({ kind: t.kind, family: t.family, verb: t.verb, danger: t.danger, homes: t.homes || t.home,
    description: t.description, oneDescription: t.oneDescription || null, schema: t.schema(DIVS) })])),
  families: kinds.FAMILIES.slice(),
  poTools: reg.TOOLS ? reg.TOOLS.map(t => t.name) : null,
  records: reg.RECORDS_KINDS ? reg.RECORDS_KINDS.slice() : null,
});
async function guard() {
  const { rev, f0, why } = baseRev();
  section(`Guard: every kind, tool, family and intent reading before F0 is as it was (${rev || 'not readable'})`);
  if (!rev) { console.log(`  - skipped: ${why}; nothing to compare`); return; }
  let dir = null, dirF0 = null;
  try {
    dir = baseTree(rev);
    const reqBase = p => require(path.join(dir, p));
    const base = summaryOf(reqBase('api/lib/mathis-actions/registry.js'), reqBase('api/lib/mathis-actions/kinds'));
    const now = summaryOf(registry, rowKinds);
    const mtools = require(path.join(ROOT, 'api/lib/mathis-tools.js'));
    // What the commits stacked on F0 added (kinds, tools, families, records
    // kinds, panel words), read off F0's own tree, is set aside below, as the
    // G7 and G8 guards set aside the families added since them. Additions
    // only: anything from before F0 that a later commit changed or took away
    // still fails here. Nothing is set aside while F0 is the newest commit.
    const since = { kinds: [], tools: [], families: [], records: [], labels: [], nouns: [], deletes: [] };
    if (f0) {
      dirF0 = baseTree(f0);
      const reqF0 = p => require(path.join(dirF0, p));
      const atF0 = summaryOf(reqF0('api/lib/mathis-actions/registry.js'), reqF0('api/lib/mathis-actions/kinds'));
      const intentF0 = reqF0('api/lib/mathis-actions/intent.js'), toolsF0 = reqF0('api/lib/mathis-tools.js');
      const newer = (a, b) => (a || []).filter(k => !(b || []).includes(k));
      Object.assign(since, {
        kinds: newer(Object.keys(now.kinds), Object.keys(atF0.kinds)), tools: newer(Object.keys(now.tools), Object.keys(atF0.tools)),
        families: newer(now.families, atF0.families), records: newer(now.records, atF0.records),
        labels: newer(Object.keys(mtools.LISTEN_LABEL), Object.keys(toolsF0.LISTEN_LABEL)),
        nouns: newer(Object.keys(intent.FAMILY_NOUNS), Object.keys(intentF0.FAMILY_NOUNS)), deletes: newer(intent.DELETE_KINDS, intentF0.DELETE_KINDS),
      });
      console.log(`  - set aside, added after F0 (${f0.slice(0, 8)}): kinds ${since.kinds.join(', ') || 'none'}; tools ${since.tools.join(', ') || 'none'}; `
        + `families ${since.families.concat(since.nouns.filter(n => !since.families.includes(n))).join(', ') || 'none'}; records kinds ${since.records.join(', ') || 'none'}; `
        + `panel words ${since.labels.join(', ') || 'none'}; delete kinds ${since.deletes.join(', ') || 'none'}`);
    }
    const drop = (o, ks) => Object.fromEntries(Object.entries(o).filter(([k]) => !ks.includes(k)));
    const nowKinds = drop(now.kinds, since.kinds), nowTools = drop(now.tools, since.tools);
    ok('(guard) every kind as it was, none added', same(Object.keys(base.kinds).sort(), Object.keys(nowKinds).sort())
      && Object.keys(base.kinds).every(k => base.kinds[k] === nowKinds[k]), Object.keys(base.kinds).filter(k => base.kinds[k] !== nowKinds[k]));
    const changedT = Object.keys(base.tools).filter(t => base.tools[t] !== beforeF0(t, nowTools[t] || ''));
    ok('(guard) every row tool as it was, none added; the three Manage Lists tools differ only by the Scope of Work in their list and the two lists\' words',
      !changedT.length && same(Object.keys(base.tools).sort(), Object.keys(nowTools).sort()), changedT);
    ok('…which they do differ by (not vacuous)', LIST_TOOLS.every(t => base.tools[t] !== now.tools[t]));
    ok('(guard) the families, the records kinds and the purchase-order tools as they were', same(newerOf(now.families, since.families), base.families)
      && same(now.records && newerOf(now.records, since.records), base.records) && same(now.poTools, base.poTools));
    const baseTools = reqBase('api/lib/mathis-tools.js');
    ok('(guard) the panel\'s words for every records kind as they were', same(baseTools.LISTEN_LABEL, drop(mtools.LISTEN_LABEL, since.labels)));
    const baseLK = reqBase('api/lib/mathis-actions/kinds/lists.js');
    const at = baseLK.MANAGE.indexOf('field_types') + 1;
    ok('Manage Lists\' other lists as they were, in their order, the Scope of Work after Field Types', same(baseLK.MANAGE.slice(0, at).concat([SOW], baseLK.MANAGE.slice(at)), LK.MANAGE)
      && same(baseLK.MANAGE, BEFORE), LK.MANAGE);

    // The intent reader: every phrase the Mathis suites type reads as before
    // (this suite's own aside: it types F0's on purpose).
    const baseIntent = reqBase('api/lib/mathis-actions/intent.js');
    const corpus = new Set();
    for (const f of fs.readdirSync(path.join(ROOT, 'scripts')).filter(f => /^test-mathis/.test(f) && f.endsWith('.js') && !/^test-mathis-card-lists-/.test(f))) {
      if (/^test-mathis-jobs-kinds-/.test(f)) continue;   // G2's: they type F0's phrases on purpose (G2's guard holds them, against F0)
      const t = fs.readFileSync(path.join(ROOT, 'scripts', f), 'utf8');
      const re = /'((?:[^'\\\n]|\\.){6,200})'|"((?:[^"\\\n]|\\.){6,200})"|`((?:[^`\\$]|\\.){6,200})`/g;
      let x;
      while ((x = re.exec(t))) { const str = (x[1] || x[2] || x[3] || ''); if (/\s/.test(str) && /[a-z]/i.test(str)) corpus.add(str.replace(/\\'/g, '\'').replace(/\\"/g, '"')); }
    }
    // A reading with the families added after F0 taken out (none while F0
    // is the newest commit: then the reading is compared whole).
    const LATER = new Set(since.families.concat(since.nouns));
    const asOfF0 = r => (!LATER.size ? r : Object.assign({}, r, { families: r.families.filter(f => !LATER.has(f)),
      delFamilies: r.delFamilies.filter(f => !LATER.has(f)), change: r.poChange || r.families.filter(f => !LATER.has(f)).length > 0,
      delKinds: Array.isArray(r.delKinds) ? r.delKinds.filter(k => !since.deletes.includes(k)) : r.delKinds }));
    const diff = [];
    for (const str of corpus) {
      let a;
      try { a = baseIntent.readIntent(str); } catch (err) { continue; }
      const r = asOfF0(intent.readIntent(str));
      if (flat(a) !== flat(r) && !yieldsToQuarryWords(str, a, r)) diff.push(str);   // 7B-0's quarry words aside
    }
    ok(`(guard) the intent reader: ${corpus.size} phrases from the Mathis suites read exactly as before${LATER.size ? ', the families added after F0 aside' : ''}`,
      corpus.size > 5000 && !diff.length, diff.slice(0, 5));
    ok('(guard) …the delete kinds and the family nouns as they were', same(baseIntent.DELETE_KINDS, newerOf(intent.DELETE_KINDS, since.deletes))
      && same(Object.keys(baseIntent.FAMILY_NOUNS), newerOf(Object.keys(intent.FAMILY_NOUNS), since.nouns)));
    // F0's own phrases: as before, except where named (the Scope of Work's
    // list words now open the pick-list family; the job card's Field Type
    // dropdown named as what a type is taken off opens its delete).
    const own = [
      ['add Gopher Polo to the job field types', 'same'], ['add Gopher Polo to the project field types', 'same'],
      ['add Gopher Polo to the Field Type dropdown on the job card', 'same'], ['delete Hybrid from the project field types', 'same'],
      ['Remove Hybrid from the Field Type dropdown on the job card', 'delete'], ['delete Hybrid from the Field Type box on the job cards', 'delete'],
      ['remove Hybrid from the Field Type on the Marigold job card', 'same'], ['add Clay to the field types', 'same'],
      ["Remove Hybrid from the Marigold job's field type in Turf Management", 'same'], ["Delete Hybrid from the job's field type", 'same'],
      ['remove Resurface from the scope of work', 'same'], ['change the scope on the Marigold job', 'same'],
      ['add Comet Resurface to the scope of work', 'opens'], ['remove Resurface from the scopes of work', 'opens'],
    ];
    const ownDiff = own.filter(([s, how]) => {
      const a = baseIntent.readIntent(s), b = asOfF0(intent.readIntent(s));
      if (how === 'same') return !same(a, b);
      if (how === 'delete') return !(same(a.families, b.families) && !a.delFamilies.includes('pick-list') && b.delFamilies.includes('pick-list'));
      return !(!a.families.includes('pick-list') && b.families.includes('pick-list'));
    }).map(([s]) => s);
    ok('F0\'s phrases: as before, but for the Scope of Work\'s words (now the list) and the dropdown\'s delete', !ownDiff.length, ownDiff);
  } catch (err) {
    ok('the code before F0 could be read for the guard', false, err.message);
  } finally {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    if (dirF0) fs.rmSync(dirF0, { recursive: true, force: true });
  }
}

const STEPS = [wiring, fieldTypes, whoMay, addCard, deleteCard, noChange, stale, tiers, chat, readers, guard];
(async () => {
  try {
    await setUp();
    await seedAll();
    for (const f of (process.env.CL_ONLY ? process.env.CL_ONLY.split(',') : STEPS.map(s => s.name))) {
      try { await STEPS.find(s => s.name === f)(); }
      catch (err) { ok(`${f} ran to the end`, false, (err && err.stack || String(err)).split('\n').slice(0, 4).join(' | ')); }
    }
    if (process.env.CL_TIERS) console.log('\nTIERS ' + JSON.stringify(TIER_SEEN));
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
