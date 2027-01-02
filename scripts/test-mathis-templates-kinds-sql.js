#!/usr/bin/env node
'use strict';
/**
 * Mathis change cards on a division's Construction Schedule templates and
 * its Scale of Economy entries (PR 5, G8: api/lib/mathis-actions/kinds/
 * templates.js), against a real Postgres: a template saved from a job's
 * saved schedule, a template deleted, a Scale of Economy entry deleted, and
 * the Undo of each.
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-mathis-templates-kinds-sql.js
 *      (schema applied: auth-schema.sql then neon-schema.sql)
 *
 * Driven through the real handlers, in-process: api/ai/mathis.js with a
 * stand-in model, api/ai/mathis-actions.js, and the page's own endpoint
 * (POST /api/data/<key>, api/lib/list-entries.js) with the neon driver
 * swapped for this pool. The stand-in model never reaches the network; the
 * key below is a placeholder the stub ignores.
 *
 * Covers T1 to T9 for every kind: who may, at each tier in each division,
 * and the endpoint's own refusals; what each tier's card shows (a template
 * card no dates and no money); the template made as the page's "Save as
 * template" makes it (the page's own functions run beside it on five
 * schedules, on all three pages); a job archived, deleted or with no saved
 * schedule refused; the typed record of each delete (a blank one still
 * typeable, a wrong one never deleting); stale cards, the endpoint's expect
 * and a colleague's write between the preflight and the write (fields the
 * card does not show included); one write for a double confirm, an
 * interrupted attempt found by its receipt, the receipt kept while its card
 * is interrupted; the rids (11.3 item 10); Undo for 24 hours only while the
 * record is as the card left it; which turns are offered these tools; the
 * readers after Mathis's writes; and a guard that the kinds, tools, families
 * and intent readings before G8 are as they were.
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

process.env.JWT_SECRET = 'mathis-templates-kinds-secret';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://stub/neondb';
// The model is stubbed below; this placeholder only gets the handler past its
// "configured?" check. Nothing here reaches the network.
process.env.ANTHROPIC_API_KEY = 'sk-ant-test-stub';

const pool = new Pool({ connectionString: URL_, max: 8 });
let failOnce = null;
const statements = [];
const makeSql = c => async (strings, ...values) => {
  if (typeof strings === 'string') return c.query(strings, values[0] || []).then(r => r.rows);
  let text = '';
  strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
  statements.push({ text, values });
  if (failOnce && failOnce.test(text)) { failOnce = null; throw new Error('injected fault'); }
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
// The module G8 adds: missing on the code before it, so each check that
// needs it fails there rather than the whole run.
const opt = p => { try { return require(path.join(ROOT, p)); } catch (err) { if (err.code === 'MODULE_NOT_FOUND') return null; throw err; } };
const actions  = require(path.join(ROOT, 'api/lib/mathis-actions'));
const registry = require(path.join(ROOT, 'api/lib/mathis-actions/registry.js'));
const rowKinds = require(path.join(ROOT, 'api/lib/mathis-actions/kinds'));
const intent   = require(path.join(ROOT, 'api/lib/mathis-actions/intent.js'));
const invokeM  = require(path.join(ROOT, 'api/lib/mathis-actions/invoke.js'));
const common   = require(path.join(ROOT, 'api/lib/mathis-actions/kinds/common.js'));
const LE       = require(path.join(ROOT, 'api/lib/list-entries.js'));
const TK       = opt('api/lib/mathis-actions/kinds/templates.js');
const mtools   = require(path.join(ROOT, 'api/lib/mathis-tools.js'));
const dataH    = require(path.join(ROOT, 'api/data/[key].js'));
const scaleH   = require(path.join(ROOT, 'api/scale-manual.js'));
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

const CO = 'MATHTPLTEST';
const S = key => `${CO}:${key}`;
const TOKENS = {};
const IDS = {};
const TODAY = '2026-12-18';
const DIVS = ['turf', 'paving', 'kiewit', 'mansio'];
const TPL_DIVS = ['turf', 'kiewit', 'mansio'];
const PFX = { turf: 'fct_', paving: 'fct_paving_', kiewit: 'fct_kiewit_', mansio: 'fct_mansio_' };
const TKEY = { turf: 'fct_conschedule_templates', kiewit: 'fct_kiewit_conschedule_templates', mansio: 'fct_mansio_conschedule_templates' };
const SKEY = { turf: 'fct_scale_manual', paving: 'fct_paving_scale_manual', kiewit: 'fct_kiewit_scale_manual', mansio: 'fct_mansio_scale_manual' };
const DLABEL = { turf: 'Turf Management', paving: 'Paving', kiewit: 'Kiewit Pinetree', mansio: 'Kiewit Mansio' };
const PAGE = { turf: 'tracker.html', kiewit: 'kiewit-pinetree.html', mansio: 'kiewit-mansio.html' };
const TIERS = ['sales', 'level1', 'level2', 'level3', 'admin', 'no_access'];

async function cleanUp() {
  for (const t of ['scale_manual_entries', 'record_tombstones', 'record_tombstone_rejects']) {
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
// role is admin and who holds no Turf role (role.admin), and a login at
// level 2 in Turf and Kiewit Pinetree (mixed).
const PEOPLE = {};
for (const d of DIVS) for (const t of TIERS) PEOPLE[`${d}.${t}`] = { roles: { [d]: t } };
Object.assign(PEOPLE, {
  'all.admin': { roles: { turf: 'admin', paving: 'admin', kiewit: 'admin', mansio: 'admin' } },
  'plat.a': { roles: null, platform: true },
  'role.admin': { roles: { paving: 'level1' }, role: 'admin' },
  'mixed': { roles: { turf: 'level2', kiewit: 'level2' } },
});

async function setUp() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Fieldline Templates Co', '{turf,paving,kiewit,mansio}')", [CO]);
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
const pageRid = () => `page${process.pid}.${++ridN}`;
// The page's own requests: a build 8 page.
const pagePost = (as, key, ops, extra) => quiet(() => call(dataH, 'POST', `/api/data/${key}?key=${key}`, Object.assign({ rid: pageRid(), ops }, extra || {}), as));
const pageGet = (as, key) => quiet(() => call(dataH, 'GET', `/api/data/${key}?key=${key}`, null, as));
const R0 = r => (r.body && Array.isArray(r.body.results) ? r.body.results[0] : undefined) || {};
const pool_sql = makeSql(pool);

const seedKey = (key, value, ago = '1 minute') => q(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, clock_timestamp() - $3::interval)
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`, [S(key), JSON.stringify(value), ago]);
const dropKey = key => q('DELETE FROM app_data WHERE key = $1', [S(key)]);
const blob = async key => { const r = await q('SELECT value FROM app_data WHERE key = $1', [S(key)]); return r.length ? r[0].value : undefined; };
const versionOf = async key => ((await q(`SELECT to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS v FROM app_data WHERE key = $1`, [S(key)]))[0] || {}).v || null;
const tpls = async d => (await blob(TKEY[d])) || [];
const scales = async d => (await blob(SKEY[d])) || [];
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
const turnId = () => `g8t-${Date.now().toString(36)}-${++turnSeq}`;
async function propose(user, tool, input, o = {}) {
  // The cards made so far moved out of the hour, so the hourly cap on
  // proposals never answers for this run's many cards.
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
async function cardItem(card) { return (await itemsOfCard(card.id))[0]; }
async function setRoles(user, roles) { await q('UPDATE users SET division_roles = $1 WHERE id = $2', [JSON.stringify(roles), IDS[user]]); }
async function age(card, hours) { await q(`UPDATE mathis_actions SET finished_at = NOW() - make_interval(hours => $2::int) WHERE id = $1`, [card.id, hours]); }
// A delete card aged: its tombstone too, written just before the card finished (the card's own delete).
async function ageDelete(card, hours, scope, id) {
  await age(card, hours);
  await q(`UPDATE record_tombstones SET deleted_at = (SELECT finished_at FROM mathis_actions WHERE id = $1) - INTERVAL '1 second'
           WHERE company_code = $2 AND kind = 'list_entry' AND scope = $3 AND record_id = $4`, [card.id, CO, scope, id]);
}
const rowsOf = card => (card.blocks || []).flatMap(b => b.rows || []);
const blockRow = (card, key) => rowsOf(card).find(r => r.key === key) || null;
const rowKeys = card => rowsOf(card).map(r => r.key);
const shown = card => flat({ blocks: card.blocks, sections: card.sections, notes: card.notes, warnings: card.warnings, confirm: card.confirm, title: card.title, summary: card.summary });
const executedOnce = async id => (await logOf(id)).filter(e => e.event === 'executed').length === 1;
const undoOffered = c => Boolean(c && c.body && c.body.card && c.body.card.result && c.body.card.result.undo && c.body.card.result.undo.offered);
const done = c => Boolean(c && c.body && c.body.card && c.body.card.status === 'done');
const statusOfC = c => c && c.body && c.body.card ? c.body.card.status : (c && c.body && c.body.error);
async function fresh() {
  await q(`UPDATE mathis_action_log SET created_at = created_at - INTERVAL '2 hours'
           WHERE company_code = $1 AND event IN ('proposed', 'confirmed', 'refused', 'stale')`, [CO]);
}
const isCard = r => Boolean(r && r.card && r.card.status === 'proposed');
const printOf = common.printOf;
const tplPrint = (key, entry, entryKey, nth, of, extra) => printOf(Object.assign({ key, list: '', entryKey, nth, of, entry }, extra || {}));

// ── The records ─────────────────────────────────────────────────────────────

// A schedule's rows as the page stores them.
const task = (id, o) => Object.assign({ id, kind: 'task', status: 'In Progress', priority: 'Medium', start: '', end: '', duration: '', sched: 'seq',
  schedRef: '', offField: false, code: '', subcode: '', description: '', deliverable: '', pct: 40 }, o || {});
const ms = (id, o) => Object.assign({ id, kind: 'milestone', status: 'Complete', start: '2026-05-01', offField: false, code: '', subcode: '',
  description: '', deliverable: '', deps: ['a1'] }, o || {});
const dv = (id, description) => (description === undefined ? { id, kind: 'divider' } : { id, kind: 'divider', description });
const sched = rows => ({ v: 1, workWeek: 5, header: { heading: 'Northgate Board', projectTitle: 'Hillview Park', pm: 'R. Okafor', company: 'Fieldline', date: '2026-03-01' }, rows });
// Five schedules: dividers, milestones and "same time as" links in each.
const SCHEDULES = [
  // 1: dated and undated work, an old "Task" code, a milestone, two dividers, a link.
  sched([dv('d1', 'Site prep'), task('a1', { description: 'Strip sod', start: '2026-04-01', end: '2026-04-06', code: 'Task', duration: '5' }),
    task('a2', { description: 'Rough grade', duration: '3', sched: 'par', schedRef: 'a1', code: '02-100', subcode: '01', deliverable: 'Grade sheet' }),
    ms('m1', { description: 'Base approved', code: 'MS' }), task('a3', { description: 'Irrigation run', sched: 'ongoing', priority: '' }),
    dv('d2', 'Finish'), task('a4', { description: 'Lay sod', start: '4/20/26', end: '4/25/26', offField: true, subcode: '05', pct: 100, status: 'Complete' })]),
  // 2: reversed dates, a duration typed beside both dates, no priority, no timing.
  sched([task('b1', { description: 'Survey', start: '2026-06-10', end: '2026-06-01', duration: '9' }), task('b2', { description: 'Stake out', priority: undefined, sched: undefined, duration: '2.5' }),
    dv('b3', 'Drainage'), task('b4', { description: 'Trench', start: '2026-06-12', end: '2026-06-12', duration: '4', sched: 'par', schedRef: 'b2' }),
    ms('b5', { description: 'Inspection', offField: true, deliverable: 'Report' })]),
  // 3: only dividers and milestones; a divider with no description.
  sched([dv('c1'), ms('c2', { description: 'Kickoff', deps: [] }), dv('c3', 'Close out'), ms('c4', { description: 'Owner walk', code: 'W', subcode: '9' })]),
  // 4: a chain of "same time as" links, M/D/YYYY dates, a negative estimate.
  sched([task('e1', { description: 'Mobilize', start: '7/1/2026', end: '7/3/2026' }), task('e2', { description: 'Fence', sched: 'par', schedRef: 'e1', duration: '-3' }),
    task('e3', { description: 'Signage', sched: 'par', schedRef: 'e2', duration: 4 }), dv('e4', 'Paving'), ms('e5', { description: 'Substantial', start: '' }),
    task('e6', { description: 'Punch list', sched: 'weird', schedRef: 'gone', priority: 'Low' })]),
  // 5: a date the page cannot read, fields the template leaves behind, an ongoing task linked to a milestone.
  sched([task('f1', { description: 'Seed', start: '2026-13-40', end: '2026-09-02', duration: '6', notes: 'keep moist', crew: 'B' }),
    ms('f2', { description: 'Germination check' }), task('f3', { description: 'Mow', sched: 'ongoing', schedRef: 'f2', code: 'Task', pct: 15 }),
    dv('f4', ''), task('f5', { description: '', duration: '' })]),
];
const JOB = (id, name, number, extra) => Object.assign({ id, 'project-name': name, 'job-number': number, status: 'In Progress', bidItems: [] }, extra || {});
// The jobs of each division: Hillview Park with schedule 1, Oak Bend Fields
// archived (its schedule still stored), Pine Gap Lot never opened on the
// Construction Schedule, Elm Row Yard opened with no task, and one job for
// each of the five schedules (parity).
const LIVE = [['g8j1', 'Hillview Park', 'HV-101', SCHEDULES[0]], ['g8j3', 'Pine Gap Lot', 'PG-303', undefined], ['g8j4', 'Elm Row Yard', 'ER-404', sched([])],
  ...SCHEDULES.map((s, i) => [`g8p${i + 1}`, `Parity Yard ${i + 1}`, `PY-${i + 1}0${i + 1}`, s])];
async function seedJobs(d) {
  await seedKey(`${PFX[d]}projects_index`, { ids: LIVE.map(j => j[0]), archived: ['g8j2'], _ts: 1 });
  for (const [id, name, num, s] of LIVE) {
    await seedKey(`${PFX[d]}project_${id}`, JOB(id, name, num));
    if (s) await seedKey(`${PFX[d]}conschedule_${id}`, s); else await dropKey(`${PFX[d]}conschedule_${id}`);
  }
  await seedKey(`${PFX[d]}project_g8j2`, JOB('g8j2', 'Oak Bend Fields', 'OB-202', { archived: true, status: 'Complete' }));
  await seedKey(`${PFX[d]}conschedule_g8j2`, SCHEDULES[0]);
}
// A template as the page stores one.
const tTask = (tid, description) => ({ kind: 'task', status: 'Not Yet Started', priority: 'High', start: '', end: '', duration: '2', sched: 'seq',
  tid, schedRef: '', offField: false, code: '', subcode: '', description, deliverable: '', pct: 0 });
const tMs = (tid, description) => ({ kind: 'milestone', status: 'Not Yet Started', start: '', tid, offField: false, code: '', subcode: '', description, deliverable: '', deps: [] });
const TPLS = () => [
  { id: 'tA', name: 'Base Sod Plan', rows: [{ kind: 'divider', description: 'Prep' }, tTask('x2', 'Strip sod'), tMs('x3', 'Base approved')] },
  { id: 'tB', name: 'Drainage First', rows: [tTask('y1', 'Trench'), tTask('y2', 'Lay tile')] },
  { id: 'tC', name: '', rows: [tTask('z1', 'Untitled step')] },
];
const sc = (id, label, cost, sub, run, total, more) => Object.assign({ id, label, cost_code: cost, sub_code: sub, run_qty: run, total_cost: total,
  labor_hrs: 0, equip_hrs: 0, bid_qty: 0, bid_unit_cost: 0, created_at: '2026-12-01' }, more || {});
const SCALES = () => [
  sc('s1', 'Sod install', '2100', '05', 1200, 36000, { labor_hrs: 80, equip_hrs: 24, bid_qty: 1300, bid_unit_cost: 31.5 }),
  sc('s2', 'Drain tile', '3300', '10', 500, 9000, { labor_hrs: 12, equip_hrs: 6, bid_qty: 520 }),
  sc('s3', '', '4400', '', 10, 100),
  sc('s4', '', '', '', 0, 0),
];
async function seedAll() {
  for (const d of DIVS) await seedJobs(d);
  for (const d of TPL_DIVS) await seedKey(TKEY[d], TPLS());
  for (const d of DIVS) await seedKey(SKEY[d], SCALES());
  await q('DELETE FROM record_tombstones WHERE company_code = $1', [CO]);
}

// ── The page's "Save as template", lifted from each page ───────────────────

/** Run a page's own _csLoadSteps and _csSaveAsTemplate on a stored schedule: the template it would add. */
function pageTemplater(file) {
  const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
  // _csSaveAsTemplate is async on the page: the lift starts at "function".
  const fns = ['_csParseDate', '_csCalcDuration', '_csHasBothDates', '_csRowDuration', '_csLoadSteps', '_csSaveAsTemplate']
    .map(n => (new RegExp(`async function ${n}\\(`).test(src) ? 'async ' : '') + requireFn(src, n, file));
  const schedOf = (/^const _csSchedOf = .*$/m.exec(src) || [])[0];
  if (!schedOf) throw new Error(`${file}: _csSchedOf not found`);
  const ctx = vm.createContext({ JSON });
  vm.runInContext(`var _csData = null; var _csTemplates = []; var _csName = ''; var CS_TEMPLATES_KEY = 'k';
    function alert() { _csAlerted = true; } var _csAlerted = false;
    function prompt() { return _csName; } async function _csEnsureTemplates() {} function _listEdited() {} function _csFillTemplateMenus() {}
    function _csUid() { return 'rpage0000'; }
    ${schedOf.replace(/^const /, 'var ')}
    ${fns.join('\n')}`, ctx);
  return async (saved, name) => {
    ctx._csName = name; ctx._csTemplates = []; ctx._csAlerted = false;
    ctx._csData = ctx._csLoadSteps(saved, null).data;
    await ctx._csSaveAsTemplate();
    return ctx._csTemplates.length ? JSON.parse(JSON.stringify(ctx._csTemplates[0])) : { alerted: ctx._csAlerted };
  };
}

// ── Wiring ──────────────────────────────────────────────────────────────────

const G8_KINDS = ['cs.template.add', 'cs.template.delete', 'cs.template.restore', 'soe.manual.delete', 'soe.manual.restore'];
const G8_TOOLS = { propose_schedule_template: 'cs.template.add', propose_schedule_template_delete: 'cs.template.delete', propose_scale_entry_delete: 'soe.manual.delete' };

async function wiring() {
  section('Wiring: the G8 kinds and tools');
  ok('kinds/templates.js is registered: every G8 kind is a row kind', Boolean(TK) && G8_KINDS.every(k => rowKinds.isRowKind(k)), G8_KINDS.filter(k => !rowKinds.isRowKind(k)));
  ok('…templates: family schedule-template, records cs-template; scale: family scale, records scale', G8_KINDS.every(k => rowKinds.isRowKind(k)
    && rowKinds.spec(k).family === (k.startsWith('cs.') ? 'schedule-template' : 'scale') && rowKinds.spec(k).records === (k.startsWith('cs.') ? 'cs-template' : 'scale')));
  ok('…the pages listen for both (the console\'s record kinds hold them), each with its words for the panel', ['cs-template', 'scale'].every(k => registry.RECORDS_KINDS.includes(k)
    && typeof mtools.LISTEN_LABEL[k] === 'string'), registry.RECORDS_KINDS);
  const tools = registry.ROW_TOOLS.filter(t => G8_TOOLS[t.name]);
  ok('three tools, each for its kind: templates homed in Turf, Kiewit Pinetree and Kiewit Mansio (Paving has no Construction Schedule), scale in all four',
    tools.length === 3 && tools.every(t => t.kind === G8_TOOLS[t.name]
      && same((t.homes || []).slice().sort(), (t.kind.startsWith('cs.') ? TPL_DIVS : DIVS).slice().sort())), tools.map(t => [t.name, t.kind, t.homes]));
  ok('…only the two deletes are red (typed)', tools.every(t => t.danger === /_delete$/.test(t.name)) && registry.DANGER.has('cs.template.delete')
    && registry.DANGER.has('soe.manual.delete') && !registry.DANGER.has('cs.template.add'));
  ok('…the restores have no tool of their own (an Undo only), and no kind of the unit settings (D7)', !registry.ROW_TOOLS.some(t => /restore/.test(t.kind) && /^(cs|soe)\./.test(t.kind))
    && !Object.keys(rowKinds.KINDS).some(k => /unit/i.test(k) && /^soe/.test(k)));
  ok('…the delete kinds the intent gate knows hold both deletes', intent.DELETE_KINDS.includes('cs.template.delete') && intent.DELETE_KINDS.includes('soe.manual.delete'));
  ok('…no multi (one record a card)', G8_KINDS.every(k => !(rowKinds.isRowKind(k) && rowKinds.spec(k).multi)));
}

// ── T1: who may, at each tier in each division ─────────────────────────────

const ASKS = {
  propose_schedule_template: d => [{ division: DLABEL[d], job: 'Hillview Park', name: `Spring Plan ${d}` },
    `save the Hillview Park schedule in ${DLABEL[d]} as a construction template named Spring Plan ${d}`],
  propose_schedule_template_delete: d => [{ division: DLABEL[d], template: 'Drainage First' }, `delete the Drainage First construction template in ${DLABEL[d]}`],
  propose_scale_entry_delete: d => [{ division: DLABEL[d], entry: 'Drain tile' }, `delete the Drain tile entry from the Scale of Economy in ${DLABEL[d]}`],
};
const MAY = {
  propose_schedule_template: d => (d === 'paving' ? [] : d === 'turf' ? ['level3', 'admin', 'platform'] : ['level2', 'level3', 'admin', 'platform']),
  propose_schedule_template_delete: d => MAY.propose_schedule_template(d),
  propose_scale_entry_delete: () => ['level3', 'admin', 'platform'],
};
// What each tier got, for the report: TIER_SEEN[tool][division][tier] = 'card' | 'refused'.
const TIER_SEEN = {};
const REFUSED_WORDS = /level 2, level 3 and admin only|level 3 and admin only|do not have access|no Construction Schedule/;

async function whoMay() {
  section('T1: who may, at each tier in each division (templates: Turf level 3 and up, Kiewit and Mansio level 2 and up; scale entries: level 3 and up)');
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
        const want = MAY[tool](d).includes(tier);
        TIER_SEEN[tool][d][tier] = isCard(r) ? 'card' : 'refused';
        if (want) ok(`${tool} ${d} ${tier}: a card`, isCard(r), r.error || (r.card && { status: r.card.status, needs: r.card.needs }));
        else ok(`${tool} ${d} ${tier}: no card, refused in words`, !isCard(r) && !(r.card) && REFUSED_WORDS.test(r.error || ''), r.error || (r.card && r.card.status));
        if (r.card) await cancel(who, r.card);
      }
    }
  }
  await fresh();
  const pv = await propose('paving.admin', 'propose_schedule_template', { job: 'Hillview Park', name: 'Paving Plan' }, { message: 'save the Hillview Park schedule as a construction template named Paving Plan' });
  ok('Paving admin: refused, Paving has no Construction Schedule', !isCard(pv) && /Paving has no Construction Schedule/.test(pv.error || ''), pv.error);
  const ra = await propose('role.admin', 'propose_scale_entry_delete', ASKS.propose_scale_entry_delete('turf')[0], { message: ASKS.propose_scale_entry_delete('turf')[1] });
  ok('an account role of admin with no Turf role: refused Turf (the division check first)', !isCard(ra) && /do not have access to Turf Management/.test(ra.error || ''), ra.error);
  const mt = await propose('mixed', 'propose_schedule_template_delete', ASKS.propose_schedule_template_delete('turf')[0], { message: ASKS.propose_schedule_template_delete('turf')[1] });
  ok('level 2 in Turf and Kiewit Pinetree: refused Turf\'s templates', !isCard(mt) && /level 3 and admin only/.test(mt.error || ''), mt.error);
  const mk = await propose('mixed', 'propose_schedule_template_delete', ASKS.propose_schedule_template_delete('kiewit')[0], { message: ASKS.propose_schedule_template_delete('kiewit')[1] });
  ok('…and given Kiewit Pinetree\'s', isCard(mk), mk.error);
  if (mk.card) await cancel('mixed', mk.card);
  const mn = await propose('mixed', 'propose_schedule_template_delete', { template: 'Drainage First' }, { message: 'delete the Drainage First construction template' });
  ok('…with no division named: the one division it may change (Kiewit Pinetree), not asked', isCard(mn) && mn.card.division === 'kiewit', mn.error || (mn.card && mn.card.division));
  if (mn.card) await cancel('mixed', mn.card);

  section('T1: the endpoint refuses the same calls by LIST_LEVELS (the rows of 2.12 G8 uses)');
  const entry = { id: 'eT1', name: 'Endpoint Plan', rows: [] };
  let r = await pagePost('turf.level2', TKEY.turf, [{ op: 'add', list: '', entry }]);
  ok('a Turf template at level 2: 403 with the page\'s words', r.statusCode === 403 && /Construction templates are changed by sales, level 3 and admin only/.test(r.body.detail || ''), [r.statusCode, r.body]);
  r = await pagePost('turf.sales', TKEY.turf, [{ op: 'add', list: '', entry }]);
  ok('…at Turf sales: taken by the endpoint, though Mathis offers sales no template card (PR 4 D2: level 3 and up)', r.statusCode === 200 && R0(r).status === 'ok', [r.statusCode, r.body]);
  r = await pagePost('kiewit.level2', TKEY.kiewit, [{ op: 'add', list: '', entry }]);
  ok('a Kiewit Pinetree template at level 2: taken', r.statusCode === 200 && R0(r).status === 'ok', [r.statusCode, r.body]);
  r = await pagePost('mansio.level1', TKEY.mansio, [{ op: 'add', list: '', entry }]);
  ok('…at Kiewit Mansio level 1: 403', r.statusCode === 403, [r.statusCode, r.body]);
  r = await pagePost('paving.level2', SKEY.paving, [{ op: 'remove', list: '', match: 's2' }]);
  ok('a Scale of Economy entry removed at Paving level 2: 403 with the page\'s words', r.statusCode === 403 && /Scale of Economy entries are changed by level 3 and admin only/.test(r.body.detail || ''), [r.statusCode, r.body]);
  r = await pagePost('mansio.level3', SKEY.mansio, [{ op: 'remove', list: '', match: 's4' }]);
  ok('…at Kiewit Mansio level 3: taken', r.statusCode === 200 && R0(r).status === 'ok', [r.statusCode, r.body]);
  await seedAll();
}

// ── cs.template.add ─────────────────────────────────────────────────────────

const NO_DATES_OR_MONEY = /\$|\b\d{1,2}\/\d{1,2}\b|\b20\d\d\b/;
async function templateAdd() {
  section('cs.template.add: a job\'s saved schedule saved as a template (Turf, level 3)');
  await seedAll();
  const msg = 'save the Hillview Park construction schedule as a template called Spring Sod Plan';
  const bad = await propose('turf.level3', 'propose_schedule_template', { job: 'Hillview Park', name: 'Spring Sod Plan B' }, { message: msg });
  ok('a name the user did not type: no card', !isCard(bad) && /not in what they typed/.test(bad.error || ''), bad.error);
  const p = await propose('turf.level3', 'propose_schedule_template', { job: 'Hillview Park', name: 'Spring Sod Plan' }, { message: msg });
  ok('a card', isCard(p), p.error || (p.card && p.card.needs));
  if (!isCard(p)) return;
  const c0 = p.card;
  ok('  C: the template, its tasks counted, the job it is made from (name and number)', blockRow(c0, 'template').after === 'Spring Sod Plan'
    && blockRow(c0, 'tasks').after === '4 tasks, 1 milestone, 2 section dividers' && blockRow(c0, 'from_job').after === 'Hillview Park (HV-101)', rowsOf(c0));
  ok('  …no dates and no money anywhere on it', !NO_DATES_OR_MONEY.test(shown(c0)), shown(c0));
  ok('  green, not typed', !c0.danger && !(c0.confirm && c0.confirm.typed), c0.confirm);
  const item0 = await cardItem(c0);
  const entry0 = item0.request.call.body.ops[0].entry;
  ok('  H: one add of { id, name, rows }, its id as the page makes one (r and eight letters or digits), atomic', item0.request.call.body.atomic === true
    && item0.request.call.body.ops.length === 1 && item0.request.call.body.ops[0].op === 'add' && item0.request.call.body.ops[0].list === ''
    && same(Object.keys(entry0), ['id', 'name', 'rows']) && /^r[0-9a-z]{8}$/.test(entry0.id) && entry0.name === 'Spring Sod Plan', item0.request.call.body);
  const page = await pageTemplater(PAGE.turf)(SCHEDULES[0], 'Spring Sod Plan');
  ok('  …its rows the page\'s own "Save as template" rows for that schedule', same(entry0.rows, page.rows), [entry0.rows, page.rows]);
  const sv = await versionOf(`${PFX.turf}conschedule_g8j1`);
  ok('  F: the print names the schedule\'s key and version, and the name\'s and id\'s absence', item0.base_print
    === printOf({ add: entry0.id, key: TKEY.turf, name: 'spring sod plan', schedule: `${PFX.turf}conschedule_g8j1`, version: sv }), item0.base_print);
  ok('  nothing written before the confirm', !(await tpls('turf')).some(t => t.name === 'Spring Sod Plan'));
  const w0 = listWrites();
  const [c1, c2] = await Promise.all([confirm('turf.level3', c0), confirm('turf.level3', c0)]);
  ok('T5: two confirms at once: both done, written once', done(c1) && done(c2) && await executedOnce(c0.id) && listWrites() - w0 === 1,
    [statusOfC(c1), statusOfC(c2), listWrites() - w0]);
  const list = await tpls('turf');
  const stored = list.find(t => t.name === 'Spring Sod Plan');
  ok('T3: stored as the card said, last of the templates', stored && same(stored, entry0) && list.length === 4 && list[3] === list.find(t => t.name === 'Spring Sod Plan'), stored);
  const rec = await receiptOf(`mathis.${c0.id}`);
  ok('  one request, its receipt named for the card (rid mathis.<card id>), via mathis, scope the templates key', rec && rec.via === 'mathis' && rec.scope === TKEY.turf
    && rec.deleted_by === 'turf.level3', rec);
  const item = await cardItem(c0);
  ok('T6: afterPrint is the template as stored and the one before it', item.after_print === tplPrint(TKEY.turf, stored, stored.id, 1, 1, { predecessor: 'tC' }), item.after_print);
  const res = c1.body.card.result || {};
  ok('  R: the pages are told the templates changed (cs-template, turf, its id)', same(res.touched, { kind: 'cs-template', divisions: ['turf'], ids: [stored.id] }), res.touched);
  ok('  the result says it, Undo offered', /Saved Spring Sod Plan to the construction templates in Turf Management, from the Construction Schedule of Hillview Park \(HV-101\)/.test(res.message || '')
    && undoOffered(c1), res);
  const ex = (await logOf(c0.id)).find(e => e.event === 'executed');
  ok('  the log names data/[key] POST, turf.level3 confirming, under turf', ex && ex.detail.handler === 'data/[key]' && ex.detail.method === 'POST'
    && ex.detail.confirmer === 'turf.level3' && ex.division === 'turf', ex);
  ok('  the schedule it was made from is unchanged', same(await blob(`${PFX.turf}conschedule_g8j1`), SCHEDULES[0]));
  const u = await undo('turf.level3', c0);
  const uc = u.body && u.body.card;
  ok('T6: its Undo is the delete card, typed, red, its own card', u.statusCode === 200 && uc && uc.kind === 'cs.template.delete' && uc.danger === true
    && uc.confirm.typed === 'Spring Sod Plan' && /^Undo: /.test(uc.title || '') && uc.id !== c0.id, [u.statusCode, uc && { kind: uc.kind, confirm: uc.confirm, title: uc.title }, u.body && u.body.error]);
  if (uc) {
    uc.thread = c0.thread;
    const n1 = await confirm('turf.level3', uc);
    ok('  confirmed without the typed name: refused, nothing removed', !done(n1) && (await tpls('turf')).some(t => t.name === 'Spring Sod Plan'), statusOfC(n1));
    const n2 = await confirm('turf.level3', uc, { confirmText: 'spring  sod plan' });
    ok('  typed (any case and spacing): removed, under the Undo card\'s own rid (mathis.<undo id>)', done(n2) && !(await tpls('turf')).some(t => t.name === 'Spring Sod Plan')
      && Boolean(await receiptOf(`mathis.${uc.id}`)), statusOfC(n2));
  }

  section('cs.template.add: Kiewit Pinetree at level 2, Kiewit Mansio at admin');
  for (const [d, who] of [['kiewit', 'kiewit.level2'], ['mansio', 'mansio.admin']]) {
    const k = await propose(who, 'propose_schedule_template', { job: 'HV-101', name: `${DLABEL[d]} Base` }, { message: `save the schedule of HV-101 as a construction template named ${DLABEL[d]} Base` });
    const kc = isCard(k) ? await confirm(who, k.card) : null;
    const st = (await tpls(d)).find(t => t.name === `${DLABEL[d]} Base`);
    const pg = await pageTemplater(PAGE[d])(SCHEDULES[0], `${DLABEL[d]} Base`);
    ok(`${DLABEL[d]}: the job named by its number, the template stored with the rows its own page makes`, done(kc) && st && same(st.rows, pg.rows), k.error || statusOfC(kc));
  }

  section('cs.template.add: refused in words (archived job, no saved schedule, no tasks, a name already used, Paving)');
  await seedAll();
  const refuse = async (input, message, re, label) => {
    const r = await propose('turf.admin', 'propose_schedule_template', input, { message });
    ok(label, !isCard(r) && re.test(r.error || ''), r.error || (r.card && { status: r.card.status, needs: r.card.needs }));
  };
  await refuse({ job: 'Oak Bend Fields', name: 'Old Plan' }, 'save the Oak Bend Fields schedule as a construction template named Old Plan', /Oak Bend Fields \(OB-202\) is archived/,
    'an archived job (off the job list): refused by name, nothing prepared');
  await refuse({ job: 'Pine Gap Lot', name: 'Gap Plan' }, 'save the Pine Gap Lot schedule as a construction template named Gap Plan', /no saved Construction Schedule yet/,
    'a job whose schedule was never saved: refused');
  await refuse({ job: 'Elm Row Yard', name: 'Elm Plan' }, 'save the Elm Row Yard schedule as a construction template named Elm Plan', /Add some tasks first/,
    'a schedule with no task: refused as the page does');
  await refuse({ job: 'Hillview Park', name: 'base sod plan' }, 'save the Hillview Park schedule as a construction template named base sod plan', /already saved/,
    'a name already used (any case): refused');
  ok('  …nothing written by any of them', same(await tpls('turf'), TPLS()));
  const many = await propose('all.admin', 'propose_schedule_template', { job: 'Hillview Park', name: 'North Plan' }, { message: 'save the Hillview Park schedule as a construction template named North Plan' });
  ok('a login in all three template divisions, the job in each: asked which division (Paving not offered)', many.card && many.card.status === 'needs'
    && flat(many.card.needs).includes('Kiewit Mansio') && !flat(many.card.needs).includes('Paving'), many.error || (many.card && many.card.needs));
  if (many.card) await cancel('all.admin', many.card);

  section('cs.template.add: the job archived or deleted after the card was made: refused at the confirm, nothing written');
  for (const [label, change] of [['archived', () => seedKey(`${PFX.turf}project_g8j1`, JOB('g8j1', 'Hillview Park', 'HV-101', { archived: true }))],
    ['deleted', () => dropKey(`${PFX.turf}project_g8j1`)]]) {
    await seedAll();
    const a = await propose('turf.admin', 'propose_schedule_template', { job: 'Hillview Park', name: 'Late Plan' }, { message: 'save the Hillview Park schedule as a construction template named Late Plan' });
    await change();
    const ac = isCard(a) ? await confirm('turf.admin', a.card) : null;
    ok(`the job ${label} since: refused (403), said why, no template`, ac && ac.statusCode === 403 && ac.body.card && ac.body.card.status === 'refused'
      && new RegExp(label === 'archived' ? 'is archived since this card was made' : 'no longer on the Turf Management job list').test(flat(ac.body.card.result))
      && !(await tpls('turf')).some(t => t.name === 'Late Plan'), [a.error, ac && ac.statusCode, ac && ac.body.card && ac.body.card.result]);
  }
}

// ── Parity: the template rows the page makes ───────────────────────────────

async function parity() {
  section('Parity: the template\'s rows are the page\'s "Save as template" rows, on five schedules, on all three pages');
  ok('(setup) every page keeps the same template code', ['_csSaveAsTemplate', '_csLoadSteps', '_csRowDuration'].every(n => {
    const s = Object.values(PAGE).map(f => requireFn(fs.readFileSync(path.join(ROOT, f), 'utf8'), n, f));
    return s.every(x => x === s[0]);
  }));
  const run = pageTemplater(PAGE.turf);
  for (let i = 0; i < SCHEDULES.length; i++) {
    const page = await run(SCHEDULES[i], `Parity ${i + 1}`);
    const mine = TK ? TK._test.templateRowsOf(SCHEDULES[i]) : null;
    ok(`schedule ${i + 1}: the server's rows equal the page's (${(page.rows || []).length} rows)`, Boolean(mine) && flat(mine) === flat(page.rows), [mine, page.rows]);
  }
  const page0 = await run(sched([]), 'Empty');
  ok('a schedule with no row: the page makes no template (it alerts), and the server none either', page0.alerted === true && TK && same(TK._test.templateRowsOf(sched([])), []));
  ok('…a links survive: schedRef stays beside tid (schedule 4\'s chain e3 → e2 → e1)', TK && (() => {
    const rows = TK._test.templateRowsOf(SCHEDULES[3]);
    return rows[1].tid === 'e2' && rows[1].schedRef === 'e1' && rows[2].schedRef === 'e2' && rows[1].sched === 'par';
  })());
  await seedAll();
  for (const d of TPL_DIVS) {
    const runD = pageTemplater(PAGE[d]);
    for (let i = 0; i < SCHEDULES.length; i++) {
      if (d !== 'turf' && i !== 1 && i !== 3) continue;
      const who = d === 'turf' ? 'turf.admin' : `${d}.level2`;
      const name = `Parity ${d} ${i + 1}`;
      const p = await propose(who, 'propose_schedule_template', { job: `Parity Yard ${i + 1}`, name }, { message: `save the Parity Yard ${i + 1} construction schedule as a template named ${name}` });
      const c = isCard(p) ? await confirm(who, p.card) : null;
      const st = (await tpls(d)).find(t => t.name === name);
      const pg = await runD(SCHEDULES[i], name);
      ok(`${DLABEL[d]} schedule ${i + 1} through a card: stored rows equal ${PAGE[d]}'s`, done(c) && st && same(st.rows, pg.rows), p.error || statusOfC(c));
    }
  }
}

// ── cs.template.delete ──────────────────────────────────────────────────────

async function templateDelete() {
  section('cs.template.delete: red and typed; Undo puts it back where it was (a restore, not typed)');
  await seedAll();
  const p = await propose('turf.admin', 'propose_schedule_template_delete', { template: 'Drainage First' }, { message: 'delete the Drainage First construction template' });
  ok('a red card asking for "Drainage First"', isCard(p) && p.card.danger === true && p.card.confirm.typed === 'Drainage First' && p.card.confirm.label === 'Delete', p.error || (p.card && p.card.confirm));
  if (!isCard(p)) return;
  ok('  C: the template and its tasks counted, no dates or money', blockRow(p.card, 'template').after === 'Drainage First' && blockRow(p.card, 'tasks').after === '2 tasks'
    && !NO_DATES_OR_MONEY.test(shown(p.card)), rowsOf(p.card));
  const item = await cardItem(p.card);
  ok('  H: a remove with expect = the whole template as read (its rows too)', same(item.request.call.body.ops[0], { op: 'remove', list: '', match: 'tB', expect: TPLS()[1] })
    && item.request.call.body.atomic === true, item.request.call.body);
  for (const [typed, label] of [[undefined, 'confirmed without the name'], ['Base Sod Plan', 'another template\'s name typed'], ['Drainage', 'part of the name typed'], ['', 'nothing typed']]) {
    const c = await confirm('turf.admin', p.card, typed === undefined ? undefined : { confirmText: typed });
    ok(`  ${label}: refused, nothing removed`, !done(c) && c.statusCode === 400 && (await tpls('turf')).some(t => t.id === 'tB'), [c.statusCode, statusOfC(c)]);
  }
  const c = await confirm('turf.admin', p.card, { confirmText: 'drainage  FIRST' });
  const t = await tombOf(`${TKEY.turf}/`, 'tB');
  ok('  typed: removed, a tombstone holding it and the one before it, via mathis', done(c) && same((await tpls('turf')).map(x => x.id), ['tA', 'tC'])
    && t && t.reason === 'deleted' && same(t.snapshot, TPLS()[1]) && t.parent_id === 'tA' && t.via === 'mathis', [statusOfC(c), t]);
  ok('  R: the pages are told (cs-template, turf, tB)', same(c.body.card.result.touched, { kind: 'cs-template', divisions: ['turf'], ids: ['tB'] }), c.body.card.result.touched);
  const u = await undo('turf.admin', p.card);
  const uc = u.body && u.body.card;
  ok('T6: Undo is a restore card with nothing to type', uc && uc.kind === 'cs.template.restore' && !(uc.confirm && uc.confirm.typed) && !uc.danger, uc || u.body);
  if (uc) {
    uc.thread = p.card.thread;
    const cu = await confirm('turf.admin', uc);
    ok('  confirmed: back where it was, as it was, its tombstone gone', done(cu) && same(await tpls('turf'), TPLS()) && !(await tombOf(`${TKEY.turf}/`, 'tB')), statusOfC(cu));
  }

  section('The typed chain: a template with no name still gets a typeable confirm (TEMPLATE <position>)');
  const b1 = await propose('turf.admin', 'propose_schedule_template_delete', { template: 'the blank one' }, { message: 'delete the blank construction template' });
  const choices = b1.card && b1.card.needs ? b1.card.needs.choices.map(x => x.label) : [];
  ok('a template with no name cannot be named: asked which, its choice TEMPLATE 3', b1.card && b1.card.status === 'needs' && choices.includes('TEMPLATE 3'), b1.error || choices);
  const b2 = await propose('turf.admin', 'propose_schedule_template_delete', { template: 'TEMPLATE 3' }, { message: 'TEMPLATE 3', thread: b1.thread });
  ok('  the choice answered: a red card asking for TEMPLATE 3', isCard(b2) && b2.card.confirm.typed === 'TEMPLATE 3', b2.error || (b2.card && b2.card.confirm));
  if (isCard(b2)) {
    const bw = await confirm('turf.admin', b2.card, { confirmText: 'TEMPLATE 2' });
    ok('  another position typed: refused, nothing removed', !done(bw) && (await tpls('turf')).length === 3, statusOfC(bw));
    const bc = await confirm('turf.admin', b2.card, { confirmText: 'template 3' });
    ok('  typed: the nameless template removed, the others kept', done(bc) && same((await tpls('turf')).map(x => x.id), ['tA', 'tB']), statusOfC(bc));
  }
  ok('the chain itself: name, else TEMPLATE <position>', TK && TK._test.tplTyped({ norm: { name: ' ' }, pos: 4 }) === 'TEMPLATE 4'
    && TK._test.tplTyped({ norm: { name: 'Sod \u2013 Phase 1' }, pos: 1 }) === 'Sod - Phase 1');

  section('Two templates under one id (a duplicate): its delete has no Undo, and says why');
  await seedKey(TKEY.mansio, TPLS().concat([{ id: 'tD', name: 'Twin North', rows: [tTask('q1', 'North')] }, { id: 'tD', name: 'Twin South', rows: [tTask('q2', 'South')] }]));
  const d1 = await propose('mansio.level2', 'propose_schedule_template_delete', { template: 'Twin South' }, { message: 'delete the Twin South construction template' });
  ok('a red card that says it has no Undo and why', isCard(d1) && d1.card.confirm.typed === 'Twin South' && /no Undo: the other one keeps the id/.test(flat(d1.card.notes)), d1.error || (d1.card && d1.card.notes));
  if (isCard(d1)) {
    const ditem = await cardItem(d1.card);
    ok('  addressed by its place among those of its id (nth 2 of 2)', same(ditem.request.call.body.ops[0].match, { key: 'tD', nth: 2, of: 2 }), ditem.request.call.body);
    const dc = await confirm('mansio.level2', d1.card, { confirmText: 'Twin South' });
    const left = await tpls('mansio');
    ok('  typed: the second removed, the first kept', done(dc) && left.filter(x => x.id === 'tD').length === 1 && left.find(x => x.id === 'tD').name === 'Twin North', [statusOfC(dc), left]);
    ok('  no Undo offered', !undoOffered(dc), dc.body.card && dc.body.card.result);
    const dt = await tombOf(`${TKEY.mansio}/`, ditem.request.tombId);
    ok('  the tombstone the endpoint wrote is the one the card names (the duplicate\'s own id)', ditem.request.tombId !== 'tD' && dt && dt.reason === 'deleted' && dt.snapshot.name === 'Twin South',
      [ditem.request.tombId, dt]);
  }
}

// ── soe.manual.delete ───────────────────────────────────────────────────────

async function scaleDelete() {
  section('soe.manual.delete: red and typed; the card shows the entry\'s figures; Undo puts it back (D9: chat removes only)');
  await seedAll();
  const p = await propose('turf.level3', 'propose_scale_entry_delete', { entry: 'Drain tile' }, { message: 'delete the Drain tile entry from the Scale of Economy' });
  ok('a red card asking for "Drain tile"', isCard(p) && p.card.danger === true && p.card.confirm.typed === 'Drain tile', p.error || (p.card && p.card.confirm));
  if (!isCard(p)) return;
  const want = { label: 'Drain tile', cost_code: '3300', sub_code: '10', run_qty: '500', total_cost: '$9,000.00', bid_unit_cost: '$18.00', created: '12/1/2026' };
  ok('  C: label, cost code, sub code, run qty, total cost, bid unit cost (the page\'s: total over run when none is set), created', same(Object.fromEntries(rowsOf(p.card).map(r => [r.key, r.after])), want),
    rowsOf(p.card));
  const s1 = await propose('turf.level3', 'propose_scale_entry_delete', { entry: 'Sod install' }, { message: 'delete the Sod install entry from the Scale of Economy' });
  ok('  …an entry with its own bid unit cost shows it', isCard(s1) && blockRow(s1.card, 'bid_unit_cost').after === '$31.50' && blockRow(s1.card, 'total_cost').after === '$36,000.00',
    s1.error || rowsOf(s1.card || {}));
  if (s1.card) await cancel('turf.level3', s1.card);
  const item = await cardItem(p.card);
  ok('  H: a remove with expect = the whole entry as read (labor hours, equipment hours and bid qty too)', same(item.request.call.body.ops[0], { op: 'remove', list: '', match: 's2', expect: SCALES()[1] }),
    item.request.call.body);
  const w = await confirm('turf.level3', p.card, { confirmText: 'Sod install' });
  ok('  another entry\'s label typed: refused, nothing removed', !done(w) && (await scales('turf')).some(x => x.id === 's2'), statusOfC(w));
  const c = await confirm('turf.level3', p.card, { confirmText: 'drain tile' });
  const t = await tombOf(`${SKEY.turf}/`, 's2');
  ok('  typed: removed, a tombstone holding it, via mathis', done(c) && same((await scales('turf')).map(x => x.id), ['s1', 's3', 's4']) && t && t.reason === 'deleted'
    && same(t.snapshot, SCALES()[1]) && t.via === 'mathis', [statusOfC(c), t]);
  ok('  R: the pages are told (scale, turf, s2)', same(c.body.card.result.touched, { kind: 'scale', divisions: ['turf'], ids: ['s2'] }), c.body.card.result.touched);
  ok('  the result says it', /Deleted Drain tile \(3300 \/ 10\) from the Scale of Economy in Turf Management/.test(c.body.card.result.message || ''), c.body.card.result.message);
  const mirror = await q('SELECT id FROM scale_manual_entries WHERE company_code = $1 ORDER BY id', [CO]);
  ok('  T9: the normalized mirror (scale_manual_entries) follows: s2 gone', same(mirror.map(r => r.id), ['s1', 's3', 's4']), mirror);
  const u = await undo('turf.level3', p.card);
  const uc = u.body && u.body.card;
  ok('T6: Undo is a restore card with nothing to type', uc && uc.kind === 'soe.manual.restore' && !(uc.confirm && uc.confirm.typed), uc || u.body);
  if (uc) {
    uc.thread = p.card.thread;
    const cu = await confirm('turf.level3', uc);
    ok('  confirmed: back where it was, as it was, and in the mirror', done(cu) && same(await scales('turf'), SCALES())
      && (await q('SELECT id FROM scale_manual_entries WHERE company_code = $1 AND id = $2', [CO, 's2'])).length === 1, statusOfC(cu));
  }

  section('The typed chain: label, else cost code and sub code, else ENTRY <position>');
  const c3 = await propose('turf.admin', 'propose_scale_entry_delete', { entry: '4400' }, { message: 'delete the 4400 entry from the Scale of Economy' });
  ok('an entry with no label: named by its cost code, typed 4400', isCard(c3) && c3.card.confirm.typed === '4400', c3.error || (c3.card && c3.card.confirm));
  if (c3.card) await cancel('turf.admin', c3.card);
  const b1 = await propose('turf.admin', 'propose_scale_entry_delete', { entry: 'the blank one' }, { message: 'delete the blank entry from the Scale of Economy' });
  const choices = b1.card && b1.card.needs ? b1.card.needs.choices.map(x => x.label) : [];
  ok('an entry with no label and no codes: asked which, its choice ENTRY 4', b1.card && b1.card.status === 'needs' && choices.includes('ENTRY 4'), b1.error || choices);
  const b2 = await propose('turf.admin', 'propose_scale_entry_delete', { entry: 'ENTRY 4' }, { message: 'ENTRY 4', thread: b1.thread });
  ok('  the choice answered: a red card asking for ENTRY 4', isCard(b2) && b2.card.confirm.typed === 'ENTRY 4', b2.error || (b2.card && b2.card.confirm));
  if (isCard(b2)) {
    const bw = await confirm('turf.admin', b2.card, { confirmText: '4400' });
    ok('  another entry\'s text typed: refused', !done(bw) && (await scales('turf')).length === 4, statusOfC(bw));
    const bc = await confirm('turf.admin', b2.card, { confirmText: 'entry 4' });
    ok('  typed: the blank entry removed, the others kept', done(bc) && same((await scales('turf')).map(x => x.id), ['s1', 's2', 's3']), statusOfC(bc));
  }
  ok('the chain itself', TK && TK._test.scaleTyped({ norm: { label: '', cost_code: '21', sub_code: '07' }, pos: 2 }) === '21 / 07'
    && TK._test.scaleTyped({ norm: { label: '', cost_code: '', sub_code: '' }, pos: 9 }) === 'ENTRY 9' && TK._test.scaleTyped({ norm: { label: 'Topsoil' }, pos: 1 }) === 'Topsoil');

  section('soe.manual.delete in Paving, Kiewit Pinetree and Kiewit Mansio (level 3 and admin)');
  for (const [d, who] of [['paving', 'paving.admin'], ['kiewit', 'kiewit.level3'], ['mansio', 'mansio.level3']]) {
    const k = await propose(who, 'propose_scale_entry_delete', { entry: 'Sod install' }, { message: 'delete the Sod install entry from the Scale of Economy' });
    const kc = isCard(k) ? await confirm(who, k.card, { confirmText: 'Sod install' }) : null;
    ok(`${DLABEL[d]}: removed from its own key only`, done(kc) && !(await scales(d)).some(x => x.id === 's1') && (await scales('turf')).some(x => x.id === 's1'), k.error || statusOfC(kc));
  }
}

// ── T4: stale cards and the endpoint's expect ───────────────────────────────

async function stale() {
  section('T4: a change before the confirm; a colleague\'s write between the preflight and the write');
  const between = async (user, card, typed, key, ops) => {
    LE.hooks._beforeWrite = async () => { LE.hooks._beforeWrite = null; await pagePost('all.admin', key, ops); };
    try { return await confirm(user, card, typed ? { confirmText: typed } : undefined); } finally { LE.hooks._beforeWrite = null; }
  };
  await seedAll();
  const tB = TPLS()[1];
  const rows2 = tB.rows.concat([tTask('y3', 'Backfill')]);
  let p = await propose('turf.admin', 'propose_schedule_template_delete', { template: 'Drainage First' }, { message: 'delete the Drainage First construction template' });
  await pagePost('turf.admin', TKEY.turf, [{ op: 'set', list: '', match: 'tB', fields: { rows: rows2 }, expect: { rows: tB.rows } }]);
  let c = await confirm('turf.admin', p.card, { confirmText: 'Drainage First' });
  ok('a template delete, its rows changed on the page since (a field the card shows only as a count): stale, kept with the change', statusOfC(c) === 'stale'
    && (await tpls('turf'))[1].rows.length === 3, [statusOfC(c), (await tpls('turf'))[1]]);
  await seedAll();
  p = await propose('turf.admin', 'propose_schedule_template_delete', { template: 'Drainage First' }, { message: 'delete the Drainage First construction template' });
  c = await between('turf.admin', p.card, 'Drainage First', TKEY.turf, [{ op: 'set', list: '', match: 'tB', fields: { rows: rows2 }, expect: { rows: tB.rows } }]);
  ok('…changed between the preflight and the write: Conflict (the remove\'s expect), stale, kept with the change', statusOfC(c) === 'stale'
    && (await tpls('turf'))[1].rows.length === 3, [c.statusCode, statusOfC(c), await tpls('turf')]);
  await seedAll();
  p = await propose('turf.admin', 'propose_schedule_template_delete', { template: 'Drainage First' }, { message: 'delete the Drainage First construction template' });
  c = await between('turf.admin', p.card, 'Drainage First', TKEY.turf, [{ op: 'remove', list: '', match: 'tA' }]);
  ok('…another template removed between: the delete lands', done(c) && same((await tpls('turf')).map(x => x.id), ['tC']), statusOfC(c));

  await seedAll();
  const s2 = SCALES()[1];
  p = await propose('turf.admin', 'propose_scale_entry_delete', { entry: 'Drain tile' }, { message: 'delete the Drain tile entry from the Scale of Economy' });
  await pagePost('turf.admin', SKEY.turf, [{ op: 'set', list: '', match: 's2', fields: { equip_hrs: 9 }, expect: { equip_hrs: 6 } }]);
  c = await confirm('turf.admin', p.card, { confirmText: 'Drain tile' });
  ok('a scale entry delete, its equipment hours (not on the card) changed since: stale, kept with the change', statusOfC(c) === 'stale'
    && (await scales('turf'))[1].equip_hrs === 9, [statusOfC(c), (await scales('turf'))[1]]);
  for (const [f, v] of [['labor_hrs', 13], ['equip_hrs', 7], ['bid_qty', 600]]) {
    await seedAll();
    p = await propose('turf.admin', 'propose_scale_entry_delete', { entry: 'Drain tile' }, { message: 'delete the Drain tile entry from the Scale of Economy' });
    c = await between('turf.admin', p.card, 'Drain tile', SKEY.turf, [{ op: 'set', list: '', match: 's2', fields: { [f]: v }, expect: { [f]: s2[f] } }]);
    ok(`…its ${f} (not on the card) changed between: Conflict, stale, kept with the change`, statusOfC(c) === 'stale' && (await scales('turf'))[1][f] === v, [statusOfC(c), (await scales('turf'))[1]]);
  }
  await seedAll();
  p = await propose('turf.admin', 'propose_scale_entry_delete', { entry: 'Drain tile' }, { message: 'delete the Drain tile entry from the Scale of Economy' });
  c = await between('turf.admin', p.card, 'Drain tile', SKEY.turf, [{ op: 'set', list: '', match: 's1', fields: { labor_hrs: 81 }, expect: { labor_hrs: 80 } }]);
  ok('…another entry changed between: the delete lands', done(c) && !(await scales('turf')).some(x => x.id === 's2') && (await scales('turf'))[0].labor_hrs === 81, statusOfC(c));
  await seedAll();
  p = await propose('turf.admin', 'propose_scale_entry_delete', { entry: 'Drain tile' }, { message: 'delete the Drain tile entry from the Scale of Economy' });
  await pagePost('turf.admin', SKEY.turf, [{ op: 'remove', list: '', match: 's2' }]);
  c = await confirm('turf.admin', p.card, { confirmText: 'Drain tile' });
  ok('a delete of an entry already deleted: done as already gone, nothing more deleted', done(c) && /already deleted/.test(flat(c.body.card.result))
    && (await scales('turf')).length === 3, [statusOfC(c), c.body.card && c.body.card.result]);

  section('T4: a template\'s add: the schedule changed since is stale; another template added since lets it land');
  await seedAll();
  const mk = name => propose('turf.admin', 'propose_schedule_template', { job: 'Hillview Park', name }, { message: `save the Hillview Park schedule as a construction template named ${name}` });
  p = await mk('Fresh Plan');
  const changed = JSON.parse(JSON.stringify(SCHEDULES[0]));
  changed.rows[1].description = 'Strip and haul sod';
  await seedKey(`${PFX.turf}conschedule_g8j1`, changed, '0 seconds');
  c = await confirm('turf.admin', p.card);
  ok('the job\'s schedule saved since: stale (said why), nothing added, a fresh card made from the schedule as it is now', statusOfC(c) === 'stale'
    && /Construction Schedule of Hillview Park \(HV-101\) changed since/.test(flat(c.body.card.result)) && !(await tpls('turf')).some(t => t.name === 'Fresh Plan')
    && Boolean(c.body.card.follows || c.body.fresh || c.body.next), [statusOfC(c), c.body.card && c.body.card.result, Object.keys(c.body)]);
  await seedAll();
  p = await mk('Fresh Plan');
  await pagePost('turf.admin', TKEY.turf, [{ op: 'add', list: '', entry: { id: 'rpage0001', name: 'Page Plan', rows: [tTask('w1', 'Edge')] } }]);
  c = await confirm('turf.admin', p.card);
  const after = await tpls('turf');
  ok('another template added on the page since: the add lands after it', done(c) && same(after.map(x => x.name), ['Base Sod Plan', 'Drainage First', '', 'Page Plan', 'Fresh Plan']), [statusOfC(c), after.map(x => x.name)]);
  await seedAll();
  p = await mk('Fresh Plan');
  await pagePost('turf.admin', TKEY.turf, [{ op: 'add', list: '', entry: { id: 'rpage0002', name: 'fresh plan', rows: [] } }]);
  c = await confirm('turf.admin', p.card);
  ok('a template of the same name saved on the page since: stale, said, not added twice', statusOfC(c) === 'stale' && /named "fresh plan" was saved/.test(c.body.card.result.message || '')
    && (await tpls('turf')).filter(t => /fresh plan/i.test(t.name)).length === 1, [statusOfC(c), c.body.card && c.body.card.result]);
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
  section('T5: the same turn makes one card; an interrupted attempt is found by its receipt; a re-run writes nothing');
  await seedAll();
  const tid = turnId();
  const msg = 'delete the Sod install entry from the Scale of Economy';
  const a = await propose('turf.admin', 'propose_scale_entry_delete', { entry: 'Sod install' }, { message: msg, turnId: tid });
  const b = await propose('turf.admin', 'propose_scale_entry_delete', { entry: 'Sod install' }, { message: msg, turnId: tid, thread: a.thread });
  ok('the same turnId: the same card', isCard(a) && b.card && b.card.id === a.card.id, [a.card && a.card.id, b.card && b.card.id]);
  if (!isCard(a)) return;
  const w0 = listWrites();
  const c1 = await answerLost(() => confirm('turf.admin', a.card, { confirmText: 'Sod install' }));
  ok('(setup) the write landed and the attempt died after it: interrupted', statusOfC(c1) === 'interrupted' && !(await scales('turf')).some(x => x.id === 's1')
    && listWrites() - w0 === 1, [statusOfC(c1), listWrites() - w0]);
  const rid = `mathis.${a.card.id}`;
  // The sweep run 3 days after the receipt was written, the card still
  // interrupted: kept (D12: a Mathis card's receipt while it is interrupted).
  await q(`UPDATE record_tombstones SET deleted_at = NOW() - INTERVAL '3 days' WHERE company_code = $1 AND kind = 'list_req' AND record_id = $2`, [CO, rid]);
  await q(`UPDATE mathis_actions SET finished_at = NOW() - INTERVAL '3 days' WHERE id = $1`, [a.card.id]);
  await LE.sweepListRows(pool_sql);
  await q(`UPDATE mathis_actions SET finished_at = NULL WHERE id = $1 AND status = 'interrupted'`, [a.card.id]);
  ok('the receipt of an interrupted card outlives the 2-day sweep', Boolean(await receiptOf(rid)));
  const c2 = await confirm('turf.admin', a.card, { confirmText: 'Sod install' });
  ok('Confirm again: done from the receipt, nothing written again', done(c2) && listWrites() - w0 === 1 && (await scales('turf')).length === 3, [statusOfC(c2), listWrites() - w0]);
  ok('  …Undo still offered (the delete is the card\'s own)', undoOffered(c2), c2.body.card && c2.body.card.result);
  await age(a.card, 72);
  await LE.sweepListRows(pool_sql);
  ok('once the card is done, the next sweep after 2 days removes the receipt', !(await receiptOf(rid)));
  const lt = await tombOf(`${SKEY.turf}/`, 's1');
  ok('…and the entry\'s tombstone (30 days) is kept', Boolean(lt) && lt.reason === 'deleted', lt);

  section('T5: a template\'s add interrupted after it landed: found by its receipt, written once');
  await seedAll();
  const t = await propose('kiewit.level2', 'propose_schedule_template', { job: 'Hillview Park', name: 'Once Plan' }, { message: 'save the Hillview Park schedule as a construction template named Once Plan' });
  const w1 = listWrites();
  const t1 = isCard(t) ? await answerLost(() => confirm('kiewit.level2', t.card)) : null;
  ok('(setup) interrupted, the template stored', statusOfC(t1) === 'interrupted' && (await tpls('kiewit')).some(x => x.name === 'Once Plan'), [t.error, statusOfC(t1)]);
  // The schedule changed meanwhile: the receipt answers first, so it is still done (not stale).
  await seedKey(`${PFX.kiewit}conschedule_g8j1`, SCHEDULES[1], '0 seconds');
  const t2 = isCard(t) ? await confirm('kiewit.level2', t.card) : null;
  ok('Confirm again (the schedule changed since): done from the receipt, one template, one write', done(t2) && (await tpls('kiewit')).filter(x => x.name === 'Once Plan').length === 1
    && listWrites() - w1 === 1, [statusOfC(t2), listWrites() - w1]);

  section('T5: a Refused answer is shown as refused, never as stale');
  await seedAll();
  const rf = await propose('turf.admin', 'propose_schedule_template_delete', { template: 'Base Sod Plan' }, { message: 'delete the Base Sod Plan construction template' });
  // Another login's request already holds this card's rid (a receipt not theirs).
  await q(`INSERT INTO record_tombstones (company_code, kind, scope, record_id, deleted_by, snapshot, division, via)
           VALUES ($1, 'list_req', $2, $3, 'paving.admin', '{"results":[],"ops":"x"}'::jsonb, 'turf', 'page')`, [CO, TKEY.turf, `mathis.${rf.card.id}`]);
  const rfc = await confirm('turf.admin', rf.card, { confirmText: 'Base Sod Plan' });
  ok('refused with the endpoint\'s words, nothing removed', statusOfC(rfc) === 'refused' && (await tpls('turf')).some(x => x.id === 'tA'), [rfc.statusCode, statusOfC(rfc), rfc.body.card && rfc.body.card.result]);

  section('T1: a grant taken away before the confirm; T6: Undo at its own tier, for 24 hours, while the record is as left');
  await seedAll();
  const dm = await propose('kiewit.level2', 'propose_schedule_template_delete', { template: 'Base Sod Plan' }, { message: 'delete the Base Sod Plan construction template' });
  await setRoles('kiewit.level2', { kiewit: 'level1' });
  let dc;
  try { dc = await confirm('kiewit.level2', dm.card, { confirmText: 'Base Sod Plan' }); } finally { await setRoles('kiewit.level2', PEOPLE['kiewit.level2'].roles); }
  ok('moved to level 1 before the confirm: refused, nothing removed', dc.statusCode === 403 && statusOfC(dc) === 'refused' && (await tpls('kiewit')).some(x => x.id === 'tA'), [dc.statusCode, statusOfC(dc)]);
  const up = await propose('turf.level3', 'propose_scale_entry_delete', { entry: 'Drain tile' }, { message: 'delete the Drain tile entry from the Scale of Economy' });
  const upc = await confirm('turf.level3', up.card, { confirmText: 'Drain tile' });
  await setRoles('turf.level3', { turf: 'level2' });
  let uu;
  try { uu = await undo('turf.level3', up.card); } finally { await setRoles('turf.level3', PEOPLE['turf.level3'].roles); }
  ok('Undo by the same login now at level 2: refused at its own tier', done(upc) && !(uu.statusCode === 200 && uu.body.card && uu.body.card.id !== up.card.id)
    && !(await scales('turf')).some(x => x.id === 's2'), [uu.statusCode, uu.body && uu.body.error]);
  await ageDelete(up.card, 25, `${SKEY.turf}/`, 's2');
  const late = await undo('turf.level3', up.card);
  ok('Undo after 25 hours: refused', !(late.statusCode === 200 && late.body.card && late.body.card.id !== up.card.id) && /24 hours/.test(flat(late.body)), [late.statusCode, late.body && late.body.error]);
  // Undo offered at 23 hours, the card left open past the 24: refused at its confirm.
  await seedAll();
  const op = await propose('turf.level3', 'propose_scale_entry_delete', { entry: 'Drain tile' }, { message: 'delete the Drain tile entry from the Scale of Economy' });
  await confirm('turf.level3', op.card, { confirmText: 'Drain tile' });
  await ageDelete(op.card, 23, `${SKEY.turf}/`, 's2');
  const ou = await undo('turf.level3', op.card);
  const ouc = ou.body && ou.body.card;
  if (ouc) ouc.thread = op.card.thread;
  ok('an Undo asked at 23 hours: its restore card is made', Boolean(ouc) && ouc.kind === 'soe.manual.restore', [ou.statusCode, ou.body && ou.body.error]);
  await ageDelete(op.card, 25, `${SKEY.turf}/`, 's2');
  const oc = ouc ? await confirm('turf.level3', ouc) : null;
  ok('…confirmed past the 24: refused, said why, nothing put back', Boolean(ouc) && !done(oc) && /24 hours/.test(flat(oc && oc.body))
    && !(await scales('turf')).some(x => x.id === 's2'), [statusOfC(oc), oc && oc.body && oc.body.card && oc.body.card.result]);

  // The record not as left: the Undo of an add is withdrawn when the template changed; of a delete, when it is back or another delete is the latest.
  await seedAll();
  const ad = await propose('turf.admin', 'propose_schedule_template', { job: 'Hillview Park', name: 'Undo Plan' }, { message: 'save the Hillview Park schedule as a construction template named Undo Plan' });
  await confirm('turf.admin', ad.card);
  const made = (await tpls('turf')).find(x => x.name === 'Undo Plan');
  await pagePost('turf.admin', TKEY.turf, [{ op: 'set', list: '', match: made.id, fields: { name: 'Undo Plan 2' }, expect: { name: 'Undo Plan' } }]);
  const au = await undo('turf.admin', ad.card);
  ok('an added template renamed on the page since: Undo withdrawn ("changed since")', !(au.statusCode === 200 && au.body.card && au.body.card.id !== ad.card.id)
    && /changed since/.test(flat(au.body)), [au.statusCode, au.body && au.body.error]);
  await seedAll();
  const dl = await propose('turf.admin', 'propose_scale_entry_delete', { entry: 'Drain tile' }, { message: 'delete the Drain tile entry from the Scale of Economy' });
  await confirm('turf.admin', dl.card, { confirmText: 'Drain tile' });
  await pagePost('turf.admin', SKEY.turf, [{ op: 'add', list: '', entry: SCALES()[1] }]);
  const du = await undo('turf.admin', dl.card);
  ok('a deleted entry added back on the page since: Undo says it is there again', !(du.statusCode === 200 && du.body.card && du.body.card.id !== dl.card.id)
    && /there again/.test(flat(du.body)), [du.statusCode, du.body && du.body.error]);
  await pagePost('turf.admin', SKEY.turf, [{ op: 'remove', list: '', match: 's2' }]);
  const du2 = await undo('turf.admin', dl.card);
  ok('…and deleted again on the page: Undo withdrawn (only the card\'s own delete is put back, D5)', !(du2.statusCode === 200 && du2.body.card && du2.body.card.id !== dl.card.id)
    && !(await scales('turf')).some(x => x.id === 's2'), [du2.statusCode, du2.body && du2.body.error]);

  section('11.3 item 10: the rids a card sends');
  ok('the forward request: mathis.<card id>; a request under the card\'s own id for another purpose: mathis.<id>.<purpose>.<n>', TK
    && TK._test.ridOf({ id: 'abc' }, { seq: 1, request: {} }) === 'mathis.abc' && TK._test.ridOf({ id: 'abc' }, { seq: 2, request: {} }) === 'mathis.abc.item.2'
    && TK._test.ridOf({ id: 'abc' }, { seq: 1, request: { rid: 'mathis.abc.back.1' } }) === 'mathis.abc.back.1');
  const rec = await q(`SELECT record_id FROM record_tombstones WHERE company_code = $1 AND kind = 'list_req' AND record_id LIKE 'mathis.%'`, [CO]);
  ok('every Mathis receipt in this run names a card as 11.3 item 10 says', rec.length > 0 && rec.every(r => /^mathis\.[0-9a-f]{32}(\.[a-z]+\.\d+)?$/.test(r.record_id)), rec.slice(0, 3));
}

// ── T2: what each tier's card shows ─────────────────────────────────────────

const MONEY = /\$|36,000|9,000|31\.5|\b18\.00\b|1200|\b500\b/;
async function tiers() {
  section('T2: a card shows only its tier\'s fields; a tier refused gets no card and no figure anywhere');
  await seedAll();
  const TIER_OF = who => (who === 'plat.a' ? 'platform' : who.split('.')[1]);
  const sees = (K, card, who) => {
    const allow = rowKinds.spec(K).cardFields[TIER_OF(who)];
    return Boolean(allow) && rowKeys(card).length > 0 && rowKeys(card).every(k => allow.rows.includes(k)) && (card.sections || []).every(x => allow.sections.includes(x.key));
  };
  const cards = [];
  for (const [tool, ask] of Object.entries(ASKS)) {
    for (const d of ['turf', 'kiewit']) {
      const [input, message] = ask(d);
      for (const who of [`${d}.level2`, `${d}.level3`, `${d}.admin`, 'plat.a']) {
        if (!MAY[tool](d).includes(TIER_OF(who))) continue;
        const r = await propose(who, tool, input, { message });
        if (isCard(r)) cards.push([tool, who, r.card]);
        ok(`${tool} ${who}: a card, every row and section in its tier's allow-list`, isCard(r) && sees(G8_TOOLS[tool], r.card, who), r.error || (r.card && rowKeys(r.card)));
      }
      for (const who of [`${d}.sales`, `${d}.level1`, `${d}.level2`, `${d}.no_access`]) {
        if (MAY[tool](d).includes(TIER_OF(who))) continue;
        const r = await propose(who, tool, input, { message });
        ok(`${tool} ${who}: no card, and the refusal names no figure`, !isCard(r) && !MONEY.test(r.error || '') && !MONEY.test(flat(r.card || {})), r.error);
      }
      await fresh();
    }
  }
  ok('the template kinds: no card fields for sales, level 1 or none; the scale kinds: none for level 2 either', G8_KINDS.every(k => ['sales', 'level1', 'none']
    .concat(k.startsWith('soe') ? ['level2'] : []).every(t => {
      const a = rowKinds.spec(k).cardFields[t] || { rows: [], sections: [] };
      return !a.rows.length && !a.sections.length;
    })));
  ok('…a template card\'s fields name no money and no date', G8_KINDS.filter(k => k.startsWith('cs.')).every(k => ['level2', 'level3', 'admin', 'platform']
    .every(t => same(rowKinds.spec(k).cardFields[t].rows, ['template', 'tasks', 'from_job']))));
  const refusedLog = await q(`SELECT l.detail FROM mathis_action_log l WHERE l.company_code = $1 AND l.event = 'refused' AND l.username ~ '\\.(sales|level1|level2|no_access)$'`, [CO]);
  ok('the change log holds no figure of those refusals', refusedLog.length > 0 && refusedLog.every(r => !MONEY.test(flat(r.detail))), refusedLog.slice(0, 2));
  const tk = rowKinds.spec('cs.template.add');
  ok('a Turf level 2 reads nothing of a Turf template card (its card tier none); a Kiewit level 2 its own tier', tk && tk.cardTier(await authzOf('turf.level2'), 'turf') === 'none'
    && tk.cardTier(await authzOf('kiewit.level2'), 'kiewit') === 'level2' && tk.cardTier(await authzOf('mixed'), 'turf') === 'none');

  section('T2: a later reader at another tier');
  const [, , ref] = cards.find(([t, w]) => t === 'propose_schedule_template_delete' && w === 'kiewit.level2') || [];
  if (ref) await confirm('kiewit.level2', ref, { confirmText: 'Drainage First' });
  const log = await act('GET', '/api/ai/mathis-actions?log=division&division=kiewit', null, 'kiewit.admin');
  const mine = ref && ((log.body && log.body.actions) || []).find(x => x.id === ref.id);
  ok('the division admin reads the level 2\'s card in the change log, at their own tier', mine && blockRow(mine.card, 'template')
    && rowKeys(mine.card).every(k => rowKinds.spec('cs.template.delete').cardFields.admin.rows.includes(k)), mine ? rowKeys(mine.card) : log.body);
  if (ref) {
    await setRoles('kiewit.level2', { kiewit: 'level1' });
    let own;
    try { own = await act('GET', `/api/ai/mathis-actions?id=${ref.id}&thread=${ref.thread}`, null, 'kiewit.level2'); } finally { await setRoles('kiewit.level2', PEOPLE['kiewit.level2'].roles); }
    const oc = own.body && own.body.card;
    ok('its own maker, now level 1: sees nothing of the card (no rows)', oc && !rowsOf(oc).length, oc);
  }
  ok('readerSees: a Turf level 2 no, a Kiewit level 2 yes for templates; a level 2 no for scale entries', TK
    && !rowKinds.readerSees({ kind: 'cs.template.delete', division: 'turf' }, await authzOf('turf.level2'))
    && rowKinds.readerSees({ kind: 'cs.template.delete', division: 'kiewit' }, await authzOf('kiewit.level2'))
    && !rowKinds.readerSees({ kind: 'soe.manual.delete', division: 'mansio' }, await authzOf('mansio.level2'))
    && rowKinds.readerSees({ kind: 'soe.manual.delete', division: 'mansio' }, await authzOf('mansio.level3')));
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
const G8_TOOL = /^propose_(schedule_template|scale_entry)/;
async function chat() {
  section('T7: the chat turn offers these tools to their phrases, and stays shut on questions and the collisions');
  await seedAll();
  script = () => ({ text: 'Noted.', stop: 'end_turn' });
  const ADD = 'propose_schedule_template', TDEL = 'propose_schedule_template_delete', SDEL = 'propose_scale_entry_delete';
  const cases = [
    // [message, user, renders, wanted (all offered), unwanted (none may be); null: no G8 tool at all]
    ['save the Hillview Park schedule as a construction template named Spring Plan', 'turf.admin', CONSOLE, [ADD], [TDEL, SDEL]],
    ['save the Hillview Park schedule as a template', 'kiewit.level2', CONSOLE, [ADD], [TDEL]],
    ['make a template from the Hillview Park construction schedule', 'mansio.level3', CONSOLE, [ADD], [TDEL]],
    ['create a task list template from the HV-101 schedule', 'turf.level3', CONSOLE, [ADD], []],
    ['delete the Drainage First construction template', 'turf.admin', CONSOLE, [TDEL], [SDEL]],
    ['remove Drainage First from the construction templates', 'kiewit.admin', CONSOLE, [TDEL], []],
    ['delete the Drain tile entry from the Scale of Economy', 'turf.level3', CONSOLE, [SDEL], [TDEL, ADD]],
    ['remove Sod install from the SOE', 'paving.admin', CONSOLE, [SDEL], []],
    ['delete the 3300 / 10 SOE entry', 'mansio.admin', CONSOLE, [SDEL], []],
    // Below the tier: none of these tools.
    ['delete the Drainage First construction template', 'turf.level2', CONSOLE, [], null],
    ['save the Hillview Park schedule as a construction template', 'turf.sales', CONSOLE, [], null],
    ['delete the Drain tile entry from the Scale of Economy', 'kiewit.level2', CONSOLE, [], null],
    // Paving: no templates.
    ['save the Hillview Park schedule as a construction template', 'paving.admin', CONSOLE, [], null],
    // Questions: none of these tools.
    ['how do I save a schedule as a template?', 'turf.admin', CONSOLE, [], null],
    ['which construction templates do we have?', 'turf.admin', CONSOLE, [], null],
    ['what is on the Scale of Economy for 2100?', 'turf.admin', CONSOLE, [], null],
    // The collisions: none of these open a G8 family.
    ['delete the Weekly Owner report template', 'turf.admin', CONSOLE, [], null],
    ['apply the Base Sod Plan construction template to the Hillview Park schedule', 'turf.admin', CONSOLE, [], null],
    ['add the Base Sod Plan construction template to the Hillview Park job', 'turf.admin', CONSOLE, [], null],
    ['change the unit setting for 2100 / 05 on the Scale of Economy to SF', 'turf.admin', CONSOLE, [], null],
    ['delete the unit setting for 2100 on the SOE', 'turf.admin', CONSOLE, [], null],
    ['delete the template', 'turf.admin', CONSOLE, [], null],
    // A part of a template taken off, a template renamed, a delete asked not
    // to be done: no tool makes those, so none of these tools.
    ['remove the Trench task from the Drainage First construction template', 'turf.admin', CONSOLE, [], null],
    ['do not delete the Drainage First construction template', 'turf.admin', CONSOLE, [], null],
    ['rename the Drainage First construction template to Drain Plan', 'turf.admin', CONSOLE, [], null],
    ['remove the bid unit cost from the Sod install SOE entry', 'turf.admin', CONSOLE, [], [SDEL]],
    // A template taken off a job named by its name or number: that job's
    // schedule's change, never the template's delete (review V1).
    ['remove the Drainage First construction template from Hillview Park', 'turf.admin', CONSOLE, [], null],
    ['remove the Drainage First construction template from HV-101', 'turf.admin', CONSOLE, [], null],
    ['delete the Drainage First construction template on Hillview Park', 'turf.admin', CONSOLE, [], null],
    // …where the templates are kept: the delete.
    ['delete the Base Sod Plan template on the construction schedule', 'turf.admin', CONSOLE, [TDEL], [SDEL]],
    ['delete the Drainage First construction template in turf', 'turf.admin', CONSOLE, [TDEL], []],
    // The Scale of Economy named in full: its "of" is no preposition (review A2).
    ['delete the Scale of Economy entry for 2100', 'turf.level3', CONSOLE, [SDEL], [TDEL, ADD]],
    ['delete the Drain tile Scale of Economy entry', 'turf.admin', CONSOLE, [SDEL], [TDEL]],
    ['remove the Scale of Economy entry Sod install', 'paving.admin', CONSOLE, [SDEL], []],
    ['delete the economy of scale entry Drain tile', 'mansio.admin', CONSOLE, [SDEL], []],
    // An SOE entry by its cost code: the entry's delete, not Manage Lists' cost code's.
    ['delete the SOE entry for cost code 4400', 'turf.admin', CONSOLE, [SDEL], ['propose_list_entry_delete']],
    // The Scheduler's crew, trucking and email schedules (review A3).
    ['delete the Smith crew template from the schedule', 'turf.admin', CONSOLE, [], null],
    ['save the crew schedule as a template', 'turf.admin', CONSOLE, [], null],
    ['save the trucking schedule as a template', 'turf.admin', CONSOLE, [], null],
    ['save the email schedule of the Weekly report as a template', 'turf.admin', CONSOLE, [], null],
    // An older widget: none.
    ['delete the Drainage First construction template', 'turf.admin', OLD, [], null],
    ['delete the Drain tile entry from the Scale of Economy', 'turf.admin', OLD, [], null],
  ];
  for (const [message, user, renders, want, unwanted] of cases) {
    await ask(user, { message, renders, turnId: turnId() });
    const got = offered();
    const mine = got.filter(n => G8_TOOL.test(n));
    const label = `${user} "${message}"${renders === OLD ? ' (an older widget)' : ''}`;
    if (unwanted === null) ok(`${label}: none of these tools`, mine.length === 0, got);
    else ok(`${label}: ${want.length ? want.join(', ') : 'not ' + unwanted.join(', ')}`, want.every(n => got.includes(n)) && unwanted.every(n => !got.includes(n)), got);
  }
  // A panel that lists what its page reads again (G4: every job page reads cs-template and scale; Paving scale only).
  await ask('turf.admin', { message: 'delete the Drainage First construction template', renders: CONSOLE, listens: ['po', 'scale'], turnId: turnId() });
  ok('a panel whose page does not read the templates again (Paving\'s): no template tool', !offered().some(n => n.startsWith('propose_schedule_template')), offered());
  await ask('turf.admin', { message: 'delete the Drain tile entry from the Scale of Economy', renders: CONSOLE, listens: ['po', 'scale'], turnId: turnId() });
  ok('…its Scale of Economy delete: offered', offered().includes(SDEL), offered());
  await ask('turf.admin', { message: 'delete the Drainage First construction template', renders: CONSOLE, listens: ['po', 'cs-template', 'scale'], turnId: turnId() });
  ok('…a Turf page\'s panel: the template delete offered', offered().includes(TDEL), offered());

  section('T7: the intent reader on its own');
  const fams = t => { const r = intent.readIntent(t); return [r.families.filter(f => ['schedule-template', 'scale'].includes(f)), r.delFamilies.filter(f => ['schedule-template', 'scale'].includes(f))]; };
  const IR = [
    ['save the Hillview Park schedule as a construction template', ['schedule-template'], []],
    ['turn the Hillview Park schedule into a template', ['schedule-template'], []],
    ['delete the Base Sod Plan schedule template', ['schedule-template'], ['schedule-template']],
    ['delete Base Sod Plan from the construction schedule templates', ['schedule-template'], ['schedule-template']],
    ['delete the Base Sod Plan template from the Hillview Park schedule', [], []],
    // Review V1: a template taken off a job named by its name or number.
    ['remove the Drainage First construction template from Hillview Park', [], []],
    ['remove the Drainage First construction template from HV-101', [], []],
    ['delete the Drainage First construction template on Hillview Park', [], []],
    ['delete the Pads construction template on the Hillview Park construction schedule', [], []],
    ['delete the Drainage First construction template from the construction schedule', ['schedule-template'], ['schedule-template']],
    ['remove Drainage First from the list of construction templates', ['schedule-template'], ['schedule-template']],
    ['delete the Drainage First construction template in turf', ['schedule-template'], ['schedule-template']],
    ['delete the Drainage First construction template from Kiewit Pinetree', ['schedule-template'], ['schedule-template']],
    ['delete the Pads construction template from the list', ['schedule-template'], ['schedule-template']],
    // Review V4: no tool renames a template or takes a part off one.
    ['remove the Strip sod task from the Base Sod Plan construction template', [], []],
    ['rename the Drainage First construction template to Drain Plan', [], []],
    ['don\'t delete the Drainage First construction template', [], []],
    ['add a task to the Pads construction template', [], []],
    ['make a template from the Hillview Park construction schedule', ['schedule-template'], []],
    ['create a task list template from the HV-101 schedule', ['schedule-template'], []],
    ['make the Hillview Park schedule into a template', ['schedule-template'], []],
    // Review A7: each guard of a template's delete on its own.
    ['delete the construction schedule report template', [], []],
    ['delete the Drainage First construction template\'s last task', [], []],
    ['remove the template item Trench from the Drainage First construction template', [], []],
    ['delete Strip sod for the Drainage First construction template', [], []],
    ['remove the bid from the Sod install SOE entry', ['scale'], []],
    ['remove the hours from the Scale of Economy', ['scale'], []],
    ['remove the run total from the SOE', ['scale'], []],
    ['remove Trench from the Drainage First template in the construction templates', [], []],
    ['delete Strip sod at the Drainage First construction template', [], []],
    // …and a record deleted in its own list.
    ['remove Sod install in the SOE', ['scale'], ['scale']],
    ['delete Drainage First in the construction templates', ['schedule-template'], ['schedule-template']],
    // Review A3: the Scheduler's schedules and their templates.
    ['delete the Smith crew template from the schedule', [], []],
    ['save the crew schedule as a template', [], []],
    ['save the trucking schedule as a template', [], []],
    ['save the email schedule of the Weekly report as a template', [], []],
    // Review A4: where the templates are kept is no schedule a template is put on.
    ['delete the Base Sod Plan template on the construction schedule', ['schedule-template'], ['schedule-template']],
    // Review A2: the Scale of Economy named in full.
    ['delete the Scale of Economy entry for 2100', ['scale'], ['scale']],
    ['delete the Drain tile Scale of Economy entry', ['scale'], ['scale']],
    ['remove the Scale of Economy entry Sod install', ['scale'], ['scale']],
    ['delete the scale of economy entry 4400', ['scale'], ['scale']],
    ['delete the economy of scale entry Drain tile', ['scale'], ['scale']],
    ['delete the Weekly report template', [], []],
    ['apply the Base Sod Plan construction template', [], []],
    ['put the Base Sod Plan construction template on the Hillview Park schedule', [], []],
    ['delete the Sod install entry on the Scale of Economy', ['scale'], ['scale']],
    ['remove 2100 / 05 from the economy of scale tab', ['scale'], ['scale']],
    ['remove the unit setting from the Scale of Economy', [], []],
    ['change the units for 2100 on the SOE to SY', [], []],
    ['don\'t remove the Sod install SOE entry', ['scale'], []],
  ];
  for (const [t, f, d] of IR) {
    const [gf, gd] = fams(t);
    ok(`"${t}": families ${f.join(', ') || 'none'}, deletes ${d.join(', ') || 'none'}`, same(gf, f) && same(gd, d), [gf, gd]);
  }
  // Review A9: an SOE entry named by its cost code is the entry's delete; a
  // cost code taken off Manage Lists stays Manage Lists' delete.
  for (const [t, del] of [['delete the SOE entry for cost code 3300', ['scale']], ['delete the cost code 2100 from the scale of economy', ['scale']],
    ['delete cost code 4400 from Manage Lists', ['pick-list']]]) {
    const r = intent.readIntent(t);
    const got = r.delFamilies.filter(f => ['pick-list', 'scale'].includes(f));
    ok(`"${t}": deletes ${del.join(', ')} only`, same(got, del), r.delFamilies);
  }

  section('T7: a card through the model');
  script = (body, i) => i === 0 ? { tools: [{ name: SDEL, input: { entry: 'Drain tile' } }], stop: 'tool_use' } : { text: 'The card is ready.', stop: 'end_turn' };
  const before = flat(await scales('turf'));
  const r1 = await ask('turf.level3', { message: 'delete the Drain tile entry from the Scale of Economy', renders: CONSOLE, turnId: turnId(), today: TODAY });
  ok('the card comes back with the answer, nothing written', r1.statusCode === 200 && r1.body.proposals && r1.body.proposals[0] && r1.body.proposals[0].kind === 'soe.manual.delete'
    && r1.body.proposals[0].status === 'proposed' && flat(await scales('turf')) === before, r1.body);
  if (r1.body.proposals && r1.body.proposals[0]) await act('POST', '/api/ai/mathis-actions', { op: 'cancel', id: r1.body.proposals[0].id, thread: r1.body.threadId }, 'turf.level3');
  const para = (/\nCHANGES\n([^\n]+)/.exec(fs.readFileSync(path.join(ROOT, 'api/ai/mathis.js'), 'utf8')) || [])[1] || '';
  ok('the model\'s CHANGES paragraph names both, and says a Scale of Economy entry is only deleted', /construction schedule templates \(save a job's saved Construction Schedule as a new template, or delete one\)/.test(para)
    && /Scale of Economy entries \(delete one\)/.test(para));
  script = null;
}

// ── T8 (server half) and T9: the pages and the readers ─────────────────────

async function pages() {
  section('T8 (server half): a page\'s change and Mathis\'s both stand; a page\'s remove of what Mathis removed is already gone');
  await seedAll();
  const p = await propose('turf.admin', 'propose_schedule_template_delete', { template: 'Drainage First' }, { message: 'delete the Drainage First construction template' });
  const c = await confirm('turf.admin', p.card, { confirmText: 'Drainage First' });
  const pg = await pagePost('turf.level3', TKEY.turf, [{ op: 'add', list: '', entry: { id: 'rpage0003', name: 'Page Made', rows: [tTask('k1', 'Edge')] } }]);
  ok('Mathis\'s delete and the page\'s new template (saved from an older copy of the list): both stand', done(c) && R0(pg).status === 'ok'
    && same((await tpls('turf')).map(x => x.id), ['tA', 'tC', 'rpage0003']), await tpls('turf'));
  const late = await pagePost('turf.level3', TKEY.turf, [{ op: 'remove', list: '', match: 'tB' }]);
  ok('the page\'s own delete of the template Mathis removed: already gone, nothing else removed', ['alreadyGone', 'Deleted'].includes(R0(late).status)
    && (await tpls('turf')).length === 3, [late.statusCode, late.body]);
  await seedAll();
  const s = await propose('turf.admin', 'propose_scale_entry_delete', { entry: 'Drain tile' }, { message: 'delete the Drain tile entry from the Scale of Economy' });
  const sc0 = await confirm('turf.admin', s.card, { confirmText: 'Drain tile' });
  const sent1 = await pagePost('turf.level3', SKEY.turf, [{ op: 'add', list: '', entry: sc('s9', 'Edging', '5100', '02', 300, 4500) }]);
  ok('Mathis\'s delete and an entry the page sends from Cost Tracking: both stand', done(sc0) && R0(sent1).status === 'ok'
    && same((await scales('turf')).map(x => x.id), ['s1', 's3', 's4', 's9']), await scales('turf'));
}

async function readers() {
  section('T9: every reader of the templates and the Scale of Economy reads what Mathis wrote');
  await seedAll();
  const a = await propose('kiewit.level2', 'propose_schedule_template', { job: 'Hillview Park', name: 'Reader Plan' }, { message: 'save the Hillview Park schedule as a construction template named Reader Plan' });
  const ac = isCard(a) ? await confirm('kiewit.level2', a.card) : null;
  ok('(setup) a Kiewit Pinetree template saved', done(ac), a.error || statusOfC(ac));
  const g = await pageGet('kiewit.level2', TKEY.kiewit);
  const got = g.body && (Array.isArray(g.body) ? g.body : g.body.value);
  ok('the page\'s read of the templates (GET /api/data, a level 2 page): the new template with its rows', g.statusCode === 200 && Array.isArray(got)
    && got.some(t => t.name === 'Reader Plan' && Array.isArray(t.rows) && t.rows.length === 7), [g.statusCode, g.body && Object.keys(g.body)]);
  const s = await propose('mansio.admin', 'propose_scale_entry_delete', { entry: 'Sod install' }, { message: 'delete the Sod install entry from the Scale of Economy' });
  const scc = isCard(s) ? await confirm('mansio.admin', s.card, { confirmText: 'Sod install' }) : null;
  const sg = await pageGet('mansio.level3', SKEY.mansio);
  const sgot = sg.body && (Array.isArray(sg.body) ? sg.body : sg.body.value);
  ok('the Scale of Economy tab\'s read (a level 3 page): the entry gone, the rest as they were', done(scc) && sg.statusCode === 200 && Array.isArray(sgot)
    && same(sgot.map(x => x.id), ['s2', 's3', 's4']), [sg.statusCode, sgot]);
  const t = await propose('turf.admin', 'propose_scale_entry_delete', { entry: 'Sod install' }, { message: 'delete the Sod install entry from the Scale of Economy' });
  await confirm('turf.admin', t.card, { confirmText: 'Sod install' });
  const sm = await quiet(() => call(scaleH, 'GET', '/api/scale-manual', null, 'plat.a'));
  ok('Turf\'s mirror read (GET /api/scale-manual, a company admin): the entry gone', sm.statusCode === 200 && same((sm.body.scaleManualEntries || []).map(x => x.id).sort(), ['s2', 's3', 's4']),
    [sm.statusCode, sm.body]);
}

// ── The review of G8: put-backs, receipts, divisions typed, names, reads ────

/** The endpoint down before it writes (the request never reached it): run `fn` with that so. */
async function failBefore(fn) {
  const was = invokeM.HANDLERS['data/[key]'];
  let once = true;
  invokeM.HANDLERS['data/[key]'] = () => async (req, res) => {
    if (once && req.method === 'POST') { once = false; throw new Error('the endpoint could not be reached'); }
    return was()(req, res);
  };
  try { return await fn(); } finally { invokeM.HANDLERS['data/[key]'] = was; }
}
const isNewCard = (u, card) => Boolean(u && u.statusCode === 200 && u.body && u.body.card && u.body.card.id !== card.id);
const staleStage = async card => (card ? ((await logOf(card.id)).find(e => e.event === 'stale') || { detail: {} }).detail.stage : undefined);

async function review() {
  const TDEL = 'propose_schedule_template_delete', SDEL = 'propose_scale_entry_delete', ADD = 'propose_schedule_template';
  section('Review A1/F1: an Undo card puts back only the delete it was made for; a copy added and deleted since stays deleted');
  for (const which of ['template', 'scale']) {
    const T = which === 'template';
    const key = T ? TKEY.turf : SKEY.turf, id = T ? 'tB' : 's2', typed = T ? 'Drainage First' : 'Drain tile';
    const list = async () => (T ? tpls('turf') : scales('turf'));
    const mk = async () => {
      await seedAll();
      const p = await propose('turf.admin', T ? TDEL : SDEL, T ? { template: typed } : { entry: typed },
        { message: T ? 'delete the Drainage First construction template' : 'delete the Drain tile entry from the Scale of Economy' });
      const c = isCard(p) ? await confirm('turf.admin', p.card, { confirmText: typed }) : null;
      const u = done(c) ? await undo('turf.admin', p.card) : null;
      const uc = u && u.body && u.body.card;
      if (uc) uc.thread = p.card.thread;
      return { p, c, uc };
    };
    // A colleague adds the same id with other content on the page, then deletes it.
    const theirs = T ? { id: 'tB', name: 'Colleague Plan', rows: [tTask('w1', 'Colleague step'), tTask('w2', 'Second'), tTask('w3', 'Third')] }
      : sc('s2', 'Colleague tile', '3300', '10', 1, 99999);
    let { uc } = await mk();
    ok(`(setup ${which}) deleted through a card, its Undo a put-back card`, Boolean(uc && uc.status === 'proposed'), uc);
    if (uc) {
      const a1 = await pagePost('turf.level3', key, [{ op: 'add', list: '', entry: theirs }]);
      const d1 = await pagePost('turf.level3', key, [{ op: 'remove', list: '', match: id, expect: (await list()).find(x => x.id === id) }]);
      const tb = await tombOf(`${key}/`, id);
      ok(`(setup ${which}) a colleague's copy of the id added and deleted on the page`, R0(a1).status === 'ok' && R0(d1).status === 'ok' && tb.deleted_by === 'turf.level3', [R0(a1), R0(d1)]);
      const w0 = listWrites();
      const cu = await confirm('turf.admin', uc);
      const t2 = await tombOf(`${key}/`, id);
      ok(`${which}: the put-back card confirmed: stale, said why, nothing put back, the colleague's delete stands`, statusOfC(cu) === 'stale'
        && /added again and deleted since this card was made, so it is not put back\. Nothing was changed\./.test(flat(cu.body.card.result))
        && !(await list()).some(x => x.id === id) && listWrites() === w0 && t2 && t2.deleted_by === 'turf.level3' && t2.reason === 'deleted', [statusOfC(cu), cu.body.card && cu.body.card.result, await list()]);
      ok(`  …stale at the card's own check (preflight), not at the endpoint`, (await staleStage(uc)) === 'preflight', await logOf(uc.id));
    }
    ({ uc } = await mk());
    if (uc) {
      const back = (T ? TPLS()[1] : SCALES()[1]);
      const a2 = await pagePost('turf.level3', key, [{ op: 'add', list: '', entry: back }]);
      const cu = await confirm('turf.admin', uc);
      ok(`${which}: put back on the page before the card's confirm: stale ("is back"), one of it`, R0(a2).status === 'ok' && statusOfC(cu) === 'stale'
        && /is back in/.test(flat(cu.body.card.result)) && (await list()).filter(x => x.id === id).length === 1, [statusOfC(cu), cu.body.card && cu.body.card.result]);
    }
    ({ uc } = await mk());
    if (uc) {
      await q(`DELETE FROM record_tombstones WHERE company_code = $1 AND kind = 'list_entry' AND scope = $2 AND record_id = $3`, [CO, `${key}/`, id]);
      const cu = await confirm('turf.admin', uc);
      ok(`${which}: its tombstone gone (swept) before the confirm: stale ("no longer kept"), nothing put back`, statusOfC(cu) === 'stale'
        && /no longer kept to be put back/.test(flat(cu.body.card.result)) && !(await list()).some(x => x.id === id), [statusOfC(cu), cu.body.card && cu.body.card.result]);
    }
    ({ uc } = await mk());
    if (uc) {
      const cu = await confirm('turf.admin', uc);
      ok(`${which}: untouched, the put-back card lands as before`, done(cu) && (await list()).some(x => x.id === id), statusOfC(cu));
    }
  }

  section('Review G6-F2: the same for a Manage Lists put-back (an employee: pay rates the card never showed)');
  const LKEY = 'fct_lists';
  const EMP = (rate, other) => ({ name: 'Ava Lund', job_class: 'Laborer', prevailing_rate: rate, non_prevailing_rate: other });
  const mkL = async () => {
    await seedAll();
    await seedKey(LKEY, { employees: [{ name: 'Sam Reed', job_class: 'Laborer', prevailing_rate: 48, non_prevailing_rate: 30 }, EMP(48, 30)],
      job_classes: ['Laborer'], field_types: [], infill_types: [], cost_codes: [], equipment: [], suppliers: [] });
    const p = await propose('turf.admin', 'propose_list_entry_delete', { list: 'employees', entry: 'Ava Lund' }, { message: 'delete Ava Lund from the employees list' });
    const c = isCard(p) ? await confirm('turf.admin', p.card, { confirmText: 'Ava Lund' }) : null;
    const u = done(c) ? await undo('turf.admin', p.card) : null;
    const uc = u && u.body && u.body.card;
    if (uc) uc.thread = p.card.thread;
    return uc;
  };
  const ava = async () => (((await blob(LKEY)) || {}).employees || []).find(e => e.name === 'Ava Lund');
  const colleague = async () => {
    const a1 = await pagePost('turf.level3', LKEY, [{ op: 'add', list: 'employees', entry: EMP(99, 77) }]);
    const d1 = await pagePost('turf.level3', LKEY, [{ op: 'remove', list: 'employees', match: 'ava lund', expect: await ava() }]);
    return R0(a1).status === 'ok' && R0(d1).status === 'ok';
  };
  let lc = await mkL();
  ok('(setup) Ava Lund deleted through a card, its Undo a put-back card', Boolean(lc && lc.kind === 'list.entry.restore'), lc);
  if (lc) {
    ok('(setup) a colleague adds Ava Lund again at other rates on Manage Lists, then deletes her', await colleague());
    const cu = await confirm('turf.admin', lc);
    ok('the put-back card confirmed: stale, the colleague\'s copy (and its rates) not put back', statusOfC(cu) === 'stale' && !(await ava())
      && /added again and deleted since/.test(flat(cu.body.card.result)), [statusOfC(cu), await ava()]);
  }
  // A put-back card made before this change (no tombstone print on it): only the login's own Mathis delete of the entry it shows.
  const legacy = async card => q(`UPDATE mathis_action_items SET request = request - 'tombPrint' WHERE action_id = $1`, [card.id]);
  lc = await mkL();
  if (lc) {
    await legacy(lc);
    await colleague();
    const cu = await confirm('turf.admin', lc);
    ok('…a card made before this change, the same: stale, nothing put back', statusOfC(cu) === 'stale' && !(await ava()), [statusOfC(cu), await ava()]);
  }
  lc = await mkL();
  if (lc) {
    await legacy(lc);
    const cu = await confirm('turf.admin', lc);
    const a = await ava();
    ok('…a card made before this change, untouched: put back as it was', done(cu) && a && a.prevailing_rate === 48, [statusOfC(cu), a]);
  }

  section('Review A6: a delete stale at the card\'s own check (preflight), told apart from the endpoint\'s Conflict');
  await seedAll();
  let p = await propose('turf.admin', TDEL, { template: 'Drainage First' }, { message: 'delete the Drainage First construction template' });
  await pagePost('turf.admin', TKEY.turf, [{ op: 'set', list: '', match: 'tB', fields: { rows: TPLS()[1].rows.concat([tTask('y3', 'Backfill')]) }, expect: { rows: TPLS()[1].rows } }]);
  let c = isCard(p) ? await confirm('turf.admin', p.card, { confirmText: 'Drainage First' }) : null;
  ok('its rows changed on the page since: stale at the preflight', statusOfC(c) === 'stale' && (await staleStage(p.card)) === 'preflight' && (await tpls('turf'))[1].rows.length === 3,
    [p.error, statusOfC(c)]);
  await seedAll();
  await seedKey(TKEY.mansio, TPLS().concat([{ id: 'tD', name: 'Twin North', rows: [tTask('q1', 'North')] }]));
  p = await propose('mansio.level2', TDEL, { template: 'Twin North' }, { message: 'delete the Twin North construction template' });
  await seedKey(TKEY.mansio, TPLS().concat([{ id: 'tD', name: 'Twin North', rows: [tTask('q1', 'North')] }, { id: 'tD', name: 'Twin South', rows: [tTask('q2', 'South')] }]), '0 seconds');
  c = isCard(p) ? await confirm('mansio.level2', p.card, { confirmText: 'Twin North' }) : null;
  ok('a second template saved under its id since (a duplicate): stale at the preflight, both kept', statusOfC(c) === 'stale' && (await staleStage(p.card)) === 'preflight'
    && (await tpls('mansio')).filter(x => x.id === 'tD').length === 2, [p.error, statusOfC(c)]);

  section('Review A6: Undo is offered only for the card\'s own delete (each part of that alone)');
  await seedAll();
  p = await propose('turf.level3', SDEL, { entry: 'Drain tile' }, { message: 'delete the Drain tile entry from the Scale of Economy' });
  c = isCard(p) ? await confirm('turf.level3', p.card, { confirmText: 'Drain tile' }) : null;
  const scope = `${SKEY.turf}/`;
  const t0 = await tombOf(scope, 's2');
  ok('(setup) deleted through a card', done(c) && t0 && t0.via === 'mathis', p.error || statusOfC(c));
  for (const [label, set] of !done(c) ? [] : [
    ['deleted by another login', `deleted_by = 'turf.admin'`],
    ['deleted on a page (not by a card)', `via = 'page'`],
    ['holding another entry', `snapshot = jsonb_set(snapshot, '{label}', '"Other tile"')`],
    ['deleted after the card finished', `deleted_at = (SELECT finished_at FROM mathis_actions WHERE id = $4) + INTERVAL '1 hour'`],
  ]) {
    await q(`UPDATE record_tombstones SET ${set} WHERE company_code = $1 AND kind = 'list_entry' AND scope = $2 AND record_id = $3${set.includes('$4') ? '' : ' AND $4::text IS NOT NULL'}`,
      [CO, scope, 's2', p.card.id]);
    const u = await undo('turf.level3', p.card);
    ok(`its tombstone ${label}: no Undo`, !isNewCard(u, p.card), [u.statusCode, u.body && (u.body.error || (u.body.card && u.body.card.kind))]);
    if (isNewCard(u, p.card)) await cancel('turf.level3', Object.assign(u.body.card, { thread: p.card.thread }));
    await q(`UPDATE record_tombstones SET deleted_by = $4, via = $5, snapshot = $6::jsonb, deleted_at = $7 WHERE company_code = $1 AND kind = 'list_entry' AND scope = $2 AND record_id = $3`,
      [CO, scope, 's2', t0.deleted_by, t0.via, JSON.stringify(t0.snapshot), t0.deleted_at]);
  }
  const u0 = done(c) ? await undo('turf.level3', p.card) : null;
  ok('…the tombstone as the card left it: Undo offered', isNewCard(u0, p.card), u0 && [u0.statusCode, u0.body && u0.body.error]);
  if (isNewCard(u0, p.card)) await cancel('turf.level3', Object.assign(u0.body.card, { thread: p.card.thread }));

  section('Review A6: a template\'s name sent with spaces around it is stored trimmed');
  await seedAll();
  p = await propose('turf.admin', ADD, { job: 'Hillview Park', name: '  Trim Plan  ' }, { message: 'save the Hillview Park schedule as a construction template named Trim Plan' });
  c = isCard(p) ? await confirm('turf.admin', p.card) : null;
  ok('the card and the stored template read "Trim Plan"', done(c) && blockRow(p.card, 'template').after === 'Trim Plan' && (await tpls('turf')).some(t => t.name === 'Trim Plan'),
    [p.error, statusOfC(c), (await tpls('turf')).map(t => JSON.stringify(t.name))]);

  section('Review A6: a job still on a job list read earlier, archived since: refused by its record');
  await seedAll();
  const Rz = require(path.join(ROOT, 'api/lib/mathis-actions/resolve.js'));
  const loadWas = Rz.loadCatalog;
  Rz.loadCatalog = async auth0 => {
    const cat = await loadWas(auth0);
    if (cat && cat.divisions && cat.divisions.turf) cat.divisions.turf.projects = cat.divisions.turf.projects.concat([Object.assign({}, cat.divisions.turf.projects[0], { id: 'g8j2', name: 'Oak Bend Fields', jobNumber: 'OB-202' })]);
    return cat;
  };
  try {
    p = await propose('turf.admin', ADD, { job: 'Oak Bend Fields', name: 'Oak Plan' }, { message: 'save the Oak Bend Fields schedule as a construction template named Oak Plan' });
  } finally { Rz.loadCatalog = loadWas; }
  ok('no card: Oak Bend Fields is archived', !isCard(p) && /Oak Bend Fields.*is archived/.test(p.error || ''), p.error || (p.card && p.card.status));

  section('Review A5: an interrupted attempt and its receipt');
  await seedAll();
  p = await propose('kiewit.level2', ADD, { job: 'Hillview Park', name: 'Lost Plan' }, { message: 'save the Hillview Park schedule as a construction template named Lost Plan' });
  let w0 = listWrites();
  let c1 = isCard(p) ? await answerLost(() => confirm('kiewit.level2', p.card)) : null;
  ok('(setup) a template\'s add landed, its answer lost: interrupted', statusOfC(c1) === 'interrupted' && (await tpls('kiewit')).some(x => x.name === 'Lost Plan'), [p.error, statusOfC(c1)]);
  // The landing check cannot read the receipt this time: the card's own read before the write finds it.
  failOnce = /SELECT snapshot, deleted_by FROM record_tombstones/;
  let c2;
  try { c2 = isCard(p) ? await confirm('kiewit.level2', p.card) : null; } finally { failOnce = null; }
  ok('Confirm again, the landing check failing: the receipt found before the write, done, one template, written once', done(c2)
    && (await tpls('kiewit')).filter(x => x.name === 'Lost Plan').length === 1 && listWrites() - w0 === 1, [statusOfC(c2), listWrites() - w0]);

  await seedAll();
  p = await propose('kiewit.level2', ADD, { job: 'Hillview Park', name: 'Kept Plan' }, { message: 'save the Hillview Park schedule as a construction template named Kept Plan' });
  c1 = isCard(p) ? await answerLost(() => confirm('kiewit.level2', p.card)) : null;
  const kept = (await tpls('kiewit')).find(x => x.name === 'Kept Plan');
  const ren = kept ? await pagePost('kiewit.admin', TKEY.kiewit, [{ op: 'set', list: '', match: kept.id, fields: { name: 'Renamed Plan' }, expect: { name: 'Kept Plan' } }]) : null;
  ok('(setup) interrupted after it landed, then renamed on the page', statusOfC(c1) === 'interrupted' && ren && R0(ren).status === 'ok', [statusOfC(c1), ren && R0(ren)]);
  w0 = listWrites();
  await setRoles('kiewit.level2', { kiewit: 'level1' });
  try { c2 = isCard(p) ? await confirm('kiewit.level2', p.card) : null; } finally { await setRoles('kiewit.level2', PEOPLE['kiewit.level2'].roles); }
  ok('…its maker lowered to level 1, Confirm again: settled done by its receipt (it landed), nothing written, no Undo below the tier', done(c2) && listWrites() === w0
    && !undoOffered(c2) && (await tpls('kiewit')).some(x => x.name === 'Renamed Plan'), [c2 && c2.statusCode, statusOfC(c2)]);

  await seedAll();
  p = await propose('mansio.level3', SDEL, { entry: 'Drain tile' }, { message: 'delete the Drain tile entry from the Scale of Economy' });
  c1 = isCard(p) ? await failBefore(() => confirm('mansio.level3', p.card, { confirmText: 'Drain tile' })) : null;
  ok('(setup) a delete whose request never reached the endpoint: interrupted, kept', statusOfC(c1) === 'interrupted' && (await scales('mansio')).some(x => x.id === 's2'), statusOfC(c1));
  const pi = isCard(p) ? await cardItem(p.card) : null;
  if (pi) {
    // Another login's receipt under the card's rid, for the same operations.
    await q(`INSERT INTO record_tombstones (company_code, kind, scope, record_id, deleted_by, snapshot, division, via)
             VALUES ($1, 'list_req', $2, $3, 'mansio.admin', $4::jsonb, 'mansio', 'page')`,
    [CO, SKEY.mansio, `mathis.${p.card.id}`, JSON.stringify({ results: [{ status: 'ok' }], ops: LE.opsPrint(pi.request.call.body.ops) })]);
    c2 = await confirm('mansio.level3', p.card, { confirmText: 'Drain tile' });
    ok('…another login\'s receipt under its rid: never read as the card\'s; refused, the entry kept', !done(c2) && statusOfC(c2) === 'refused'
      && (await scales('mansio')).some(x => x.id === 's2'), [c2.statusCode, statusOfC(c2)]);
  }

  await seedAll();
  // A tombstone of an earlier delete of s2, the entry added back since.
  await q(`INSERT INTO record_tombstones (company_code, kind, scope, record_id, deleted_by, snapshot, division, via, reason)
           VALUES ($1, 'list_entry', $2, 's2', 'mansio.admin', $3::jsonb, 'mansio', 'page', 'deleted')`, [CO, `${SKEY.mansio}/`, JSON.stringify(SCALES()[1])]);
  p = await propose('mansio.level3', SDEL, { entry: 'Drain tile' }, { message: 'delete the Drain tile entry from the Scale of Economy' });
  c1 = isCard(p) ? await failBefore(() => confirm('mansio.level3', p.card, { confirmText: 'Drain tile' })) : null;
  w0 = listWrites();
  await setRoles('mansio.level3', { mansio: 'level1' });
  try { c2 = isCard(p) ? await confirm('mansio.level3', p.card) : null; } finally { await setRoles('mansio.level3', PEOPLE['mansio.level3'].roles); }
  ok('a delete that never landed, an older tombstone of the id, its maker lowered: refused, the entry kept (the tombstone alone is no landing)',
    statusOfC(c1) === 'interrupted' && c2 && c2.statusCode === 403 && (await scales('mansio')).some(x => x.id === 's2') && listWrites() === w0, [statusOfC(c1), c2 && c2.statusCode, statusOfC(c2)]);

  section('Review V2: a division the user typed is never swapped for another the login may change');
  await seedAll();
  let r = await propose('mixed', TDEL, { template: 'Drainage First' }, { message: 'delete the Drainage First construction template in turf' });
  ok('level 2 in Turf and Kiewit Pinetree, "…in turf", the model leaving the division out: refused Turf\'s, no Kiewit Pinetree card', !isCard(r) && !r.card
    && /level 3 and admin only/.test(r.error || ''), r.error || (r.card && r.card.division));
  r = await propose('mixed', ADD, { job: 'Hillview Park', name: 'Edge Plan' }, { message: 'save the Hillview Park schedule in turf as a construction template named Edge Plan' });
  ok('…the same for a template\'s add', !isCard(r) && !r.card && /level 3 and admin only/.test(r.error || ''), r.error || (r.card && r.card.division));
  await setRoles('mixed', { turf: 'level2', paving: 'level3' });
  try {
    r = await propose('mixed', SDEL, { entry: 'Drain tile' }, { message: 'delete the Drain tile entry from the Scale of Economy in turf' });
  } finally { await setRoles('mixed', PEOPLE.mixed.roles); }
  ok('…and a Scale of Economy entry (level 2 in Turf, level 3 in Paving): refused Turf\'s, no Paving card', !isCard(r) && !r.card && /level 3 and admin only/.test(r.error || ''),
    r.error || (r.card && r.card.division));
  await setRoles('mixed', { turf: 'level3', kiewit: 'level2', mansio: 'level1' });
  try {
    r = await propose('mixed', TDEL, { template: 'Drainage First' }, { message: 'delete the Drainage First construction template in Kiewit Mansio' });
  } finally { await setRoles('mixed', PEOPLE.mixed.roles); }
  ok('…level 1 in the division typed, level 3 in Turf: refused in Kiewit Mansio\'s own words, no Turf card', !isCard(r) && !r.card
    && /Kiewit Mansio/.test(r.error || '') && /level 2, level 3 and admin only/.test(r.error || ''), r.error || (r.card && r.card.division));
  await setRoles('mixed', { turf: 'level3', kiewit: 'level2', mansio: 'level2' });
  try {
    r = await propose('mixed', TDEL, { template: 'Drainage First' }, { message: 'delete the Drainage First construction template in Turf or Mansio' });
  } finally { await setRoles('mixed', PEOPLE.mixed.roles); }
  const ch = r.card && r.card.needs ? r.card.needs.choices.map(x => x.label) : [];
  ok('two divisions typed: asked between those two only', r.card && r.card.status === 'needs' && same(ch.slice().sort(), ['Kiewit Mansio', 'Turf Management']), r.error || ch);
  if (r.card) await cancel('mixed', r.card);
  await seedKey(TKEY.kiewit, TPLS().concat([{ id: 'tE', name: 'Turf Edge', rows: [tTask('e1', 'Edge')] }]));
  r = await propose('mixed', TDEL, { template: 'Turf Edge' }, { message: 'delete the Turf Edge construction template' });
  ok('a division\'s word inside the template\'s own name names no division: Kiewit Pinetree\'s card', isCard(r) && r.card.division === 'kiewit', r.error || (r.card && r.card.division));
  if (r.card) await cancel('mixed', r.card);

  section('Review V3: a name holding an invisible character is typed as it shows');
  await seedAll();
  await seedKey(TKEY.turf, TPLS().concat([{ id: 'tZ', name: 'Pads Plan\u200b', rows: [tTask('p1', 'Pad')] }, { id: 'tY', name: '\u200b\u200d', rows: [tTask('p2', 'Blank')] }]));
  p = await propose('turf.admin', TDEL, { template: 'Pads Plan' }, { message: 'delete the Pads Plan construction template' });
  ok('a zero-width space at its end: the card asks for "Pads Plan"', isCard(p) && p.card.confirm.typed === 'Pads Plan', p.error || (p.card && p.card.confirm));
  if (isCard(p)) {
    c = await confirm('turf.admin', p.card, { confirmText: 'Pads Plan' });
    ok('  "Pads Plan" typed: deleted', done(c) && !(await tpls('turf')).some(x => x.id === 'tZ'), [c.statusCode, statusOfC(c)]);
  }
  ok('a name of invisible characters only is no name: TEMPLATE <position>', TK && TK._test.tplTyped({ norm: { name: '\u200b\u200d' }, pos: 5 }) === 'TEMPLATE 5'
    && TK._test.scaleTyped({ norm: { label: '\u200b', cost_code: '', sub_code: '' }, pos: 2 }) === 'ENTRY 2'
    && TK._test.scaleTyped({ norm: { label: 'Edge\u200b', cost_code: '5100', sub_code: '' }, pos: 1 }) === 'Edge');

  section('Review A8: a job name matching no job reads no listed job\'s record again');
  await seedAll();
  const s0 = statements.length;
  r = await propose('turf.admin', ADD, { job: 'Hilview Prak', name: 'Typo Plan' }, { message: 'save the Hilview Prak schedule as a construction template named Typo Plan' });
  const reads = statements.slice(s0).filter(s => s.values.some(v => Array.isArray(v) && v.includes(S(`${PFX.turf}project_g8j1`))));
  ok('no card; the listed jobs\' records read once (the job list\'s own read)', !isCard(r) && reads.length === 1, [r.error || (r.card && r.card.status), reads.length]);

  section('Review N1: a division\'s change log keeps the events of a card older than the 200 listed');
  await seedAll();
  p = await propose('kiewit.level2', TDEL, { template: 'Drainage First' }, { message: 'delete the Drainage First construction template' });
  c = isCard(p) ? await confirm('kiewit.level2', p.card, { confirmText: 'Drainage First' }) : null;
  if (done(c)) {
    await q(`UPDATE mathis_actions SET created_at = NOW() - INTERVAL '2 days' WHERE id = $1`, [p.card.id]);
    for (let i = 0; i < 200; i++) {
      await q(`INSERT INTO mathis_actions (id, company_code, user_id, username, thread_id, source_text, kind, verb, division, status, card, expires_at)
               SELECT $1, company_code, user_id, username, thread_id, 'g8 filler', 'po.create', 'create', 'kiewit', 'cancelled', '{}'::jsonb, NOW() FROM mathis_actions WHERE id = $2`,
      [actions.store.newActionId(), p.card.id]);
    }
    const l = await quiet(() => act('GET', '/api/ai/mathis-actions?log=division&division=kiewit', null, 'kiewit.admin'));
    const ev = ((l.body && l.body.events) || []).filter(e => e.actionId === p.card.id);
    const evDb = (await logOf(p.card.id)).length;
    ok(`the Kiewit Pinetree admin reads all ${evDb} of its events`, l.statusCode === 200 && evDb > 0 && ev.length === evDb, [l.statusCode, ev.length, evDb]);
    await q(`DELETE FROM mathis_actions WHERE company_code = $1 AND source_text = 'g8 filler'`, [CO]);
  } else ok('(setup) a Kiewit Pinetree template deleted', false, p.error || statusOfC(c));
}

// ── Guard: the kinds, tools, families and intent readings before G8 ─────────

/**
 * The code before G8: the parent of the commit that added kinds/templates.js
 * (HEAD while G8 is not yet committed), found from the history, so the guard
 * holds wherever G8 lands. Null, with why, where it cannot be read: the guard
 * then says so and is skipped rather than failed.
 */
function baseRev() {
  const git = args => execFileSync('git', ['-C', ROOT].concat(args), { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  let rev;
  try {
    const added = git(['log', '--diff-filter=A', '--format=%H', '--', 'api/lib/mathis-actions/kinds/templates.js']).split('\n').filter(Boolean).pop();
    rev = added ? `${added}^` : 'HEAD';
  } catch (err) { return { rev: null, why: 'git could not be run here' }; }
  try { git(['cat-file', '-e', `${rev}:api/lib/mathis-actions/registry.js`]); } catch (err) {
    return { rev: null, why: `the commit before G8 (${rev}) is not in this clone (a shallow clone?)` };
  }
  return { rev, why: '' };
}
function baseTree(rev) {
  const dir = fs.mkdtempSync(path.join(ROOT, '.g8-base-'));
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
async function guard() {
  const { rev, why } = baseRev();
  section(`Guard: every kind, tool, family and intent reading before G8 is as it was (${rev || 'not readable'})`);
  if (!rev) { console.log(`  - skipped: ${why}; nothing to compare`); return; }
  let dir = null;
  try {
    dir = baseTree(rev);
    const reqBase = p => require(path.join(dir, p));
    const base = summaryOf(reqBase('api/lib/mathis-actions/registry.js'), reqBase('api/lib/mathis-actions/kinds'));
    const now = summaryOf(registry, rowKinds);
    // F0 gave the three Manage Lists tools Manage Lists' Scope of Work (their
    // list's enum entry, and its words after the list's own sentence): as
    // before G8 aside from exactly those.
    const F0 = require(path.join(ROOT, 'api/lib/mathis-actions/kinds/lists.js'));
    for (const n of ['propose_list_entry', 'propose_list_entry_change', 'propose_list_entry_delete']) {
      if (F0.SOW_WORDS && now.tools[n]) now.tools[n] = now.tools[n].split(JSON.stringify(' ' + F0.SOW_WORDS).slice(1, -1)).join('').split(',"scope_of_work"').join('');
    }
    const changedK = Object.keys(base.kinds).filter(k => base.kinds[k] !== now.kinds[k]);
    const addedK = Object.keys(now.kinds).filter(k => !(k in base.kinds));
    ok('every kind before G8 unchanged (family, records, verb, red, tool, multi, card fields)', !changedK.length, changedK);
    ok('…and G8\'s kinds are added (none of them there before)', G8_KINDS.every(k => addedK.includes(k)), addedK);
    const changedT = Object.keys(base.tools).filter(t => base.tools[t] !== now.tools[t]);
    const addedT = Object.keys(now.tools).filter(t => !(t in base.tools));
    ok('every row tool before G8 unchanged (kind, family, homes, description, schema)', !changedT.length, changedT);
    ok('…and G8\'s tools are added', Object.keys(G8_TOOLS).every(t => addedT.includes(t)), addedT);
    ok('the families: those before, in their order, then schedule-template and scale', same(now.families.slice(0, base.families.length), base.families)
      && now.families.includes('schedule-template') && now.families.includes('scale') && !base.families.includes('scale'), now.families);
    ok('the records kinds: those before, then cs-template and scale', base.records && same(now.records.slice(0, base.records.length), base.records)
      && ['cs-template', 'scale'].every(k => now.records.includes(k) && !base.records.includes(k)), now.records);
    ok('the purchase-order tools unchanged', same(now.poTools, base.poTools));
    const baseTools = reqBase('api/lib/mathis-tools.js');
    ok('the panel\'s words for every records kind before G8 unchanged', Object.keys(baseTools.LISTEN_LABEL).every(k => baseTools.LISTEN_LABEL[k] === mtools.LISTEN_LABEL[k]));

    // The intent reader: every phrase the Mathis suites type reads as before,
    // the families G8 adds aside.
    const baseIntent = reqBase('api/lib/mathis-actions/intent.js');
    const corpus = new Set();
    for (const f of fs.readdirSync(path.join(ROOT, 'scripts')).filter(f => /^test-mathis/.test(f) && f.endsWith('.js') && f !== path.basename(__filename))) {
      const t = fs.readFileSync(path.join(ROOT, 'scripts', f), 'utf8');
      if (/^test-mathis-card-lists-/.test(f)) continue;   // F0's: they type its phrases on purpose (its own guard holds them)
      if (/^test-mathis-jobs-kinds-/.test(f)) continue;   // G2's: they type F0's and the CRM's phrases on purpose (G2's guard holds them)
      const re = /'((?:[^'\\\n]|\\.){6,200})'|"((?:[^"\\\n]|\\.){6,200})"|`((?:[^`\\$]|\\.){6,200})`/g;
      let x;
      while ((x = re.exec(t))) { const str = (x[1] || x[2] || x[3] || ''); if (/\s/.test(str) && /[a-z]/i.test(str)) corpus.add(str.replace(/\\'/g, '\'').replace(/\\"/g, '"')); }
    }
    const OLDF = new Set(base.families.concat(Object.keys(baseIntent.FAMILY_NOUNS || {})));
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
    ok('…and the delete kinds before G8 are all still there, G8\'s two added', baseIntent.DELETE_KINDS.every(k => intent.DELETE_KINDS.includes(k))
      && ['cs.template.delete', 'soe.manual.delete'].every(k => !baseIntent.DELETE_KINDS.includes(k) && intent.DELETE_KINDS.includes(k)));
  } catch (err) {
    ok('the code before G8 could be read for the guard', false, err.message);
  } finally {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
}

const STEPS = [wiring, whoMay, templateAdd, parity, templateDelete, scaleDelete, stale, idempotent, pages, tiers, chat, readers, review, guard];
(async () => {
  try {
    await setUp();
    await seedAll();
    // Each step on its own: one that throws is counted and the next still runs.
    for (const f of (process.env.G8T_ONLY ? process.env.G8T_ONLY.split(',') : STEPS.map(s => s.name))) {
      try { await STEPS.find(s => s.name === f)(); }
      catch (err) { ok(`${f} ran to the end`, false, (err && err.stack || String(err)).split('\n').slice(0, 4).join(' | ')); }
      LE.hooks._beforeWrite = null; failOnce = null; script = null;
    }
    if (process.env.G8T_TIERS) fs.writeFileSync(process.env.G8T_TIERS, JSON.stringify(TIER_SEEN, null, 1));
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
