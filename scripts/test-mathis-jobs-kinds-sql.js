#!/usr/bin/env node
'use strict';
/**
 * Mathis change cards on a job's own record (PR 4 G2: api/lib/mathis-
 * actions/kinds/jobs.js), against a real Postgres: a job's Info fields
 * (job.fields, its Field Type and assignments included), the year it counts
 * in on the Home tab (job.homeYear) and one day of its Projection Planner
 * (job.planner), with the shared pieces they write through: the per-key tier
 * table (api/lib/job-field-tiers.js) the data handler holds every Mathis
 * merge into a job record to (api/lib/mathis-knobs.js), the index stamp a
 * landed write moves (api/lib/job-index.js) and the chain a card's writes on
 * one job keep (kinds/job-write.js).
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-mathis-jobs-kinds-sql.js
 *      (schema applied: auth-schema.sql then neon-schema.sql)
 *
 * Driven through the real handlers, in-process: api/ai/mathis.js with a
 * stand-in model, api/ai/mathis-actions.js, and the page's own endpoint
 * (PATCH /api/data/<key>) with the neon driver swapped for this pool. The
 * stand-in model never reaches the network; the key below is a placeholder
 * the stub ignores.
 *
 * Covers T1 to T9 for each kind: who may, at each tier in each division, and
 * the handler's own refusals (the G2 T list: the index stamp, a Mathis PATCH
 * of bid lines refused at level 3, a key not in the table refused with no
 * `mathis` object, Turf level 1 refused through Mathis while the page's own
 * box saves, an HTTP `mathis` carrying no knob); what each tier's card shows
 * (sales the Job and Division rows only, level 1 the Info fields and a
 * planner day's bid line only, the home year only behind an open Home tab,
 * the D6 line by level); the card text naming no figure (R20); archived and
 * deleted jobs refused; the Field Type held to the division's list; stale
 * cards and a colleague's write between the preflight and the write; one
 * write for a double confirm; several jobs on one card, all or nothing; Undo
 * for 24 hours only while the record is as the card left it (a planner day
 * with no entry before put back to none, so the page's auto-fill fills it
 * again: _ppAutoFill lifted from each page); no rid (R6); which turns are
 * offered these tools; and a guard that the kinds, tools, families and
 * intent readings before G2 are as they were.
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

process.env.JWT_SECRET = 'mathis-jobs-kinds-secret';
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
// The modules G2 adds: missing on the code before it, so each check that
// needs one fails there rather than the whole run.
const opt = p => { try { return require(path.join(ROOT, p)); } catch (err) { if (err.code === 'MODULE_NOT_FOUND') return null; throw err; } };
const actions  = require(path.join(ROOT, 'api/lib/mathis-actions'));
const registry = require(path.join(ROOT, 'api/lib/mathis-actions/registry.js'));
const rowKinds = require(path.join(ROOT, 'api/lib/mathis-actions/kinds'));
const intent   = require(path.join(ROOT, 'api/lib/mathis-actions/intent.js'));
const invokeM  = require(path.join(ROOT, 'api/lib/mathis-actions/invoke.js'));
const common   = require(path.join(ROOT, 'api/lib/mathis-actions/kinds/common.js'));
const JK       = opt('api/lib/mathis-actions/kinds/jobs.js');
const JW       = opt('api/lib/mathis-actions/kinds/job-write.js');
const TIERS_T  = opt('api/lib/job-field-tiers.js');
const MK       = opt('api/lib/mathis-knobs.js');
const JI       = opt('api/lib/job-index.js');
const JV       = require(path.join(ROOT, 'api/lib/job-version.js'));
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

const CO = 'MATHJOBTEST';
const S = key => `${CO}:${key}`;
const TOKENS = {};
const IDS = {};
const DIVS = ['turf', 'paving', 'kiewit', 'mansio'];
const PFX = { turf: 'fct_', paving: 'fct_paving_', kiewit: 'fct_kiewit_', mansio: 'fct_mansio_' };
const DLABEL = { turf: 'Turf Management', paving: 'Paving', kiewit: 'Kiewit Pinetree', mansio: 'Kiewit Mansio' };
const PAGE = { turf: 'tracker.html', paving: 'paving.html', kiewit: 'kiewit-pinetree.html', mansio: 'kiewit-mansio.html' };
const TIERS = ['sales', 'level1', 'level2', 'level3', 'admin', 'no_access'];
const jobKey = (d, id) => `${PFX[d]}project_${id}`;
const idxKey = d => `${PFX[d]}projects_index`;

// The planner's day: a weekday two to three weeks from the real today (the
// page's auto-fill reads the clock), and the day before it.
const isoOf = t => new Date(t).toISOString().slice(0, 10);
const PLAN_DAY = (() => { let t = Date.now() + 14 * 86400000; while ([0, 6].includes(new Date(t).getUTCDay())) t += 86400000; return isoOf(t); })();
const PLAN_NEXT = (() => { let t = Date.parse(PLAN_DAY + 'T12:00:00Z') + 86400000; while ([0, 6].includes(new Date(t).getUTCDay())) t += 86400000; return isoOf(t); })();
const TODAY = isoOf(Date.now());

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
  await q('DELETE FROM users WHERE company_code = $1', [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}

// One login per tier in each division (`turf.level3`...), a platform admin,
// and a login at level 2 in Turf and level 3 in Paving (mixed).
const PEOPLE = {};
for (const d of DIVS) for (const t of TIERS) PEOPLE[`${d}.${t}`] = { roles: { [d]: t } };
Object.assign(PEOPLE, {
  'all.admin': { roles: { turf: 'admin', paving: 'admin', kiewit: 'admin', mansio: 'admin' } },
  'plat.a': { roles: null, platform: true },
  'mixed': { roles: { turf: 'level2', paving: 'level3' } },
});

async function setUp() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Fieldline Jobs Co', '{turf,paving,kiewit,mansio}')", [CO]);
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
const pool_sql = makeSql(pool);

const seedKey = (key, value, ago = '1 minute') => q(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, clock_timestamp() - $3::interval)
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`, [S(key), JSON.stringify(value), ago]);
const dropKey = key => q('DELETE FROM app_data WHERE key = $1', [S(key)]);
const blob = async key => { const r = await q('SELECT value FROM app_data WHERE key = $1', [S(key)]); return r.length ? r[0].value : undefined; };
const versionOf = async key => ((await q(`SELECT to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS v FROM app_data WHERE key = $1`, [S(key)]))[0] || {}).v || null;
const job = (d, id = 'g2j1') => blob(jobKey(d, id));
const tsOf = async d => { const v = await blob(idxKey(d)); return v && typeof v === 'object' && !Array.isArray(v) ? v._ts : null; };
// A page's own merge into the record (the job card's box saved), on the version it read.
async function pagePatch(as, key, fields, base) {
  const baseVersion = base === undefined ? await versionOf(key) : base;
  return quiet(() => call(dataH, 'PATCH', `/api/data/${key}?key=${key}&versions=1`, { fields, baseVersion }, as));
}
const jobWrites = () => statements.filter(s => /UPDATE app_data/.test(s.text) && s.values.some(v => typeof v === 'string' && /:fct_(?:[a-z]+_)?project_/.test(v))).length;

async function authzOf(user) {
  const payload = await auth.requireAuth({ headers: { authorization: 'Bearer ' + TOKENS[user] } }, fakeRes());
  return mctx.authzFrom(payload);
}
async function newThread(user) {
  return Number((await q("INSERT INTO mathis_threads (company_code, user_id, division) VALUES ($1, $2, 'all') RETURNING id", [CO, IDS[user]]))[0].id);
}
let turnSeq = 0;
const turnId = () => `g2t-${Date.now().toString(36)}-${++turnSeq}`;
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
const cancel = (user, card) => card ? act('POST', '/api/ai/mathis-actions', { op: 'cancel', id: card.id, thread: card.thread, caps: M18 }, user) : null;
async function logOf(id) { return q('SELECT event, user_id, username, division, detail FROM mathis_action_log WHERE action_id = $1 ORDER BY id', [id]); }
async function itemsOfCard(id) { return q('SELECT * FROM mathis_action_items WHERE action_id = $1 ORDER BY seq', [id]); }
async function setRoles(user, roles) { await q('UPDATE users SET division_roles = $1 WHERE id = $2', [JSON.stringify(roles), IDS[user]]); }
async function age(card, hours) { await q(`UPDATE mathis_actions SET finished_at = NOW() - make_interval(hours => $2::int) WHERE id = $1`, [card.id, hours]); }
const rowsOf = card => (card.blocks || []).flatMap(b => b.rows || []);
const blockRow = (card, key) => rowsOf(card).find(r => r.key === key) || null;
const rowKeys = card => rowsOf(card).map(r => r.key);
const sectionText = (card, key) => flat(((card.sections || []).find(x => x.key === key) || {}).items || []);
const done = c => Boolean(c && c.body && c.body.card && c.body.card.status === 'done');
const statusOfC = c => c && c.body && c.body.card ? c.body.card.status : (c && c.body && c.body.error);
const cardOf = c => (c && c.body && c.body.card) || {};
const isCard = r => Boolean(r && r.card && r.card.status === 'proposed');
const isNewCard = (u, card) => Boolean(u && u.statusCode === 200 && u.body && u.body.card && u.body.card.id !== card.id);
// Undo: the put-back card, confirmed.
async function undoAll(user, card) {
  const u = await undo(user, card);
  if (!isNewCard(u, card)) return { offered: false, u };
  const c = await confirm(user, Object.assign(u.body.card, { thread: card.thread }));
  return { offered: true, u, c };
}

// ── The records ─────────────────────────────────────────────────────────────

const DAY = o => Object.assign({ employees: [], equipment: [], crew: {}, halfDay: false, noWork: false, noWorkReason: '', notes: '' }, o || {});
// A job as the page stores one: Maple Run Fields with two bid lines, a Site,
// a Field Type, a crew assigned and one planned day; Cedar Hollow Lot with
// no bid lines; Birch Point Park plain; Aspen Gate Yard archived.
const MAPLE = d => Object.assign({ id: 'g2j1', 'project-name': 'Maple Run Fields', 'job-number': 'MR-101', status: 'In Progress', 'contract-type': 'Lump Sum',
  'contract-value': '150000', retention: '5', sqft: '82000', 'start-date': '2026-03-02', 'end-date': '2026-10-30', client: 'Riverbend Schools', gc: 'Stonefield Builders',
  pm: 'Dana Pike', address: '12 Orchard Lane', scope: 'Synthetic turf field', prevailing_wage: false,
  bidItems: [{ id: 'b1', cost_code: '2100', sub_code: '05', description: 'Sod install', quantity: '1000', unit: 'SF', unit_cost: '3', target_date: '' },
    { id: 'b2', cost_code: '3300', sub_code: '10', description: 'Drain tile', quantity: '400', unit: 'LF', unit_cost: '12' }],
  assigned_employees: ['Pat Rowe'], assigned_equipment: [],
  ppSchedule: { '2100||05': { [PLAN_NEXT]: DAY({ employees: ['Pat Rowe'] }) } },
  invoices: [{ id: 'i1', amount: '2500' }], invoiced: '2500' },
d === 'turf' ? { site: 'North Campus' } : {}, ['turf', 'paving'].includes(d) ? { 'field-type': 'Soccer', 'scope-of-work': 'Full Conversion' } : {});
const CEDAR = () => ({ id: 'g2j2', 'project-name': 'Cedar Hollow Lot', 'job-number': 'CH-202', status: 'In Progress', bidItems: [] });
const BIRCH = () => ({ id: 'g2j3', 'project-name': 'Birch Point Park', 'job-number': 'BP-303', status: 'Awarded', bidItems: [] });
const ASPEN = () => ({ id: 'g2jA', 'project-name': 'Aspen Gate Yard', 'job-number': 'AG-909', status: 'Complete', archived: true, archivedAt: '2026-11-01T00:00:00Z', bidItems: [] });
const LISTS = () => ({ employees: [{ name: 'Pat Rowe', rate: 41.5 }, { name: 'Sam Hale', rate: 38 }, 'Jo Lane'], equipment: [{ name: 'Loader 7', rate: 95 }, 'Roller 2'],
  // A job card's Field Type and Scope of Work offer Field Types and Scope of
  // Work; the list PR 664 first used (project_field_types) is offered nowhere.
  field_types: ['Soccer', 'Baseball', 'Multi-Sport'], scope_of_work: ['Tear Out and Replace', { value: 'Full Conversion' }, 'Resurface'],
  project_field_types: ['Cricket'], suppliers: [], _crm_lists_seeded: true });
const LISTS_KEY = { turf: 'fct_lists', paving: 'fct_paving_lists', kiewit: 'fct_kiewit_lists', mansio: 'fct_mansio_lists' };
async function seedAll() {
  for (const d of DIVS) {
    await seedKey(idxKey(d), { ids: ['g2j1', 'g2j2', 'g2j3'], archived: ['g2jA'], _ts: 1000 });
    await seedKey(jobKey(d, 'g2j1'), MAPLE(d));
    await seedKey(jobKey(d, 'g2j2'), CEDAR());
    await seedKey(jobKey(d, 'g2j3'), BIRCH());
    await seedKey(jobKey(d, 'g2jA'), ASPEN());
    await seedKey(LISTS_KEY[d], LISTS());
  }
}
const MONEY = /\$|150,000|150000|2,500|41\.5|\b38\b|\b95\b/;
// A card's words for the figure checks: its clock stamps (created, expires,
// an Undo's until) and ids aside, which say 38 at the minute 38 (T-G2-T1).
const cardText = c => JSON.stringify(c, (k, v) => (/^(?:id|thread|thread_id|turn|turnId|seq|version)$|(?:At|_at|[uU]ntil)$/.test(k)
  || (typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(v)) ? undefined : v));

// ── Wiring ──────────────────────────────────────────────────────────────────

const G2_KINDS = ['job.fields', 'job.homeYear', 'job.planner'];
const G2_TOOLS = { propose_job_fields: 'job.fields', propose_job_home_year: 'job.homeYear', propose_planner_day: 'job.planner' };

async function wiring() {
  section('Wiring: the G2 kinds and tools, and the shared pieces');
  ok('kinds/jobs.js is registered: every G2 kind is a row kind', Boolean(JK) && G2_KINDS.every(k => rowKinds.isRowKind(k)), G2_KINDS.filter(k => !rowKinds.isRowKind(k)));
  ok('…fields and home year in family job, the planner in family planner, all records job', G2_KINDS.every(k => rowKinds.isRowKind(k)
    && rowKinds.spec(k).family === (k === 'job.planner' ? 'planner' : 'job') && rowKinds.spec(k).records === 'job'));
  ok('…the pages\' records kind job, with the panel\'s words for it (and Construction Schedules and the Financials bonus figures, for G3 to G6)',
    registry.RECORDS_KINDS.includes('job') && mtools.LISTEN_LABEL.job === 'job records' && mtools.LISTEN_LABEL.conschedule === 'Construction Schedules'
    && mtools.LISTEN_LABEL['fin-settings'] === 'the Financials bonus figures', registry.RECORDS_KINDS);
  const tools = registry.ROW_TOOLS.filter(t => G2_TOOLS[t.name]);
  ok('three tools, each for its kind: fields and planner homed in all four divisions, the home year in Turf and Paving', tools.length === 3
    && tools.every(t => t.kind === G2_TOOLS[t.name] && same((t.homes || []).slice().sort(), (t.kind === 'job.homeYear' ? ['paving', 'turf'] : DIVS.slice().sort()))),
  tools.map(t => [t.name, t.kind, t.homes]));
  ok('…none red, no typed confirm (no delete in G2)', G2_KINDS.every(k => rowKinds.isRowKind(k) && !rowKinds.spec(k).danger && rowKinds.spec(k).confirmText === null));
  ok('…fields and home year up to 25 jobs a card; the planner one day a card', G2_KINDS.every(k => rowKinds.isRowKind(k))
    && rowKinds.spec('job.fields').multi.max === 25 && rowKinds.spec('job.homeYear').multi.max === 25 && !rowKinds.spec('job.planner').multi);
  ok('…each its own inverse (an Undo is the same kind with the before values)', G2_KINDS.every(k => rowKinds.isRowKind(k) && rowKinds.spec(k).inverse({}) === k));
  ok('…the tier table: the spec\'s rows, Field Type and Scope of Work Turf and Paving at level 2 and up, bid lines, daily rows and the archive flags refused', Boolean(TIERS_T)
    && TIERS_T.INFO_KEYS.length === 27 && TIERS_T.REFUSED_KEYS.join() === 'bidItems,dailyRows,archived,archivedAt'
    && same(TIERS_T.rowFor('field-type', 'turf').levels, TIERS_T.L2_UP) && same(TIERS_T.rowFor('field-type', 'paving').levels, TIERS_T.L2_UP)
    && !TIERS_T.rowFor('field-type', 'kiewit') && !TIERS_T.rowFor('site', 'paving') && same(TIERS_T.rowFor('home-year', 'turf').levels, TIERS_T.L3_UP)
    && same(TIERS_T.rowFor('scope-of-work', 'turf').levels, TIERS_T.L2_UP) && same(TIERS_T.rowFor('scope-of-work', 'paving').levels, TIERS_T.L2_UP)
    && !TIERS_T.rowFor('scope-of-work', 'kiewit') && !TIERS_T.rowFor('scope-of-work', 'mansio')
    && !TIERS_T.rowFor('home-year', 'kiewit') && same(TIERS_T.rowFor('ppSchedule', 'mansio').levels, TIERS_T.L2_UP));
  ok('…CONSCHEDULE_TIERS for G6: Turf level 3, admin and platform; Kiewit and Mansio level 2 and up; Paving none', Boolean(TIERS_T)
    && same(TIERS_T.CONSCHEDULE_TIERS, { turf: ['level3', 'admin', 'platform'], paving: [], kiewit: TIERS_T.L2_UP, mansio: TIERS_T.L2_UP }));
  // The lanes after G2 name their own knobs (PR 4 G4: bidLine, markComplete; G3: keepYears, remove, undoAction); G2's kinds send none.
  // (PR 4 G5's `create`, sent by its new job in kinds/jobs.js, is its own suite's to hold: test-mathis-job-lifecycle-sql.)
  const sendsKnob = rel => /\bmathis\s*:/.test(fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1')
    .replace(/\{\s*mathis\s*:\s*\{\s*create\s*:\s*true\s*\}\s*\}/g, '{}'));
  ok('…mathis-knobs.js: no loosening knob of G2\'s own', Boolean(MK) && Array.isArray(MK.KNOBS) && Object.isFrozen(MK.KNOBS)
    && !['api/lib/mathis-actions/kinds/jobs.js', 'api/lib/mathis-actions/kinds/job-write.js'].some(sendsKnob), MK && MK.KNOBS);
}

// ── The handler (H): the G2 T list ─────────────────────────────────────────

// A Mathis call into the data handler, as invoke.js makes one (marked), with
// or without a `mathis` object.
async function mathisPatch(user, key, fields, o = {}) {
  const baseVersion = o.base === undefined ? await versionOf(key) : o.base;
  return quiet(() => invokeM.invoke('data/[key]', { method: 'PATCH', query: { key, versions: '1' }, body: { fields, baseVersion },
    authorization: 'Bearer ' + TOKENS[user], mathis: o.mathis }));
}

async function handler() {
  section('H: the data handler holds a Mathis merge into a job record to the tier table, and stamps the index after it lands');
  await seedAll();
  const K = jobKey('turf', 'g2j1');
  let ts0 = await tsOf('turf');
  let r = await mathisPatch('turf.level3', K, { bidItems: [] }, { mathis: { undoAction: true } });
  ok('a Mathis PATCH of bid lines at Turf level 3, a mathis object passed: 403 Refused, nothing written', r.status === 403 && r.body.error === 'Refused'
    && (await job('turf')).bidItems.length === 2, [r.status, r.body]);
  for (const [who, f] of [['turf.admin', { dailyRows: [] }], ['plat.a', { archived: true }], ['turf.admin', { archivedAt: 'x' }]]) {
    r = await mathisPatch(who, K, f);
    ok(`…${Object.keys(f)[0]} by ${who}: 403 at every level`, r.status === 403 && r.body.error === 'Refused', [r.status, r.body]);
  }
  r = await mathisPatch('turf.level2', K, { pin: true });
  ok('a Mathis-marked PATCH with no mathis object, Turf level 2, a key not in the table: 403', r.status === 403 && r.body.error === 'Refused'
    && /is not a field a change from chat sets/.test(r.body.detail || '') && (await job('turf')).pin === undefined, [r.status, r.body]);
  r = await mathisPatch('turf.level2', K, { 'home-year': '2025' });
  ok('…a key above the login\'s level (the Turf home year at level 2): 403', r.status === 403, [r.status, r.body]);
  r = await mathisPatch('turf.level2', K, { invoices: [] });
  ok('…invoices without invoiced (only together): 403', r.status === 403, [r.status, r.body]);
  r = await mathisPatch('turf.level1', K, { status: 'Complete' });
  // (What the page's own box does at level 1 is the page's rule, not pinned here.)
  ok('Turf level 1: status through Mathis 403, the record unchanged (D1: Mathis follows the documented tier)',
    r.status === 403 && (await job('turf')).status === 'In Progress', [r.status, r.body]);
  ts0 = await tsOf('turf');
  r = await mathisPatch('turf.level2', K, { status: 'Complete' });
  const ts1 = await tsOf('turf');
  ok('a landed Mathis PATCH (Turf level 2, status): 200 with its version, and the index _ts moves past the old one', r.status === 200 && r.body.ok && typeof r.body.version === 'string'
    && Number(ts1) > Number(ts0) && Number(ts1) >= Date.now() - 60000, [r.status, ts0, ts1]);
  const h2 = await pagePatch('turf.level2', K, { status: 'In Progress' });
  ok('…the page\'s own PATCH leaves the stamp as it was (the page saves draw from its poll as before)', h2.statusCode === 200 && (await tsOf('turf')) === ts1, [h2.statusCode, await tsOf('turf')]);
  r = await mathisPatch('turf.level2', K, { status: 'Awarded' }, { base: '2020-01-01T00:00:00.000000Z' });
  ok('…a Mathis PATCH on an old version: 409 Conflict, no stamp', r.status === 409 && r.body.error === 'Conflict' && (await tsOf('turf')) === ts1, [r.status, r.body]);
  await seedKey(idxKey('paving'), ['g2j1', 'g2j2', 'g2j3']);
  r = await mathisPatch('paving.level2', jobKey('paving', 'g2j1'), { status: 'On Hold' });
  ok('…an index stored as a bare list: the write lands, the list left as it is (no stamp to move)', r.status === 200 && same(await blob(idxKey('paving')), ['g2j1', 'g2j2', 'g2j3']), [r.status, await blob(idxKey('paving'))]);
  await seedKey(idxKey('kiewit'), { ids: ['g2j1'], _ts: Date.now() + 3600000 });
  const far = await tsOf('kiewit');
  r = await mathisPatch('kiewit.level2', jobKey('kiewit', 'g2j1'), { notes: 'Gate code 4411' });
  ok('…a stamp ahead of the clock still moves forward (old + 1)', r.status === 200 && Number(await tsOf('kiewit')) === Number(far) + 1, [far, await tsOf('kiewit')]);
  ok('bumpJobIndex: GREATEST(now, old + 1) in one statement, null where there is no index object', Boolean(JI) && typeof JI.bumpJobIndex === 'function'
    && (await JI.bumpJobIndex(pool_sql, CO, 'paving')) === null && Number(await JI.bumpJobIndex(pool_sql, CO, 'kiewit')) === Number(far) + 2);

  section('H: the tier table\'s Scope of Work row: Turf and Paving, level 2 and up (each a marked PATCH on the stored version)');
  await seedAll();
  const sw = {};
  for (const d of ['turf', 'paving']) {
    r = await mathisPatch(`${d}.level2`, jobKey(d, 'g2j1'), { 'scope-of-work': 'Resurface' });
    sw[d] = [r.status, (await job(d))['scope-of-work']];
  }
  r = await mathisPatch('turf.level1', jobKey('turf', 'g2j1'), { 'scope-of-work': 'Tear Out and Replace' });
  sw.turfL1 = [r.status, (await job('turf'))['scope-of-work']];
  r = await mathisPatch('kiewit.level2', jobKey('kiewit', 'g2j1'), { 'scope-of-work': 'Resurface' });
  sw.kiewit = [r.status, (await job('kiewit'))['scope-of-work']];
  ok('Turf and Paving level 2: 200, the value lands; Turf level 1: 403, the value as it was; Kiewit level 2 (its card has no Scope of Work): 403, nothing written',
    same(sw, { turf: [200, 'Resurface'], paving: [200, 'Resurface'], turfL1: [403, 'Resurface'], kiewit: [403, undefined] }), sw);

  section('H: a body or query carrying mathis gets no knob, and no Mathis check either');
  await seedAll();
  const vK = await versionOf(K);
  const h3 = await quiet(() => call(dataH, 'PATCH', `/api/data/${K}?key=${K}&versions=1&mathis=1`, { fields: { pin: true }, baseVersion: vK, mathis: { probe: 1 } }, 'turf.level2'));
  ok('an HTTP PATCH whose body and query say mathis: the page\'s rules alone (200 for a Turf level 2\'s own key), the stamp unmoved', h3.statusCode === 200
    && (await job('turf')).pin === true && (await tsOf('turf')) === 1000, [h3.statusCode, h3.body]);
  const reqs = {
    http: { method: 'PATCH', query: { mathis: '1' }, body: { mathis: { probe: 1 } } },
    httpOwn: { method: 'PATCH', query: {}, body: {}, mathis: { probe: 1 } },
    marked: { method: 'PATCH', query: {}, body: {}, [Symbol.for('fct.mathis-call')]: true },
    markedOwn: { method: 'PATCH', query: {}, body: { mathis: { probe: 2 } }, [Symbol.for('fct.mathis-call')]: true, mathis: { probe: 1 } },
  };
  ok('knob(): only a marked request with its own mathis object, a versioned key, a listed name (HTTP body, query or property: nothing)', Boolean(MK)
    && MK.knob(reqs.http, K, 'probe', ['probe']) === undefined && MK.knob(reqs.httpOwn, K, 'probe', ['probe']) === undefined
    && MK.knob(reqs.marked, K, 'probe', ['probe']) === undefined && MK.knob(reqs.markedOwn, K, 'probe', ['probe']) === 1
    && MK.knob(reqs.markedOwn, K, 'probe') === undefined && MK.knob(reqs.markedOwn, 'fct_scheduler_rows', 'probe', ['probe']) === undefined
    && !MK.isMathisCall(reqs.http) && !MK.isMathisCall(reqs.httpOwn) && MK.isMathisCall(reqs.marked));
  const bodyOnly = { method: 'PATCH', query: {}, body: { mathis: { probe: 1 } }, [Symbol.for('fct.mathis-call')]: true };
  ok('knob(): a marked request with no mathis object of its own reads none from its body (T-G2-T6)', Boolean(MK)
    && MK.knob(bodyOnly, K, 'probe', ['probe']) === undefined && MK.knob(Object.assign({}, bodyOnly, { query: { probe: '1' } }), K, 'probe', ['probe']) === undefined);
  ok('patchRefusal(): null off a Mathis call or off a job record; the table\'s words on one', Boolean(MK) && MK.patchRefusal(reqs.http, K, { pin: 1 }, {}) === null
    && MK.patchRefusal(reqs.marked, 'fct_scheduler_rows', { pin: 1 }, {}) === null && typeof MK.patchRefusal(reqs.marked, K, { pin: 1 }, { divisionRoles: { turf: 'admin' } }) === 'string');
}

// ── T1: who may, at each tier in each division ─────────────────────────────

const ASKS = {
  propose_job_fields: d => [{ division: DLABEL[d], job: 'Maple Run Fields', fields: { status: 'On Hold' } }, `set the Maple Run Fields job in ${DLABEL[d]} to On Hold`],
  propose_job_home_year: d => [{ division: DLABEL[d], job: 'Maple Run Fields', year: '2025' }, `count the Maple Run Fields job in ${DLABEL[d]} in 2025 on the Home tab`],
  propose_planner_day: d => [{ division: DLABEL[d], job: 'Maple Run Fields', cost_code: '2100', sub_code: '05', date: PLAN_DAY, add_employees: ['Sam Hale'] },
    `in the projection planner for Maple Run Fields in ${DLABEL[d]}, plan Sam Hale on cost code 2100 / 05 on ${PLAN_DAY}`],
};
const L2UP = ['level2', 'level3', 'admin', 'platform'];
const MAY = {
  propose_job_fields: () => L2UP,
  propose_job_home_year: d => (d === 'turf' ? ['level3', 'admin', 'platform'] : d === 'paving' ? L2UP : []),
  propose_planner_day: () => L2UP,
};
const TIER_OF = who => (who === 'plat.a' ? 'platform' : who.split('.')[1]);

async function whoMay() {
  section('T1: who may, at each tier in each division (fields and planner level 2 and up; the home year Turf level 3 and admin, Paving level 2 and up, Kiewit none)');
  await seedAll();
  for (const [tool, ask] of Object.entries(ASKS)) {
    for (const d of DIVS) {
      const [input, message] = ask(d);
      for (const who of TIERS.map(t => `${d}.${t}`).concat(['plat.a'])) {
        const may = MAY[tool](d).includes(TIER_OF(who));
        const r = await propose(who, tool, input, { message });
        if (may) ok(`${tool} ${who}: a card`, isCard(r) && r.card.division === d && r.card.kind === G2_TOOLS[tool], r.error || (r.card && [r.card.status, r.card.division]));
        else ok(`${tool} ${who}: no card, refused in words`, !isCard(r) && typeof r.error === 'string' && r.error.length > 0, r.error || (r.card && r.card.status));
        if (isCard(r)) await cancel(who, r.card);
      }
    }
  }
  let r = await propose('turf.sales', 'propose_job_fields', ASKS.propose_job_fields('turf')[0], { message: ASKS.propose_job_fields('turf')[1] });
  ok('a Turf sales login: "A sales login does not change a job\'s fields."', /A sales login does not change a job's fields/.test(r.error || ''), r.error);
  r = await propose('turf.level1', 'propose_job_fields', ASKS.propose_job_fields('turf')[0], { message: ASKS.propose_job_fields('turf')[1] });
  ok('a Turf level 1: refused, the level that may named', /level 2 and up/.test(r.error || ''), r.error);
  r = await propose('kiewit.admin', 'propose_job_home_year', ASKS.propose_job_home_year('kiewit')[0], { message: ASKS.propose_job_home_year('kiewit')[1] });
  ok('the Kiewit home-year refusal: "Kiewit\'s Home has no year to pick"', /Kiewit's Home has no year to pick/.test(r.error || ''), r.error);
  r = await propose('mansio.admin', 'propose_job_home_year', ASKS.propose_job_home_year('mansio')[0], { message: ASKS.propose_job_home_year('mansio')[1] });
  ok('…and Kiewit Mansio\'s', /Kiewit Mansio's Home has no year to pick/.test(r.error || ''), r.error);
  r = await propose('paving.level1', 'propose_planner_day', ASKS.propose_planner_day('paving')[0], { message: ASKS.propose_planner_day('paving')[1] });
  ok('a planner day at level 1: "The Schedule is view-only at your level."', /Schedule is view-only at your level/.test(r.error || ''), r.error);
  r = await propose('paving.admin', 'propose_job_fields', { division: 'Paving', job: 'Maple Run Fields', fields: { site: 'East Lot' } }, { message: 'set the site on the Maple Run Fields job in Paving to East Lot' });
  ok('Site outside Turf: refused (not a box on that card)', !isCard(r) && /Site is not a box on Paving's job card/.test(r.error || ''), r.error);
  r = await propose('kiewit.admin', 'propose_job_fields', { division: 'Kiewit Pinetree', job: 'Maple Run Fields', fields: { field_type: 'Soccer' } }, { message: 'set the field type on the Maple Run Fields job in Kiewit Pinetree to Soccer' });
  ok('Field Type outside Turf and Paving: refused', !isCard(r) && /Field Type is not a box on Kiewit Pinetree's job card/.test(r.error || ''), r.error);
  r = await propose('mixed', 'propose_job_home_year', { job: 'Maple Run Fields', year: '2025' }, { message: 'count the Maple Run Fields job in turf in 2025 on the home tab' });
  ok('level 2 in Turf, level 3 in Paving, "…in turf": refused Turf\'s, never a Paving card', !isCard(r) && !r.card && /level 3 and admin/.test(r.error || ''), r.error || (r.card && r.card.division));
  r = await propose('turf.admin', 'propose_job_fields', { job: 'Aspen Gate Yard', fields: { status: 'On Hold' } }, { message: 'set the Aspen Gate Yard job to On Hold' });
  ok('an archived job: "…is archived. Restore it first."', !isCard(r) && /Aspen Gate Yard.*is archived\. Restore it first/.test(r.error || ''), r.error || (r.card && r.card.status));
  await dropKey(jobKey('turf', 'g2j3'));
  r = await propose('turf.admin', 'propose_job_fields', { job: 'Birch Point Park', fields: { status: 'On Hold' } }, { message: 'set the Birch Point Park job to On Hold' });
  ok('a deleted job (its record gone): no card', !isCard(r), r.card && r.card.status);
  if (r.card && r.card.status === 'needs') await cancel('turf.admin', r.card);
}

// ── job.fields ──────────────────────────────────────────────────────────────

async function fields() {
  section('job.fields: a job\'s Info fields at Turf level 2, before to after; Undo puts back what was there');
  await seedAll();
  const K = jobKey('turf', 'g2j1');
  const msg = 'on the Maple Run Fields job set the status to Complete, the contract value to $162,500, retention to 7%, square feet to 84000, '
    + 'projected completion to 2026-11-20, the superintendent to Lee Marsh, the site to South Campus, prevailing wage yes, hide it from the scheduler';
  const input = { job: 'Maple Run Fields', fields: { status: 'complete', contract_value: '162,500', retention: '7', sqft: 84000, end_date: '2026-11-20',
    superintendent: 'Lee Marsh', site: 'South Campus', prevailing_wage: true, hide_from_scheduler: true } };
  const p = await propose('turf.level2', 'propose_job_fields', input, { message: msg });
  ok('a card: Job, Division, then one row per field, before to after', isCard(p)
    && same(rowKeys(p.card), ['job', 'division', 'status', 'contract-value', 'retention', 'sqft', 'end-date', 'site', 'super', 'prevailing_wage', 'exclude-from-scheduler']),
  p.error || (p.card && rowKeys(p.card)));
  if (!isCard(p)) return;
  const row = k => blockRow(p.card, k) || {};
  ok('  status In Progress to Complete (the page\'s spelling), contract value $150,000.00 to $162,500.00, retention 5 to 7, a date as the page shows it',
    row('status').before === 'In Progress' && row('status').after === 'Complete' && /162,500/.test(row('contract-value').after) && /150,000/.test(row('contract-value').before)
    && row('retention').after === '7' && row('end-date').after === '11/20/2026' && row('end-date').before === '10/30/2026', rowsOf(p.card));
  ok('  booleans as the page\'s boxes read them', row('prevailing_wage').after === 'Yes \u2014 Prevailing Wage Rates' && row('prevailing_wage').before === 'No \u2014 Standard Rates'
    && row('exclude-from-scheduler').after === 'Hide from Scheduler' && row('exclude-from-scheduler').before === 'Show in Scheduler', [row('prevailing_wage'), row('exclude-from-scheduler')]);
  ok('  Afterwards: "Every open job page shows it within a minute; Undo for 24 hours while no one changes these fields."',
    /Every open job page shows it within a minute; Undo for 24 hours while no one changes these fields\./.test(sectionText(p.card, 'afterwards')), p.card.sections);
  ok('  the status to Complete: the maker (level 2) reads "a level 3 can mark them" (D6)', /not marked Complete by this; a level 3 can mark them/.test(sectionText(p.card, 'afterwards'))
    && !/mark them in Cost Tracking/.test(sectionText(p.card, 'afterwards')), sectionText(p.card, 'afterwards'));
  ok('  R20: the title, record and summary name the job and division, no figure', !MONEY.test(flat([p.card.title, p.card.record, p.card.summary]))
    && !/162|84000|7%/.test(flat([p.card.title, p.card.summary])) && /Maple Run Fields \(MR-101\)/.test(p.card.title) && /Turf Management/.test(p.card.summary), [p.card.title, p.card.summary]);
  const w0 = jobWrites();
  const ts0 = await tsOf('turf');
  const c = await confirm('turf.level2', p.card);
  const v = await job('turf');
  ok('confirmed: done; stored as the page stores them (strings for numbers and dates, booleans for the switches), the other fields kept', done(c)
    && v.status === 'Complete' && v['contract-value'] === '162500' && v.retention === '7' && v.sqft === '84000' && v['end-date'] === '2026-11-20'
    && v.super === 'Lee Marsh' && v.site === 'South Campus' && v.prevailing_wage === true && v['exclude-from-scheduler'] === true
    && v.client === 'Riverbend Schools' && v.bidItems.length === 2 && same(v.ppSchedule, MAPLE('turf').ppSchedule), [statusOfC(c), v]);
  ok('  one write; the index stamp moved; the pages told {kind: job, division turf, ids [g2j1]}', jobWrites() - w0 === 1 && Number(await tsOf('turf')) > Number(ts0)
    && same(cardOf(c).result && cardOf(c).result.touched && { k: cardOf(c).result.touched.kind, d: cardOf(c).result.touched.divisions, i: cardOf(c).result.touched.ids },
      { k: 'job', d: ['turf'], i: ['g2j1'] }), [jobWrites() - w0, cardOf(c).result && cardOf(c).result.touched]);
  const it = (await itemsOfCard(p.card.id))[0];
  ok('  no rid on the call (R6: landed() reads the record)', it && !it.request.call.body.rid && !it.request.call.query.rid && it.record_id === K, it && it.request.call);
  ok('  Cost Tracking rows not marked (D6): the bid lines as they were', same(v.bidItems, MAPLE('turf').bidItems));
  const again = await confirm('turf.level2', p.card);
  ok('a second confirm: done, nothing written again', done(again) && jobWrites() - w0 === 1, [statusOfC(again), jobWrites() - w0]);

  const u = await undoAll('turf.level2', p.card);
  const v2 = await job('turf');
  ok('Undo: a card, confirmed, every field back; a field absent before (prevailing wage stored false before; exclude-from-scheduler absent) set to the page\'s blank',
    u.offered && done(u.c) && v2.status === 'In Progress' && v2['contract-value'] === '150000' && v2.retention === '5' && v2.sqft === '82000' && v2['end-date'] === '2026-10-30'
    && v2.super === '' && v2.site === 'North Campus' && v2.prevailing_wage === false && v2['exclude-from-scheduler'] === false, [u.offered, statusOfC(u.c), v2]);

  section('job.fields: the status Complete line by the reader\'s level (D6)');
  await seedAll();
  const p3 = await propose('turf.level3', 'propose_job_fields', { job: 'Maple Run Fields', fields: { status: 'Complete' } }, { message: 'mark the Maple Run Fields job complete' });
  ok('a level 3 reads "mark them in Cost Tracking"', isCard(p3) && /not marked Complete by this: mark them in Cost Tracking/.test(sectionText(p3.card, 'afterwards')), p3.error || sectionText(p3.card || {}, 'afterwards'));
  const asL2 = isCard(p3) ? await quiet(() => act('GET', `/api/ai/mathis-actions?log=division&division=turf`, null, 'turf.admin')) : null;
  const mine = asL2 && ((asL2.body && asL2.body.actions) || []).find(x => x.id === p3.card.id);
  ok('  the division admin reads the same in the change log', !mine || /mark them in Cost Tracking/.test(flat(mine.card)), mine && mine.card.sections);
  if (isCard(p3)) await cancel('turf.level3', p3.card);
  const p4 = await propose('turf.level3', 'propose_job_fields', { job: 'Maple Run Fields', fields: { status: 'On Hold' } }, { message: 'put the Maple Run Fields job on hold' });
  ok('a status other than Complete: no such line', isCard(p4) && !/Cost Tracking/.test(sectionText(p4.card, 'afterwards')), p4.error);
  if (isCard(p4)) await cancel('turf.level3', p4.card);

  section('job.fields: the Field Type held to the division\'s Field Types list (Turf and Paving)');
  await seedAll();
  let r = await propose('paving.level2', 'propose_job_fields', { job: 'Maple Run Fields', fields: { field_type: 'baseball' } }, { message: 'set the field type on the Maple Run Fields job to baseball' });
  ok('a value on Field Types, typed in another case: the card sets the list\'s spelling', isCard(r) && blockRow(r.card, 'field-type').after === 'Baseball'
    && blockRow(r.card, 'field-type').before === 'Soccer', r.error || rowsOf(r.card || {}));
  let c2 = isCard(r) ? await confirm('paving.level2', r.card) : null;
  ok('  confirmed: stored "Baseball"', done(c2) && (await job('paving'))['field-type'] === 'Baseball', statusOfC(c2));
  r = await propose('paving.level3', 'propose_job_fields', { job: 'Maple Run Fields', fields: { field_type: 'Cricket' } }, { message: 'set the field type on the Maple Run Fields job to Cricket' });
  ok('a value on project_field_types only (not Field Types), at level 3: no card; the list named, its add offered in words', !isCard(r) && r.error
    === '"Cricket" is not on Paving\'s Field Types list, and a job card\'s Field Type offers only a value from that list. Nothing was prepared: it can be added to that list first (Manage Lists, Field Types, or ask me to add it), then set.', r.error);
  r = await propose('paving.level2', 'propose_job_fields', { job: 'Maple Run Fields', fields: { field_type: 'Cricket' } }, { message: 'set the field type on the Maple Run Fields job to Cricket' });
  ok('…at level 2: no card; a level 3 or admin named to add it', !isCard(r) && r.error
    === '"Cricket" is not on Paving\'s Field Types list, and a job card\'s Field Type offers only a value from that list. Nothing was prepared: a level 3 or admin can add it to that list (Manage Lists, Field Types), then it can be set.', r.error);
  ok('  nothing written', (await job('paving'))['field-type'] === 'Baseball');
  r = await propose('turf.level2', 'propose_job_fields', { job: 'Maple Run Fields', fields: { field_type: '' } }, { message: 'clear the field type on the Maple Run Fields job' });
  ok('a clear: a card, Soccer to Blank', isCard(r) && blockRow(r.card, 'field-type').after === 'Blank', r.error || rowsOf(r.card || {}));
  if (isCard(r)) await cancel('turf.level2', r.card);
  // A value the job holds that is not on the list (the list changed since): Undo puts it back as it was.
  await seedKey(jobKey('turf', 'g2j1'), Object.assign(MAPLE('turf'), { 'field-type': 'Lacrosse (old)' }));
  r = await propose('turf.level2', 'propose_job_fields', { job: 'Maple Run Fields', fields: { field_type: 'Multi-Sport' } }, { message: 'set the field type on Maple Run Fields job to Multi-Sport' });
  c2 = isCard(r) ? await confirm('turf.level2', r.card) : null;
  const uf = done(c2) ? await undoAll('turf.level2', r.card) : {};
  ok('a job holding an off-list value set to Multi-Sport, then undone: the off-list value back as it was', done(c2) && uf.offered && done(uf.c)
    && (await job('turf'))['field-type'] === 'Lacrosse (old)', [r.error, statusOfC(c2), uf.offered, statusOfC(uf.c), (await job('turf'))['field-type']]);

  section('job.fields: the Scope of Work held to the division\'s Scope of Work list (Turf and Paving), a row of its own');
  await seedAll();
  for (const d of ['turf', 'paving']) {
    r = await propose(`${d}.level2`, 'propose_job_fields', { job: 'Maple Run Fields', fields: { scope_of_work: 'resurface' } },
      { message: `set the scope of work on the Maple Run Fields job in ${DLABEL[d]} to resurface` });
    ok(`${d} level 2: a card setting the Scope of Work in the list's spelling, its own row (not the Project Scope / Description)`, isCard(r)
      && blockRow(r.card, 'scope-of-work') && blockRow(r.card, 'scope-of-work').label === 'Scope of Work' && blockRow(r.card, 'scope-of-work').after === 'Resurface'
      && blockRow(r.card, 'scope-of-work').before === 'Full Conversion' && !blockRow(r.card, 'scope'), r.error || rowsOf(r.card || {}));
    c2 = isCard(r) ? await confirm(`${d}.level2`, r.card) : null;
    ok(`  confirmed: stored "Resurface", the Project Scope / Description as it was`, done(c2) && (await job(d))['scope-of-work'] === 'Resurface'
      && (await job(d)).scope === 'Synthetic turf field', statusOfC(c2));
    r = await propose(`${d}.level2`, 'propose_job_fields', { job: 'Maple Run Fields', fields: { scope_of_work: '' } },
      { message: `clear the scope of work on the Maple Run Fields job in ${DLABEL[d]}` });
    c2 = isCard(r) ? await confirm(`${d}.level2`, r.card) : null;
    ok(`  ${d}: cleared: a card, Resurface to Blank; stored blank`, isCard(r) && blockRow(r.card, 'scope-of-work').after === 'Blank' && done(c2)
      && (await job(d))['scope-of-work'] === '', r.error || statusOfC(c2));
  }
  // The entry kept as { value } on the list reads as its value, as the page's select reads it.
  r = await propose('turf.level2', 'propose_job_fields', { job: 'Maple Run Fields', fields: { scope_of_work: 'Full Conversion' } }, { message: 'set the scope of work on the Maple Run Fields job to Full Conversion' });
  ok('an entry the list keeps as { value }: set as its value', isCard(r) && blockRow(r.card, 'scope-of-work').after === 'Full Conversion', r.error || rowsOf(r.card || {}));
  if (isCard(r)) await cancel('turf.level2', r.card);
  r = await propose('turf.admin', 'propose_job_fields', { job: 'Maple Run Fields', fields: { scope_of_work: 'Moon Rock Conversion' } }, { message: 'set the scope of work on the Maple Run Fields job to Moon Rock Conversion' });
  ok('a value not on the list, at admin: no card; the list named, its add offered in words', !isCard(r) && r.error
    === '"Moon Rock Conversion" is not on Turf Management\'s Scope of Work list, and a job card\'s Scope of Work offers only a value from that list. Nothing was prepared: it can be added to that list first (Manage Lists, Scope of Work, or ask me to add it), then set.', r.error);
  r = await propose('paving.level2', 'propose_job_fields', { job: 'Maple Run Fields', fields: { scope_of_work: 'Moon Rock Conversion' } }, { message: 'set the scope of work on the Maple Run Fields job to Moon Rock Conversion' });
  ok('…at level 2: no card; a level 3 or admin named to add it', !isCard(r) && r.error
    === '"Moon Rock Conversion" is not on Paving\'s Scope of Work list, and a job card\'s Scope of Work offers only a value from that list. Nothing was prepared: a level 3 or admin can add it to that list (Manage Lists, Scope of Work), then it can be set.', r.error);
  r = await propose('kiewit.admin', 'propose_job_fields', { division: 'Kiewit Pinetree', job: 'Maple Run Fields', fields: { scope_of_work: 'Resurface' } },
    { message: 'set the scope of work on the Maple Run Fields job in Kiewit Pinetree to Resurface' });
  ok('Kiewit Pinetree: refused, its job card has no Scope of Work', !isCard(r) && /Scope of Work is not a box on Kiewit Pinetree's job card/.test(r.error || ''), r.error);
  for (const who of ['turf.level1', 'turf.sales', 'paving.sales']) {
    r = await propose(who, 'propose_job_fields', { job: 'Maple Run Fields', fields: { scope_of_work: 'Resurface' } }, { message: 'set the scope of work on the Maple Run Fields job to Resurface' });
    ok(`${who}: no card`, !isCard(r) && !r.card && Boolean(r.error), r.error || (r.card && r.card.status));
  }
  r = await propose('turf.level2', 'propose_job_fields', { job: 'Maple Run Fields', fields: { scope_of_work: 'Tear Out and Replace', scope: 'Tear out and replace the infield' } },
    { message: 'on the Maple Run Fields job set the scope of work to Tear Out and Replace and the project scope to Tear out and replace the infield' });
  ok('both in one card: a Scope of Work row and a Project Scope / Description row, apart, in the card\'s order', isCard(r)
    && blockRow(r.card, 'scope-of-work').after === 'Tear Out and Replace' && blockRow(r.card, 'scope').label === 'Project Scope / Description'
    && blockRow(r.card, 'scope').after === 'Tear out and replace the infield' && rowKeys(r.card).indexOf('scope-of-work') < rowKeys(r.card).indexOf('scope'), r.error || rowsOf(r.card || {}));
  if (isCard(r)) await cancel('turf.level2', r.card);
  const tool = registry.ROW_TOOLS.find(t => t.name === 'propose_job_fields');
  const fp = tool && ((tool.schema(DIVS).properties || {}).fields || {}).properties || {};
  ok('the tool\'s words: the Scope of Work a value on the division\'s list, not the Project Scope / Description; the Field Type on Field Types',
    (fp.scope_of_work || {}).description === 'Scope of Work (Turf and Paving only): a value on the division\'s Scope of Work list; "" clears it. Not the Project Scope / Description.'
    && /^Project Scope \/ Description: the job's own free text, not the Scope of Work\./.test((fp.scope || {}).description || '')
    && (fp.field_type || {}).description === 'Field Type (Turf and Paving only): a value on the division\'s Field Types list; "" clears it.', [fp.scope_of_work, fp.scope, fp.field_type]);

  section('job.fields: assignments are names only, from the division\'s lists');
  await seedAll();
  r = await propose('kiewit.level3', 'propose_job_fields', { job: 'Maple Run Fields', add_employees: ['sam hale'], remove_employees: ['Pat Rowe'], add_equipment: ['Loader 7'] },
    { message: 'on the Maple Run Fields job assign sam hale and Loader 7 and unassign Pat Rowe' });
  ok('a card: "Added: Sam Hale; Removed: Pat Rowe", "Added: Loader 7"; never a rate', isCard(r) && blockRow(r.card, 'assigned_employees').after === 'Added: Sam Hale; Removed: Pat Rowe'
    && blockRow(r.card, 'assigned_equipment').after === 'Added: Loader 7' && !MONEY.test(cardText(r.card)), r.error || rowsOf(r.card || {}));
  c2 = isCard(r) ? await confirm('kiewit.level3', r.card) : null;
  ok('  confirmed: the names stored as the lists spell them', done(c2) && same((await job('kiewit')).assigned_employees, ['Sam Hale'])
    && same((await job('kiewit')).assigned_equipment, ['Loader 7']), [statusOfC(c2), (await job('kiewit')).assigned_employees]);
  r = await propose('kiewit.level3', 'propose_job_fields', { job: 'Maple Run Fields', add_employees: ['Robin Gale'] }, { message: 'assign Robin Gale to the Maple Run Fields job' });
  ok('a name not on the employee list: refused in words', !isCard(r) && /Robin Gale is not on Kiewit Pinetree's employee list/.test(r.error || ''), r.error);

  section('job.fields: what the user typed, and nothing else');
  r = await propose('turf.admin', 'propose_job_fields', { job: 'Maple Run Fields', fields: { contract_value: '175000' } }, { message: 'raise the contract value on the Maple Run Fields job' });
  ok('a figure the user never gave: no card', !isCard(r) && /not in what they typed/.test(r.error || ''), r.error);
  r = await propose('turf.admin', 'propose_job_fields', { job: 'Maple Run Fields', fields: { gc: 'Harbor Ridge Construction' } }, { message: 'change the gc on the Maple Run Fields job' });
  ok('a name the user never typed: no card', !isCard(r) && /user's own words/.test(r.error || ''), r.error);
  r = await propose('turf.admin', 'propose_job_fields', { job: 'Maple Run Fields', fields: { status: 'In Progress' } }, { message: 'set the Maple Run Fields job to In Progress' });
  ok('a value it already has: nothing prepared', !isCard(r) && /already reads so/.test(r.error || ''), r.error);
  r = await propose('turf.admin', 'propose_job_fields', { job: 'Maple Run Fields', fields: { retention: '120' } }, { message: 'set retention on the Maple Run Fields job to 120' });
  ok('retention above 100: refused', !isCard(r) && /at most 100/.test(r.error || ''), r.error);
  r = await propose('turf.admin', 'propose_job_fields', { job: 'Maple Run Fields', fields: { status: 'Finished' } }, { message: 'set the Maple Run Fields job status to Finished' });
  ok('a status the page does not offer: refused, its choices named', !isCard(r) && /Project Status is one of Bidding, Awarded/.test(r.error || ''), r.error);
}

// ── job.homeYear ────────────────────────────────────────────────────────────

async function homeYear() {
  section('job.homeYear: Paving level 2 sets a year, then clears it; Undo puts it back');
  await seedAll();
  const p = await propose('paving.level2', 'propose_job_home_year', { job: 'Maple Run Fields', year: '2025' }, { message: 'count the Maple Run Fields job in 2025 on the Home tab' });
  ok('a card: Job, Division, "Counts in on the Home tab" Not set to 2025', isCard(p) && same(rowKeys(p.card), ['job', 'division', 'home_year'])
    && blockRow(p.card, 'home_year').after === '2025' && /Not set/.test(blockRow(p.card, 'home_year').before), p.error || rowsOf(p.card || {}));
  const c = isCard(p) ? await confirm('paving.level2', p.card) : null;
  ok('  confirmed: home-year "2025"', done(c) && (await job('paving'))['home-year'] === '2025', statusOfC(c));
  const u = done(c) ? await undoAll('paving.level2', p.card) : {};
  ok('  Undo: back to none (the page\'s blank "")', u.offered && done(u.c) && (await job('paving'))['home-year'] === '', [u.offered, statusOfC(u.c), (await job('paving'))['home-year']]);
  ok('  readerSees: a Turf level 2 (no Home tab) reads the card\'s identity only; a Paving level 2 the year', Boolean(JK)
    && rowKinds.spec('job.homeYear').cardTier(await authzOf('turf.level2'), 'turf') === 'level1'
    && rowKinds.spec('job.homeYear').cardTier(await authzOf('paving.level2'), 'paving') === 'level2'
    && !rowKinds.readerSees({ kind: 'job.homeYear', division: 'turf' }, await authzOf('turf.level2'))
    && rowKinds.readerSees({ kind: 'job.homeYear', division: 'turf' }, await authzOf('turf.level3')));
  section('job.homeYear: several jobs, one card (all or nothing)');
  await seedAll();
  const m = await propose('turf.admin', 'propose_job_home_year', { jobs: ['Maple Run Fields', 'Cedar Hollow Lot', 'Birch Point Park'], year: '2026' },
    { message: 'count Maple Run Fields, Cedar Hollow Lot and Birch Point Park in 2026 on the home tab' });
  ok('a card of three jobs', isCard(m) && (await itemsOfCard(m.card.id)).length === 3, m.error || (m.card && m.card.status));
  // Birch Point Park changed by someone after the card: the card is stale, nothing written.
  await pagePatch('turf.admin', jobKey('turf', 'g2j3'), { status: 'On Hold' });
  const mc = isCard(m) ? await confirm('turf.admin', m.card) : null;
  ok('  one job\'s status changed since: stale, none of the three set', statusOfC(mc) === 'stale'
    && [(await job('turf'))['home-year'], (await job('turf', 'g2j2'))['home-year'], (await job('turf', 'g2j3'))['home-year']].every(x => x === undefined), statusOfC(mc));
}

// ── job.planner ─────────────────────────────────────────────────────────────

/** The page's own _ppAutoFill over a job, its pace and holidays stubbed: the days it fills. */
function pageAutoFill(file) {
  const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
  const fn = requireFn(src, '_ppAutoFill', file);
  const lds = requireFn(src, '_localDateStr', file);
  const ctx = vm.createContext({ Date, Set, Object, parseFloat, console });
  vm.runInContext(`var _pp = { schedule: {} };
    function _schedPaceForProject() { return _pace; } var _pace = {};
    function _schedGetDeadline() { return null; } function _ppProd() { return null; } function _isHoliday() { return false; }
    ${lds}
    ${fn}`, ctx);
  return (proj, biKey, crew) => {
    ctx._pp.schedule = JSON.parse(JSON.stringify(proj.ppSchedule || {}));
    ctx._pace = { [biKey]: { employees: new Set(crew), equipment: new Set(), running_qty: 0 } };
    ctx._ppAutoFill(proj, biKey);
    return JSON.parse(JSON.stringify(ctx._pp.schedule));
  };
}

async function planner() {
  section('job.planner: a day with no entry set by Mathis, then undone: the date key gone again, so the page\'s auto-fill fills it');
  await seedAll();
  const msg = `in the projection planner for Maple Run Fields plan Sam Hale and Roller 2 on cost code 2100 / 05 on ${PLAN_DAY}, a half day, notes: east end first`;
  const p = await propose('turf.level2', 'propose_planner_day', { job: 'Maple Run Fields', cost_code: '2100', sub_code: '05', date: PLAN_DAY,
    add_employees: ['Sam Hale'], add_equipment: ['Roller 2'], half_day: true, notes: 'east end first' }, { message: msg });
  ok('a card: Job, Division, Bid line, Date, Employees, Equipment, Day, Notes', isCard(p)
    && same(rowKeys(p.card), ['job', 'division', 'line', 'date', 'employees', 'equipment', 'day', 'notes']), p.error || (p.card && rowKeys(p.card)));
  if (!isCard(p)) return;
  ok('  "No entry" before; Sam Hale, Roller 2, Half day, the notes after; the bid line by its codes; no rate or cost', blockRow(p.card, 'employees').before === 'No entry'
    && blockRow(p.card, 'employees').after === 'Sam Hale' && blockRow(p.card, 'equipment').after === 'Roller 2' && blockRow(p.card, 'day').after === 'Half day'
    && blockRow(p.card, 'notes').after === 'east end first' && /2100/.test(blockRow(p.card, 'line').after) && !MONEY.test(cardText(p.card)), rowsOf(p.card));
  // A planner open on a page loaded before Mathis could plan days never reads
  // the day again, and its next save of the day replaces Mathis's (D16): the
  // card says so (before: "Every open job page shows it within a minute").
  const aft = sectionText(p.card, 'afterwards');
  ok('  Afterwards: a planner open on a page loaded before Mathis could plan days shows the day as it was until reopened, and a change made there replaces this one; never "every open job page shows it"',
    /one open on a page loaded before Mathis could plan days shows the day as it was until it is closed and opened again, and a change made to this day there replaces this one/.test(aft)
    && /A planner open now shows it when its page next reads the job, within a minute/.test(aft) && !/Every open job page/.test(aft) && /Undo for 24 hours while no one changes that day\./.test(aft), aft);
  const c = await confirm('turf.level2', p.card);
  const v = await job('turf');
  ok('confirmed: the day stored as the page\'s editor stores one; the other day and line kept', done(c)
    && same(v.ppSchedule['2100||05'][PLAN_DAY], { employees: ['Sam Hale'], equipment: ['Roller 2'], crew: {}, halfDay: true, noWork: false, noWorkReason: '', notes: 'east end first' })
    && same(v.ppSchedule['2100||05'][PLAN_NEXT], DAY({ employees: ['Pat Rowe'] })), [statusOfC(c), v.ppSchedule]);
  const u = await undoAll('turf.level2', p.card);
  const v2 = await job('turf');
  ok('Undo: the date key gone (not a blank entry); the line\'s other day kept', u.offered && done(u.c) && !(PLAN_DAY in v2.ppSchedule['2100||05'])
    && same(v2.ppSchedule['2100||05'][PLAN_NEXT], DAY({ employees: ['Pat Rowe'] })), [u.offered, statusOfC(u.c), v2.ppSchedule]);
  for (const d of DIVS) {
    const fill = pageAutoFill(PAGE[d]);
    const filled = fill(v2, '2100||05', ['Pat Rowe']);
    ok(`${PAGE[d]}'s _ppAutoFill over the job put back: fills ${PLAN_DAY} again with the crew's pace`, filled['2100||05'] && filled['2100||05'][PLAN_DAY]
      && same(filled['2100||05'][PLAN_DAY].employees, ['Pat Rowe']), filled['2100||05'] && filled['2100||05'][PLAN_DAY]);
  }
  const blankLeft = pageAutoFill(PAGE.turf)(Object.assign({}, v2, { ppSchedule: { '2100||05': Object.assign({}, v2.ppSchedule['2100||05'], { [PLAN_DAY]: DAY() }) } }), '2100||05', ['Pat Rowe']);
  ok('  (control) a blank entry left there instead: the auto-fill leaves the day empty', same(blankLeft['2100||05'][PLAN_DAY], DAY()));

  section('job.planner: a line with no planner map before: Undo drops the line\'s map too (an empty planner where the job had none)');
  await seedAll();
  await seedKey(jobKey('mansio', 'g2j1'), Object.assign(MAPLE('mansio'), { ppSchedule: undefined }));
  const p2 = await propose('mansio.level2', 'propose_planner_day', { job: 'Maple Run Fields', cost_code: 'Drain tile', date: PLAN_DAY, no_work: true, no_work_reason: 'Rain Day' },
    { message: `in the planner, ${PLAN_DAY} on the Drain tile line of Maple Run Fields is a rain day, no work` });
  const c2 = isCard(p2) ? await confirm('mansio.level2', p2.card) : null;
  ok('a rain day on Drain tile (by its description): "No work — Rain Day"; stored', done(c2) && blockRow(p2.card, 'day').after === 'No work \u2014 Rain Day'
    && (await job('mansio')).ppSchedule['3300||10'][PLAN_DAY].noWork === true, [p2.error, statusOfC(c2)]);
  const u2 = done(c2) ? await undoAll('mansio.level2', p2.card) : {};
  ok('  Undo: ppSchedule {} (no line map, no day)', u2.offered && done(u2.c) && same((await job('mansio')).ppSchedule, {}), [u2.offered, statusOfC(u2.c), (await job('mansio')).ppSchedule]);

  section('job.planner: Clear writes the blank entry the page\'s editor writes; a bid line not on the job refused');
  await seedAll();
  const p3 = await propose('paving.admin', 'propose_planner_day', { job: 'Maple Run Fields', cost_code: '2100', sub_code: '05', date: PLAN_NEXT, clear: true },
    { message: `clear ${PLAN_NEXT} on cost code 2100 / 05 in the Maple Run Fields planner` });
  const c3 = isCard(p3) ? await confirm('paving.admin', p3.card) : null;
  ok('cleared: the blank entry stored (never the key taken out: no page clears a day that way)', done(c3)
    && same((await job('paving')).ppSchedule['2100||05'][PLAN_NEXT], DAY()), [p3.error, statusOfC(c3)]);
  const u3 = done(c3) ? await undoAll('paving.admin', p3.card) : {};
  ok('  Undo: Pat Rowe back on that day', u3.offered && done(u3.c) && same((await job('paving')).ppSchedule['2100||05'][PLAN_NEXT], DAY({ employees: ['Pat Rowe'] })), statusOfC(u3.c));
  let r = await propose('paving.admin', 'propose_planner_day', { job: 'Cedar Hollow Lot', cost_code: '2100', date: PLAN_DAY, add_employees: ['Sam Hale'] },
    { message: `plan Sam Hale on cost code 2100 for Cedar Hollow Lot on ${PLAN_DAY} in the planner` });
  ok('a job with no bid lines: refused', !isCard(r) && /has no bid lines/.test(r.error || ''), r.error || (r.card && r.card.status));
  r = await propose('paving.admin', 'propose_planner_day', { job: 'Maple Run Fields', cost_code: '9999', date: PLAN_DAY, add_employees: ['Sam Hale'] },
    { message: `plan Sam Hale on cost code 9999 for Maple Run Fields on ${PLAN_DAY} in the planner` });
  ok('a bid line not on the job: no card (asked which line)', !isCard(r) && (!r.card || r.card.status === 'needs'), r.error || (r.card && r.card.status));
  if (r.card && r.card.status === 'needs') await cancel('paving.admin', r.card);

  section('job.planner: a planner day changed between the card and the confirm is stale; a day undone after a colleague changed it is not offered');
  await seedAll();
  const p4 = await propose('kiewit.level2', 'propose_planner_day', { job: 'Maple Run Fields', cost_code: '2100', sub_code: '05', date: PLAN_NEXT, add_employees: ['Jo Lane'] },
    { message: `in the planner for Maple Run Fields add Jo Lane on cost code 2100 / 05 on ${PLAN_NEXT}` });
  const v4 = await job('kiewit');
  v4.ppSchedule['2100||05'][PLAN_NEXT].notes = 'start at 7';
  await pagePatch('kiewit.admin', jobKey('kiewit', 'g2j1'), { ppSchedule: v4.ppSchedule });
  const c4 = isCard(p4) ? await confirm('kiewit.level2', p4.card) : null;
  ok('the same day changed on the page since: stale, the page\'s day stands', statusOfC(c4) === 'stale'
    && (await job('kiewit')).ppSchedule['2100||05'][PLAN_NEXT].notes === 'start at 7', [p4.error, statusOfC(c4)]);
  const p5 = await propose('kiewit.level2', 'propose_planner_day', { job: 'Maple Run Fields', cost_code: '2100', sub_code: '05', date: PLAN_DAY, add_employees: ['Jo Lane'] },
    { message: `in the planner for Maple Run Fields add Jo Lane on cost code 2100 / 05 on ${PLAN_DAY}` });
  const v5 = await job('kiewit');
  v5.ppSchedule['2100||05'][PLAN_NEXT].notes = 'start at 8';
  await pagePatch('kiewit.admin', jobKey('kiewit', 'g2j1'), { ppSchedule: v5.ppSchedule });
  const c5 = isCard(p5) ? await confirm('kiewit.level2', p5.card) : null;
  const v6 = await job('kiewit');
  ok('another day changed on the page since: lands, built on the record as it is now (the page\'s day kept)', done(c5)
    && same(v6.ppSchedule['2100||05'][PLAN_DAY].employees, ['Jo Lane']) && v6.ppSchedule['2100||05'][PLAN_NEXT].notes === 'start at 8', [statusOfC(c5), v6.ppSchedule]);
  v6.ppSchedule['2100||05'][PLAN_DAY].notes = 'moved';
  await pagePatch('kiewit.admin', jobKey('kiewit', 'g2j1'), { ppSchedule: v6.ppSchedule });
  const u5 = done(c5) ? await undo('kiewit.level2', p5.card) : null;
  ok('  that day changed since: Undo not offered, said why', u5 && !isNewCard(u5, p5.card) && /planner day changed since/.test(flat(u5.body)), u5 && u5.body);
}

// ── T4, T5, T6 for job.fields: stale, a colleague between, idempotent, Undo window ──

async function staleAndUndo() {
  section('T4: a card made stale before the confirm; a colleague\'s write between the preflight and the write');
  await seedAll();
  let p = await propose('turf.level2', 'propose_job_fields', { job: 'Maple Run Fields', fields: { pm: 'Kai Brook' } }, { message: 'set the pm on the Maple Run Fields job to Kai Brook' });
  await pagePatch('turf.level3', jobKey('turf', 'g2j1'), { pm: 'Ari Quinn' });
  let c = isCard(p) ? await confirm('turf.level2', p.card) : null;
  ok('the same field changed on the page since: stale, the page\'s value stands', statusOfC(c) === 'stale' && (await job('turf')).pm === 'Ari Quinn', [p.error, statusOfC(c)]);
  await seedAll();
  p = await propose('turf.level2', 'propose_job_fields', { job: 'Maple Run Fields', fields: { pm: 'Kai Brook' } }, { message: 'set the pm on the Maple Run Fields job to Kai Brook' });
  await pagePatch('turf.level3', jobKey('turf', 'g2j1'), { scope: 'Turf and track' });
  c = isCard(p) ? await confirm('turf.level2', p.card) : null;
  ok('another field changed since (not on the card): lands, both kept', done(c) && (await job('turf')).pm === 'Kai Brook' && (await job('turf')).scope === 'Turf and track', statusOfC(c));
  await seedAll();
  p = await propose('turf.level2', 'propose_job_fields', { job: 'Maple Run Fields', fields: { pm: 'Kai Brook' } }, { message: 'set the pm on the Maple Run Fields job to Kai Brook' });
  // The colleague's save lands after the card's own read (preflight), before its write.
  const was = invokeM.HANDLERS['data/[key]'];
  let once = true;
  invokeM.HANDLERS['data/[key]'] = () => async (req, res) => {
    if (once && req.method === 'PATCH') { once = false; await pagePatch('turf.level3', jobKey('turf', 'g2j1'), { gc: 'Harbor Ridge' }); }
    return was()(req, res);
  };
  try { c = isCard(p) ? await confirm('turf.level2', p.card) : null; } finally { invokeM.HANDLERS['data/[key]'] = was; }
  ok('a colleague\'s write between the preflight and the write: the handler\'s Conflict, read as stale, nothing of Mathis\'s written', statusOfC(c) === 'stale'
    && (await job('turf')).pm === 'Dana Pike' && (await job('turf')).gc === 'Harbor Ridge', [statusOfC(c), (await job('turf')).pm]);
  await seedAll();
  p = await propose('turf.level2', 'propose_job_fields', { job: 'Maple Run Fields', fields: { pm: 'Kai Brook' } }, { message: 'set the pm on the Maple Run Fields job to Kai Brook' });
  await seedKey(jobKey('turf', 'g2j1'), Object.assign(await job('turf'), { archived: true, archivedAt: '2026-12-20T00:00:00Z' }), '0 seconds');
  c = isCard(p) ? await confirm('turf.level2', p.card) : null;
  ok('the job archived since: not written ("Restore it first")', !done(c) && (await job('turf')).pm === 'Dana Pike' && /Restore it first/.test(flat(cardOf(c))), [statusOfC(c), cardOf(c).result]);

  section('T1/T6: a grant taken away before the confirm; Undo at its own tier, for 24 hours, while the record is as left');
  await seedAll();
  p = await propose('turf.level2', 'propose_job_fields', { job: 'Maple Run Fields', fields: { address: '40 Mill Road' } }, { message: 'set the address on the Maple Run Fields job to 40 Mill Road' });
  await setRoles('turf.level2', { turf: 'level1' });
  try { c = isCard(p) ? await confirm('turf.level2', p.card) : null; } finally { await setRoles('turf.level2', PEOPLE['turf.level2'].roles); }
  ok('its maker lowered to level 1 before the confirm: refused, nothing written', !done(c) && (await job('turf')).address === '12 Orchard Lane', [c && c.statusCode, statusOfC(c)]);
  p = await propose('turf.level2', 'propose_job_fields', { job: 'Maple Run Fields', fields: { address: '40 Mill Road' } }, { message: 'set the address on the Maple Run Fields job to 40 Mill Road' });
  c = isCard(p) ? await confirm('turf.level2', p.card) : null;
  await age(p.card, 25);
  let u = done(c) ? await undo('turf.level2', p.card) : null;
  ok('after 24 hours: no Undo', done(c) && u && !isNewCard(u, p.card), u && u.body);
  await age(p.card, 1);
  await pagePatch('turf.admin', jobKey('turf', 'g2j1'), { address: '41 Mill Road' });
  u = await undo('turf.level2', p.card);
  ok('the field changed since: no Undo, said why', !isNewCard(u, p.card) && /changed since/.test(flat(u.body)), u.body);
  await pagePatch('turf.admin', jobKey('turf', 'g2j1'), { address: '40 Mill Road', notes: 'gate code changed' });
  u = await undo('turf.level2', p.card);
  ok('back as the card left it (another field changed): Undo offered', isNewCard(u, p.card), u.body);
  if (isNewCard(u, p.card)) await cancel('turf.level2', Object.assign(u.body.card, { thread: p.card.thread }));
  await setRoles('turf.level2', { turf: 'level1' });
  try { u = await undo('turf.level2', p.card); } finally { await setRoles('turf.level2', PEOPLE['turf.level2'].roles); }
  ok('its maker now level 1: no Undo', !isNewCard(u, p.card), u.body);

  section('Multi: the same field on several jobs, one card, one write each, all or nothing');
  await seedAll();
  p = await propose('paving.level3', 'propose_job_fields', { jobs: ['Maple Run Fields', 'Cedar Hollow Lot', 'Birch Point Park'], fields: { status: 'On Hold' } },
    { message: 'put Maple Run Fields, Cedar Hollow Lot and Birch Point Park on hold' });
  const w0 = jobWrites();
  c = isCard(p) ? await confirm('paving.level3', p.card) : null;
  ok('three jobs On Hold, three writes', done(c) && jobWrites() - w0 === 3 && (await Promise.all(['g2j1', 'g2j2', 'g2j3'].map(id => job('paving', id)))).every(v => v.status === 'On Hold'),
    [p.error, statusOfC(c), jobWrites() - w0]);
  u = done(c) ? await undoAll('paving.level3', p.card) : {};
  ok('  Undo: each back (In Progress, In Progress, Awarded)', u.offered && done(u.c)
    && same((await Promise.all(['g2j1', 'g2j2', 'g2j3'].map(id => job('paving', id)))).map(v => v.status), ['In Progress', 'In Progress', 'Awarded']), statusOfC(u.c));
  await seedAll();
  p = await propose('paving.level3', 'propose_job_fields', { jobs: ['Maple Run Fields', 'Cedar Hollow Lot', 'Birch Point Park'], fields: { status: 'On Hold' } },
    { message: 'put Maple Run Fields, Cedar Hollow Lot and Birch Point Park on hold' });
  // The third job's write meets a colleague's: the first two are put back.
  const was2 = invokeM.HANDLERS['data/[key]'];
  let n = 0;
  invokeM.HANDLERS['data/[key]'] = () => async (req, res) => {
    if (req.method === 'PATCH' && ++n === 3) await pagePatch('paving.admin', jobKey('paving', 'g2j3'), { notes: 'colleague' });
    return was2()(req, res);
  };
  try { c = isCard(p) ? await confirm('paving.level3', p.card) : null; } finally { invokeM.HANDLERS['data/[key]'] = was2; }
  const sts = (await Promise.all(['g2j1', 'g2j2', 'g2j3'].map(id => job('paving', id)))).map(v => v.status);
  ok('the third write meets a colleague\'s: none of the three left On Hold (the first two put back)', !done(c) && same(sts, ['In Progress', 'In Progress', 'Awarded'])
    && (await job('paving', 'g2j3')).notes === 'colleague', [statusOfC(c), sts]);
}

// ── job-write.js: the chain ─────────────────────────────────────────────────

async function chain() {
  section('kinds/job-write.js: the chain a card\'s writes on one job keep');
  if (!JW) { ok('kinds/job-write.js exists', false); return; }
  await seedAll();
  const K = jobKey('turf', 'g2j1');
  const ctx = { sql: pool_sql, authz: await authzOf('turf.admin'), authorization: 'Bearer ' + TOKENS['turf.admin'] };
  const pre = await JW.readKey(pool_sql, CO, K);
  const w1 = await JW.patchJob(ctx, K, pre, () => ({ pm: 'One' }));
  const w2 = await JW.patchJob(ctx, K, pre, v => ({ notes: `${v.pm} then two` }));
  ok('two items of one card on one job, both preflighted on the same version: the second takes the chain (built on the first\'s write, on its version)',
    w1.answer.status === 200 && w2.answer && w2.answer.status === 200 && w2.chained === true && (await job('turf')).pm === 'One' && (await job('turf')).notes === 'One then two',
    [w1.answer.status, w2.answer && w2.answer.status, w2.chained]);
  const ctx2 = { sql: pool_sql, authz: ctx.authz, authorization: ctx.authorization };
  const pre2 = await JW.readKey(pool_sql, CO, K);
  await JW.patchJob(ctx2, K, pre2, () => ({ pm: 'Three' }));
  await pagePatch('turf.admin', K, { gc: 'Foreign Co' });
  const w3 = await JW.patchJob(ctx2, K, pre2, () => ({ notes: 'four' }));
  ok('a foreign write after the card\'s first: the chain refuses the second (stale), nothing written', w3.outcome === 'stale' && (await job('turf')).notes === 'One then two', w3);
  const ctx3 = { sql: pool_sql, authz: ctx.authz, authorization: ctx.authorization };
  const pre3 = await JW.readKey(pool_sql, CO, K);
  await JW.patchJob(ctx3, K, pre3, () => ({ pm: 'Five' }));
  const back = await JW.readKey(pool_sql, CO, K);
  const w4 = await JW.patchJob(ctx3, K, back, () => ({ pm: 'One' }));
  ok('a put-back (its own fresh read after the writes): never chained, written on its own read', w4.chained === false && w4.answer.status === 200 && (await job('turf')).pm === 'One', w4.chained);
  ok('every call asks versions=1 and sends the base it read', w4.call.query.versions === '1' && w4.call.body.baseVersion === back.version);
}

// ── T2: what each tier reads ────────────────────────────────────────────────

async function tiers() {
  section('T2: a card shows only its tier\'s fields; sales the Job and Division only; level 1 the Info fields, a planner day\'s bid line only');
  await seedAll();
  const filter = (card, kind, tier) => {
    const allow = rowKinds.spec(kind).cardFields[tier];
    return { rows: rowKeys(card).filter(k => allow.rows.includes(k)), sections: (card.sections || []).map(x => x.key).filter(k => allow.sections.includes(k)) };
  };
  const f = await propose('paving.admin', 'propose_job_fields', { job: 'Maple Run Fields', fields: { contract_value: '160000', retention: '6', field_type: 'Baseball', scope_of_work: 'Resurface' } },
    { message: 'set contract value 160000, retention 6, field type Baseball and scope of work Resurface on the Maple Run Fields job' });
  ok('(setup) a fields card at Paving admin', isCard(f), f.error);
  if (isCard(f)) {
    ok('sales: Job and Division only, no section', same(filter(f.card, 'job.fields', 'sales'), { rows: ['job', 'division'], sections: [] }), filter(f.card, 'job.fields', 'sales'));
    ok('level 1: every row (contract value and retention included), and Afterwards', same(filter(f.card, 'job.fields', 'level1').rows, rowKeys(f.card))
      && filter(f.card, 'job.fields', 'level1').sections.includes('afterwards'));
    const hidden = registry.cardHidden ? null : null; void hidden;
    const pv = require(path.join(ROOT, 'api/lib/mathis-actions/preview.js'));
    const asSales = pv.filterCard(f.card, await authzOf('paving.sales'));
    // The person's own typed words (`request`) aside: theirs, shown to them alone (R20).
    const seen = asSales && cardText(Object.assign({}, asSales, { request: null }));
    ok('the card as a Paving sales login reads it: rows Job and Division, no figure, no Field Type, no Scope of Work', asSales && same(rowKeys(asSales), ['job', 'division']) && !MONEY.test(seen)
      && !/160|Baseball|Soccer|Resurface|Full Conversion|Scope of Work/.test(seen), seen);
    ok('…and not the words typed for it, which name the values (before: "set contract value 160000, …" shown)', asSales && asSales.request === '', asSales && asSales.request);
    const asL1 = pv.filterCard(f.card, await authzOf('paving.level1'));
    ok('…as a Paving level 1: the figures, the Field Type and the Scope of Work', asL1 && /160,000/.test(flat(asL1)) && /Baseball/.test(flat(asL1))
      && /Resurface/.test(flat(asL1)) && rowKeys(asL1).includes('scope-of-work'), asL1 && rowKeys(asL1));
    ok('  (control) …and, every row shown, the words typed', asL1 && /^set contract value 160000, retention 6/.test(asL1.request || ''), asL1 && asL1.request);
    const asNone = pv.filterCard(f.card, await authzOf('turf.admin'));
    ok('…as a login with no Paving access: nothing', !asNone || pv.cardHidden(asNone) || !rowKeys(asNone).length, asNone && rowKeys(asNone));
    await cancel('paving.admin', f.card);
  }
  const pl = await propose('turf.admin', 'propose_planner_day', { job: 'Maple Run Fields', cost_code: '2100', sub_code: '05', date: PLAN_DAY, add_employees: ['Sam Hale'], notes: 'bring the roller' },
    { message: `in the planner for Maple Run Fields plan Sam Hale on cost code 2100 / 05 on ${PLAN_DAY}, notes bring the roller` });
  if (isCard(pl)) {
    const pv = require(path.join(ROOT, 'api/lib/mathis-actions/preview.js'));
    const asL1 = pv.filterCard(pl.card, await authzOf('turf.level1'));
    ok('a planner card as a Turf level 1 reads it: Job, Division and Bid line only (no Daily Production Rate view)', asL1 && same(rowKeys(asL1), ['job', 'division', 'line'])
      && !/Sam Hale|roller/.test(flat(asL1.blocks)) && !(asL1.sections || []).length, asL1 && [rowKeys(asL1), asL1.sections]);
    ok('  …and not the words typed for it (the crew, the date, the notes)', asL1 && asL1.request === '', asL1 && asL1.request);
    const asS = pv.filterCard(pl.card, await authzOf('turf.sales'));
    ok('…as a Turf sales: Job and Division', asS && same(rowKeys(asS), ['job', 'division']), asS && rowKeys(asS));
    await cancel('turf.admin', pl.card);
  } else ok('(setup) a planner card at Turf admin', false, pl.error);
  const hy = await propose('turf.admin', 'propose_job_home_year', { job: 'Maple Run Fields', year: '2024' }, { message: 'count the Maple Run Fields job in 2024 on the home tab' });
  if (isCard(hy)) {
    const pv = require(path.join(ROOT, 'api/lib/mathis-actions/preview.js'));
    const asL2 = pv.filterCard(hy.card, await authzOf('turf.level2'));
    ok('a Turf home-year card as a Turf level 2 (no Home tab): Job and Division only', asL2 && same(rowKeys(asL2), ['job', 'division']) && !/2024/.test(flat(asL2.blocks)), asL2 && rowKeys(asL2));
    const asL3 = pv.filterCard(hy.card, await authzOf('turf.level3'));
    ok('…as a Turf level 3: the year', asL3 && same(rowKeys(asL3), ['job', 'division', 'home_year']), asL3 && rowKeys(asL3));
    await cancel('turf.admin', hy.card);
  } else ok('(setup) a home-year card at Turf admin', false, hy.error);
  ok('every G2 kind: sales sees Job and Division and no section, in every division', G2_KINDS.every(k => rowKinds.isRowKind(k)
    && same(rowKinds.spec(k).cardFields.sales.rows, ['job', 'division']) && !rowKinds.spec(k).cardFields.sales.sections.length));
  ok('a sales setting outside Turf and Paving reads none of it (card tier none)', Boolean(JK) && rowKinds.spec('job.fields').cardTier(await authzOf('kiewit.sales'), 'kiewit') === 'none'
    && rowKinds.spec('job.fields').cardTier(await authzOf('paving.sales'), 'paving') === 'sales');

  section('The division asked of a login that may make the change in more than one division (the question shown, never the hidden card) (B2-PM-F1)');
  await seedAll();
  const pv = require(path.join(ROOT, 'api/lib/mathis-actions/preview.js'));
  const FOUR = ['Turf Management', 'Paving', 'Kiewit Pinetree', 'Kiewit Mansio'];
  for (const [tool, input, message, choices] of [
    ['propose_job_fields', { job: 'Maple Run Fields', fields: { status: 'On Hold' } }, 'put the Maple Run Fields job on hold', FOUR],
    ['propose_job_home_year', { job: 'Maple Run Fields', year: '2024' }, 'count the Maple Run Fields job in 2024 on the home tab', ['Turf Management', 'Paving']],
    ['propose_planner_day', { job: 'Maple Run Fields', cost_code: '2100', sub_code: '05', date: PLAN_DAY, add_employees: ['Sam Hale'] },
      `in the planner for the Maple Run Fields job plan Sam Hale on cost code 2100 / 05 on ${PLAN_DAY}`, FOUR],
  ]) {
    const p = await propose('all.admin', tool, input, { message });
    const n = p.card && p.card.needs;
    ok(`${G2_TOOLS[tool]}, an admin of all four, no division named, the job in each: asked "Which division is the job in?", ${choices.length === 4 ? 'the four' : 'Turf and Paving'} to pick from`,
      Boolean(p.card) && p.card.status === 'needs' && Boolean(n) && n.question === 'Which division is the job in?' && same((n.choices || []).map(c => c.label), choices),
      p.card && { status: p.card.status, title: p.card.title, needs: n });
    ok('…the model told to ask that question, not "not available at your level"', /Which division is the job in\?/.test(p.modelText || '') && !/not available at your level/.test(p.modelText || ''), p.modelText);
    const asL2 = p.card ? pv.filterCard(p.card, await authzOf(tool === 'propose_job_home_year' ? 'kiewit.admin' : 'turf.level1')) : null;
    ok(`…the same question read by a login that may do it nowhere (${tool === 'propose_job_home_year' ? 'Kiewit admin' : 'Turf level 1'}): the hidden card, no choices`,
      Boolean(asL2) && /^A change card you made in/.test(asL2.title || '') && !((asL2.needs && asL2.needs.choices) || []).length, asL2 && { title: asL2.title, needs: asL2.needs });
    if (p.card && p.card.status === 'needs') await cancel('all.admin', p.card);
  }

  const refusedLog = await q(`SELECT l.detail FROM mathis_action_log l WHERE l.company_code = $1 AND l.event = 'refused'`, [CO]);
  ok('the change log holds no figure of a refusal', refusedLog.every(r => !MONEY.test(cardText(r.detail))), refusedLog.slice(0, 2));
}

// ── T7: which turns are offered these tools ─────────────────────────────────

const CONSOLE = ['query', 'library', 'open', 'action'];
const OLD = ['query', 'library', 'open'];
async function ask(user, body) {
  sent.length = 0; callIndex = 0;
  return quiet(() => call(askHandler, 'POST', '/api/ai/mathis', Object.assign({ division: 'all' }, body), user));
}
const offered = () => (sent[0] && sent[0].tools || []).map(t => t.name).filter(n => /^propose_/.test(n));
const G2_TOOL = /^propose_(job_fields|job_home_year|planner_day)$/;
async function chat() {
  section('T7: the chat turn offers these tools to their phrases, and stays shut on questions and the collisions');
  await seedAll();
  script = () => ({ text: 'Noted.', stop: 'end_turn' });
  const F = 'propose_job_fields', H = 'propose_job_home_year', P = 'propose_planner_day';
  const cases = [
    ['set the Maple Run Fields job status to Complete', 'turf.level2', CONSOLE, [F], [P]],
    ['change the contract value on Maple Run Fields to 160000', 'paving.admin', CONSOLE, [F], []],
    ['change the superintendent on job MR-101 to Lee Marsh', 'kiewit.level2', CONSOLE, [F], []],
    ['assign Sam Hale to the Maple Run Fields job', 'turf.level3', CONSOLE, [F], []],
    ['mark these jobs complete: Maple Run Fields and Birch Point Park', 'turf.admin', CONSOLE, [F], []],
    ['count the Maple Run Fields job in 2025 on the home tab', 'turf.admin', CONSOLE, [H], []],
    ['set the home year for Maple Run Fields to 2025', 'paving.level2', CONSOLE, [H], []],
    ['in the projection planner for Maple Run Fields plan Sam Hale on cost code 2100 / 05 on Monday', 'turf.level2', CONSOLE, [P], [F]],
    ['make Friday a rain day on sub code 05 for Maple Run Fields', 'mansio.admin', CONSOLE, [P], []],
    // Below the tier: none of them.
    ['set the Maple Run Fields job status to Complete', 'turf.level1', CONSOLE, [], null],
    ['set the Maple Run Fields job status to Complete', 'turf.sales', CONSOLE, [], null],
    ['count the Maple Run Fields job in 2025 on the home tab', 'turf.level2', CONSOLE, [], [H]],
    // Questions and collisions.
    ['what is the status of job MR-101?', 'turf.admin', CONSOLE, [], null],
    ['how do I change the contract value on a job?', 'turf.admin', CONSOLE, [], null],
    ['put PO 12 on the Maple Run Fields job', 'turf.admin', CONSOLE, [], [F, H, P]],
    ['my hours on job MR-101', 'turf.admin', CONSOLE, [], null],
    ['put Maple Run Fields on the scheduler board for Monday', 'turf.admin', CONSOLE, [], [P]],
    ['set the status of PO-0043 to Closed', 'turf.admin', CONSOLE, [], [F]],
    // An older widget: none.
    ['set the Maple Run Fields job status to Complete', 'turf.admin', OLD, [], null],
  ];
  for (const [message, user, renders, want, unwanted] of cases) {
    await ask(user, { message, renders, turnId: turnId() });
    const got = offered();
    const mine = got.filter(n => G2_TOOL.test(n));
    const label = `${user} "${message}"${renders === OLD ? ' (an older widget)' : ''}`;
    if (unwanted === null) ok(`${label}: none of these tools`, mine.length === 0, got);
    else ok(`${label}: ${want.length ? want.join(', ') : 'not ' + unwanted.join(', ')}`, want.every(n => got.includes(n)) && unwanted.every(n => !got.includes(n)), got);
  }
  const before = ['doc', 'po', 'procurement', 'supplier-contact', 'deadline', 'equipment-hours', 'custom-report', 'report-contact', 'branding', 'lists', 'crm', 'cs-template', 'scale'];
  await ask('turf.admin', { message: 'set the Maple Run Fields job status to Complete', renders: CONSOLE, listens: before, turnId: turnId() });
  ok('a panel on a job page that does not list job (a page from before G2): no job tool', !offered().some(n => G2_TOOL.test(n)), offered());
  await ask('turf.admin', { message: 'set the Maple Run Fields job status to Complete', renders: CONSOLE, listens: before.concat(['job']), turnId: turnId() });
  ok('…the same page listing job: propose_job_fields offered', offered().includes(F), offered());

  section('T7: the intent reader on its own');
  const fams = t => intent.readIntent(t).families.filter(f => ['job', 'planner'].includes(f));
  for (const [t, f] of [
    ['set the Maple Run Fields job status to Complete', ['job']], ['change the retention on Maple Run Fields to 7%', ['job']],
    ['set Maple Run Fields to count in 2024 on the home tab', ['job']], ['unassign Pat Rowe from the Maple Run Fields job', ['job']],
    ['plan Sam Hale in the planner for Monday', ['planner']], ['clear Friday in the projection planner', ['planner']],
    ['set a half day on sub code 05 for Friday', ['planner']], ['put Sam Hale on the scheduler for Monday', []],
    ['what is the status of job MR-101?', []], ['put PO 12 on the Maple Run Fields job', []], ['my hours on job MR-101', []],
    ['set the status of PO-0043 to Closed', []], ['delete the Maple Run Fields job', []],
  ]) ok(`"${t}": ${f.join(', ') || 'neither'}`, same(fams(t), f), intent.readIntent(t).families);
  ok('…job and planner never open a delete family (no record noun of their own)', !intent.readIntent('delete the Maple Run Fields job status').delFamilies.some(x => ['job', 'planner'].includes(x))
    && !intent.readIntent('remove Friday from the projection planner').delFamilies.some(x => ['job', 'planner'].includes(x)));

  section('T7: a word only a job has opens the job tools only beside a job named: the word job or project, a job number, or a record phrase');
  // Each reading is the whole turn's families (and delete families), and the
  // job family must be there to be shut: at F0 there is none.
  const hasJob = Boolean(intent.FAMILY_NOUNS && intent.FAMILY_NOUNS.job);
  const reads = t => { const r = intent.readIntent(t); return { f: r.families, d: r.delFamilies }; };
  for (const [t, f, d = []] of [
    // No job named: nothing opens, or only the family named.
    ['change the estimator to Pat Rowe', []], ['set the superintendent to Lee Marsh', []], ['set retention to 5%', []], ['change the retention to 7', []],
    ['add the retention line to the report', ['report']], ['set the estimator for the CRM contact', ['crm']], ['set the retention to 5% on PO-0043', []],
    ['set the estimator on maple run fields to Pat Rowe', []], ['add Estimator to the CRM contact types', ['crm']], ['contact type Estimator', []],
    // "the CRM …" after a word only a job has is never a job's name (JOB_NAME_CAP).
    ['set the retention for the CRM contact to 5%', ['crm']], ['set the contract days for the CRM opportunity to 90', ['crm']],
    // The list meant: the pick-list family alone.
    ['Add Lacrosse as a Field Type on the job card', ['pick-list']], ['Add Lacrosse to the Field Type dropdown on the job card', ['pick-list']],
    ['add Full Conversion to the scope of work', ['pick-list']], ['add Comet Resurface to the scope of work choices', ['pick-list']],
    ['remove Resurface from the scopes of work', ['pick-list'], ['pick-list']], ['remove Resurface from the Scope of Work list in Paving', ['pick-list'], ['pick-list']],
    // A job named: the job family.
    ['set the retention on Maple Run Fields to 7%', ['job']], ['change the contract value on Maple Run Fields to 160000', ['job']],
    ['set the home year for Maple Run Fields to 2025', ['job']], ['change the estimator on job MR-101 to Pat Rowe', ['job']],
    ['set the superintendent for MR-101 to Lee Marsh', ['job']], ['make Maple Run Fields count in 2025', ['job']],
    ['set Maple Run Fields to count in 2024 on the home tab', ['job']],
    // A job's own box: the job family; never a list delete.
    ["remove Lacrosse from the Maple job's field type", ['pick-list', 'job']], ['set the scope of work on the Maple Run Fields job to Full Conversion', ['job']],
    ['clear the scope of work on the Maple Run Fields job', ['job']], ["remove Resurface from the Maple job's scope of work", ['job']],
    ['add Full Conversion to the scope of work on the Maple job', ['job']], ['change the scope on the Maple job', ['job']],
    // …taken off it however the job is named, by a word before "job" or by
    // its number, or the box said with no value (before: no job family).
    ['remove the field type from job MR-101', ['pick-list', 'job']], ["remove Hybrid from MR-101's field types", ['pick-list', 'job']],
    ['remove the Hybrid field type from the Pinwheel Park Field job', ['pick-list', 'job']], ['delete the field type Hybrid from job MR-101', ['pick-list', 'job']],
    ["remove Hybrid from job MR-101's field type", ['pick-list', 'job']], ['remove Hybrid from the field types for the Marigold job', ['pick-list', 'job']],
    ['remove the field type from the Maple job', ['pick-list', 'job']], ["remove Resurface from the Marigold job's scopes of work", ['pick-list', 'job']],
    // …a job by its number alone: the job family for its ordinary fields too (before: none).
    ['set the status of MR-101 to Complete', ['job']], ['put MR-101 on hold', ['job']], ['take MR-101 off hold', ['job']],
    ['change the field type on MR-101 to Hybrid', ['pick-list', 'job']], ['set the scope of work for MR-101 to Resurface', ['job']],
    ['set the notes on MR-101 to call the GC', ['job']], ['set the PM on MR-101 to Dana Pike', ['job']], ['change the start date of MR-101 to 2026-05-04', ['job']],
    // No job named (Default 11: a name alone opens the job only beside a word only a job has).
    ['remove the field type for Marigold Park', ['pick-list']],
  ]) ok(`"${t}": ${f.join(', ') || 'nothing'}${d.length ? ', a delete of ' + d.join(', ') : ''}`, hasJob && same(reads(t), { f, d }), reads(t));
  script = () => ({ text: 'Noted.', stop: 'end_turn' });
  const LT = 'propose_list_entry';
  const hasF = registry.ROW_TOOLS.some(t => t.name === F);
  for (const [message, user, want, unwanted] of [
    ['change the estimator to Pat Rowe', 'turf.admin', [], [F, H]], ['set the estimator for the CRM contact', 'turf.admin', [], [F, H]],
    ['Add Lacrosse as a Field Type on the job card', 'turf.admin', [LT], [F, H]], ['add Full Conversion to the scope of work', 'paving.admin', [LT], [F, H]],
    ['make Maple Run Fields count in 2025', 'turf.admin', [H], []], ['set the scope of work on the Maple Run Fields job to Full Conversion', 'turf.level2', [F], [LT]],
    ['set the retention for the CRM contact to 5%', 'turf.admin', [], [F, H]], ['set the contract days for the CRM opportunity to 90', 'turf.admin', [], [F, H]],
    ['set the status of MR-101 to Complete', 'turf.level2', [F], []], ['put MR-101 on hold', 'turf.level2', [F], []],
    ['remove the field type from job MR-101', 'turf.admin', [F], [LT + '_delete']], ["remove Hybrid from MR-101's field types", 'turf.admin', [F], [LT + '_delete']],
  ]) {
    await ask(user, { message, renders: CONSOLE, turnId: turnId() });
    const got = offered();
    ok(`${user} "${message}": ${want.length ? want.join(', ') : 'not ' + unwanted.join(', ')}`, hasF && want.every(n => got.includes(n)) && unwanted.every(n => !got.includes(n)), got);
  }

  section('T7: a card through the model');
  script = (body, i) => i === 0 ? { tools: [{ name: F, input: { job: 'Maple Run Fields', fields: { status: 'On Hold' } } }], stop: 'tool_use' } : { text: 'The card is ready.', stop: 'end_turn' };
  const before0 = flat(await job('turf'));
  const r1 = await ask('turf.level2', { message: 'put the Maple Run Fields job on hold', renders: CONSOLE, turnId: turnId(), today: TODAY });
  ok('the card comes back with the answer, nothing written', r1.statusCode === 200 && r1.body.proposals && r1.body.proposals[0] && r1.body.proposals[0].kind === 'job.fields'
    && r1.body.proposals[0].status === 'proposed' && flat(await job('turf')) === before0, r1.body);
  if (r1.body.proposals && r1.body.proposals[0]) await act('POST', '/api/ai/mathis-actions', { op: 'cancel', id: r1.body.proposals[0].id, thread: r1.body.threadId }, 'turf.level2');
  // The prompt as sent (PR 4's clauses are built from the kinds registered).
  const para = (/\nCHANGES\n([^\n]+)/.exec(askHandler.SYSTEM) || [])[1] || '';
  const famHere = f => registry.ROW_TOOLS.some(t => t.family === f);
  ok('the model\'s CHANGES paragraph names a job\'s own record and its planner days, with no dollar figure',
    /a job's own record \(its Info fields, the year it counts in on the Home tab/.test(para) && /a day of a job's Projection Planner/.test(para) && !/\$\d/.test(para));
  ok('…and G3 to G6\'s changes only once their tools are here (before: G2 alone named its invoices, contract split, bid lines, bonus and Construction Schedule)',
    [['invoice', /a job's invoices or combined invoices/], ['contract-split', /a job's contract by year/], ['bid-line', /a job's bid lines/], ['bonus', /bonus figures/],
      ['conschedule', /applying a template is done on the Construction Schedule tab/]].every(([f, re]) => famHere(f) === re.test(para)),
    ['invoice', 'contract-split', 'bid-line', 'bonus', 'conschedule'].map(f => [f, famHere(f)]));
  script = null;
}

// ── T7b: one job's Field Type or Scope of Work asked for, the job named first or after the value ──

async function boxAsked() {
  section('T7b: one job\'s Field Type or Scope of Work given a value, the job named before it or after the value: the job\'s tool at Turf level 2 and 3, never a list\'s alone');
  await seedAll();
  const F = 'propose_job_fields', LT = 'propose_list_entry', LC = 'propose_list_entry_change', LD = 'propose_list_entry_delete';
  // Before: none of these opened the job family (the pick list alone, which
  // "field type" opens): no tool at level 2, the Manage Lists tools alone at level 3.
  const ASKED = [
    'On the Maple Run Fields job set the field type to Baseball',
    'On the Maple Run Fields job set the field type to Baseball and the scope of work to Resurface',
    'set field type Baseball on the Maple Run Fields job',
    'set field type Baseball and scope of work Resurface on the Maple Run Fields job',
    'on the Maple Run Fields job set the scope of work to Resurface and the field type to Baseball',
    'Set the field type to Baseball on the Maple Run Fields job', 'For job MR-101 set the field type to Baseball', 'set field type Baseball on MR-101',
  ];
  for (const t of ASKED) {
    const r = intent.readIntent(t);
    ok(`"${t}": the job family, the pick list beside it as "field type" opens it; no delete`, same(r.families, ['pick-list', 'job']) && !r.delFamilies.length, r);
  }
  // A list meant, or no one job named: never the job family (Defaults 11 and 12).
  for (const t of [
    'Add Baseball to the field types on the Maple Run Fields job', 'Set the field type options to Baseball and Soccer for the Maple Run Fields job',
    'Change the field type Baseball to Little League in the Field Types list', 'Change the field type Baseball to Little League on the job cards',
    'Rename the field type Baseball to Little League on the Maple Run Fields job', 'Set the field type to Baseball for every job',
    'Set the field type to Baseball on the job card', 'Add Resurface to the scope of work list for the Maple Run Fields job',
    'Set the scope of work choices to Resurface for the Maple Run Fields job', 'Add Baseball as a field type for the Maple Run Fields job',
    'set the field type to Baseball in Manage Lists for the Maple Run Fields job', 'Set the field type to Baseball on PO-0043',
  ]) ok(`(control) "${t}": never the job family`, !intent.readIntent(t).families.includes('job'), intent.readIntent(t).families);

  script = () => ({ text: 'Noted.', stop: 'end_turn' });
  for (const [t, users] of ASKED.map((x, i) => [x, i < 5 ? ['turf.level2', 'turf.level3'] : ['turf.level2']])) {
    for (const user of users) {
      await ask(user, { message: t, renders: CONSOLE, turnId: turnId() });
      const got = offered();
      ok(`${user} "${t}": ${F}${user === 'turf.level2' ? ', no list tool' : ', never a list delete'}`, got.includes(F) && !got.includes(LD)
        && (user !== 'turf.level2' || ![LT, LC].some(n => got.includes(n))), got);
    }
  }

  // The card through the model, confirmed: the job's two boxes, the lists untouched.
  const msg = 'On the Maple Run Fields job set the field type to Baseball and the scope of work to Resurface';
  script = (body, i) => (i === 0 && (body.tools || []).some(x => x.name === F)
    ? { tools: [{ name: F, input: { job: 'Maple Run Fields', fields: { field_type: 'Baseball', scope_of_work: 'Resurface' } } }], stop: 'tool_use' }
    : { text: 'The card is ready.', stop: 'end_turn' });
  for (const user of ['turf.level2', 'turf.level3']) {
    await seedAll();
    const before = flat(await job('turf'));
    const r = await ask(user, { message: msg, renders: CONSOLE, turnId: turnId(), today: TODAY });
    const p = r.body && r.body.proposals && r.body.proposals[0];
    const row = k => (p && blockRow(p, k)) || {};
    ok(`${user} "${msg}": the job's card, Field Type Soccer to Baseball and Scope of Work Full Conversion to Resurface; nothing written yet`,
      Boolean(p) && p.kind === 'job.fields' && p.status === 'proposed' && row('field-type').before === 'Soccer' && row('field-type').after === 'Baseball'
      && row('scope-of-work').before === 'Full Conversion' && row('scope-of-work').after === 'Resurface' && flat(await job('turf')) === before,
    p ? { kind: p.kind, status: p.status, rows: rowsOf(p) } : r.body);
    const c = p ? await confirm(user, Object.assign({}, p, { thread: r.body.threadId })) : null;
    const j = await job('turf');
    ok('  confirmed: both stored on the job; the Field Types and Scope of Work lists untouched', done(c) && j['field-type'] === 'Baseball' && j['scope-of-work'] === 'Resurface'
      && same(await blob(LISTS_KEY.turf), LISTS()), [statusOfC(c), j && j['field-type'], j && j['scope-of-work']]);
  }
  script = null;
}

// ── T9: the readers ─────────────────────────────────────────────────────────

async function readers() {
  section('T9: the pages\' reads of a job read what Mathis wrote (the GET, the batch read, the Mathis job read)');
  await seedAll();
  const p = await propose('turf.level2', 'propose_job_fields', { job: 'Maple Run Fields', fields: { status: 'Substantially Complete', city_state: 'Elm Falls, PA' } },
    { message: 'set the Maple Run Fields job to Substantially Complete, city / state Elm Falls, PA' });
  const c = isCard(p) ? await confirm('turf.level2', p.card) : null;
  const K = jobKey('turf', 'g2j1');
  const g = await quiet(() => call(dataH, 'GET', `/api/data/${K}?key=${K}`, null, 'turf.level1'));
  ok('the page\'s GET (Turf level 1): the new status and City / State', done(c) && g.statusCode === 200 && g.body.value.status === 'Substantially Complete'
    && g.body.value['city-state'] === 'Elm Falls, PA', [statusOfC(c), g.statusCode]);
  const bt = await quiet(() => call(dataH, 'GET', `/api/data/_batch?key=_batch&keys=${K},${idxKey('turf')}`, null, 'turf.level2'));
  ok('the batch read: the record and an index whose _ts moved', bt.statusCode === 200 && bt.body.values[K].status === 'Substantially Complete'
    && Number(bt.body.values[idxKey('turf')]._ts) > 1000, [bt.statusCode, bt.body && Object.keys(bt.body.values || {})]);
  const s = await quiet(() => call(dataH, 'GET', `/api/data/${K}?key=${K}`, null, 'turf.sales'));
  ok('a Turf sales reader\'s GET: the identity, never the contract value', s.statusCode !== 200 || (s.body.value && s.body.value['contract-value'] === undefined), [s.statusCode, s.body && s.body.value && Object.keys(s.body.value)]);
}

// ── The review's findings: typed words, the words outside the rows, landed() ──

async function findings() {
  section('job.homeYear: a year the user did not type is refused (T-G2-T3); Kiewit asked with no Kiewit access is told so first (B-G2-5)');
  await seedAll();
  let r = await propose('paving.level2', 'propose_job_home_year', { job: 'Maple Run Fields', year: '2025' }, { message: 'count the Maple Run Fields job in the right year on the Home tab' });
  ok('a year not in what the user typed (2025): no card, said why', !isCard(r) && /2025 is not in what they typed/.test(r.error || ''), r.error || (r.card && r.card.status));
  for (const [who, want] of [['turf.level3', /^You do not have access to Kiewit Pinetree\./], ['kiewit.sales', /^You do not have access to Kiewit Pinetree\./],
    ['mansio.admin', /^You do not have access to Kiewit Pinetree\./], ['kiewit.admin', /Kiewit's Home has no year to pick/]]) {
    r = await propose(who, 'propose_job_home_year', ASKS.propose_job_home_year('kiewit')[0], { message: ASKS.propose_job_home_year('kiewit')[1] });
    ok(`Kiewit Pinetree's home year asked by ${who}: "${want.source.replace(/^\^/, '').replace(/\\/g, '')}"`, !isCard(r) && want.test(r.error || ''), r.error || (r.card && r.card.status));
  }

  section('job.planner: no work, its reason and a half day only from the user\'s own words (B-G2-4)');
  await seedAll();
  const plan = (input, message) => propose('turf.level2', 'propose_planner_day', Object.assign({ job: 'Maple Run Fields', cost_code: '2100', sub_code: '05', date: PLAN_DAY }, input), { message });
  const asked = `in the projection planner for Maple Run Fields plan Sam Hale on cost code 2100 / 05 on ${PLAN_DAY}`;
  for (const [what, input, message, want] of [
    ['no_work the user never asked for', { add_employees: ['Sam Hale'], no_work: true, no_work_reason: 'Rain Day' }, asked, /did not say the day has no work/],
    ['a reason the user did not give (Holiday for a rain day)', { no_work: true, no_work_reason: 'Holiday' }, `in the planner, ${PLAN_DAY} on cost code 2100 / 05 of Maple Run Fields is a rain day, no work`, /did not give "Holiday" as the reason/],
    ['a half day the user never asked for', { add_employees: ['Sam Hale'], half_day: true }, asked, /did not ask for a half day/],
  ]) {
    r = await plan(input, message);
    ok(`${what}: no card, said why`, !isCard(r) && want.test(r.error || ''), r.error || (r.card && r.card.status));
  }
  for (const [what, input, message, check] of [
    ['"a rain day, no work": No work — Rain Day', { no_work: true, no_work_reason: 'Rain Day' }, `in the planner, ${PLAN_DAY} on cost code 2100 / 05 of Maple Run Fields is a rain day, no work`, c => blockRow(c, 'day').after === 'No work \u2014 Rain Day'],
    ['"no work, an inspection": No work — Inspection', { no_work: true, no_work_reason: 'Inspection' }, `no work on ${PLAN_DAY} on cost code 2100 / 05 for Maple Run Fields in the planner, an inspection`, c => blockRow(c, 'day').after === 'No work \u2014 Inspection'],
    ['"no work … other": No work — Other (any no-work words)', { no_work: true, no_work_reason: 'Other' }, `the crew is off that day: ${PLAN_DAY} on cost code 2100 / 05 for Maple Run Fields in the planner`, c => blockRow(c, 'day').after === 'No work \u2014 Other'],
    ['"a half day": Half day', { add_employees: ['Sam Hale'], half_day: true }, asked + ', a half day', c => blockRow(c, 'day').after === 'Half day'],
    ['half_day false on a full day (the flag the day has): no question', { add_employees: ['Sam Hale'], half_day: false, no_work: false }, asked, c => blockRow(c, 'employees').after === 'Sam Hale'],
  ]) {
    r = await plan(input, message);
    ok(`${what}: a card`, isCard(r) && check(r.card), r.error || (r.card && rowsOf(r.card)));
    if (isCard(r)) await cancel('turf.level2', r.card);
  }

  section('R20: the words outside the rows (summary, the done message, the model\'s status line) name the job alone (B-G2-2, P-G2-1, P-G2-2)');
  await seedAll();
  const pv = require(path.join(ROOT, 'api/lib/mathis-actions/preview.js'));
  const [mm, dd, yy] = [PLAN_DAY.slice(5, 7), PLAN_DAY.slice(8, 10), PLAN_DAY.slice(0, 4)];
  const DATE_RE = new RegExp(`${PLAN_DAY}|${mm}/${dd}|${Number(mm)}/${Number(dd)}\\b`);
  const LINE_RE = /2100|Sod install/;
  const outside = c => flat([c.title, c.record, c.summary, c.result && c.result.message, c.message]);
  const pl = await plan({ add_employees: ['Sam Hale'] }, asked);
  ok('(setup) a planner card at Turf level 2', isCard(pl), pl.error);
  if (isCard(pl)) {
    for (const who of ['turf.level1', 'turf.sales']) {
      const c = pv.filterCard(pl.card, await authzOf(who));
      ok(`the planner card as a ${who}: no date outside the rows${who === 'turf.sales' ? ', no bid line' : ''}`, c && !DATE_RE.test(outside(c))
        && (who !== 'turf.sales' || !LINE_RE.test(outside(c))), c && outside(c));
    }
  }
  const owner = 'all.admin';
  const ownerRoles = PEOPLE[owner].roles;
  const thread = await newThread(owner);
  const hp = await propose(owner, 'propose_job_home_year', { division: 'Turf Management', job: 'Maple Run Fields', year: '2024' }, { message: 'count the Maple Run Fields job in Turf Management in 2024 on the home tab', thread });
  const pp = await propose(owner, 'propose_planner_day', { division: 'Turf Management', job: 'Maple Run Fields', cost_code: '2100', sub_code: '05', date: PLAN_DAY, add_employees: ['Sam Hale'] },
    { message: `in the projection planner for Maple Run Fields in Turf Management plan Sam Hale on cost code 2100 / 05 on ${PLAN_DAY}`, thread });
  const hc = isCard(hp) ? await confirm(owner, hp.card) : null;
  const pc = isCard(pp) ? await confirm(owner, pp.card) : null;
  ok('(setup) a home-year card and a planner card confirmed in one thread by an admin of every division', done(hc) && done(pc), [hp.error, pp.error, statusOfC(hc), statusOfC(pc)]);
  try {
    for (const [roles, tier] of [[{ turf: 'sales', paving: 'sales' }, 'sales'], [{ turf: 'level1' }, 'level 1'], [{ turf: 'level2' }, 'Turf level 2 (no Home tab)']]) {
      await setRoles(owner, roles);
      const az = await authzOf(owner);
      const rt = await quiet(() => act('GET', `/api/ai/mathis-actions?thread=${thread}`, null, owner));
      const cards = (rt.body && rt.body.cards) || [];
      const hcard = cards.find(c => c.kind === 'job.homeYear'), pcard = cards.find(c => c.kind === 'job.planner');
      const one = done(hc) ? await quiet(() => actions.execute.readOne({ sql: pool_sql, authz: az }, { id: hp.card.id, thread })) : null;
      const lines = actions.execute.statusLines(await actions.store.threadRows(pool_sql, { companyCode: CO, userId: IDS[owner], threadId: thread }), az).join(' ');
      ok(`the owner moved down to ${tier}: the home-year card (the thread, readOne) and the status line name no year`, Boolean(hcard) && !/2024/.test(outside(hcard))
        && one && one.body && one.body.card && !/2024/.test(outside(one.body.card)) && !/2024/.test(lines), [hcard && outside(hcard), lines]);
      ok(`  …nor the words typed for it ("count the … job … in 2024"), in the thread or readOne (before: shown)`, Boolean(hcard) && hcard.request === ''
        && one && one.body && one.body.card && one.body.card.request === '', [hcard && hcard.request, one && one.body && one.body.card && one.body.card.request]);
      if (tier !== 'Turf level 2 (no Home tab)') {
        ok(`  …the planner card and the status line: no date${tier === 'sales' ? ', no bid line' : ''}`, Boolean(pcard) && !DATE_RE.test(outside(pcard)) && !DATE_RE.test(lines)
          && (tier !== 'sales' || (!LINE_RE.test(outside(pcard)) && !LINE_RE.test(lines))), [pcard && outside(pcard), lines]);
      }
    }
  } finally { await setRoles(owner, ownerRoles); }
  const back = await quiet(() => act('GET', `/api/ai/mathis-actions?thread=${thread}`, null, owner));
  const hb = ((back.body && back.body.cards) || []).find(c => c.kind === 'job.homeYear');
  ok('  (control) back at admin: the year in the card\'s row', hb && blockRow(hb, 'home_year') && blockRow(hb, 'home_year').after === '2024', hb && rowsOf(hb));

  section('landed(): a write a colleague changed since is not settled as landed (T-G2-T2)');
  await seedAll();
  const lp = await propose('turf.level2', 'propose_job_fields', { job: 'Maple Run Fields', fields: { notes: 'Gate code 2468' } }, { message: 'set the notes on the Maple Run Fields job to Gate code 2468' });
  const lc = isCard(lp) ? await confirm('turf.level2', lp.card) : null;
  ok('(setup) the notes card done', done(lc), [lp.error, statusOfC(lc)]);
  if (done(lc)) {
    const [arow] = await q('SELECT * FROM mathis_actions WHERE id = $1', [lp.card.id]);
    const [it] = await actions.store.getItems(pool_sql, lp.card.id);
    const K = rowKinds.spec('job.fields');
    const l1 = await K.landed(pool_sql, arow, it);
    await pagePatch('turf.admin', jobKey('turf', 'g2j1'), { notes: 'Gate code 9999' });
    const l2 = await K.landed(pool_sql, arow, it);
    ok('the record holding the notes: landed; a colleague\'s notes over them since: not landed', l1.landed === true && l2.landed === false, [l1.landed, l2.landed]);
  }

  section('T7: read asks and other records\' fields do not open the job tools; a job field cleared does (B-G2-3, B-G2-6)');
  const jobFam = t => intent.readIntent(t).families.includes('job');
  for (const t of [
    'Give me a count of jobs by status in 2025', 'Count the jobs in progress in 2026', 'Put the Maple Run Fields job notes in a table',
    'Create a chart of job status counts', 'Can you put together a summary of the Maple Run Fields job status?', 'Count how many jobs started in 2025',
    'Change the notes on PO-0043 for the Maple Run Fields job to Gate code 12', 'Set the status of PO-0043 for the Maple Run Fields job to Closed',
    "Change the notes on the Rebar row on the Maple Run Fields job's procurement sheet to call first", 'Mark the Shop drawings deadline for the Maple Run Fields job complete',
    'Set Lee Marsh contact type to Superintendent in the CRM', 'Rename the Job Status report to Weekly Status',
    'Add Lacrosse to the Field Type dropdown on the job card',
  ]) ok(`"${t}": no job family`, !jobFam(t), intent.readIntent(t).families);
  for (const t of [
    'clear the field type on the Maple Run Fields job in Paving', 'clear the notes on the Maple Run Fields job in Turf Management',
    'blank the superintendent on the Maple Run Fields job', 'take the Maple Run Fields job off hold', 'put the Maple Run Fields job on hold',
    'set the status on the Maple Run Fields job to Complete and close PO-0043', 'set the retention on the Maple Run Fields job to 5 and close PO-0043',
  ]) ok(`"${t}": the job family`, jobFam(t), intent.readIntent(t).families);
  script = () => ({ text: 'Noted.', stop: 'end_turn' });
  for (const [message, user, want] of [
    ['Give me a count of jobs by status in 2025', 'turf.admin', false], ['Put the Maple Run Fields job notes in a table', 'turf.admin', false],
    ['Change the notes on PO-0043 for the Maple Run Fields job to Gate code 12', 'turf.admin', false],
    ['clear the field type on the Maple Run Fields job in Paving', 'paving.admin', true], ['clear the notes on the Maple Run Fields job in Turf Management', 'turf.level2', true],
  ]) {
    await ask(user, { message, renders: CONSOLE, turnId: turnId() });
    ok(`${user} "${message}": ${want ? 'propose_job_fields offered' : 'no job tool'}`, want ? offered().includes('propose_job_fields') : !offered().some(n => G2_TOOL.test(n)), offered());
  }
  script = null;
}

// ── T7d: a Field Type set for some jobs or every job is the list's ─────────

async function boxSomeJobs() {
  section('T7d: a Field Type given a value for every, each, any or all jobs (a word between), or new, next or open jobs: the list\'s tools, never the job\'s');
  const fam = t => intent.readIntent(t).families;
  // Before: the job family beside the pick list (Turf level 2 offered propose_job_fields, which takes up to 25 jobs).
  for (const t of [
    'set the field type to Baseball on every Turf job', 'set the field type to Baseball on each Paving job', 'set the field type to Baseball for any new job',
    'set the field type to Baseball for new job cards', 'set the field type to Baseball on every open job', 'change the field type to Baseball on every active project',
    'set the field type to Baseball for the next job',
  ]) ok(`"${t}": the pick list alone`, same(fam(t), ['pick-list']), fam(t));
  for (const t of ['set the field type to Baseball on the Maple Run Fields job', 'On the Maple Run Fields job set the field type to Baseball', 'set field type Baseball on MR-101',
    'set the field type to Baseball on the new Maple Run Fields job']) ok(`(control) "${t}": the job's, the pick list beside it`, same(fam(t), ['pick-list', 'job']), fam(t));
  await seedAll();
  script = () => ({ text: 'Noted.', stop: 'end_turn' });
  await ask('turf.level2', { message: 'set the field type to Baseball on every Turf job', renders: CONSOLE, turnId: turnId() });
  ok('turf.level2 "set the field type to Baseball on every Turf job": no job tool', !offered().some(n => G2_TOOL.test(n)), offered());
  script = null;
}

// ── T7c: "the job site", a Daily Tracking row's field, a half day booked ────

async function siteRowHalfDay() {
  section('T7c: "the job site" is a place, not the job\'s Site field; a Daily Tracking row\'s field is the row\'s; a half day booked on the Scheduler is no planner day');
  const fam = t => intent.readIntent(t).families;
  // Before: each opened the job family beside the other record's family (at
  // Turf level 2, with no Scheduler access, propose_job_fields alone).
  for (const [t, f] of [
    ['assign Sam Hale to the Maple Run Fields job site on Monday', 'scheduler-booking'],
    ['set the site time at the Maple Run Fields job site tomorrow to 6:30', 'scheduler-booking'],
    ['log 8 hours at the Maple Run Fields job site today on my timesheet', 'timesheet'],
    ['add a sale of 20 tons delivered to the job site', 'quarry-sales'],
    ['add a deadline for the job site inspection on Friday', 'deadline'],
    ['change the job site on the haul report to Maple Run Fields', 'driver'],
  ]) ok(`"${t}": ${f}, never the job family`, fam(t).includes(f) && !fam(t).includes('job'), fam(t));
  const po = 'set the delivery on PO-0043 to the Maple Run Fields job site';
  ok(`"${po}": the order's, never the job family`, intent.readIntent(po).poChange === true && !fam(po).includes('job'), intent.readIntent(po));
  // Before: the job family alone (a Daily Tracking row is no family's record).
  for (const t of [
    'set the field type to Baseball on the daily row for the Maple Run Fields job',
    'change the notes on the daily entry for the Maple Run Fields job to rain delay',
    'in daily tracking change the field type on job MR-101 to Baseball',
  ]) ok(`"${t}": no job family (the Daily Tracking row's field)`, !fam(t).includes('job'), fam(t));
  // Before: the planner beside the Scheduler's booking.
  for (const t of [
    'book Sam Hale for a half day on MR-101 cost code 2100 on Friday',
    'book Sam Hale a half day Monday on sub code 05 of job MR-101',
  ]) ok(`"${t}": the Scheduler's booking, no planner`, fam(t).includes('scheduler-booking') && !fam(t).includes('planner'), fam(t));
  // As before: the job's own Site and fields, a field only a job has beside a
  // Daily Tracking row, the planner by its name or its own days.
  for (const [t, f] of [
    ['set the job site for MR-101 to East Lot', 'job'], ['set the site on job MR-101 to East Lot', 'job'],
    ['set the notes on job MR-101 to rain delay', 'job'], ['set the retention on job MR-101 to 5% in daily tracking', 'job'],
    ['put a half day on sub code 05 of job MR-101 on Friday in the planner', 'planner'],
    ['put a rain day on sub code 05 of job MR-101 on Friday', 'planner'], ['set a half day on sub code 05 for Friday', 'planner'],
    ['make Friday a rain day on sub code 05 for Maple Run Fields', 'planner'],
  ]) ok(`(control) "${t}": ${f}`, fam(t).includes(f), fam(t));
  await seedAll();
  script = () => ({ text: 'Noted.', stop: 'end_turn' });
  for (const message of ['assign Sam Hale to the Maple Run Fields job site on Monday', 'set the field type to Baseball on the daily row for the Maple Run Fields job',
    'book Sam Hale for a half day on MR-101 cost code 2100 on Friday']) {
    await ask('turf.level2', { message, renders: CONSOLE, turnId: turnId() });
    ok(`turf.level2 "${message}": no job or planner tool`, !offered().some(n => G2_TOOL.test(n)), offered());
  }
  await ask('turf.level2', { message: 'set the job site for MR-101 to East Lot', renders: CONSOLE, turnId: turnId() });
  ok('(control) turf.level2 "set the job site for MR-101 to East Lot": propose_job_fields', offered().includes('propose_job_fields'), offered());
  script = null;
}

// ── Guard: the kinds, tools, families and intent readings before G2 ─────────

function baseRev() {
  const git = args => execFileSync('git', ['-C', ROOT].concat(args), { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  let rev;
  try {
    const added = git(['log', '--diff-filter=A', '--format=%H', '--', 'api/lib/mathis-actions/kinds/jobs.js']).split('\n').filter(Boolean).pop();
    rev = added ? `${added}^` : 'HEAD';
  } catch (err) { return { rev: null, why: 'git could not be run here' }; }
  try { git(['cat-file', '-e', `${rev}:api/lib/mathis-actions/registry.js`]); } catch (err) {
    return { rev: null, why: `the commit before G2 (${rev}) is not in this clone (a shallow clone?)` };
  }
  return { rev, why: '' };
}
function baseTree(rev) {
  const dir = fs.mkdtempSync(path.join(ROOT, '.g2-base-'));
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
// The lanes after G2 (PR 4 G4, G3, G6, G5) each add a module after ./jobs in
// kinds/index.js MODULES; what one adds is its own, checked by its own suite.
function laterModules() {
  const src = fs.readFileSync(path.join(ROOT, 'api/lib/mathis-actions/kinds/index.js'), 'utf8');
  const m = /const MODULES = \[([\s\S]*?)\];/.exec(src);
  // A module's own part counts as the lane it is (the documents' report
  // logo, require('./reports').LOGO, is that lane's, not all of reports.js).
  const names = m ? [...m[1].matchAll(/require\('\.\/([\w-]+)'\)(?:\.(\w+))?/g)].map(x => ({ file: x[1], part: x[2] || null })) : [];
  const at = names.findIndex(x => x.file === 'jobs' && !x.part);
  const mods = at < 0 ? [] : names.slice(at + 1).map(n => {
    const mod = require(path.join(ROOT, 'api/lib/mathis-actions/kinds', n.file));
    return n.part ? mod[n.part] : mod;
  });
  const kinds = mods.flatMap(x => Object.keys(x.KINDS || {}));
  return { kinds, tools: mods.flatMap(x => (x.TOOLS || []).map(t => t.name)),
    families: [...new Set(mods.flatMap(x => Object.values(x.KINDS || {}).map(k => k.family)))] };
}
async function guard() {
  const { rev, why } = baseRev();
  section(`Guard: every kind, tool, family and intent reading before G2 is as it was (${rev || 'not readable'})`);
  if (!rev) { console.log(`  - skipped: ${why}; nothing to compare`); return; }
  let dir = null;
  try {
    dir = baseTree(rev);
    const reqBase = p => require(path.join(dir, p));
    const base = summaryOf(reqBase('api/lib/mathis-actions/registry.js'), reqBase('api/lib/mathis-actions/kinds'));
    const now = summaryOf(registry, rowKinds);
    const later = laterModules();
    // The groups after G2 (PR 4 G6 on) put their records kinds after job; those
    // are their own suites' to hold, set aside here.
    // PR 4 G5's kinds in the job family (a new job, an archive, a restore) are
    // its suite's to hold too (test-mathis-job-lifecycle-sql).
    const G5_JOB = ['job.create', 'job.archive', 'job.restore'];
    later.kinds.push(...G5_JOB);
    later.tools.push(...registry.ROW_TOOLS.filter(t => G5_JOB.includes(t.kind)).map(t => t.name));
    if (now.records) now.records = now.records.slice(0, now.records.indexOf('job') + 1);
    const changedK = Object.keys(base.kinds).filter(k => base.kinds[k] !== now.kinds[k]);
    const addedK = Object.keys(now.kinds).filter(k => !(k in base.kinds) && !later.kinds.includes(k));
    ok('every kind before G2 unchanged (family, records, verb, red, tool, multi, card fields)', !changedK.length, changedK);
    ok('…and G2\'s three kinds are added, and no other', same(addedK.slice().sort(), G2_KINDS.slice().sort()), addedK);
    const changedT = Object.keys(base.tools).filter(t => base.tools[t] !== now.tools[t]);
    const addedT = Object.keys(now.tools).filter(t => !(t in base.tools) && !later.tools.includes(t));
    ok('every row tool before G2 unchanged (kind, family, homes, description, schema)', !changedT.length, changedT);
    ok('…and G2\'s three tools are added', same(addedT.slice().sort(), Object.keys(G2_TOOLS).sort()), addedT);
    ok('the families: those before, in their order, then job and planner (then the later lanes\')', same(now.families.slice(0, base.families.length), base.families)
      // (a later lane's kinds in a family there before, 7B-3's Sales Tracking lines in quarry-sales, add no family)
      && same(now.families.slice(base.families.length), ['job', 'planner'].concat(later.families.filter(f => !['job', 'planner'].includes(f) && !base.families.includes(f)))), now.families);
    ok('the records kinds: those before, then job', base.records && same(now.records.slice(0, base.records.length), base.records)
      && same(now.records.slice(base.records.length), ['job']), now.records);
    ok('the purchase-order tools unchanged', same(now.poTools, base.poTools));
    const baseTools = reqBase('api/lib/mathis-tools.js');
    ok('the panel\'s words for every records kind before G2 unchanged', Object.keys(baseTools.LISTEN_LABEL).every(k => baseTools.LISTEN_LABEL[k] === mtools.LISTEN_LABEL[k]));
    const baseIntent = reqBase('api/lib/mathis-actions/intent.js');
    const corpus = new Set();
    // G2's own suites are read too: the older guards leave them to this one,
    // as they type F0's and the CRM's phrases on purpose.
    for (const f of fs.readdirSync(path.join(ROOT, 'scripts')).filter(f => /^test-mathis/.test(f) && f.endsWith('.js'))) {
      const t = fs.readFileSync(path.join(ROOT, 'scripts', f), 'utf8');
      const re = /'((?:[^'\\\n]|\\.){6,200})'|"((?:[^"\\\n]|\\.){6,200})"|`((?:[^`\\$]|\\.){6,200})`/g;
      let x;
      while ((x = re.exec(t))) { const str = (x[1] || x[2] || x[3] || ''); if (/\s/.test(str) && /[a-z]/i.test(str)) corpus.add(str.replace(/\\'/g, '\'').replace(/\\"/g, '"')); }
    }
    const OLDF = new Set(base.families.concat(Object.keys(baseIntent.FAMILY_NOUNS || {})));
    const strip = r => Object.assign({}, r, { families: r.families.filter(f => OLDF.has(f)), delFamilies: r.delFamilies.filter(f => OLDF.has(f)),
      change: r.poChange || r.families.filter(f => OLDF.has(f)).length > 0 });
    const diff = [];
    for (const str of corpus) {
      let a;
      try { a = baseIntent.readIntent(str); } catch (err) { continue; }
      const r = strip(intent.readIntent(str));
      if (flat(a) !== flat(r) && !yieldsToQuarryWords(str, a, r)) diff.push(str);   // 7B-0's quarry words aside
    }
    ok(`the intent reader: ${corpus.size} phrases from the Mathis suites read as before, the families added since aside`, corpus.size > 5000 && !diff.length, diff.slice(0, 5));
    ok('…the delete kinds unchanged (G2 adds none; the later groups\' own aside)', same(baseIntent.DELETE_KINDS, intent.DELETE_KINDS.filter(k => !later.kinds.includes(k))));
    // The design note, written here on its own: no phrase gains the job
    // family unless it names a job (the word job or project), a job number,
    // or a record phrase (a capitalised name right after a word only a job
    // has, or before the count-in words). The scan also picks up test labels;
    // the one label that opened job as G2 was first built is a label, never
    // typed to the reader, and is named here as one.
    const NAME = "(?!(?:CRM|Report|Reports|PO|POs|Procurement|Manage|Mathis)\\b)[A-Z][\\w'&.-]*(?:\\s+[A-Z][\\w'&.-]*){0,5}";
    const ONLY = /\bcontract\s+(?:value|amount|days)\b|\brevised\s+contract\b|\bretention\b|\bprojected\s+completion\b|\bprevailing\s+wage\b|\bgeneral\s+contractor\b|\bsuperintendent\b|\bestimator\b|\bhome\s+(?:tab\s+)?year\b|\bset\s+years\b|\byear\b[^.?!]{0,40}\bcounts?\s+in\b|\bcount(?:s|ing)?\s+in\s+(?:19|20)\d{2}\b/gi;
    const AFTER = new RegExp(`^\\s+(?:[Oo]n|[Ff]or|[Oo]f)\\s+(?:the\\s+)?${NAME}`);
    const COUNTS = new RegExp(`\\b(?!(?:Set|Make|Move|Change|Put|Have|Let|Count|Please|Can|Could|Would|The)\\b)${NAME}(?:\\s+(?:to|should|now|will))?\\s+counts?\\s+in\\b`);
    const named = t => /\b(?:jobs?|projects?)\b/i.test(t) || /\b(?:job|project)\s*#?\s*[A-Z0-9][\w-]*\d|\b(?!PO-)[A-Z]{1,5}-\d{2,}\b/.test(t)
      || [...t.matchAll(ONLY)].some(m => AFTER.test(t.slice(m.index + m[0].length))) || COUNTS.test(t);
    const LABELS = [/^Undo: a card, confirmed, every field back; a field absent before/];
    const gained = [];
    let opened = 0;
    for (const str of corpus) {
      let r;
      try { r = intent.readIntent(str); } catch (err) { continue; }
      if (!r.families.includes('job') || (baseIntent.readIntent(str).families || []).includes('job')) continue;
      opened++;
      if (!named(str) && !LABELS.some(re => re.test(str))) gained.push(str);
    }
    ok(`…no phrase gains the job family unless it names a job, a job number or a record phrase (${opened} gain it, every one named)`, opened > 10 && !gained.length, gained.slice(0, 5));
  } catch (err) {
    ok('the code before G2 could be read for the guard', false, err.message);
  } finally {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ── A change to the job record beside a crew booking; the card for a later day ──

const AT_CONFIRM = 'This change takes effect as soon as you confirm. Mathis cannot set it for a later day.';
async function jobAndBooking() {
  section('A change to the job itself beside a crew booking: the job family with the Scheduler\'s; a person or a booking put on hold or restored stays the Scheduler\'s');
  const fam = t => intent.readIntent(t).families;
  // Before: the Scheduler's booking alone (the day read it as one, and a
  // booking named closed the job's tools).
  for (const t of [
    'put job MR-101 on hold tomorrow', 'take job MR-101 off hold on Monday', 'put MR-101 on hold tomorrow', 'put the Maple Run Fields job on hold tomorrow',
    'restore job MR-101 and put Pat Example on it Monday', 'create a new job called Elm Park and book Pat Example on it tomorrow',
    'archive job MR-101 and take Pat Example off it tomorrow', 'bring job MR-101 back and book Pat Example on it Monday',
    'mark job MR-101 complete and put Pat Example on it Monday', 'set job MR-101 to In Progress and book Pat Example on it tomorrow',
    'put Pat Example on job MR-101 tomorrow and put it on hold',
  ]) ok(`"${t}": the Scheduler's booking and the job family`, same(fam(t), ['scheduler-booking', 'job']), fam(t));
  // As before: the Scheduler's alone, the job only, nothing.
  for (const [t, want] of [
    ['assign Pat Example to job MR-101 tomorrow', ['scheduler-booking']],
    ['restore the booking for Pat Example on job MR-101 tomorrow', ['scheduler-booking']],
    ['put Pat Example on job MR-101 on hold tomorrow', ['scheduler-booking']],
    ['put the crew on hold tomorrow', ['scheduler-booking']],
    ['put it on hold tomorrow', ['scheduler-booking']],
    ['put every job on hold tomorrow', ['scheduler-booking']],
    ['put job MR-101 on hold tomorrow in a table', ['scheduler-booking']],
    ['restore Pat Example on job MR-101 tomorrow', ['job']],
    ['bring Pat Example back on job MR-101 Monday', ['job']],
    ['put job MR-101 on hold and add a delivery row in daily tracking tomorrow', []],
    ['put job MR-101 on hold tomorrow and add a timesheet for Pat', ['timesheet']],
    ['put job MR-101 on hold', ['job']], ['set job MR-101 status to On Hold tomorrow', ['job']],
    ['archive job MR-101 tomorrow', ['job']], ['create a new job called Elm Park tomorrow', ['job']],
  ]) ok(`(control) "${t}": ${want.length ? want.join(' and ') : 'no family'}, as before`, same(fam(t), want), fam(t));
  const po = 'put job MR-101 on hold tomorrow and order 10 tons of sod on PO-0043';
  ok(`(control) "${po}": no job family, as before`, !fam(po).includes('job'), intent.readIntent(po));
  // The booking's own cost or sub code is the booking's (bookingNamed reads it
  // so), never the pick list's codes or a bid line: the job family stays open.
  for (const t of ['put job MR-101 on hold tomorrow and book Pat Example on job MR-102 cost code 100 on Monday',
    'mark job MR-101 complete and put Pat Example on job MR-102 sub code 05 Monday', 'put job MR-101 on hold tomorrow and book Pat Example on cost code 100',
    'archive job MR-101 and take Pat Example off it tomorrow on cost code 100']) {
    ok(`"${t}" (the booking names its code): the Scheduler's booking and the job family`, same(fam(t), ['scheduler-booking', 'job']), fam(t));
  }
  // A new job's file (a memo, a letter, a spreadsheet, a checklist, a PDF) is no new job beside a booking.
  for (const t of ['create a new job memo and book Pat Example on job MR-101 tomorrow', 'make a new job letter and put Pat Example on job MR-101 Monday',
    'create a new job spreadsheet and assign Pat Example to job MR-101 tomorrow', 'create a new job checklist and put Pat Example on job MR-101 Monday',
    'create a new job PDF and book Pat Example on job MR-101 tomorrow', 'make a new job word doc and book Pat Example on job MR-101 tomorrow']) {
    ok(`(guard) "${t}" (a new job's file): the Scheduler's booking alone, no job family`, same(fam(t), ['scheduler-booking']), fam(t));
  }
  // As before: a code beside the job change with no booking is the pick list's,
  // a bid line or a change order named beside the booking still closes the job's.
  for (const [t, want] of [
    ['put job MR-101 on hold and add cost code 100 to the pick list', ['pick-list']],
    ['put job MR-101 on hold tomorrow and change the sub code 05 quantity to 40', ['scheduler-booking']],
    ['put job MR-101 on hold tomorrow and add a change order on sub code 05', ['scheduler-booking']],
    ['put job MR-101 on hold tomorrow and book Pat Example on cost code 100 in the planner', ['scheduler-booking', 'planner']],
    ['add cost code 100 to the pick list', ['pick-list']], ['change the sub code 05 quantity to 40', ['bid-line']],
  ]) ok(`(control) "${t}": ${want.join(' and ')}, as before`, same(fam(t), want), fam(t));
  const named = 'create a new job called Letter Park and book Pat Example on it tomorrow';
  ok(`"${named}" (a new job whose name holds a file's word): the Scheduler's booking and the job family`, same(fam(named), ['scheduler-booking', 'job']), fam(named));
  // At Turf level 2 (no Scheduler role here): the job's tool is now offered
  // beside, where before nothing of the job's was.
  await seedAll();
  script = () => ({ text: 'Noted.', stop: 'end_turn' });
  await ask('turf.level2', { message: 'put job MR-101 on hold tomorrow', renders: CONSOLE, turnId: turnId() });
  ok('turf.level2 "put job MR-101 on hold tomorrow": propose_job_fields offered', offered().includes('propose_job_fields'), offered());
  for (const [message, user] of [['assign Pat Example to job MR-101 tomorrow', 'turf.level2'], ['put job MR-101 on hold tomorrow', 'turf.level1'],
    ['put job MR-101 on hold tomorrow', 'turf.sales']]) {
    await ask(user, { message, renders: CONSOLE, turnId: turnId() });
    ok(`(guard) ${user} "${message}": no job tool`, !offered().some(n => G2_TOOL.test(n)), offered());
  }
  script = null;

  section('A status change asked for a later day: the card says it takes effect as soon as it is confirmed');
  const onHold = { job: 'MR-101', fields: { status: 'On Hold' } };
  for (const [message, input, want] of [
    ['put job MR-101 on hold tomorrow', onHold, true],
    ['set job MR-101 to On Hold on Friday', onHold, true],
    ['put job MR-101 on hold next week', onHold, true],
    ['put job MR-101 on hold', onHold, false],
    ['put job MR-101 on hold today', onHold, false],
    ['set the end date for job MR-101 to 2026-11-20', { job: 'MR-101', fields: { end_date: '2026-11-20' } }, false],
  ]) {
    await seedAll();
    const p = await propose('turf.level2', 'propose_job_fields', input, { message });
    const seen = isCard(p) ? pv0.filterCard(p.card, await authzOf('turf.level2')) : null;
    const text = seen ? sectionText(seen, 'afterwards') : '';
    ok(`${want ? '' : '(guard) '}turf.level2 "${message}": ${want ? 'Afterwards says it takes effect as soon as it is confirmed' : 'no such line'}`,
      isCard(p) && text.includes(AT_CONFIRM) === want && /Every open job page shows it within a minute/.test(text), p.error || p.refused || text);
    if (isCard(p)) await cancel('turf.level2', p.card);
  }

  section('Beside a booking, only the job itself changed opens the job family: a booking or crew of a job, a new job\'s booking, a change order or a Daily Tracking entry named keep it closed');
  // As before: the Scheduler's booking alone.
  for (const t of [
    // A booking or crew of a job named by its bare number ("job 7's").
    'restore job 7\'s booking for Pat Example', 'restore project 12\'s crew', 'restore job 2024\'s crew', 'archive project 12\'s booking for Pat Example on Monday',
    // A new job's booking or crew, or a new job put on the crew's board.
    'make a new job booking for Pat Example', 'create a new job booking for Pat Example tomorrow', 'create a new job booking', 'create a new job crew',
    'add a new job crew', 'create a new job for the crew tomorrow', 'add a new job to the crew board tomorrow',
    // The Scheduler named keeps a new job and a restore closed.
    'add a new job to the scheduler and assign Pat Example to it Monday', 'restore job MR-101 to the scheduler and assign Pat Example to it tomorrow',
    // A change order or a Daily Tracking entry named beside the job change.
    'put job MR-101 on hold tomorrow and add a change order', 'put job MR-101 on hold tomorrow and delete change order 3',
    'put job MR-101 on hold tomorrow and add a daily entry', 'put job MR-101 on hold tomorrow and update daily tracking',
    'restore job MR-101 and the daily entries and put Pat Example on it Monday',
    // The job put on hold or marked with someone or the crew, or "it" with no job before it.
    'put job MR-101 for Pat Example on hold tomorrow', 'put job MR-101 and the crew on hold tomorrow', 'take job MR-101 for Pat Example off hold Monday',
    'mark job MR-101 for the crew complete and put Pat Example on job MR-102 Monday', 'mark it complete and put Pat Example on job MR-101 tomorrow',
  ]) ok(`(control) "${t}": the Scheduler's booking alone, as before`, same(fam(t), ['scheduler-booking']), fam(t));
  // The job put back on hold, or "that one" / "this one" back to the job named.
  for (const t of ['put job MR-101 back on hold tomorrow', 'put the Elm Park job back on hold on Monday',
    'put Pat Example on job MR-101 tomorrow and put that one on hold', 'put Pat Example on job MR-101 tomorrow and then put this one on hold']) {
    ok(`"${t}": the Scheduler's booking and the job family`, same(fam(t), ['scheduler-booking', 'job']), fam(t));
  }

  section('The later-day line: a date, a month and day or a few weeks on, any status; never a size, a lot, a name or an Undo; a day in the answer to Mathis\'s question counts');
  const lineOf = async (user, input, message, o = {}) => {
    const p = await propose(user, 'propose_job_fields', input, Object.assign({ message }, o));
    const seen = isCard(p) ? pv0.filterCard(p.card, await authzOf(user)) : null;
    return { p, text: seen ? sectionText(seen, 'afterwards') : '' };
  };
  for (const [message, input, want] of [
    ['put job MR-101 on hold on 2026-12-28', onHold, true],
    ['put job MR-101 on hold on December 28', onHold, true],
    ['mark job MR-101 complete next week', { job: 'MR-101', fields: { status: 'Complete' } }, true],
    ['put job MR-101 on hold tmrw', onHold, true],
    ['put job MR-101 on hold from the 15th', onHold, true],
    ['put job MR-101 on hold in two weeks', onHold, true],
    ['put job MR-101 on hold until the 1/2 inch stone comes in', onHold, false],
    ['put job MR-101 on hold, waiting on the 3/4 stone', onHold, false],
    ['put job MR-101 on hold, we may 2 weeks out', onHold, false],
    ['put job MR-101 (Lot 1/2) on hold', onHold, false],
    ['put the Sunday League job MR-101 on hold', onHold, false],
  ]) {
    await seedAll();
    const { p, text } = await lineOf('turf.level2', input, message);
    ok(`${want ? '' : '(guard) '}turf.level2 "${message}": ${want ? 'Afterwards says it takes effect as soon as it is confirmed' : 'no such line'}`,
      isCard(p) && text.includes(AT_CONFIRM) === want, p.error || p.refused || text);
    if (isCard(p)) await cancel('turf.level2', p.card);
  }
  // A job whose name holds a weekday and a date-like number, on the job list.
  const SUNDAY = { id: 'g2jS', 'project-name': 'Sunday Park 3/4 Fields', 'job-number': 'SP-505', status: 'In Progress', bidItems: [] };
  const seedSunday = async () => {
    await seedAll();
    await seedKey(idxKey('turf'), { ids: ['g2j1', 'g2j2', 'g2j3', 'g2jS'], archived: ['g2jA'], _ts: 1000 });
    await seedKey(jobKey('turf', 'g2jS'), SUNDAY);
  };
  const sunOnHold = { job: 'Sunday Park 3/4 Fields', fields: { status: 'On Hold' } };
  for (const [message, want, undoAfter] of [
    ['put the Sunday Park 3/4 Fields job on hold', false, 'as named'],
    ['put the Sunday Park 3/4 Fields job on hold', false, 'renamed'],
    ['put the sunday park 3/4 fields job on hold', false, null],
    ['put the Sunday Park 3/4 Fields job on hold on Sunday', true, null],
  ]) {
    await seedSunday();
    const { p, text } = await lineOf('turf.level2', sunOnHold, message);
    if (!undoAfter) {
      ok(`${want ? '' : '(guard) '}turf.level2 "${message}" (the job's own name holds Sunday and 3/4): ${want ? 'the line' : 'no line'}`,
        isCard(p) && text.includes(AT_CONFIRM) === want, p.error || p.refused || text);
      if (isCard(p)) await cancel('turf.level2', p.card);
      continue;
    }
    if (undoAfter === 'as named') ok(`(guard) turf.level2 "${message}" (the job's own name holds Sunday and 3/4): no line`, isCard(p) && !text.includes(AT_CONFIRM), p.error || p.refused || text);
    if (!isCard(p)) { ok(`(setup) a card for "${message}"`, false, p.error || p.refused); continue; }
    const c = await confirm('turf.level2', p.card);
    // Renamed since (its Undo still reads the card's old title, Mathis's own words).
    if (undoAfter === 'renamed') await seedKey(jobKey('turf', 'g2jS'), Object.assign(await blob(jobKey('turf', 'g2jS')), { 'project-name': 'Elm Park Fields' }));
    const u = done(c) ? await undo('turf.level2', p.card) : null;
    const ut = isNewCard(u, p.card) ? sectionText(u.body.card, 'afterwards') : '';
    ok(`(guard) …confirmed, ${undoAfter === 'renamed' ? 'the job renamed Elm Park Fields since, ' : ''}its Undo card: no line`, isNewCard(u, p.card)
      && (undoAfter === 'renamed' ? /Elm Park Fields/ : /Sunday Park 3\/4 Fields/).test(u.body.card.title || '') && Boolean(ut) && !ut.includes(AT_CONFIRM), [statusOfC(c), u && u.body]);
    if (isNewCard(u, p.card)) await cancel('turf.level2', Object.assign(u.body.card, { thread: p.card.thread }));
  }
  // A question first (an admin of all four is asked the division): the day
  // typed in the answer, or in the request before it, both count.
  for (const [first, answer] of [['put the Maple Run Fields job on hold', 'Turf Management, from tomorrow'],
    ['put the Maple Run Fields job on hold tomorrow', 'Turf Management']]) {
    await seedAll();
    const q1 = await propose('all.admin', 'propose_job_fields', { job: 'Maple Run Fields', fields: { status: 'On Hold' } }, { message: first });
    const asked = Boolean(q1.card) && q1.card.status === 'needs';
    const { p, text } = asked ? await lineOf('all.admin', { division: 'Turf Management', job: 'Maple Run Fields', fields: { status: 'On Hold' } }, answer, { thread: q1.thread })
      : { p: q1, text: '' };
    ok(`all.admin "${first}", asked the division, answers "${answer}": the card carries the line`, asked && isCard(p) && text.includes(AT_CONFIRM),
      [q1.card && q1.card.status, p.error || p.refused || text]);
    if (isCard(p)) await cancel('all.admin', p.card);
  }

  section('The later-day line reads this change\'s own words: never those another kind\'s open question was asked of');
  // Another kind's question open in the thread (a crew booking's, a save's),
  // asked of words that name a later day.
  const otherAsked = async (user, kind, tool, sourceText) => {
    const thread = await newThread(user);
    await actions.store.saveForTurn(pool_sql, { id: actions.store.newActionId(), companyCode: CO, userId: IDS[user], username: user, threadId: thread,
      turnId: turnId(), sourceText, kind, verb: 'create', division: '', status: 'needs',
      card: { kind, status: 'needs', needs: { field: 'job', question: 'Which one?', choices: [{ value: 'Test Job 100', label: 'Test Job 100' }] }, _chain: [], _tool: tool } }, []);
    return thread;
  };
  const BOOKING_Q = ['sched.booking.create-edit', 'propose_sched_booking', 'book Pat Example on the Elm Park job on Monday'];
  const SAVE_Q = ['library.save', 'propose_save_document', 'save it as the crew plan for Monday'];
  for (const [label, asked, message, want] of [
    ['a crew booking\'s question open (asked of "…on Monday")', BOOKING_Q, 'actually just put job MR-101 on hold', false],
    ['a save\'s question open (asked of "…for Monday")', SAVE_Q, 'put job MR-101 on hold', false],
    ['a crew booking\'s question open, the job change asked for tomorrow', BOOKING_Q, 'put job MR-101 on hold tomorrow', true],
  ]) {
    await seedAll();
    const thread = await otherAsked('turf.level2', ...asked);
    const { p, text } = await lineOf('turf.level2', onHold, message, { thread });
    ok(`turf.level2, ${label}, then "${message}": ${want ? 'the line (its own words)' : 'no later-day line'}`,
      isCard(p) && text.includes(AT_CONFIRM) === want, p.error || p.refused || text);
    // Made stale and built again on its confirm: the same reading (the request keeps its own words).
    if (isCard(p)) await pagePatch('turf.level3', jobKey('turf', 'g2j1'), { status: 'Complete' });
    const c = isCard(p) ? await confirm('turf.level2', p.card) : null;
    const next = c && c.body && c.body.next;
    ok(`  …made stale before its confirm: the card built again ${want ? 'carries the line' : 'carries no later-day line'}`,
      statusOfC(c) === 'stale' && Boolean(next) && sectionText(next, 'afterwards').includes(AT_CONFIRM) === want, [statusOfC(c), next && sectionText(next, 'afterwards')]);
    if (next) await cancel('turf.level2', Object.assign({}, next, { thread }));
  }
  // The job's own question asked while a booking's is open: its chain carries
  // the booking's words, which still never count; the job's own words do.
  for (const [first, want] of [['put the Maple Run Fields job on hold', false], ['put the Maple Run Fields job on hold tomorrow', true]]) {
    await seedAll();
    const thread = await otherAsked('all.admin', ...BOOKING_Q);
    const q1 = await propose('all.admin', 'propose_job_fields', { job: 'Maple Run Fields', fields: { status: 'On Hold' } }, { message: first, thread });
    const asked = Boolean(q1.card) && q1.card.status === 'needs';
    const { p, text } = asked ? await lineOf('all.admin', { division: 'Turf Management', job: 'Maple Run Fields', fields: { status: 'On Hold' } }, 'Turf Management', { thread })
      : { p: q1, text: '' };
    ok(`all.admin, a crew booking's question open (asked of "…on Monday"), then "${first}", asked the division, answers "Turf Management": ${want ? 'the line' : 'no later-day line'}`,
      asked && isCard(p) && text.includes(AT_CONFIRM) === want, [q1.card && q1.card.status, p.error || p.refused || text]);
    if (isCard(p) && want) {
      // Its own question's words are kept for a card built again after a stale confirm.
      await pagePatch('turf.level3', jobKey('turf', 'g2j1'), { status: 'Complete' });
      const c = await confirm('all.admin', p.card);
      const next = c && c.body && c.body.next;
      ok('  …made stale before its confirm: the card built again still carries the line', statusOfC(c) === 'stale' && Boolean(next) && sectionText(next, 'afterwards').includes(AT_CONFIRM),
        [statusOfC(c), next && sectionText(next, 'afterwards')]);
      if (next) await cancel('all.admin', Object.assign({}, next, { thread }));
    } else if (isCard(p)) await cancel('all.admin', p.card);
  }
}
const pv0 = require(path.join(ROOT, 'api/lib/mathis-actions/preview.js'));

const STEPS = [wiring, handler, whoMay, fields, homeYear, planner, staleAndUndo, chain, tiers, chat, boxAsked, boxSomeJobs, findings, siteRowHalfDay, readers, guard, jobAndBooking];
(async () => {
  try {
    await setUp();
    await seedAll();
    for (const f of (process.env.G2T_ONLY ? process.env.G2T_ONLY.split(',') : STEPS.map(s => s.name))) {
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
