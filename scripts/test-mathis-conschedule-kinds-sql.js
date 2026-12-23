#!/usr/bin/env node
'use strict';
/**
 * Mathis change cards on a job's Construction Schedule (PR 4 G6: api/lib/
 * mathis-actions/kinds/conschedule.js), against a real Postgres: a row's
 * fields (conschedule.row, several rows on one card), a row added at the end
 * (conschedule.row.add), a row deleted (conschedule.row.delete, red, typed)
 * and the header (conschedule.header), each written as the tab's own whole
 * save (PUT /api/data/fct_conschedule_<job>) on the version Mathis read.
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-mathis-conschedule-kinds-sql.js
 *      (schema applied: auth-schema.sql then neon-schema.sql)
 *
 * Driven through the real handlers, in-process: api/ai/mathis.js with a
 * stand-in model, api/ai/mathis-actions.js, and the page's own endpoint with
 * the neon driver swapped for this pool. The stand-in model never reaches the
 * network; the key below is a placeholder the stub ignores.
 *
 * Covers: who may (D2: Turf level 3, admin and platform; Kiewit and Mansio
 * level 2 and up; never sales, level 1 or Turf level 2; Paving none), in the
 * tiers' words, and the same as the construction templates (R17); the data
 * handler's own Mathis gates on a schedule (a marked save by a login below
 * the tier refused before the version check, a marked merge refused, a
 * marked delete refused); the tab's rules as the page's own _csEdit applies
 * them (lifted from tracker.html and kiewit-pinetree.html); what each reader
 * sees of a card (sales Job and Division, a reader with no Construction tab
 * nothing, the bid's completion to level 3 and up, the PM never outside its
 * row); stale cards, a colleague's save between two rows of one card (the
 * first put back), one write for a double confirm, Undo for 24 hours; the
 * words a card is never made from (a template applied, a row moved, what a
 * row depends on); which turns are offered these tools; and the wipe guard
 * left quiet by a one-row delete.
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

process.env.JWT_SECRET = 'mathis-conschedule-kinds-secret';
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
// The module G6 adds: missing on the code before it, so each check that
// needs it fails there rather than the whole run.
const opt = p => { try { return require(path.join(ROOT, p)); } catch (err) { if (err.code === 'MODULE_NOT_FOUND') return null; throw err; } };
const actions  = require(path.join(ROOT, 'api/lib/mathis-actions'));
const registry = require(path.join(ROOT, 'api/lib/mathis-actions/registry.js'));
const rowKinds = require(path.join(ROOT, 'api/lib/mathis-actions/kinds'));
const intent   = require(path.join(ROOT, 'api/lib/mathis-actions/intent.js'));
const invokeM  = require(path.join(ROOT, 'api/lib/mathis-actions/invoke.js'));
const preview  = require(path.join(ROOT, 'api/lib/mathis-actions/preview.js'));
const CS       = opt('api/lib/mathis-actions/kinds/conschedule.js');
const TPL      = require(path.join(ROOT, 'api/lib/mathis-actions/kinds/templates.js'));
const TIERS_T  = require(path.join(ROOT, 'api/lib/job-field-tiers.js'));
const mtools   = require(path.join(ROOT, 'api/lib/mathis-tools.js'));
const dataH    = require(path.join(ROOT, 'api/data/[key].js'));
const actHandler = require(path.join(ROOT, 'api/ai/mathis-actions.js'));
const askHandler = require(path.join(ROOT, 'api/ai/mathis.js'));
const { requireFn } = require(path.join(ROOT, 'scripts/lib/fn-source.js'));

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

const CO = 'MATHCSCHTEST';
const S = key => `${CO}:${key}`;
const TOKENS = {};
const IDS = {};
const DIVS = ['turf', 'paving', 'kiewit', 'mansio'];
const HOMES = ['turf', 'kiewit', 'mansio'];
const PFX = { turf: 'fct_', paving: 'fct_paving_', kiewit: 'fct_kiewit_', mansio: 'fct_mansio_' };
const PAGE = { turf: 'tracker.html', kiewit: 'kiewit-pinetree.html' };
const TIERS = ['sales', 'level1', 'level2', 'level3', 'admin', 'no_access'];
const jobKey = (d, id) => `${PFX[d]}project_${id}`;
const idxKey = d => `${PFX[d]}projects_index`;
const csKey = (d, id = 'g6j1') => `${PFX[d]}conschedule_${id}`;
const TODAY = new Date().toISOString().slice(0, 10);

async function cleanUp() {
  for (const t of ['record_tombstones', 'record_tombstone_rejects']) await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]).catch(() => {});
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM daily_tracking WHERE company_code = $1', [CO]).catch(() => {});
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

// One login per tier in each division (`turf.level3`...), a platform admin,
// and a login at different levels in different divisions (mixed).
const PEOPLE = {};
for (const d of DIVS) for (const t of TIERS) PEOPLE[`${d}.${t}`] = { roles: { [d]: t } };
Object.assign(PEOPLE, {
  'all.admin': { roles: { turf: 'admin', paving: 'admin', kiewit: 'admin', mansio: 'admin' } },
  'plat.a': { roles: null, platform: true },
  'mixed': { roles: { turf: 'level2', kiewit: 'level2', mansio: 'level1' } },
});

async function setUp() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Fieldline Schedules Co', '{turf,paving,kiewit,mansio}')", [CO]);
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
async function call(h, method, url, body, as) {
  const u = new URL(url, 'http://x');
  const res = fakeRes();
  const req = { method, query: Object.fromEntries(u.searchParams), body: body == null ? {} : body,
    headers: { authorization: 'Bearer ' + TOKENS[as || 'all.admin'], 'x-fct-page-rev': '8' } };
  await h(req, res);
  return res;
}
const act = (method, url, body, as) => call(actHandler, method, url, body, as);
const pool_sql = makeSql(pool);

const seedKey = (key, value, ago = '1 minute') => q(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, clock_timestamp() - $3::interval)
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`, [S(key), JSON.stringify(value), ago]);
const blob = async key => { const r = await q('SELECT value FROM app_data WHERE key = $1', [S(key)]); return r.length ? r[0].value : undefined; };
const versionOf = async key => ((await q(`SELECT to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS v FROM app_data WHERE key = $1`, [S(key)]))[0] || {}).v || null;
const sched = (d = 'turf', id = 'g6j1') => blob(csKey(d, id));
const rowOf = async (d, rid) => ((await sched(d)) || { rows: [] }).rows.find(r => r.id === rid) || null;
const csWrites = () => statements.filter(s => /UPDATE app_data|INSERT INTO app_data/.test(s.text) && s.values.some(v => typeof v === 'string' && /:fct_(?:[a-z]+_)?conschedule_/.test(v))).length;
// The page's own save of the schedule (the tab's whole save), on the version it read.
async function pagePut(as, key, value, base) {
  const baseVersion = base === undefined ? await versionOf(key) : base;
  return quiet(() => call(dataH, 'PUT', `/api/data/${key}?key=${key}&versions=1`, { value, baseVersion }, as));
}
// A Mathis call into the data handler, as invoke.js makes one (marked).
async function mathisCall(user, method, key, body) {
  return quiet(() => invokeM.invoke('data/[key]', { method, query: { key, versions: '1' }, body, authorization: 'Bearer ' + TOKENS[user] }));
}

async function authzOf(user) {
  const payload = await auth.requireAuth({ headers: { authorization: 'Bearer ' + TOKENS[user] } }, fakeRes());
  return mctx.authzFrom(payload);
}
async function newThread(user) {
  return Number((await q("INSERT INTO mathis_threads (company_code, user_id, division) VALUES ($1, $2, 'all') RETURNING id", [CO, IDS[user]]))[0].id);
}
let turnSeq = 0;
const turnId = () => `g6t-${Date.now().toString(36)}-${++turnSeq}`;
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
const confirm = (user, card, extra) => quiet(() => act('POST', '/api/ai/mathis-actions', Object.assign({ op: 'confirm', id: card.id, thread: card.thread, caps: M18 }, extra || {}), user));
const undo = (user, card) => quiet(() => act('POST', '/api/ai/mathis-actions', { op: 'undo', id: card.id, thread: card.thread, caps: M18 }, user));
const cancel = (user, card) => card ? quiet(() => act('POST', '/api/ai/mathis-actions', { op: 'cancel', id: card.id, thread: card.thread, caps: M18 }, user)) : null;
async function setRoles(user, roles) { await q('UPDATE users SET division_roles = $1 WHERE id = $2', [JSON.stringify(roles), IDS[user]]); }
async function age(card, hours) { await q('UPDATE mathis_actions SET finished_at = NOW() - make_interval(hours => $2::int) WHERE id = $1', [card.id, hours]); }
const rowsOf = card => (card.blocks || []).flatMap(b => b.rows || []);
const blockRow = (card, key) => rowsOf(card).find(r => r.key === key) || null;
const rowKeys = card => rowsOf(card).map(r => r.key);
const sectionText = (card, key) => flat(((card.sections || []).find(x => x.key === key) || {}).items || []);
const done = c => Boolean(c && c.body && c.body.card && c.body.card.status === 'done');
const statusOfC = c => c && c.body && c.body.card ? c.body.card.status : (c && c.body && c.body.error);
const isCard = r => Boolean(r && r.card && r.card.status === 'proposed');
const isNewCard = (u, card) => Boolean(u && u.statusCode === 200 && u.body && u.body.card && u.body.card.id !== card.id);
async function undoAll(user, card, extra) {
  const u = await undo(user, card);
  if (!isNewCard(u, card)) return { offered: false, u };
  const c = await confirm(user, Object.assign(u.body.card, { thread: card.thread }), extra);
  return { offered: true, u, c };
}

// ── The records: invented, round, made up ───────────────────────────────────

// Maple Run Fields with two bid lines and a saved schedule; Cedar Hollow Lot
// with no schedule saved yet; Aspen Gate Yard archived.
const MAPLE = () => ({ id: 'g6j1', 'project-name': 'Maple Run Fields', 'job-number': 'MR-101', status: 'In Progress', pm: 'Dana Pike',
  bidItems: [{ id: 'b1', cost_code: '2100', sub_code: '05', description: 'Sod install', quantity: '1000', unit: 'SF', unit_cost: '3' },
    { id: 'b2', cost_code: '3300', sub_code: '10', description: 'Drain tile', quantity: '400', unit: 'LF', unit_cost: '12' }] });
const CEDAR = () => ({ id: 'g6j2', 'project-name': 'Cedar Hollow Lot', 'job-number': 'CH-202', status: 'In Progress', bidItems: [] });
const ASPEN = () => ({ id: 'g6jA', 'project-name': 'Aspen Gate Yard', 'job-number': 'AG-909', status: 'Complete', archived: true, archivedAt: '2026-11-01T00:00:00Z', bidItems: [] });
const TASK = o => Object.assign({ kind: 'task', status: 'Not Yet Started', priority: 'High', start: '', end: '', duration: '', sched: 'seq', offField: false,
  code: '', subcode: '', description: '', deliverable: '', pct: 0, deps: [] }, o);
const SCHED = () => ({
  projectId: 'g6j1', updatedAt: '2026-12-01T00:00:00.000Z',
  header: { heading: 'Maple Run Fields', projectTitle: 'Maple Run Fields', pm: 'Dana Pike', company: 'Fieldline Schedules Co', date: '12/1/26' },
  rows: [
    { id: 'ra1', kind: 'divider', description: 'Phase 1' },
    TASK({ id: 'ra2', status: 'In Progress', start: '2027-03-01', end: '2027-03-10', code: '2100', subcode: '05', description: 'Sod install', pct: 40 }),
    TASK({ id: 'ra3', priority: 'Medium', duration: '5', code: '3300', subcode: '10', description: 'Drain tile', deps: ['ra2'] }),
    { id: 'ra4', kind: 'milestone', status: 'Not Yet Started', start: '2027-04-01', offField: false, code: '', subcode: '', description: 'Field ready', deliverable: 'Walkthrough', deps: [] },
    TASK({ id: 'ra5', priority: 'Low', sched: 'par', schedRef: 'ra2', code: '2100', subcode: '05', description: 'Edge trim' }),
  ],
});
async function seedAll() {
  for (const d of DIVS) {
    await seedKey(idxKey(d), { ids: ['g6j1', 'g6j2'], archived: ['g6jA'], _ts: 1000 });
    await seedKey(jobKey(d, 'g6j1'), MAPLE());
    await seedKey(jobKey(d, 'g6j2'), CEDAR());
    await seedKey(jobKey(d, 'g6jA'), ASPEN());
    if (d !== 'paving') {
      await seedKey(csKey(d), SCHED());
      await seedKey(csKey(d, 'g6jA'), SCHED());
    }
  }
  await q('DELETE FROM daily_tracking WHERE company_code = $1', [CO]);
}
const MONEY = /\$|\b1000\b|\b400\b|\b12\b(?! ?\/)|unit_cost/;
const cardText = c => JSON.stringify(c, (k, v) => (/^(?:id|thread|thread_id|turn|turnId|seq|version)$|(?:At|_at|[uU]ntil)$/.test(k)
  || (typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(v)) ? undefined : v));

const G6_KINDS = ['conschedule.row', 'conschedule.row.add', 'conschedule.row.delete', 'conschedule.header'];
const G6_TOOLS = { propose_conschedule_row: 'conschedule.row', propose_conschedule_row_add: 'conschedule.row.add',
  propose_conschedule_row_delete: 'conschedule.row.delete', propose_conschedule_header: 'conschedule.header' };
const G6_TOOL = /^propose_conschedule_/;

// ── Wiring ─────────────────────────────────────────────────────────────────

async function wiring() {
  section('Wiring: the G6 kinds and tools');
  ok('kinds/conschedule.js is registered: every G6 kind is a row kind', Boolean(CS) && G6_KINDS.every(k => rowKinds.isRowKind(k)), G6_KINDS.filter(k => !rowKinds.isRowKind(k)));
  ok('…family conschedule, records conschedule (the pages\' records kind, with the panel\'s words for it)', G6_KINDS.every(k => rowKinds.isRowKind(k)
    && rowKinds.spec(k).family === 'conschedule' && rowKinds.spec(k).records === 'conschedule')
    && registry.RECORDS_KINDS.includes('conschedule') && mtools.LISTEN_LABEL.conschedule === 'Construction Schedules');
  const tools = registry.ROW_TOOLS.filter(t => G6_TOOLS[t.name]);
  ok('four tools, each for its kind, homed in Turf, Kiewit Pinetree and Kiewit Mansio (never Paving)', tools.length === 4
    && tools.every(t => t.kind === G6_TOOLS[t.name] && same((t.homes || []).slice().sort(), ['kiewit', 'mansio', 'turf'])), tools.map(t => [t.name, t.homes]));
  ok('…the delete alone red, with a typed confirm; the others neither', rowKinds.isRowKind('conschedule.row.delete') && rowKinds.spec('conschedule.row.delete').danger
    && typeof rowKinds.spec('conschedule.row.delete').confirmText === 'function'
    && ['conschedule.row', 'conschedule.row.add', 'conschedule.header'].every(k => rowKinds.isRowKind(k) && !rowKinds.spec(k).danger && rowKinds.spec(k).confirmText === null));
  ok('…rows up to 25 a card (identity Job, Division, Row); the add, the delete and the header one a card', rowKinds.isRowKind('conschedule.row')
    && rowKinds.spec('conschedule.row').multi.max === 25 && same(rowKinds.spec('conschedule.row').multi.identity, ['job', 'division', 'row'])
    && ['conschedule.row.add', 'conschedule.row.delete', 'conschedule.header'].every(k => !rowKinds.spec(k).multi));
  ok('…the inverses: a row\'s change and the header their own; an add a delete, a delete an add', G6_KINDS.every(k => rowKinds.isRowKind(k))
    && rowKinds.spec('conschedule.row').inverse({ request: {}, after: {} }) === 'conschedule.row'
    && rowKinds.spec('conschedule.header').inverse({ request: {}, after: {} }) === 'conschedule.header'
    && rowKinds.spec('conschedule.row.add').inverse({ request: {}, after: {} }) === 'conschedule.row.delete'
    && rowKinds.spec('conschedule.row.delete').inverse({ request: {}, after: {} }) === 'conschedule.row.add');
  const del = tools.find(t => t.kind === 'conschedule.row.delete');
  ok('…no delete tool takes a list; the row change\'s older-console words name no list', del && !JSON.stringify(del.schema()).includes('"array"')
    && tools.find(t => t.kind === 'conschedule.row').oneDescription && !/\brows\b|up to 25/.test(tools.find(t => t.kind === 'conschedule.row').oneDescription));
  const dirty = tools.filter(t => { const s = JSON.stringify(t.schema()); return !/"additionalProperties":false/.test(s); });
  ok('…every schema strict', !dirty.length, dirty.map(t => t.name));
}

// ── D2: who may, R17 ────────────────────────────────────────────────────────

async function whoMay() {
  section('D2: who may change a Construction Schedule from chat, in the tiers\' words; the same as the construction templates (R17)');
  if (!CS) { ok('kinds/conschedule.js exists', false); return; }
  const want = {
    'turf.level3': true, 'turf.admin': true, 'plat.a': true, 'all.admin': true,
    'turf.level2': false, 'turf.level1': false, 'turf.sales': false, 'turf.no_access': false,
    'kiewit.level2': true, 'kiewit.level3': true, 'kiewit.admin': true, 'kiewit.level1': false, 'kiewit.sales': false,
    'mansio.level2': true, 'mansio.admin': true, 'mansio.level1': false, 'mansio.sales': false,
  };
  for (const [user, yes] of Object.entries(want)) {
    const a = await authzOf(user);
    const d = user.split('.')[0] === 'plat' || user === 'all.admin' ? 'turf' : user.split('.')[0];
    const p = CS.conschedulePolicy(a, d);
    ok(`${user} in ${d}: ${yes ? 'may' : 'may not'}${yes ? '' : ` ("${p.reason}")`}`, p.ok === yes, p);
  }
  const words = async (u, d) => CS.conschedulePolicy(await authzOf(u), d).reason;
  ok('Turf level 2 and sales: "level 3 and admin only", said for their level', /level 3 and admin only, so Mathis cannot change one at your level/.test(await words('turf.level2', 'turf'))
    && /level 3 and admin only, so a sales login cannot change one/.test(await words('turf.sales', 'turf')));
  ok('Kiewit level 1: "level 2, level 3 and admin only"; a Kiewit sales setting is no access', /level 2, level 3 and admin only/.test(await words('kiewit.level1', 'kiewit'))
    && /do not have access to Kiewit Pinetree/.test(await words('kiewit.sales', 'kiewit')));
  ok('Paving: none, at any level ("Paving has no Construction Schedule")', ['paving.admin', 'all.admin', 'plat.a'].length
    && /Paving has no Construction Schedule/.test(await words('paving.admin', 'paving')) && /Paving has no Construction Schedule/.test(await words('plat.a', 'paving')));
  // R17: the schedule's rows and its templates are changed by the same people.
  const diff = [];
  for (const user of Object.keys(PEOPLE)) {
    const a = await authzOf(user);
    for (const d of DIVS) if (TPL.templatePolicy(a, d).ok !== CS.conschedulePolicy(a, d).ok) diff.push(`${user}/${d}`);
  }
  ok('R17: every login in every division may change a schedule exactly where it may save a construction template', !diff.length, diff);
  ok('…and exactly where CONSCHEDULE_TIERS says', (await Promise.all(Object.keys(PEOPLE).map(async u => {
    const a = await authzOf(u);
    return DIVS.every(d => CS.conschedulePolicy(a, d).ok === (d !== 'paving' && TIERS_T.conscheduleAllowed(a, d) && Boolean(TIERS_T.levelOf(a, d))));
  }))).every(Boolean));
}

// ── The page's rules, lifted ────────────────────────────────────────────────

function pageRules(file) {
  const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
  const box = { _csData: null, document: { getElementById: () => null }, Math, Date, String, parseFloat, isFinite, isNaN, Map, Set };
  for (const n of ['_csSyncDurCell', '_csUpdateSummary', '_csUpdateHeaderStats', '_csUpdateGanttHeader', '_csUpdateGantt', '_csScheduleSave', '_csStatusColor']) box[n] = () => '';
  vm.createContext(box);
  for (const n of ['_csParseDate', '_csCalcDuration', '_csHasBothDates', '_csRowDuration', '_csEdit', '_bidCsKey', '_csCompletionSet', '_csNewTask', '_csNewMilestone', '_csNewDivider', '_csUid']) {
    vm.runInContext(requireFn(src, n, file), box);
  }
  return box;
}

async function parity() {
  section('The tab\'s rules: a card sets a row exactly as the page\'s _csEdit does (tracker.html and kiewit-pinetree.html)');
  if (!CS) { ok('kinds/conschedule.js exists', false); return; }
  const T = CS._test;
  const rows = [
    TASK({ id: 'x1', start: '2027-03-01', end: '', duration: '5' }),
    TASK({ id: 'x2', start: '', end: '2027-03-10', duration: '7' }),
    TASK({ id: 'x3', start: '2027-03-01', end: '2027-03-10', duration: '' }),
    TASK({ id: 'x4', status: 'In Progress', pct: 0 }),
    TASK({ id: 'x5', status: 'In Progress', pct: '' }),
    TASK({ id: 'x6', status: 'In Progress', pct: 40 }),
    TASK({ id: 'x7', status: 'In Progress', pct: '0' }),
    { id: 'x8', kind: 'milestone', status: 'Not Yet Started', start: '', offField: false, code: '', subcode: '', description: 'M', deliverable: '', deps: [] },
    TASK({ id: 'x9', start: '3/1/27', end: '', duration: '2' }),
  ];
  const edits = [['start', '2027-03-04'], ['end', '2027-03-12'], ['end', '2027-02-20'], ['start', ''], ['end', ''], ['status', 'Complete'], ['status', 'On Hold'],
    ['pct', '100'], ['duration', '9'], ['description', 'Grade'], ['end', '3/15/27']];
  for (const file of Object.values(PAGE)) {
    const box = pageRules(file);
    const bad = [];
    for (const r of rows) for (const [f, v] of edits) {
      const a = JSON.parse(JSON.stringify(r));
      box._csData = { rows: [JSON.parse(JSON.stringify(r))] };
      vm.runInContext(`_csEdit(${JSON.stringify(r.id)}, ${JSON.stringify(f)}, ${JSON.stringify(v)})`, box);
      T.editRow(a, f, v);
      if (!same(a, box._csData.rows[0])) bad.push([r.id, f, v, a, box._csData.rows[0]]);
    }
    ok(`${file}: ${rows.length * edits.length} edits (dates clearing the Duration, Complete at 0% or blank setting 100): the card's row equals the page's`, !bad.length, bad.slice(0, 2));
    const dur = rows.concat([TASK({ start: '2027-03-10', end: '2027-03-01', duration: '4' }), TASK({ duration: '-2' }), TASK({ duration: 'abc' }), TASK({ duration: '2.5' })]);
    ok(`${file}: _csHasBothDates and _csRowDuration agree with the card's on every row`, dur.every(r => vm.runInContext(`_csHasBothDates(${JSON.stringify(r)})`, box) === T.hasBothDates(r)
      && vm.runInContext(`_csRowDuration(${JSON.stringify(r)})`, box) === T.rowDuration(r)));
    const sets = [SCHED().rows, SCHED().rows.map(r => (r.id === 'ra2' ? Object.assign({}, r, { status: 'Complete' }) : r)),
      SCHED().rows.map(r => (r.kind === 'task' ? Object.assign({}, r, { pct: 100 }) : r)), [TASK({ code: ' 2100', subcode: '05 ', status: 'Complete' }), TASK({ code: '2100', subcode: '05', pct: '100' })]];
    ok(`${file}: _csCompletionSet (the bid's completion) agrees with the card's`, sets.every(s => same([...vm.runInContext(`_csCompletionSet(${JSON.stringify({ rows: s })})`, box)].sort(),
      [...T.completionSet(s)].sort())));
    const strip = r => { const c = Object.assign({}, r); delete c.id; return c; };
    ok(`${file}: a new task, milestone and divider are the page's own blank rows`, ['task', 'milestone', 'divider'].every(k => same(strip(T.newRow(k)),
      strip(vm.runInContext(`_csNew${k[0].toUpperCase()}${k.slice(1)}()`, box)))) && /^r[a-z0-9]{8}$/.test(T.newRow('task').id));
  }
}

// ── The data handler's gates ────────────────────────────────────────────────

async function gates() {
  section('The data handler: a Mathis save of a schedule is held to D2 before the version check; a Mathis merge into one refused');
  await seedAll();
  const K = csKey('turf');
  const v = await versionOf(K);
  const next = Object.assign(SCHED(), { header: Object.assign(SCHED().header, { company: 'Marked Co' }) });
  let a = await mathisCall('turf.sales', 'PUT', K, { value: next, baseVersion: v });
  ok('Turf sales, a marked PUT with no `mathis` object: 403 in words, nothing saved', a.status === 403 && a.body.error === 'Refused' && /level 3 and admin/.test(a.body.detail)
    && (await sched()).header.company === 'Fieldline Schedules Co', [a.status, a.body]);
  a = await mathisCall('turf.sales', 'PUT', K, { value: next, baseVersion: '2020-01-01T00:00:00.000000Z' });
  ok('…on a stale base: 403, not 409 (the gate before the version check)', a.status === 403, [a.status, a.body]);
  const cell = { rows: { ra3: { status: 'Complete' } } };
  a = await mathisCall('turf.sales', 'PATCH', K, { fields: cell, baseVersion: v });
  ok('Turf sales, a marked PATCH (one cell of one row, with its baseVersion): 403', a.status === 403 && (await rowOf('turf', 'ra3')).status === 'Not Yet Started', [a.status, a.body]);
  a = await mathisCall('kiewit.level2', 'PATCH', csKey('kiewit'), { fields: cell, baseVersion: await versionOf(csKey('kiewit')) });
  ok('Kiewit level 2 (who may save one), a marked PATCH: 403 ("by a whole save")', a.status === 403 && /whole save/.test(a.body.detail || ''), [a.status, a.body]);
  a = await mathisCall('turf.level2', 'PUT', K, { value: next, baseVersion: v });
  ok('Turf level 2, a marked PUT: 403 (a guard: once b3 lands its own refusal answers first)', a.status === 403 && (await sched()).header.company === 'Fieldline Schedules Co', [a.status, a.body]);
  a = await mathisCall('kiewit.level1', 'PUT', csKey('kiewit'), { value: next, baseVersion: await versionOf(csKey('kiewit')) });
  ok('Kiewit level 1, a marked PUT: 403', a.status === 403, [a.status, a.body]);
  a = await mathisCall('kiewit.level2', 'PUT', csKey('kiewit'), { value: next, baseVersion: await versionOf(csKey('kiewit')) });
  ok('Kiewit level 2, a marked PUT on the version read: 200 with its version, saved', a.status === 200 && a.body.ok && typeof a.body.version === 'string'
    && (await sched('kiewit')).header.company === 'Marked Co', [a.status, a.body]);
  a = await mathisCall('turf.admin', 'PUT', K, { value: null, baseVersion: v });
  ok('Turf admin, a marked delete of the schedule: 403 ("never deleted from chat"), still there', a.status === 403 && /never deleted from chat/.test(a.body.detail || '') && Boolean(await sched()), [a.status, a.body]);
  a = await mathisCall('turf.admin', 'PUT', K, { value: next, baseVersion: v });
  ok('Turf admin, a marked PUT: 200', a.status === 200 && (await sched()).header.company === 'Marked Co', [a.status, a.body]);
  const pv = await pagePut('turf.level3', K, Object.assign(SCHED(), { updatedAt: new Date().toISOString() }));
  ok('…the page\'s own save (not marked) as before: 200', pv.statusCode === 200, [pv.statusCode, pv.body]);
}

// ── Cards: a row's change ───────────────────────────────────────────────────

async function rowChange() {
  section('conschedule.row: a status, the tab\'s Complete rule, Undo');
  await seedAll();
  const w0 = csWrites();
  let p = await propose('turf.level3', 'propose_conschedule_row', { job: 'Maple Run Fields', row: 'Drain tile', fields: { status: 'Complete' } },
    { message: 'mark the Drain tile task Complete on the Maple Run Fields construction schedule' });
  ok('(setup) a card at Turf level 3', isCard(p), p.error || p.refused || p.needs);
  if (!isCard(p)) return;
  ok('the card: Job, Division, Row, Status and % Done (0% to 100%, as the tab sets it)', same(rowKeys(p.card), ['job', 'division', 'row', 'status', 'pct'])
    && blockRow(p.card, 'status').after === 'Complete' && blockRow(p.card, 'status').before === 'Not Yet Started'
    && blockRow(p.card, 'pct').after === '100%' && blockRow(p.card, 'pct').before === '0%', rowsOf(p.card));
  ok('…titled "Change a schedule row · Maple Run Fields (MR-101)"', /^Change a schedule row \u00b7 Maple Run Fields/.test(p.card.title), p.card.title);
  ok('…no PM text and no dollar figure or unit cost anywhere on it (R20)', !/Dana Pike|\$|unit_cost|\b1000\b/.test(cardText(Object.assign({}, p.card, { request: null }))));
  const seen = [];
  const was = invokeM.HANDLERS['data/[key]'];
  invokeM.HANDLERS['data/[key]'] = () => async (req, res) => { seen.push(JSON.parse(JSON.stringify(req.body || {}))); return was()(req, res); };
  let c;
  try { c = await confirm('turf.level3', p.card); } finally { invokeM.HANDLERS['data/[key]'] = was; }
  const r = await rowOf('turf', 'ra3');
  ok('confirmed: Complete and 100 (a number, as the page stores it), one write', done(c) && r.status === 'Complete' && r.pct === 100 && csWrites() - w0 === 1, [statusOfC(c), r, csWrites() - w0]);
  ok('…the other rows and the header as they were; the job\'s id and a fresh updatedAt sent as the tab sends them', same((await sched()).rows.filter(x => x.id !== 'ra3'), SCHED().rows.filter(x => x.id !== 'ra3'))
    && (await sched()).projectId === 'g6j1' && (await sched()).updatedAt !== SCHED().updatedAt && same((await sched()).header, SCHED().header));
  ok('…one PUT with its baseVersion and no pmHidden', seen.length === 1 && seen[0].baseVersion && seen[0].value && !('pmHidden' in seen[0].value), seen.map(s => Object.keys(s)));
  ok('R: the pages are told (conschedule, turf, the job\'s id)', same(c.body.card.result.touched, { kind: 'conschedule', divisions: ['turf'], ids: ['g6j1'] }), c.body.card.result.touched);
  const again = await confirm('turf.level3', p.card);
  ok('a second confirm of the same card: no second write', csWrites() - w0 === 1 && (!again.body.card || again.body.card.status === 'done'), [again.statusCode, statusOfC(again)]);
  const u = await undoAll('turf.level3', p.card);
  const r2 = await rowOf('turf', 'ra3');
  ok('Undo: back to Not Yet Started at 0', u.offered && done(u.c) && r2.status === 'Not Yet Started' && r2.pct === 0, [u.u && u.u.body, statusOfC(u.c), r2]);

  section('conschedule.row: dates and the Duration they give; a Code drops a Subcode it does not offer');
  await seedAll();
  p = await propose('kiewit.level2', 'propose_conschedule_row', { job: 'MR-101', row: 'Drain tile', fields: { start: '2027-03-11', end: '2027-03-15' } },
    { message: 'set the Drain tile row on the MR-101 construction schedule to start 2027-03-11 and end 2027-03-15' });
  ok('a Kiewit level 2 card: Start, End, and the Duration from 5 days (estimate) to 4 days (from the dates)', isCard(p)
    && blockRow(p.card, 'duration') && blockRow(p.card, 'duration').before === '5 days (estimate)' && blockRow(p.card, 'duration').after === '4 days (from the dates)', p.error || rowsOf(p.card || {}));
  let c2 = isCard(p) ? await confirm('kiewit.level2', p.card) : null;
  const r3 = await rowOf('kiewit', 'ra3');
  ok('…confirmed: both dates, the Duration cleared (the dates own it, as on the tab)', done(c2) && r3.start === '2027-03-11' && r3.end === '2027-03-15' && r3.duration === '', [statusOfC(c2), r3]);
  p = await propose('kiewit.level2', 'propose_conschedule_row', { job: 'MR-101', row: 'Drain tile', fields: { duration: '9' } },
    { message: 'set the duration of the Drain tile row on the MR-101 construction schedule to 9' });
  ok('a Duration on a row with both dates: not prepared ("change a date instead")', !isCard(p) && /change a date instead/.test(p.error || ''), p.error);
  p = await propose('turf.admin', 'propose_conschedule_row', { job: 'Maple Run Fields', row: 'Sod install', fields: { code: '3300' } },
    { message: 'change the code on the Sod install row of the Maple Run Fields construction schedule to 3300' });
  ok('a new Code: the Subcode 05 that 3300 does not offer is dropped (as the tab\'s Code box does)', isCard(p) && blockRow(p.card, 'subcode') && blockRow(p.card, 'subcode').before === '05'
    && blockRow(p.card, 'subcode').after === 'Blank', p.error || rowsOf(p.card || {}));
  ok('…the bid\'s completion said (this task no longer counts toward 05)', isCard(p) && /no longer counts toward 05/.test(sectionText(p.card, 'afterwards')), isCard(p) && sectionText(p.card, 'afterwards'));
  if (isCard(p)) await cancel('turf.admin', p.card);
  p = await propose('turf.admin', 'propose_conschedule_row', { job: 'Maple Run Fields', row: 'Sod install', fields: { code: '9900' } },
    { message: 'change the code on the Sod install row of the Maple Run Fields construction schedule to 9900' });
  ok('a Code not on the job\'s bid lines: not prepared, the codes named', !isCard(p) && /not a cost code on Maple Run Fields/.test(p.error || '') && /2100, 3300/.test(p.error || ''), p.error);
  await q("INSERT INTO daily_tracking (date, cost_code, sub_code, project_id, company_code, division) VALUES ('2026-12-01', '3300', '20', 'g6j1', $1, 'turf')", [CO]);
  p = await propose('turf.admin', 'propose_conschedule_row', { job: 'Maple Run Fields', row: 'Drain tile', fields: { subcode: '20' } },
    { message: 'set the subcode on the Drain tile row of the Maple Run Fields construction schedule to 20' });
  ok('a Subcode of the code\'s daily rows (as the tab offers it): prepared', isCard(p) && blockRow(p.card, 'subcode').after === '20', p.error || p.refused || p.needs || rowsOf(p.card || {}));
  if (isCard(p)) await cancel('turf.admin', p.card);
  p = await propose('turf.admin', 'propose_conschedule_row', { job: 'Maple Run Fields', row: 'Drain tile', fields: { subcode: '77' } },
    { message: 'set the subcode on the Drain tile row of the Maple Run Fields construction schedule to 77' });
  ok('…a Subcode the code does not offer: not prepared', !isCard(p) && /not a sub code of 3300/.test(p.error || ''), p.error);
  p = await propose('turf.admin', 'propose_conschedule_row', { job: 'Maple Run Fields', row: 'row 4', fields: { priority: 'Low' } },
    { message: 'set the priority of row 4 on the Maple Run Fields construction schedule to Low' });
  ok('a milestone (row 4) has no Priority: not prepared, said', !isCard(p) && /milestone has no Priority/.test(p.error || ''), p.error);
  p = await propose('turf.admin', 'propose_conschedule_row', { job: 'Maple Run Fields', row: 'Field ready', fields: { status: 'Complete' } },
    { message: 'mark Field ready Complete on the Maple Run Fields construction schedule' });
  c2 = isCard(p) ? await confirm('turf.admin', p.card) : null;
  ok('a milestone set Complete: Complete and 100, as the tab sets it (no % Done shown for a milestone)', done(c2) && (await rowOf('turf', 'ra4')).status === 'Complete'
    && (await rowOf('turf', 'ra4')).pct === 100 && !rowKeys(p.card).includes('pct'), [p.error, statusOfC(c2), await rowOf('turf', 'ra4')]);
  p = await propose('turf.admin', 'propose_conschedule_row', { job: 'Maple Run Fields', row: 'Edge trim', fields: { timing: 'In sequence' } },
    { message: 'set Edge trim on the Maple Run Fields construction schedule to run in sequence' });
  ok('a Timing named: Same time as Sod install to In sequence (the pin to that task cleared)', isCard(p) && blockRow(p.card, 'timing').before === 'Same time as 05'
    && blockRow(p.card, 'timing').after === 'In sequence', p.error || rowsOf(p.card || {}));
  c2 = isCard(p) ? await confirm('turf.admin', p.card) : null;
  ok('…confirmed: seq, schedRef cleared', done(c2) && (await rowOf('turf', 'ra5')).sched === 'seq' && (await rowOf('turf', 'ra5')).schedRef === '', await rowOf('turf', 'ra5'));
  p = await propose('turf.admin', 'propose_conschedule_row', { job: 'Maple Run Fields', row: 'Drain tile', fields: { status: 'Complete' } },
    { message: 'set the Drain tile row on the Maple Run Fields construction schedule' });
  ok('a status the user did not say: not prepared', !isCard(p) && /did not say "Complete"/.test(p.error || ''), p.error);
  p = await propose('turf.admin', 'propose_conschedule_row', { job: 'Maple Run Fields', row: 'Drain tile', fields: { status: 'Not Yet Started' } },
    { message: 'set the Drain tile row on the Maple Run Fields construction schedule to not yet started' });
  ok('a change to what it already reads: "already reads so. Nothing was prepared."', !isCard(p) && /already reads so\. Nothing was prepared\./.test(p.error || ''), p.error);
}

// ── Several rows on one card; a colleague between them ──────────────────────

async function multiRows() {
  section('Several rows on one card: both land; a colleague\'s save between them, the first put back');
  await seedAll();
  const w0 = csWrites();
  let p = await propose('turf.admin', 'propose_conschedule_row', { job: 'Maple Run Fields', rows: ['Sod install', 'Edge trim'], fields: { status: 'On Hold' } },
    { message: 'put Sod install and Edge trim on hold on the Maple Run Fields construction schedule' });
  ok('(setup) one card, two rows', isCard(p) && /^Change 2 schedule rows \u00b7 Maple Run Fields/.test(p.card.title), p.error || (p.card && p.card.title));
  let c = isCard(p) ? await confirm('turf.admin', p.card) : null;
  ok('two rows On Hold, two writes (the second on the first\'s version)', done(c) && (await rowOf('turf', 'ra2')).status === 'On Hold' && (await rowOf('turf', 'ra5')).status === 'On Hold'
    && csWrites() - w0 === 2, [statusOfC(c), csWrites() - w0]);
  const u = done(c) ? await undoAll('turf.admin', p.card) : {};
  ok('…Undo: each back', u.offered && done(u.c) && (await rowOf('turf', 'ra2')).status === 'In Progress' && (await rowOf('turf', 'ra5')).status === 'Not Yet Started', statusOfC(u.c));
  await seedAll();
  p = await propose('turf.admin', 'propose_conschedule_row', { job: 'Maple Run Fields', rows: ['Sod install', 'Edge trim'], fields: { status: 'On Hold' } },
    { message: 'put Sod install and Edge trim on hold on the Maple Run Fields construction schedule' });
  const was = invokeM.HANDLERS['data/[key]'];
  let n = 0;
  invokeM.HANDLERS['data/[key]'] = () => async (req, res) => {
    if (req.method === 'PUT' && ++n === 2) {
      const cur = await sched();
      await pagePut('turf.level3', csKey('turf'), Object.assign(cur, { header: Object.assign(cur.header, { company: 'Colleague Co' }) }));
    }
    return was()(req, res);
  };
  try { c = isCard(p) ? await confirm('turf.admin', p.card) : null; } finally { invokeM.HANDLERS['data/[key]'] = was; }
  ok('the second write meets a colleague\'s save: not done, the first row put back, the colleague\'s change kept', !done(c) && (await rowOf('turf', 'ra2')).status === 'In Progress'
    && (await rowOf('turf', 'ra5')).status === 'Not Yet Started' && (await sched()).header.company === 'Colleague Co', [statusOfC(c), (await rowOf('turf', 'ra2')).status]);
}

// ── Add, delete, header ─────────────────────────────────────────────────────

async function addDeleteHeader() {
  section('conschedule.row.add: at the end, the tab\'s own blank row; Undo deletes it again');
  await seedAll();
  let p = await propose('mansio.level2', 'propose_conschedule_row_add', { job: 'Maple Run Fields', kind: 'milestone', fields: { description: 'Final walkthrough', start: '2027-05-03' } },
    { message: 'add a milestone Final walkthrough on 2027-05-03 to the Maple Run Fields construction schedule' });
  ok('(setup) a Mansio level 2 card: Job, Division, Row (a new milestone, row 6), Description and Start Date', isCard(p)
    && same(rowKeys(p.card), ['job', 'division', 'row', 'description', 'start']) && /New milestone, row 6/.test(blockRow(p.card, 'row').after), p.error || rowsOf(p.card || {}));
  let c = isCard(p) ? await confirm('mansio.level2', p.card) : null;
  const s = await sched('mansio');
  const last = s.rows[s.rows.length - 1];
  ok('…confirmed: the last row, a milestone with the page\'s blank fields', done(c) && s.rows.length === 6 && last.kind === 'milestone' && last.description === 'Final walkthrough'
    && last.start === '2027-05-03' && same(Object.keys(last).sort(), Object.keys(CS._test.newRow('milestone')).sort()), [statusOfC(c), last]);
  const u = done(c) ? await undo('mansio.level2', p.card) : null;
  ok('…Undo offered as a red delete card, typed', isNewCard(u, p.card) && u.body.card.danger === true && u.body.card.confirm && u.body.card.confirm.typed === 'Final walkthrough', u && u.body);
  if (isNewCard(u, p.card)) {
    const uc = await confirm('mansio.level2', Object.assign(u.body.card, { thread: p.card.thread }), { confirmText: 'final  walkthrough' });
    ok('…confirmed with the name typed: the row gone, the others as they were', done(uc) && same((await sched('mansio')).rows, SCHED().rows), statusOfC(uc));
  }
  p = await propose('turf.admin', 'propose_conschedule_row_add', { job: 'Maple Run Fields', kind: 'divider', fields: { description: 'Phase 2' } },
    { message: 'add Phase 2 to the Maple Run Fields construction schedule' });
  ok('a divider the user did not ask for: not prepared', !isCard(p) && /did not ask for a divider/.test(p.error || ''), p.error);

  section('conschedule.row.delete: red, typed, its own card; Undo puts it back where it was; the wipe guard quiet');
  await seedAll();
  p = await propose('turf.level3', 'propose_conschedule_row_delete', { job: 'Maple Run Fields', row: 'Drain tile' },
    { message: 'delete the Drain tile task from the Maple Run Fields construction schedule' });
  ok('(setup) a red card asking for "Drain tile"', isCard(p) && p.card.danger === true && p.card.confirm.typed === 'Drain tile' && /^Delete a schedule row/.test(p.card.title), p.error || p.card);
  c = isCard(p) ? await confirm('turf.level3', p.card, { confirmText: 'Drain' }) : null;
  ok('…the wrong words typed: refused, nothing removed', c && c.statusCode === 400 && Boolean(await rowOf('turf', 'ra3')), [c && c.statusCode, c && c.body && c.body.error]);
  c = isCard(p) ? await confirm('turf.level3', p.card, { confirmText: 'drain tile' }) : null;
  ok('…typed: the row gone, four left in their order (the one-row delete leaves the wipe guard quiet)', done(c) && same((await sched()).rows.map(r => r.id), ['ra1', 'ra2', 'ra4', 'ra5']),
    [statusOfC(c), c && c.body && c.body.card && c.body.card.result]);
  const ud = done(c) ? await undoAll('turf.level3', p.card) : {};
  ok('…Undo: put back where it was (after Sod install), as it was', ud.offered && done(ud.c) && same((await sched()).rows, SCHED().rows), [statusOfC(ud.c), ud.u && ud.u.body && ud.u.body.error]);
  // Row by place: "row 1" is the divider, typed as ROW 1 when it has no words.
  await seedKey(csKey('turf'), Object.assign(SCHED(), { rows: SCHED().rows.map(r => (r.id === 'ra1' ? { id: 'ra1', kind: 'divider', description: '' } : r)) }));
  p = await propose('turf.admin', 'propose_conschedule_row_delete', { job: 'Maple Run Fields', row: 'row 1' }, { message: 'delete row 1 of the Maple Run Fields construction schedule' });
  ok('a blank divider by its place: typed as ROW 1', isCard(p) && p.card.confirm.typed === 'ROW 1', p.error || (p.card && p.card.confirm));
  if (isCard(p)) await cancel('turf.admin', p.card);
  p = await propose('turf.admin', 'propose_conschedule_row_delete', { job: 'Maple Run Fields', row: 'row 9' }, { message: 'delete row 9 of the Maple Run Fields construction schedule' });
  ok('a place past the end: not prepared, said', !isCard(p) && /there is no row 9/.test(p.error || ''), p.error);

  section('conschedule.header: the PM in its own row only (R20); a sales reader of the card sees no PM text');
  await seedAll();
  p = await propose('turf.admin', 'propose_conschedule_header', { job: 'Maple Run Fields', fields: { pm: 'Jo Lane', project_title: 'North Field Upgrade' } },
    { message: 'set the PM on the Maple Run Fields construction schedule header to Jo Lane and the project title to North Field Upgrade' });
  ok('(setup) a header card: Job, Division, Project Title, Project Manager', isCard(p) && same(rowKeys(p.card), ['job', 'division', 'project_title', 'pm'])
    && blockRow(p.card, 'pm').before === 'Dana Pike' && blockRow(p.card, 'pm').after === 'Jo Lane', p.error || rowsOf(p.card || {}));
  ok('…the PM in no title, record or summary', isCard(p) && !/Dana Pike|Jo Lane/.test(flat([p.card.title, p.card.record, p.card.summary])));
  const asSales = isCard(p) ? preview.filterCard(p.card, await authzOf('turf.sales')) : null;
  ok('…as a Turf sales login reads it: Job and Division, no PM text', asSales && same(rowKeys(asSales), ['job', 'division'])
    && !/Dana Pike|Jo Lane|North Field/.test(cardText(Object.assign({}, asSales, { request: null }))), asSales && rowKeys(asSales));
  c = isCard(p) ? await confirm('turf.admin', p.card) : null;
  ok('…confirmed: the two boxes, the rest as they were', done(c) && same((await sched()).header, Object.assign(SCHED().header, { pm: 'Jo Lane', projectTitle: 'North Field Upgrade' })), statusOfC(c));
  const uh = done(c) ? await undoAll('turf.admin', p.card) : {};
  ok('…Undo: the header back', uh.offered && done(uh.c) && same((await sched()).header, SCHED().header), statusOfC(uh.c));
}

// ── Refusals in words ───────────────────────────────────────────────────────

async function refusals() {
  section('Refused in words: the tiers, Paving, archived, no schedule yet, a template, a row moved, what a row depends on');
  await seedAll();
  const ask = (u, tool, input, message) => propose(u, tool, input, { message });
  let p = await ask('turf.level2', 'propose_conschedule_row', { job: 'Maple Run Fields', row: 'Drain tile', fields: { status: 'Complete' } },
    'mark Drain tile Complete on the Maple Run Fields construction schedule');
  ok('Turf level 2: refused in the tiers\' words, nothing prepared', !isCard(p) && /level 3 and admin only/.test(p.error || '') && /Nothing was prepared/.test(p.error || ''), p.error);
  p = await ask('turf.sales', 'propose_conschedule_row', { job: 'Maple Run Fields', row: 'Drain tile', fields: { status: 'Complete' } },
    'mark Drain tile Complete on the Maple Run Fields construction schedule');
  ok('Turf sales: refused ("a sales login cannot change one")', !isCard(p) && /a sales login cannot change one/.test(p.error || ''), p.error);
  p = await ask('turf.level1', 'propose_conschedule_header', { job: 'Maple Run Fields', fields: { company: 'Other Co' } }, 'set the company on the Maple Run Fields construction schedule header to Other Co');
  ok('Turf level 1: refused', !isCard(p) && /level 3 and admin only/.test(p.error || ''), p.error);
  p = await ask('kiewit.level1', 'propose_conschedule_row_add', { job: 'Maple Run Fields', fields: { description: 'Grade' } }, 'add a task Grade to the Maple Run Fields construction schedule');
  ok('Kiewit level 1: refused ("level 2, level 3 and admin only")', !isCard(p) && /level 2, level 3 and admin only/.test(p.error || ''), p.error);
  p = await ask('paving.admin', 'propose_conschedule_row', { division: 'Paving', job: 'Maple Run Fields', row: 'Drain tile', fields: { status: 'Complete' } },
    'mark Drain tile Complete on the Paving Maple Run Fields construction schedule');
  ok('Paving: refused ("Paving has no Construction Schedule")', !isCard(p) && /Paving has no Construction Schedule/.test(p.error || ''), p.error);
  p = await ask('turf.admin', 'propose_conschedule_row', { job: 'Aspen Gate Yard', row: 'Drain tile', fields: { status: 'Complete' } },
    'mark Drain tile Complete on the Aspen Gate Yard construction schedule');
  ok('an archived job: refused ("is archived. Restore it first.")', !isCard(p) && /Aspen Gate Yard.*is archived\. Restore it first\./.test(p.error || ''), p.error);
  p = await ask('turf.admin', 'propose_conschedule_row_add', { job: 'Cedar Hollow Lot', fields: { description: 'Grade' } }, 'add a task Grade to the Cedar Hollow Lot construction schedule');
  ok('a job with no schedule saved yet: refused, said how to start one', !isCard(p) && /no saved Construction Schedule yet/.test(p.error || ''), p.error);
  p = await ask('turf.admin', 'propose_conschedule_row_add', { job: 'Maple Run Fields' }, 'apply the Spring Sod template to the Maple Run Fields construction schedule');
  ok('a template applied: refused ("do it on the Construction Schedule tab")', !isCard(p) && /Applying a construction template is not done from chat: do it on the Construction Schedule tab\./.test(p.error || ''), p.error);
  p = await ask('turf.admin', 'propose_conschedule_row', { job: 'Maple Run Fields', row: 'Edge trim', fields: {} }, 'move Edge trim above Sod install on the Maple Run Fields construction schedule');
  ok('a row moved (D14): refused in words', !isCard(p) && /Moving a row.*Construction Schedule tab, not from chat/.test(p.error || ''), p.error);
  p = await ask('turf.admin', 'propose_conschedule_row', { job: 'Maple Run Fields', row: 'Edge trim', fields: { timing: 'Same time as the task above' } },
    'make Edge trim depend on Drain tile on the Maple Run Fields construction schedule');
  ok('what a row depends on (D14): refused in words', !isCard(p) && /what a row depends on/.test(p.error || ''), p.error);
  p = await ask('turf.admin', 'propose_conschedule_row', { job: 'Maple Run Fields', row: 'Edge trim', fields: { timing: 'Same time as the task above' } },
    'run Edge trim at the same time as Drain tile on the Maple Run Fields construction schedule');
  ok('a row timed with one particular task (D14): refused in words', !isCard(p) && /which task a row runs at the same time as/.test(p.error || ''), p.error);
  p = await ask('turf.admin', 'propose_conschedule_row', { job: 'Maple Run Fields', row: 'Edge trim', fields: { timing: 'Same time as the task above' } },
    'run Edge trim at the same time as the task above on the Maple Run Fields construction schedule');
  ok('…"the same time as the task above" is the tab\'s own choice: prepared', isCard(p) && blockRow(p.card, 'timing').after === 'Same time as the task above', p.error || rowsOf(p.card || {}));
  if (isCard(p)) await cancel('turf.admin', p.card);
  p = await ask('turf.admin', 'propose_conschedule_row', { job: 'Maple Run Fields', row: 'Sod install', fields: { start: '2027-03-08' } },
    'move the Sod install start on the Maple Run Fields construction schedule to 2027-03-08');
  ok('…a date moved is not a row moved: prepared', isCard(p) && blockRow(p.card, 'start').after === '03/08/2027', p.error || rowsOf(p.card || {}));
  if (isCard(p)) await cancel('turf.admin', p.card);
  p = await ask('turf.admin', 'propose_conschedule_row', { job: 'Maple Run Fields', row: 'Drain tile task', fields: { deliverable: 'Template drawings' } },
    'set the deliverable of the Drain tile task on the Maple Run Fields construction schedule to Template drawings');
  ok('…a deliverable that reads "Template drawings" is no template applied, and the row named with its kind word is found: prepared', isCard(p)
    && blockRow(p.card, 'deliverable').after === 'Template drawings' && /Drain tile/.test(blockRow(p.card, 'row').after), p.error || p.needs || rowsOf(p.card || {}));
  if (isCard(p)) await cancel('turf.admin', p.card);
  const log = await q("SELECT detail FROM mathis_action_log WHERE company_code = $1 AND event = 'refused'", [CO]);
  ok('the change log holds no figure and no PM of a refusal', log.every(r => !MONEY.test(cardText(r.detail)) && !/Dana Pike/.test(cardText(r.detail))), log.slice(0, 2));
}

// ── Stale, Undo's limits, readers ───────────────────────────────────────────

async function staleAndReaders() {
  section('Stale cards, Undo\'s limits, and what each reader sees');
  await seedAll();
  let p = await propose('turf.admin', 'propose_conschedule_row', { job: 'Maple Run Fields', row: 'Drain tile', fields: { priority: 'High' } },
    { message: 'set the priority of Drain tile on the Maple Run Fields construction schedule to High' });
  const cur = await sched();
  cur.rows.find(r => r.id === 'ra3').deliverable = 'As-built';
  await pagePut('turf.level3', csKey('turf'), cur);
  let c = isCard(p) ? await confirm('turf.admin', p.card) : null;
  ok('the row changed on the tab since the card was made: stale, nothing written over it', statusOfC(c) === 'stale' && (await rowOf('turf', 'ra3')).priority === 'Medium'
    && (await rowOf('turf', 'ra3')).deliverable === 'As-built', [statusOfC(c), c && c.body && c.body.card && c.body.card.result]);
  await seedAll();
  p = await propose('turf.admin', 'propose_conschedule_row', { job: 'Maple Run Fields', row: 'Drain tile', fields: { priority: 'High' } },
    { message: 'set the priority of Drain tile on the Maple Run Fields construction schedule to High' });
  const cur2 = await sched();
  cur2.header.company = 'Elsewhere Co';
  await pagePut('turf.level3', csKey('turf'), cur2);
  c = isCard(p) ? await confirm('turf.admin', p.card) : null;
  ok('another part of the schedule changed since (D16): the card still lands on the newer save, that change kept', done(c) && (await rowOf('turf', 'ra3')).priority === 'High'
    && (await sched()).header.company === 'Elsewhere Co', statusOfC(c));
  const cur3 = await sched();
  cur3.rows.find(r => r.id === 'ra3').priority = 'Low';
  await pagePut('turf.level3', csKey('turf'), cur3);
  const u = await undo('turf.admin', p.card);
  ok('Undo once the row changed since: not offered', !isNewCard(u, p.card) && /changed since/.test(flat(u.body)), u.body);
  await seedAll();
  p = await propose('turf.level3', 'propose_conschedule_row', { job: 'Maple Run Fields', row: 'Drain tile', fields: { priority: 'High' } },
    { message: 'set the priority of Drain tile on the Maple Run Fields construction schedule to High' });
  c = isCard(p) ? await confirm('turf.level3', p.card) : null;
  await setRoles('turf.level3', { turf: 'level2' });
  let uu;
  try { uu = await undo('turf.level3', p.card); } finally { await setRoles('turf.level3', PEOPLE['turf.level3'].roles); }
  ok('Undo by the same login now at Turf level 2: refused at its own tier', done(c) && !isNewCard(uu, p.card) && /not available at your level/.test(flat(uu.body)), uu.body);
  await age(p.card, 25);
  const late = await undo('turf.level3', p.card);
  ok('Undo after 25 hours: refused', !isNewCard(late, p.card) && /24 hours/.test(flat(late.body)), late.body);

  await seedAll();
  const dp = await propose('turf.level3', 'propose_conschedule_row_delete', { job: 'Maple Run Fields', row: 'Drain tile' },
    { message: 'delete the Drain tile task from the Maple Run Fields construction schedule' });
  await setRoles('turf.level3', { turf: 'level2' });
  let own, dc;
  try {
    own = await act('GET', `/api/ai/mathis-actions?id=${dp.card.id}&thread=${dp.card.thread}`, null, 'turf.level3');
    dc = await confirm('turf.level3', dp.card, { confirmText: 'Drain tile' });
  } finally { await setRoles('turf.level3', PEOPLE['turf.level3'].roles); }
  const oc = own.body && own.body.card;
  ok('a delete card\'s maker moved to Turf level 2 (no Construction tab): sees the hidden card (no rows, no name)', oc && !rowsOf(oc).length && !/Drain tile/.test(cardText(Object.assign({}, oc, { request: null }))), oc);
  ok('…and the confirm is refused, nothing removed', dc && dc.statusCode >= 400 && Boolean(await rowOf('turf', 'ra3')), [dc && dc.statusCode, statusOfC(dc)]);

  p = await propose('turf.admin', 'propose_conschedule_row', { job: 'Maple Run Fields', row: 'Edge trim', fields: { status: 'Complete' } },
    { message: 'mark Edge trim Complete on the Maple Run Fields construction schedule' });
  ok('(setup) a card whose change leaves a bid line\'s tasks not all done', isCard(p), p.error);
  if (isCard(p)) {
    const l3 = preview.filterCard(p.card, await authzOf('turf.level3'));
    ok('a Turf level 3 reader: every row, and Afterwards', l3 && same(rowKeys(l3), rowKeys(p.card)) && (l3.sections || []).some(x => x.key === 'afterwards'));
    const sales = preview.filterCard(p.card, await authzOf('turf.sales'));
    ok('a Turf sales reader (the tab shows them the schedule): Job and Division only, no section', sales && same(rowKeys(sales), ['job', 'division']) && !(sales.sections || []).length,
      sales && [rowKeys(sales), sales.sections]);
    const l2 = preview.filterCard(p.card, await authzOf('turf.level2'));
    ok('a Turf level 2 reader (no Construction tab): the hidden card', !l2 || preview.cardHidden(l2) || !rowKeys(l2).length, l2 && rowKeys(l2));
    const kl2 = preview.filterCard(p.card, await authzOf('kiewit.level2'));
    ok('a Kiewit login reading a Turf card: nothing', !kl2 || preview.cardHidden(kl2) || !rowKeys(kl2).length, kl2 && rowKeys(kl2));
    await cancel('turf.admin', p.card);
  }
  await seedAll();
  const cur4 = await sched();
  cur4.rows.find(r => r.id === 'ra5').status = 'Complete';
  await seedKey(csKey('turf'), cur4);
  p = await propose('turf.admin', 'propose_conschedule_row', { job: 'Maple Run Fields', row: 'Sod install', fields: { status: 'Complete' } },
    { message: 'mark Sod install Complete on the Maple Run Fields construction schedule' });
  ok('a change that completes a bid line: said to level 3 and up ("2100 / 05 now reads as complete")', isCard(p) && /2100 \/ 05 now reads as complete/.test(sectionText(p.card, 'afterwards')),
    isCard(p) && sectionText(p.card, 'afterwards'));
  if (isCard(p)) {
    const kp = await propose('kiewit.level2', 'propose_conschedule_row', { job: 'Maple Run Fields', row: 'Sod install', fields: { pct: '100' } },
      { message: 'set Sod install to 100 percent done on the Maple Run Fields construction schedule' });
    const asL2 = isCard(kp) ? preview.filterCard(kp.card, await authzOf('kiewit.level2')) : null;
    ok('…a Kiewit level 2 reader (no bid tab) reads no bid line', asL2 && !/on the bid|as complete/.test(sectionText(asL2, 'afterwards')) && /next time it is read/.test(sectionText(asL2, 'afterwards')),
      asL2 && sectionText(asL2, 'afterwards'));
    if (isCard(kp)) await cancel('kiewit.level2', kp.card);
    await cancel('turf.admin', p.card);
  }
  ok('readerSees: Turf level 3 yes, Turf level 2 and sales no; Kiewit level 2 yes, level 1 no', Boolean(CS)
    && rowKinds.readerSees({ kind: 'conschedule.row', division: 'turf' }, await authzOf('turf.level3'))
    && !rowKinds.readerSees({ kind: 'conschedule.row', division: 'turf' }, await authzOf('turf.level2'))
    && !rowKinds.readerSees({ kind: 'conschedule.row', division: 'turf' }, await authzOf('turf.sales'))
    && rowKinds.readerSees({ kind: 'conschedule.row', division: 'kiewit' }, await authzOf('kiewit.level2'))
    && !rowKinds.readerSees({ kind: 'conschedule.row', division: 'kiewit' }, await authzOf('kiewit.level1')));
}

// ── Which turns are offered these tools ─────────────────────────────────────

const CONSOLE = ['query', 'library', 'open', 'action'];
async function askTurn(user, body) {
  sent.length = 0; callIndex = 0;
  return quiet(() => call(askHandler, 'POST', '/api/ai/mathis', Object.assign({ division: 'all' }, body), user));
}
const offered = () => (sent[0] && sent[0].tools || []).map(t => t.name).filter(n => /^propose_/.test(n));
async function chat() {
  section('R18: the chat turn offers these tools to their phrases, and stays shut on questions, templates and the Scheduler');
  await seedAll();
  script = () => ({ text: 'Noted.', stop: 'end_turn' });
  const R = 'propose_conschedule_row', A = 'propose_conschedule_row_add', D = 'propose_conschedule_row_delete', H = 'propose_conschedule_header';
  const cases = [
    ['mark the Drain tile task Complete on the Maple Run Fields construction schedule', 'turf.level3', [R], [D]],
    ['set row 4 of the construction schedule to Complete', 'kiewit.level2', [R], [D]],
    ['add a milestone to the construction schedule for Maple Run Fields', 'mansio.admin', [A], [D]],
    ['delete the Drain tile task from the Maple Run Fields construction schedule', 'turf.admin', [D], []],
    ['change the PM on the construction schedule header to Jo Lane', 'turf.admin', [H], [D]],
    ['push the Sod install end date on the gantt chart to 2027-03-12', 'kiewit.admin', [R], [D]],
    ['remove the deliverable from the Sod install task on the construction schedule', 'turf.admin', [R], [D]],
    // Below the tier, Paving, and the collisions: none of them.
    ['mark the Drain tile task Complete on the Maple Run Fields construction schedule', 'turf.level2', [], null],
    ['mark the Drain tile task Complete on the Maple Run Fields construction schedule', 'turf.sales', [], null],
    ['mark the Drain tile task Complete on the Maple Run Fields construction schedule', 'kiewit.level1', [], null],
    ['mark the Drain tile task Complete on the Maple Run Fields construction schedule', 'paving.admin', [], null],
    ['what is on the construction schedule for Maple Run Fields?', 'turf.admin', [], null],
    ['apply the Spring Sod template to the Maple Run Fields construction schedule', 'turf.admin', [], null],
    ['delete the Spring Sod construction template', 'turf.admin', [], null],
    ['put Pat Rowe on the scheduler board for Monday', 'turf.admin', [], null],
    ['set the Maple Run Fields job status to Complete', 'turf.admin', [], null],
  ];
  for (const [message, user, want, unwanted] of cases) {
    await askTurn(user, { message, renders: CONSOLE, turnId: turnId() });
    const got = offered();
    const mine = got.filter(n => G6_TOOL.test(n));
    const label = `${user} "${message}"`;
    if (unwanted === null) ok(`${label}: none of these tools`, mine.length === 0, got);
    else ok(`${label}: ${want.join(', ')}${unwanted.length ? `, not ${unwanted.join(', ')}` : ''}`, want.every(n => got.includes(n)) && unwanted.every(n => !got.includes(n)), got);
  }
  const before = ['doc', 'po', 'procurement', 'supplier-contact', 'deadline', 'equipment-hours', 'custom-report', 'report-contact', 'branding', 'lists', 'crm', 'cs-template', 'scale', 'job'];
  await askTurn('turf.admin', { message: 'mark the Drain tile task Complete on the Maple Run Fields construction schedule', renders: CONSOLE, listens: before, turnId: turnId() });
  ok('a panel on a page that does not list conschedule (a page from before G6): no schedule tool', !offered().some(n => G6_TOOL.test(n)), offered());
  await askTurn('turf.admin', { message: 'mark the Drain tile task Complete on the Maple Run Fields construction schedule', renders: CONSOLE, listens: before.concat(['conschedule']), turnId: turnId() });
  ok('…the same page listing conschedule: offered', offered().includes(R), offered());
  script = null;

  section('R18: the intent reader on its own');
  const reads = t => { const r = intent.readIntent(t); return { f: r.families.filter(f => f === 'conschedule'), d: r.delFamilies.filter(f => f === 'conschedule') }; };
  for (const [t, f, d] of [
    ['mark the Drain tile task Complete on the construction schedule', true, false],
    ['set the end date of the Sod install task on the construction schedule to 2027-04-10', true, false],
    ['delete the Drain tile task from the construction schedule', true, true],
    ['delete row 4 of the construction schedule', true, true],
    ['remove Drain tile from the construction schedule', true, true],
    ['remove the deliverable from the Sod install task on the construction schedule', true, false],
    ['clear the end date on row 2 of the gantt chart', true, false],
    ['delete the construction schedule for Maple Run Fields', true, false],
    ['what is on the construction schedule?', false, false],
    ['apply the Spring Sod template to the construction schedule', false, false],
    ['save the construction schedule as a template', false, false],
    ['delete the Spring Sod construction template', false, false],
    ['put Pat Rowe on the scheduler for Monday', false, false],
  ]) {
    const r = reads(t);
    ok(`"${t}": ${f ? 'conschedule' : 'not conschedule'}${d ? ', a row\'s delete' : ''}`, (r.f.length > 0) === f && (r.d.length > 0) === d, intent.readIntent(t));
  }
  ok('…conschedule.row.delete is a delete kind', intent.DELETE_KINDS.includes('conschedule.row.delete'));
}

// ── The division asked; values only from the user's words; the typed text ──

async function askedAndTyped() {
  section('The division asked of a login that may change a schedule in more than one (the question shown, never the hidden card)');
  await seedAll();
  const msg = 'set the priority of Drain tile on the Maple Run Fields construction schedule to Low';
  let p = await propose('all.admin', 'propose_conschedule_row', { job: 'Maple Run Fields', row: 'Drain tile', fields: { priority: 'Low' } }, { message: msg });
  const n = p.card && p.card.needs;
  ok('an admin of every division, no division named (the job in three): asked "Which division is the job in?", the three to pick from', Boolean(p.card) && p.card.status === 'needs'
    && n && n.question === 'Which division is the job in?' && same((n.choices || []).map(c => c.label), ['Turf Management', 'Kiewit Pinetree', 'Kiewit Mansio']),
    p.card && { status: p.card.status, title: p.card.title, needs: n });
  ok('…the model told to ask that question, not "not available at your level"', /Which division is the job in\?/.test(p.modelText || '') && !/not available at your level/.test(p.modelText || ''), p.modelText);
  ok('…no schedule text on the question (no row, no PM)', Boolean(p.card) && !/Dana Pike/.test(cardText(Object.assign({}, p.card, { request: null }))));
  const asL2 = p.card ? preview.filterCard(p.card, await authzOf('turf.level2')) : null;
  ok('…the same question read by a login that may change no schedule: the hidden card, no choices', Boolean(asL2) && /^A change card you made in/.test(asL2.title || '')
    && !((asL2.needs && asL2.needs.choices) || []).length, asL2 && { title: asL2.title, needs: asL2.needs });
  p = await propose('all.admin', 'propose_conschedule_row', { division: 'Kiewit Mansio', job: 'Maple Run Fields', row: 'Drain tile', fields: { priority: 'Low' } },
    { message: 'in Kiewit Mansio, ' + msg, thread: p.thread });
  ok('…answered (Kiewit Mansio named): a card in Kiewit Mansio', isCard(p) && p.card.division === 'mansio', p.error || p.needs || (p.card && p.card.status));
  if (isCard(p)) await cancel('all.admin', p.card);

  section('A value the user never typed is not taken: a date, a figure, a row\'s words, a header box');
  await seedAll();
  const ask = (tool, input, message) => propose('turf.admin', tool, Object.assign({ job: 'Maple Run Fields' }, input), { message });
  p = await ask('propose_conschedule_row', { row: 'Sod install', fields: { start: '2027-03-20' } }, 'change the start date of the Sod install row on the Maple Run Fields construction schedule');
  ok('a Start Date not in the message: not prepared ("must be the date the user gave")', !isCard(p) && /Start Date must be the date the user gave: 2027-03-20 is not in what they typed/.test(p.error || ''), p.error || (p.card && rowsOf(p.card)));
  p = await ask('propose_conschedule_row', { row: 'Drain tile', fields: { duration: '7' } }, 'change the duration of the Drain tile row on the Maple Run Fields construction schedule');
  ok('a Duration not in the message: not prepared ("must be the user\'s own figure")', !isCard(p) && /Duration must be the user's own figure: 7 is not in what they typed/.test(p.error || ''), p.error || (p.card && rowsOf(p.card)));
  p = await ask('propose_conschedule_row', { row: 'Drain tile', fields: { pct: '60' } }, 'change the percent done of the Drain tile row on the Maple Run Fields construction schedule');
  ok('…nor a % Done', !isCard(p) && /% Done must be the user's own figure: 60 is not in what they typed/.test(p.error || ''), p.error || (p.card && rowsOf(p.card)));
  p = await ask('propose_conschedule_row', { row: 'Drain tile', fields: { deliverable: 'As-built set' } }, 'set the deliverable of the Drain tile row on the Maple Run Fields construction schedule');
  ok('a row\'s Deliverable not in the message: not prepared ("Use the user\'s own words")', !isCard(p) && /Use the user's own words for the Deliverable: "As-built set" is not in what they typed/.test(p.error || ''), p.error || (p.card && rowsOf(p.card)));
  p = await ask('propose_conschedule_row_add', { fields: { description: 'Grade the infield' } }, 'add a task to the Maple Run Fields construction schedule');
  ok('…nor a new row\'s Description', !isCard(p) && /Use the user's own words for the Description/.test(p.error || ''), p.error || (p.card && rowsOf(p.card)));
  p = await ask('propose_conschedule_header', { fields: { company: 'Other Co' } }, 'change the company name on the Maple Run Fields construction schedule header');
  ok('a header box not in the message: not prepared ("Use the user\'s own words for the Company Name")', !isCard(p) && /Use the user's own words for the Company Name: "Other Co" is not in what they typed/.test(p.error || ''), p.error || (p.card && rowsOf(p.card)));
  p = await ask('propose_conschedule_row', { row: 'Drain tile', fields: { duration: '7', deliverable: 'As-built set' } },
    'set the Drain tile row on the Maple Run Fields construction schedule to a duration of 7 with deliverable As-built set');
  ok('…each typed: prepared (Duration 7, Deliverable As-built set)', isCard(p) && blockRow(p.card, 'deliverable') && blockRow(p.card, 'deliverable').after === 'As-built set'
    && /^7 days/.test(blockRow(p.card, 'duration') ? blockRow(p.card, 'duration').after : ''), p.error || (p.card && rowsOf(p.card)));
  if (isCard(p)) await cancel('turf.admin', p.card);

  section('A delete\'s typed text: the description to 60 characters, else the code, else ROW n');
  const LONG = 'Install the subsurface drain tile along the north and east field edges';
  await seedKey(csKey('turf'), Object.assign(SCHED(), { rows: SCHED().rows.concat([TASK({ id: 'ra6', code: '3300', subcode: '10', description: LONG }),
    TASK({ id: 'ra7', code: '2100', subcode: '05', description: '' })]) }));
  p = await propose('turf.admin', 'propose_conschedule_row_delete', { job: 'Maple Run Fields', row: 'row 6' }, { message: 'delete row 6 of the Maple Run Fields construction schedule' });
  ok(`a description of ${LONG.length} characters: its first 60 typed ("${LONG.slice(0, 60).trim()}")`, isCard(p) && p.card.confirm.typed === LONG.slice(0, 60).trim(), p.error || (p.card && p.card.confirm));
  if (isCard(p)) await cancel('turf.admin', p.card);
  p = await propose('turf.admin', 'propose_conschedule_row_delete', { job: 'Maple Run Fields', row: 'row 7' }, { message: 'delete row 7 of the Maple Run Fields construction schedule' });
  ok('a row with a code and no description: its code typed (2100)', isCard(p) && p.card.confirm.typed === '2100', p.error || (p.card && p.card.confirm));
  if (isCard(p)) await cancel('turf.admin', p.card);

  section('A job on the job list as read, its own record archived by the time it is opened (archived meanwhile): refused');
  await seedAll();
  // The job list is read first (it lists Maple Run Fields); the job is
  // archived on a page just after, before its record is read.
  const wasCat = invokeM.HANDLERS['po-catalog'];
  invokeM.HANDLERS['po-catalog'] = () => async (req, res) => {
    await wasCat()(req, res);
    await seedKey(jobKey('turf', 'g6j1'), Object.assign(MAPLE(), { archived: true, archivedAt: '2026-12-01T00:00:00Z', archivedBy: 'Page Person' }));
  };
  try {
    p = await propose('turf.admin', 'propose_conschedule_row', { job: 'Maple Run Fields', row: 'Drain tile', fields: { priority: 'Low' } },
      { message: 'set the priority of Drain tile on the Maple Run Fields construction schedule to Low' });
  } finally { invokeM.HANDLERS['po-catalog'] = wasCat; }
  ok('its record archived when read: "is archived. Restore it first.", nothing prepared', !isCard(p) && /Maple Run Fields.*is archived\. Restore it first\./.test(p.error || ''), p.error || (p.card && p.card.status));
  await seedAll();
}

// ── The write's own Conflict named for the schedule; Paving's keys; the phrases ──

async function staleWordsAndPaving() {
  section('Another row saved between the confirm\'s read and the write: stale, the schedule named (not this card\'s row)');
  await seedAll();
  const p = await propose('turf.admin', 'propose_conschedule_row', { job: 'Maple Run Fields', row: 'Drain tile', fields: { priority: 'High' } },
    { message: 'set the priority of Drain tile on the Maple Run Fields construction schedule to High' });
  ok('(setup) a card', isCard(p), p.error);
  const was = invokeM.HANDLERS['data/[key]'];
  invokeM.HANDLERS['data/[key]'] = () => async (req, res) => {
    if (req.method === 'PUT') {
      const cur = await sched();
      cur.rows.find(r => r.id === 'ra2').description = 'Sod install west';
      await pagePut('turf.level3', csKey('turf'), cur);
    }
    return was()(req, res);
  };
  let c;
  try { c = isCard(p) ? await confirm('turf.admin', p.card) : null; } finally { invokeM.HANDLERS['data/[key]'] = was; }
  const said = flat(c && c.body && c.body.card && c.body.card.result);
  ok('stale; Drain tile untouched (Medium), the colleague\'s Sod install west kept', statusOfC(c) === 'stale' && (await rowOf('turf', 'ra3')).priority === 'Medium'
    && (await rowOf('turf', 'ra2')).description === 'Sod install west', [statusOfC(c), said]);
  ok('…the words name the schedule ("The Construction Schedule of Maple Run Fields (MR-101) changed since this card was made"), not Drain tile',
    /The Construction Schedule of Maple Run Fields \(MR-101\) changed since this card was made/.test(said) && !/Drain tile on the Construction Schedule/.test(said), said);

  section('Paving has no Construction Schedule: a Mathis save or merge of a key under its prefix is refused');
  await seedAll();
  const PK = 'fct_paving_conschedule_g6j1';
  for (const user of ['paving.admin', 'plat.a', 'all.admin']) {
    const a = await mathisCall(user, 'PUT', PK, { value: SCHED() });
    ok(`${user}, a marked PUT of ${PK}: 403 "Paving has no Construction Schedule.", nothing stored`, a.status === 403 && a.body.error === 'Refused'
      && a.body.detail === 'Paving has no Construction Schedule.' && (await blob(PK)) === undefined, [a.status, a.body]);
  }
  await seedKey(PK, SCHED());
  const m = await mathisCall('paving.admin', 'PATCH', PK, { fields: { header: { company: 'Merged Co' } } });
  ok('…a marked PATCH of one: 403, nothing merged', m.status === 403 && /Paving has no Construction Schedule/.test(m.body.detail || '') && (await blob(PK)).header.company === 'Fieldline Schedules Co', [m.status, m.body]);
  const d = await mathisCall('paving.admin', 'PUT', PK, { value: null });
  ok('…a marked delete of one: 403, still there', d.status === 403 && Boolean(await blob(PK)), [d.status, d.body]);
  const pg = await quiet(() => call(dataH, 'PUT', `/api/data/${PK}?key=${PK}`, { value: Object.assign(SCHED(), { updatedAt: new Date().toISOString() }) }, 'paving.admin'));
  ok('…a page\'s own save of it (not marked): as before', pg.statusCode === 200, [pg.statusCode, pg.body]);
  await q('DELETE FROM app_data WHERE key = $1', [S(PK)]);

  section('The phrases a schedule row\'s delete is never read from: a template or the Scheduler named, one box of a row or of the header');
  const reads = t => { const r = intent.readIntent(t); return { f: r.families.filter(f => f === 'conschedule'), d: r.delFamilies.filter(f => f === 'conschedule') }; };
  for (const t of ['add the Drain tile task from the template to the construction schedule', 'put the Sod install task from the scheduler on the construction schedule']) {
    ok(`"${t}": not conschedule (a template or the Scheduler named)`, !reads(t).f.length, intent.readIntent(t));
  }
  for (const t of ['remove the PM from the construction schedule header', 'delete the dependency on row 3 of the construction schedule',
    'delete the header on the construction schedule', 'delete the pct on row 2 of the construction schedule']) {
    ok(`"${t}": no row's delete (a box, not a row)`, !reads(t).d.length, intent.readIntent(t));
  }
}

const STEPS = [wiring, whoMay, parity, gates, rowChange, multiRows, addDeleteHeader, refusals, staleAndReaders, chat, askedAndTyped, staleWordsAndPaving];
(async () => {
  try {
    await setUp();
    await seedAll();
    for (const f of (process.env.G6T_ONLY ? process.env.G6T_ONLY.split(',') : STEPS.map(s => s.name))) {
      try { await STEPS.find(s => s.name === f)(); }
      catch (err) { ok(`${f} ran to the end`, false, (err && err.stack || String(err)).split('\n').slice(0, 4).join(' | ')); }
      script = null;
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
