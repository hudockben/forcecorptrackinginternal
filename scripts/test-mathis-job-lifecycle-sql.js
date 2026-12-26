#!/usr/bin/env node
'use strict';
/**
 * A new job, a Turf job archived or brought back, and a division's bonus
 * figures from a Mathis card (PR 4 G5: api/lib/mathis-actions/kinds/jobs.js
 * job.create, job.archive and job.restore; kinds/fin-settings.js fin.bonus),
 * against a real Postgres:
 *
 *   - the data handler's create knob (api/lib/mathis-knobs.js createJob): a
 *     new job's record made and listed in its division's index in one
 *     statement (api/lib/job-index.js createJobListed), only on a Mathis call
 *     that passed it, only at level 3 and admin; a second create of the same
 *     id answered Exists; two at once both listed;
 *   - the marked whole save of a job record (wholeSaveRefusal): Turf only, at
 *     level 3 and admin, on a version read, changing only the archive fields
 *     (both sides renamed for machines renamed since); the index refiled;
 *   - the cards: who may (create level 3 and admin in all four divisions;
 *     archive and restore Turf level 3 and admin; the bonus figures level 3
 *     and admin), the record made as "+ Add Project" makes one (the four
 *     pages' addProject), what each reader sees, no Undo for a new job (its
 *     note says how it is taken off), Undo of an archive by its restore and
 *     back, the bonus figures set back, stale cards and refusals;
 *   - a tab still open on the job after the archive (409 Archived, nothing
 *     written), and its daily entries still saved (never a 409);
 *   - which turns are offered these tools.
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-mathis-job-lifecycle-sql.js
 *      (schema applied: auth-schema.sql then neon-schema.sql)
 *
 * Driven through the real handlers, in-process, with a stand-in model that
 * never reaches the network. Company MATHJLTEST; invented names and round
 * figures; every row it stores is deleted at the end.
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

process.env.JWT_SECRET = 'mathis-job-lifecycle-secret';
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
// The module G5 adds: missing on the code before it, so each check that
// needs it fails there rather than the whole run.
const opt = p => { try { return require(path.join(ROOT, p)); } catch (err) { if (err.code === 'MODULE_NOT_FOUND') return null; throw err; } };
const actions  = require(path.join(ROOT, 'api/lib/mathis-actions'));
const registry = require(path.join(ROOT, 'api/lib/mathis-actions/registry.js'));
const rowKinds = require(path.join(ROOT, 'api/lib/mathis-actions/kinds'));
const intent   = require(path.join(ROOT, 'api/lib/mathis-actions/intent.js'));
const invokeM  = require(path.join(ROOT, 'api/lib/mathis-actions/invoke.js'));
const preview  = require(path.join(ROOT, 'api/lib/mathis-actions/preview.js'));
const FIN      = opt('api/lib/mathis-actions/kinds/fin-settings.js');
const JOBS     = require(path.join(ROOT, 'api/lib/mathis-actions/kinds/jobs.js'));
const MK       = require(path.join(ROOT, 'api/lib/mathis-knobs.js'));
const mtools   = require(path.join(ROOT, 'api/lib/mathis-tools.js'));
const dataH    = require(path.join(ROOT, 'api/data/[key].js'));
const dailyH   = require(path.join(ROOT, 'api/daily-rows.js'));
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

const CO = 'MATHJLTEST';
const S = key => `${CO}:${key}`;
const TOKENS = {};
const IDS = {};
const DIVS = ['turf', 'paving', 'kiewit', 'mansio'];
const HOMES = ['turf', 'kiewit', 'mansio'];
const PFX = { turf: 'fct_', paving: 'fct_paving_', kiewit: 'fct_kiewit_', mansio: 'fct_mansio_' };
const PAGE = { turf: 'tracker.html', paving: 'paving.html', kiewit: 'kiewit-pinetree.html', mansio: 'kiewit-mansio.html' };
const TIERS = ['sales', 'level1', 'level2', 'level3', 'admin', 'no_access'];
const jobKey = (d, id) => `${PFX[d]}project_${id}`;
const idxKey = d => `${PFX[d]}projects_index`;
const finKey = d => `${PFX[d]}fin_settings`;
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
  await q('DELETE FROM equipment_aliases WHERE company_code = $1', [CO]).catch(() => {});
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
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Fieldline Lifecycle Co', '{turf,paving,kiewit,mansio}')", [CO]);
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
const jobWrites = () => statements.filter(s => /UPDATE app_data|INSERT INTO app_data/.test(s.text) && s.values.some(v => typeof v === 'string' && /:fct_(?:[a-z]+_)?project_/.test(v))).length;
// The page's own save of the schedule (the tab's whole save), on the version it read.
async function pagePut(as, key, value, base) {
  const baseVersion = base === undefined ? await versionOf(key) : base;
  return quiet(() => call(dataH, 'PUT', `/api/data/${key}?key=${key}&versions=1`, { value, baseVersion }, as));
}
// A Mathis call into the data handler, as invoke.js makes one (marked).
async function mathisCall(user, method, key, body, mathis) {
  return quiet(() => invokeM.invoke('data/[key]', Object.assign({ method, query: { key, versions: '1' }, body, authorization: 'Bearer ' + TOKENS[user] }, mathis ? { mathis } : {})));
}

async function authzOf(user) {
  const payload = await auth.requireAuth({ headers: { authorization: 'Bearer ' + TOKENS[user] } }, fakeRes());
  return mctx.authzFrom(payload);
}
async function newThread(user) {
  return Number((await q("INSERT INTO mathis_threads (company_code, user_id, division) VALUES ($1, $2, 'all') RETURNING id", [CO, IDS[user]]))[0].id);
}
let turnSeq = 0;
const turnId = () => `g5t-${Date.now().toString(36)}-${++turnSeq}`;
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

// Willow Bend Fields, a plain job with its Field Type and Scope of Work set;
// Cedar Hollow Lot holding a share of a combined invoice; Juniper Flats with
// the marks of combined invoices deleted; Aspen Gate Yard archived.
const WILLOW = () => ({ id: 'g5j1', 'project-name': 'Willow Bend Fields', 'job-number': 'WB-404', status: 'In Progress', client: 'Brookside Parks',
  'field-type': 'Soccer', 'scope-of-work': 'Full Install', notes: 'Gate code at the trailer', assigned_equipment: ['Mower 7'],
  bidItems: [{ id: 'b1', cost_code: '2100', sub_code: '05', description: 'Sod install', quantity: '1000', unit: 'SF', unit_cost: '3' }] });
const CEDAR = () => ({ id: 'g5j2', 'project-name': 'Cedar Hollow Lot', 'job-number': 'CH-202', status: 'In Progress', bidItems: [],
  invoices: [{ id: 'i1', number: '1001', amount: '5000', combo: { id: 'cmb1', jobs: ['g5j2', 'g5j1'] } }] });
const JUNIPER = () => ({ id: 'g5j3', 'project-name': 'Juniper Flats', 'job-number': 'JF-303', status: 'In Progress', bidItems: [],
  invoiceCombosGone: { cmb9: { at: '2026-11-01T00:00:00Z' } } });
const ASPEN = () => ({ id: 'g5jA', 'project-name': 'Aspen Gate Yard', 'job-number': 'AG-909', status: 'Complete', archived: true, archivedAt: '2026-11-01T00:00:00.000Z',
  archivedBy: 'sam.t', bidItems: [] });
const BONUS = { turf: { overhead: 6, target: 15, share: 50 }, paving: { overhead: 5, target: 10, share: 40 }, mansio: { overhead: 6, target: 15, share: 50 } };
async function seedAll() {
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM equipment_aliases WHERE company_code = $1', [CO]).catch(() => {});
  for (const d of DIVS) {
    await seedKey(idxKey(d), d === 'turf' ? { ids: ['g5j1', 'g5j2', 'g5j3'], archived: ['g5jA'], _ts: 1000 } : { ids: ['g5j1', 'g5j2', 'g5j3'], _ts: 1000 });
    await seedKey(jobKey(d, 'g5j1'), WILLOW());
    await seedKey(jobKey(d, 'g5j2'), CEDAR());
    await seedKey(jobKey(d, 'g5j3'), JUNIPER());
    if (d === 'turf') await seedKey(jobKey(d, 'g5jA'), ASPEN());
    if (BONUS[d]) await seedKey(finKey(d), BONUS[d]);
  }
  await q('DELETE FROM daily_tracking WHERE company_code = $1', [CO]);
}
const idx = d => blob(idxKey(d));
const listed = async (d, id) => { const v = await idx(d); return Boolean(v) && (Array.isArray(v) ? v : v.ids || []).includes(id); };
const archivedListed = async (d, id) => { const v = await idx(d); return Boolean(v) && !Array.isArray(v) && Array.isArray(v.archived) && v.archived.includes(id); };
const job = (d, id) => blob(jobKey(d, id));
const cardText = c => JSON.stringify(c, (k, v) => (/^(?:id|thread|thread_id|turn|turnId|seq|version)$|(?:At|_at|[uU]ntil)$/.test(k)
  || (typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(v)) ? undefined : v));
const itemOf = async card => (await q('SELECT * FROM mathis_action_items WHERE action_id = $1 ORDER BY seq LIMIT 1', [card.id]))[0] || null;
const newIdOf = c => (c && c.body && c.body.card && c.body.card.result && c.body.card.result.touched && c.body.card.result.touched.ids || [])[0] || null;
const without = (o, keys) => { const x = Object.assign({}, o); for (const k of keys) delete x[k]; return x; };
const ARCH = ['archived', 'archivedAt', 'archivedBy', 'restoredAt', 'restoredBy'];

const G5_KINDS = ['job.create', 'job.archive', 'job.restore', 'fin.bonus'];
const G5_TOOLS = { propose_job_create: 'job.create', propose_job_archive: 'job.archive', propose_job_restore: 'job.restore', propose_bonus_figures: 'fin.bonus' };
const G5_TOOL = /^propose_(?:job_create|job_archive|job_restore|bonus_figures)$/;
const spec = k => (rowKinds.isRowKind(k) ? rowKinds.spec(k) : null);
// A refusal's words, as propose gives them (a card never made).
const said = p => (p && !isCard(p) && (p.refused || p.error)) || '';

// ── Wiring ─────────────────────────────────────────────────────────────────

async function wiring() {
  section('Wiring: the G5 kinds and tools');
  ok('every G5 kind is a row kind (kinds/jobs.js and kinds/fin-settings.js registered)', Boolean(FIN) && G5_KINDS.every(k => rowKinds.isRowKind(k)), G5_KINDS.filter(k => !rowKinds.isRowKind(k)));
  ok('…a new job, an archive and a restore: family job, records job; the bonus figures: family bonus, records fin-settings (with the panel\'s words)',
    ['job.create', 'job.archive', 'job.restore'].every(k => spec(k) && spec(k).family === 'job' && spec(k).records === 'job')
    && Boolean(spec('fin.bonus')) && spec('fin.bonus').family === 'bonus' && spec('fin.bonus').records === 'fin-settings'
    && registry.RECORDS_KINDS.includes('fin-settings') && mtools.LISTEN_LABEL['fin-settings'] === 'the Financials bonus figures');
  const tools = registry.ROW_TOOLS.filter(t => G5_TOOLS[t.name]);
  ok('four tools, each for its kind: a new job and the bonus figures homed in all four divisions, an archive and a restore in Turf alone', tools.length === 4
    && tools.every(t => t.kind === G5_TOOLS[t.name])
    && ['propose_job_create', 'propose_bonus_figures'].every(n => same((tools.find(t => t.name === n) || {}).homes, DIVS))
    && ['propose_job_archive', 'propose_job_restore'].every(n => same((tools.find(t => t.name === n) || {}).homes, ['turf'])), tools.map(t => [t.name, t.homes]));
  ok('…none red, none with a typed confirm, none several records a card (the page asks no typed name for any of them)', G5_KINDS.every(k => spec(k) && !spec(k).danger
    && spec(k).confirmText === null && !spec(k).multi) && G5_KINDS.every(k => !registry.DANGER.has(k)));
  ok('…the inverses: none for a new job; an archive\'s its restore and back; the bonus figures their own', Boolean(spec('job.create')) && spec('job.create').inverse({}) === null
    && spec('job.archive').inverse({}) === 'job.restore' && spec('job.restore').inverse({}) === 'job.archive' && spec('fin.bonus').inverse({}) === 'fin.bonus');
  const dirty = tools.filter(t => !/"additionalProperties":false/.test(JSON.stringify(t.schema())));
  ok('…every schema strict; the create tool takes no Field Type, Scope of Work, bid line, retention or daily row', tools.length === 4 && !dirty.length
    && !Object.keys(tools.find(t => t.name === 'propose_job_create').schema().properties).some(k => /field_type|scope|bid|retention|daily|invoice|assigned/.test(k)), dirty.map(t => t.name));
  ok('the knob is named in KNOBS (one name: create)', MK.KNOBS.includes('create'));
}

// ── The record made, as "+ Add Project" makes one ──────────────────────────

function pageTemplate(file) {
  const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
  const fn = requireFn(src, 'addProject', file);
  const m = /const p = (\{[\s\S]*?\});\n/.exec(fn);
  if (!m) return null;
  return vm.runInNewContext(`(${m[1]})`, { uid: () => 'NEWID' });
}
async function parity() {
  section('The record a new job gets: "+ Add Project"\'s (addProject on the four job pages), as the page stores it (no dailyRows)');
  const G = JOBS._g5;
  ok('(the G5 helpers are there)', Boolean(G));
  if (!G) return;
  for (const [d, file] of Object.entries(PAGE)) {
    const t = pageTemplate(file);
    const stored = t && without(t, ['dailyRows']);
    ok(`${file}: addProject's blanks, without its dailyRows, equal the card's record`, Boolean(t) && same(G.newJobRecord('NEWID', {}), stored), [t && Object.keys(t), Object.keys(G.newJobRecord('NEWID', {}))]);
  }
  const r = G.newJobRecord('NEWID', { 'project-name': 'Birch Lane Park', 'job-number': 'BL-500' });
  ok('…a card\'s fields set on them, no Field Type and no Scope of Work (the selects show "— Select —")', r['project-name'] === 'Birch Lane Park'
    && r['job-number'] === 'BL-500' && !('field-type' in r) && !('scope-of-work' in r) && !('dailyRows' in r) && r.id === 'NEWID');
}

// ── The data handler ────────────────────────────────────────────────────────

async function handler() {
  section('The data handler: a new job\'s record made and listed in one statement, only on a Mathis call that passed `create`, at level 3 and admin');
  await seedAll();
  const nv = id => Object.assign({ id }, JOBS._g5 ? JOBS._g5.newJobRecord(id, { 'project-name': 'Hand Made ' + id }) : { 'project-name': 'Hand Made ' + id, bidItems: [] });
  // Over HTTP the knob is not there: the page's own create (as before), the index the page's to save.
  const k1 = jobKey('turf', 'g5h1');
  const httpPut = await quiet(() => call(dataH, 'PUT', `/api/data/${k1}?key=${k1}&versions=1`, { value: nv('g5h1'), mathis: { create: true } }, 'turf.level3'));
  const httpListed = await listed('turf', 'g5h1');
  const k2 = jobKey('turf', 'g5h2');
  let a = await mathisCall('turf.level3', 'PUT', k2, { value: nv('g5h2') }, { create: true });
  ok('a page\'s PUT naming `mathis: { create: true }` in its body: the page\'s own create, nothing listed by the server; through Mathis with the knob: 200, its version, listed',
    httpPut.statusCode === 200 && !httpListed && a.status === 200 && a.body.ok && a.body.listed === true && typeof a.body.version === 'string'
    && await listed('turf', 'g5h2') && (await job('turf', 'g5h2') || {})['project-name'] === 'Hand Made g5h2', [httpPut.statusCode, httpListed, a.status, a.body]);
  ok('…Turf\'s index keeps its archived jobs, and its order (the new id last)', same((await idx('turf')).archived, ['g5jA'])
    && (await idx('turf')).ids.slice(-1)[0] === 'g5h2' && (await idx('turf'))._ts > 1000, await idx('turf'));
  a = await mathisCall('turf.level3', 'PUT', k2, { value: nv('g5h2') }, { create: true });
  ok('the same create again (a retry): 409 Exists, nothing written over, listed once', a.status === 409 && a.body.error === 'Exists'
    && (await idx('turf')).ids.filter(x => x === 'g5h2').length === 1, [a.status, a.body]);
  const p1 = jobKey('paving', 'g5h3');
  a = await mathisCall('paving.level2', 'PUT', p1, { value: nv('g5h3') }, { create: true });
  ok('Paving level 2, a marked create: 403 from the handler, no record', a.status === 403 && /level 3 and admin/.test(a.body.detail || '') && (await job('paving', 'g5h3')) === undefined, [a.status, a.body]);
  a = await mathisCall('paving.level2', 'PUT', p1, { value: nv('g5h3') });
  ok('…the marker with no `mathis` object of its own: 403 too, no record (a level 2 page creates one: never from chat)', a.status === 403 && (await job('paving', 'g5h3')) === undefined, [a.status, a.body]);
  a = await mathisCall('turf.sales', 'PUT', jobKey('turf', 'g5h4'), { value: nv('g5h4') }, { create: true });
  const a2 = await mathisCall('turf.level1', 'PUT', jobKey('turf', 'g5h4'), { value: nv('g5h4') }, { create: true });
  ok('…Turf sales and level 1, a marked create: 403, no record', a.status === 403 && a2.status === 403 && (await job('turf', 'g5h4')) === undefined, [a.status, a2.status]);
  a = await mathisCall('turf.admin', 'PUT', jobKey('turf', 'g5h5'), { value: Object.assign(nv('g5h5'), { bidItems: [{ id: 'x' }] }) }, { create: true });
  const b = await mathisCall('turf.admin', 'PUT', jobKey('turf', 'g5h5'), { value: Object.assign(nv('g5h5'), { archived: true }) }, { create: true });
  const c = await mathisCall('turf.admin', 'PUT', jobKey('turf', 'g5h5'), { value: nv('g5zz') }, { create: true });
  ok('a create carrying bid lines, made archived, or under another id: 400, no record', a.status === 400 && b.status === 400 && c.status === 400 && (await job('turf', 'g5h5')) === undefined, [a.status, b.status, c.status]);
  // Two at once (two cards confirmed together, in two divisions' shapes): both listed.
  const race = await Promise.all([
    mathisCall('turf.admin', 'PUT', jobKey('turf', 'g5r1'), { value: nv('g5r1') }, { create: true }),
    mathisCall('turf.admin', 'PUT', jobKey('turf', 'g5r2'), { value: nv('g5r2') }, { create: true }),
    mathisCall('paving.admin', 'PUT', jobKey('paving', 'g5r3'), { value: nv('g5r3') }, { create: true }),
    mathisCall('paving.admin', 'PUT', jobKey('paving', 'g5r4'), { value: nv('g5r4') }, { create: true }),
  ]);
  ok('a race of two creates in Turf and two in Paving: all four 200 and listed, the earlier ids kept', race.every(x => x.status === 200)
    && await listed('turf', 'g5r1') && await listed('turf', 'g5r2') && await listed('paving', 'g5r3') && await listed('paving', 'g5r4')
    && await listed('turf', 'g5h2') && await listed('paving', 'g5j1') && same((await idx('turf')).archived, ['g5jA']) && !('archived' in (await idx('paving'))),
    [race.map(x => x.status), await idx('turf'), await idx('paving')]);
  // An index in its oldest shape (a bare list of ids), and none at all.
  await seedKey(idxKey('mansio'), ['g5j1', 'g5j2']);
  a = await mathisCall('mansio.admin', 'PUT', jobKey('mansio', 'g5h6'), { value: nv('g5h6') }, { create: true });
  await q('DELETE FROM app_data WHERE key = $1', [S(idxKey('kiewit'))]);
  const k = await mathisCall('kiewit.admin', 'PUT', jobKey('kiewit', 'g5h7'), { value: nv('g5h7') }, { create: true });
  ok('an index stored as a bare list keeps its ids, the new one after them; a division with none gets one', a.status === 200 && same((await idx('mansio')).ids, ['g5j1', 'g5j2', 'g5h6'])
    && k.status === 200 && same((await idx('kiewit')).ids, ['g5h7']), [await idx('mansio'), await idx('kiewit')]);

  section('The data handler: a marked whole save of a job record is an archive or a restore of a Turf job, at level 3 and admin, on its version');
  await seedAll();
  const K = jobKey('turf', 'g5j1');
  const v = await versionOf(K);
  const arch = Object.assign(WILLOW(), { archived: true, archivedAt: '2026-12-20T10:00:00.000Z', archivedBy: 'turf.level3' });
  a = await mathisCall('turf.level2', 'PUT', K, { value: arch, baseVersion: v });
  ok('Turf level 2, a marked whole PUT changing only the archive fields: 403, nothing saved', a.status === 403 && a.body.error === 'Refused'
    && /level 3 and admin/.test(a.body.detail || '') && !(await job('turf', 'g5j1')).archived, [a.status, a.body]);
  const arch2 = Object.assign({}, arch, { client: 'Elsewhere Parks' });
  a = await mathisCall('turf.level3', 'PUT', K, { value: arch2, baseVersion: v });
  const a3 = await mathisCall('turf.level3', 'PUT', K, { value: arch2, baseVersion: v }, {});
  ok('Turf level 3, a marked whole PUT that also changes the client: 403 with and without a `mathis` object, nothing saved', a.status === 403 && a3.status === 403
    && /only by its archive or its restore/.test(a.body.detail || '') && same(await job('turf', 'g5j1'), WILLOW()), [a.status, a.body, a3.status]);
  const pv = await versionOf(jobKey('paving', 'g5j1'));
  a = await mathisCall('paving.level3', 'PUT', jobKey('paving', 'g5j1'), { value: arch, baseVersion: pv });
  ok('Paving level 3, a marked whole PUT of a Paving job changing only the archive fields: 403 (Paving, Kiewit and Mansio archive as before, on their pages)', a.status === 403
    && /Turf job/.test(a.body.detail || '') && !(await job('paving', 'g5j1')).archived, [a.status, a.body]);
  a = await mathisCall('turf.level3', 'PUT', K, { value: arch });
  ok('Turf level 3, a marked archive with no version: 403 ("on the version it was read at")', a.status === 403 && /version it was read at/.test(a.body.detail || ''), [a.status, a.body]);
  a = await mathisCall('turf.level3', 'PUT', jobKey('turf', 'g5n0'), { value: nv('g5n0') });
  ok('Turf level 3, a marked whole PUT of a new job record without the knob: 403, no record', a.status === 403 && (await job('turf', 'g5n0')) === undefined, [a.status, a.body]);
  a = await mathisCall('turf.level3', 'PUT', K, { value: arch, baseVersion: v });
  const refiled = a.status === 200 && same(await job('turf', 'g5j1'), arch) && !(await listed('turf', 'g5j1')) && await archivedListed('turf', 'g5j1');
  ok('Turf level 3, a marked archive on its version: 200, archived, every other field as it was; off the index\'s list, on its archived list', refiled, [a.status, a.body, await idx('turf')]);
  const restored = Object.assign({}, arch, { archived: false, restoredAt: '2026-12-20T11:00:00.000Z', restoredBy: 'turf.level3' });
  a = await mathisCall('turf.admin', 'PUT', K, { value: restored, baseVersion: await versionOf(K) });
  ok('…and its restore: 200, back on the list, off the archived list', refiled && a.status === 200 && (await job('turf', 'g5j1')).archived === false
    && await listed('turf', 'g5j1') && !(await archivedListed('turf', 'g5j1')), [a.status, await idx('turf')]);
}

// ── A new job's card ────────────────────────────────────────────────────────

const BIRCH_MSG = 'create a new job called Birch Lane Park, job number BL-500, client Northfield Parks, status Awarded, contract value 250000, start 2027-04-01';
const BIRCH = { project_name: 'Birch Lane Park', job_number: 'BL-500', client: 'Northfield Parks', status: 'Awarded', contract_value: '250000', start_date: '2027-04-01' };
async function createCards() {
  section('job.create: the card, the record "+ Add Project" makes with the card\'s fields, listed; no Undo (D8)');
  await seedAll();
  let p = await propose('turf.level3', 'propose_job_create', Object.assign({ division: 'Turf Management' }, BIRCH), { message: BIRCH_MSG });
  ok('(setup) a card at Turf level 3', isCard(p), p.error || p.refused || p.needs);
  if (!isCard(p)) return;
  ok('the card: Job and Division, then each field given (Project Status, Client / Owner, Start Date, Contract Value)', same(rowKeys(p.card), ['job', 'division', 'status', 'client', 'start-date', 'contract-value'])
    && blockRow(p.card, 'job').after === 'Birch Lane Park (BL-500)' && blockRow(p.card, 'contract-value').after === '$250,000.00' && blockRow(p.card, 'start-date').after === '04/01/2027', rowsOf(p.card));
  ok('…titled "New job · Birch Lane Park (BL-500)", green (not red)', /^New job \u00b7 Birch Lane Park \(BL-500\)$/.test(p.card.title) && !p.card.danger, [p.card.title, p.card.danger]);
  const aft = sectionText(p.card, 'afterwards');
  ok('…Afterwards: listed within a minute; Field Type and Scope of Work set afterwards (Turf); no Undo, delete it on the Projects tab', /within a minute/.test(aft)
    && /Field Type and Scope of Work can be set on the job card or through Mathis \(level 2 and up\)/.test(aft) && /No Undo for a new job/.test(aft) && /delete it on the Projects tab/.test(aft), aft);
  const w0 = jobWrites();
  const c = await confirm('turf.level3', p.card);
  const id = newIdOf(c);
  const rec = id && await job('turf', id);
  const want = JOBS._g5.newJobRecord(id, { 'project-name': 'Birch Lane Park', 'job-number': 'BL-500', client: 'Northfield Parks', status: 'Awarded', 'contract-value': '250000', 'start-date': '2027-04-01' });
  ok('confirmed: the record is addProject\'s with the card\'s fields, in one statement with its listing', done(c) && same(rec, want) && jobWrites() - w0 === 1, [statusOfC(c), rec, jobWrites() - w0]);
  ok('…listed in Turf\'s index (its archived list kept)', Boolean(id) && await listed('turf', id) && same((await idx('turf')).archived, ['g5jA']), await idx('turf'));
  ok('R: the pages are told (job, turf, the new id)', done(c) && same(c.body.card.result.touched, { kind: 'job', divisions: ['turf'], ids: [id] }), c.body && c.body.card && c.body.card.result);
  const again = await confirm('turf.level3', p.card);
  ok('a second confirm of the same card: nothing more written', jobWrites() - w0 === 1 && (!again.body.card || again.body.card.status === 'done'), [again.statusCode, statusOfC(again)]);
  const u = await undo('turf.level3', p.card);
  ok('Undo: not offered, and the card says how to take it off (D8)', !isNewCard(u, p.card) && /delete it on the Projects tab/.test(flat(u.body) + flat(c.body.card)), [u.body, c.body.card && c.body.card.result]);

  section('job.create: Paving, Kiewit and Mansio at level 3 and admin; the Afterwards for Turf and Paving alone names the two picks');
  for (const [user, d, label, picks] of [['paving.level3', 'paving', 'Paving', true], ['kiewit.admin', 'kiewit', 'Kiewit Pinetree', false], ['mansio.level3', 'mansio', 'Kiewit Mansio', false]]) {
    p = await propose(user, 'propose_job_create', { division: label, project_name: 'Fern Ridge Lot' }, { message: `add a new job in ${label} called Fern Ridge Lot` });
    const cc = isCard(p) ? await confirm(user, p.card) : null;
    const nid = newIdOf(cc);
    ok(`${user}: a card (Job and Division), confirmed, made and listed in ${label}; the picks line ${picks ? 'said' : 'not said'}`, isCard(p) && same(rowKeys(p.card), ['job', 'division'])
      && /Field Type and Scope of Work/.test(sectionText(p.card, 'afterwards')) === picks && done(cc) && Boolean(nid) && await listed(d, nid)
      && (await job(d, nid))['project-name'] === 'Fern Ridge Lot', [p.error || p.refused, statusOfC(cc)]);
  }

  section('job.create: refused below level 3, at the sales level, and for a job number already used');
  for (const [user, d, re] of [['turf.level2', 'Turf Management', /cannot add a job: that is level 3 and admin/], ['turf.level1', 'Turf Management', /cannot add a job/],
    ['turf.sales', 'Turf Management', /./], ['paving.level2', 'Paving', /cannot add a job/], ['kiewit.sales', 'Kiewit Pinetree', /do not have access/]]) {
    p = await propose(user, 'propose_job_create', { division: d, project_name: 'Fern Ridge Lot' }, { message: `add a new job in ${d} called Fern Ridge Lot` });
    ok(`${user}: refused ("${said(p)}")`, Boolean(said(p)) && re.test(said(p)) && !isCard(p) && Boolean(FIN), p);
  }
  p = await propose('turf.admin', 'propose_job_create', { division: 'Turf Management', project_name: 'Fern Ridge Lot', job_number: 'WB-404' },
    { message: 'add a new job in Turf Management called Fern Ridge Lot, job number WB-404' });
  ok('a number a listed job holds: refused in words ("Job WB-404 already exists: Willow Bend Fields")', /Job WB-404 already exists: Willow Bend Fields/.test(said(p)), p);
  p = await propose('turf.admin', 'propose_job_create', { division: 'Turf Management', project_name: 'Fern Ridge Lot', job_number: 'ag-909' },
    { message: 'add a new job in Turf Management called Fern Ridge Lot, job number ag-909' });
  ok('…an archived job\'s number, in other letters: refused too', /Job ag-909 already exists: Aspen Gate Yard/.test(said(p)), p);
  p = await propose('turf.admin', 'propose_job_create', { division: 'Turf Management', project_name: 'Fern Ridge Lot', job_number: 'FR-600' },
    { message: 'add a new job in Turf Management called Fern Ridge Lot, job number FR-600' });
  await seedKey(jobKey('turf', 'g5pg'), { id: 'g5pg', 'project-name': 'Page Made Lot', 'job-number': 'FR-600', bidItems: [] });
  let c2 = isCard(p) ? await confirm('turf.admin', p.card) : null;
  ok('a page made a job of that number after the card: the confirm is refused at its preflight, nothing made', isCard(p) && statusOfC(c2) === 'refused'
    && /Job FR-600 already exists: Page Made Lot/.test(flat(c2.body)) && !(await q('SELECT 1 FROM app_data WHERE key LIKE $1 AND value->>\'project-name\' = $2', [S(jobKey('turf', '%')), 'Fern Ridge Lot'])).length,
    [statusOfC(c2), c2 && c2.body]);
  p = await propose('turf.admin', 'propose_job_create', { division: 'Turf Management', project_name: 'Fern Ridge Lot', contract_value: '999999' },
    { message: 'add a new job in Turf Management called Fern Ridge Lot' });
  ok('a figure the user never typed: no card', !isCard(p) && Boolean(p.error) && Boolean(FIN), p);

  section('job.create: a confirm tried again after its first try landed (its answer lost): Exists, the record found, done once');
  p = await propose('turf.admin', 'propose_job_create', { division: 'Turf Management', project_name: 'Hazel Court' }, { message: 'add a new job in Turf Management called Hazel Court' });
  const it = isCard(p) ? await itemOf(p.card) : null;
  if (it) {
    const first = await mathisCall('turf.admin', 'PUT', it.request.key, it.request.call.body, { create: true });
    await q("UPDATE mathis_actions SET status = 'interrupted', attempts = 1 WHERE id = $1", [p.card.id]);
    c2 = await confirm('turf.admin', p.card);
    ok('the first try made it (200); the confirm tried again: done, the record as made, listed once', first.status === 200 && done(c2)
      && (await idx('turf')).ids.filter(x => x === it.request.id).length === 1 && (await job('turf', it.request.id))['project-name'] === 'Hazel Court', [first.status, statusOfC(c2), c2.body]);
    const again2 = await mathisCall('turf.admin', 'PUT', it.request.key, it.request.call.body, { create: true });
    const ran = await JOBS.KINDS['job.create'].run({ sql: pool_sql, authz: await authzOf('turf.admin'), authorization: 'Bearer ' + TOKENS['turf.admin'] }, { division: 'turf' }, it);
    ok('…the call again: 409 Exists; the kind\'s run on that answer: landed (its record found)', again2.status === 409 && again2.body.error === 'Exists' && ran.outcome === 'landed', [again2.status, ran.outcome]);
  } else ok('(setup) a Hazel Court card', false, p);

  section('job.create: what each reader sees');
  p = await propose('turf.admin', 'propose_job_create', Object.assign({ division: 'Turf Management' }, BIRCH, { project_name: 'Birch Lane Annex', job_number: 'BL-501' }),
    { message: BIRCH_MSG.replace('Birch Lane Park', 'Birch Lane Annex').replace('BL-500', 'BL-501') });
  if (isCard(p)) {
    const l1 = preview.filterCard(p.card, await authzOf('turf.level1'));
    ok('a Turf level 1 reader: every field row, the contract value included; no Afterwards', l1 && same(rowKeys(l1), rowKeys(p.card)) && !(l1.sections || []).length, l1 && [rowKeys(l1), l1.sections]);
    const sales = preview.filterCard(p.card, await authzOf('turf.sales'));
    ok('a Turf sales reader: Job and Division only, no figure', sales && same(rowKeys(sales), ['job', 'division']) && !/250,000|Northfield/.test(cardText(Object.assign({}, sales, { request: null }))),
      sales && rowKeys(sales));
    const l3 = preview.filterCard(p.card, await authzOf('turf.level3'));
    ok('a Turf level 3 reader: every row and the Afterwards', l3 && same(rowKeys(l3), rowKeys(p.card)) && (l3.sections || []).some(x => x.key === 'afterwards'));
    ok('readerSees: level 1 and up yes, the sales level no', rowKinds.readerSees({ kind: 'job.create', division: 'turf' }, await authzOf('turf.level1'))
      && !rowKinds.readerSees({ kind: 'job.create', division: 'turf' }, await authzOf('turf.sales')));
    await cancel('turf.admin', p.card);
  } else ok('(setup) a Birch Lane Annex card', false, p);
}

// ── An archive and a restore ────────────────────────────────────────────────

async function archiveCards() {
  section('job.archive: the card, the record as read with its archive fields, refiled; Undo restores it, and back');
  await seedAll();
  let p = await propose('turf.level3', 'propose_job_archive', { job: 'Willow Bend Fields' }, { message: 'archive the Willow Bend Fields job' });
  ok('(setup) a card at Turf level 3', isCard(p), p.error || p.refused || p.needs);
  if (!isCard(p)) return;
  ok('the card: Job, Division and State (On the job list to Archived), green', same(rowKeys(p.card), ['job', 'division', 'state'])
    && blockRow(p.card, 'state').before === 'On the job list' && blockRow(p.card, 'state').after === 'Archived' && !p.card.danger, rowsOf(p.card));
  ok('…Afterwards: "Off every job list; its rates still count in Cost Tracking."', /Off every job list; its rates still count in Cost Tracking\./.test(sectionText(p.card, 'afterwards')), sectionText(p.card, 'afterwards'));
  const w0 = jobWrites();
  const v0 = await versionOf(jobKey('turf', 'g5j1'));
  let c = await confirm('turf.level3', p.card);
  let r = await job('turf', 'g5j1');
  ok('confirmed: archived, its time and who; every other field as read (Field Type and Scope of Work kept), one write', done(c) && r.archived === true
    && /^\d{4}-\d\d-\d\dT/.test(r.archivedAt) && r.archivedBy === 'turf.level3' && same(without(r, ARCH), without(WILLOW(), ARCH)) && jobWrites() - w0 === 1,
    [statusOfC(c), r, jobWrites() - w0]);
  ok('…off the index\'s list, on its archived list', !(await listed('turf', 'g5j1')) && await archivedListed('turf', 'g5j1'), await idx('turf'));
  ok('R: the pages are told (job, turf, its id)', done(c) && same(c.body.card.result.touched, { kind: 'job', divisions: ['turf'], ids: ['g5j1'] }));
  // A tab still open on the job, saving its copy on the version it read.
  const tabCopy = Object.assign(WILLOW(), { notes: 'Typed on an old tab' });
  const stale = await pagePut('turf.level3', jobKey('turf', 'g5j1'), tabCopy, v0);
  ok('a tab still open on the job saves on the version before the archive: 409 Archived, the record deep-equal', stale.statusCode === 409 && stale.body.error === 'Archived'
    && same(await job('turf', 'g5j1'), r), [stale.statusCode, stale.body]);
  // Its daily entries are saved as ever (api/daily-rows.js keeps an archived job's rows): never a 409.
  const row = { id: 'g5dr1', date: '2026-12-21', employee: 'Pat Rowe', cost_code: '2100', sub_code: '05', labor_hours: '8', quantity: '100' };
  const put = await quiet(() => call(dailyH, 'PUT', '/api/daily-rows?division=turf&id=g5dr1', { projectId: 'g5j1', row }, 'turf.level3'));
  const post = await quiet(() => call(dailyH, 'POST', '/api/daily-rows?division=turf', { projectId: 'g5j1', row: Object.assign({}, row, { id: 'g5dr2' }) }, 'turf.level3'));
  const rows = await q('SELECT row_id FROM daily_tracking WHERE company_code = $1 AND project_id = $2 ORDER BY row_id', [CO, 'g5j1']);
  ok('after a Mathis archive, a daily row\'s PUT and POST for the job: 200, both stored', done(c) && put.statusCode === 200 && post.statusCode === 200
    && same(rows.map(x => x.row_id), ['g5dr1', 'g5dr2']), [put.statusCode, put.body, post.statusCode, post.body, rows]);
  let u = await undoAll('turf.level3', p.card);
  r = await job('turf', 'g5j1');
  ok('Undo (a restore card, confirmed): back on the list, its restore time and who; the archive fields from before kept as the page keeps them', u.offered && done(u.c)
    && r.archived === false && r.restoredBy === 'turf.level3' && /^\d{4}-/.test(r.restoredAt) && await listed('turf', 'g5j1') && !(await archivedListed('turf', 'g5j1')),
    [u.u && u.u.body, statusOfC(u.c), r]);
  const u2 = u.offered ? await undoAll('turf.level3', Object.assign(u.u.body.card, { thread: p.card.thread })) : { offered: false };
  ok('…and Undo of that restore archives it again', u2.offered && done(u2.c) && (await job('turf', 'g5j1')).archived === true, [u2.u && u2.u.body, statusOfC(u2.c)]);

  section('job.restore: an archived job brought back; refusals in words');
  await seedAll();
  p = await propose('turf.admin', 'propose_job_restore', { job: 'Aspen Gate Yard' }, { message: 'restore the Aspen Gate Yard job' });
  ok('a restore card for the archived job: State Archived to On the job list', isCard(p) && blockRow(p.card, 'state').before === 'Archived' && blockRow(p.card, 'state').after === 'On the job list',
    p.error || p.refused || p.needs || rowsOf(p.card));
  c = isCard(p) ? await confirm('turf.admin', p.card) : null;
  ok('…confirmed: not archived, listed', done(c) && (await job('turf', 'g5jA')).archived === false && await listed('turf', 'g5jA') && !(await archivedListed('turf', 'g5jA')), statusOfC(c));
  await seedAll();
  const refusals = [
    ['paving.admin', 'propose_job_archive', { division: 'Paving', job: 'Willow Bend Fields' }, 'archive the Willow Bend Fields job in Paving', /Only Turf jobs are archived/],
    ['kiewit.admin', 'propose_job_archive', { division: 'Kiewit Pinetree', job: 'Willow Bend Fields' }, 'archive the Willow Bend Fields job in Kiewit Pinetree', /Only Turf jobs are archived/],
    ['turf.level2', 'propose_job_archive', { job: 'Willow Bend Fields' }, 'archive the Willow Bend Fields job', /level 3 and admin/],
    ['turf.sales', 'propose_job_archive', { job: 'Willow Bend Fields' }, 'archive the Willow Bend Fields job', /./],
    ['turf.level3', 'propose_job_archive', { job: 'Cedar Hollow Lot' }, 'archive the Cedar Hollow Lot job', /combined invoices\. Archive it on the Projects tab: its combined invoices need the archive dialog/],
    ['turf.level3', 'propose_job_archive', { job: 'Juniper Flats' }, 'archive the Juniper Flats job', /combined invoices/],
    ['turf.level3', 'propose_job_archive', { job: 'Aspen Gate Yard' }, 'archive the Aspen Gate Yard job', /Aspen Gate Yard \(AG-909\) is archived already/],
    ['turf.level3', 'propose_job_restore', { job: 'Willow Bend Fields' }, 'restore the Willow Bend Fields job', /is on the job list, not archived/],
  ];
  for (const [user, tool, input, message, re] of refusals) {
    p = await propose(user, tool, input, { message });
    ok(`${user} ${tool.replace('propose_job_', '')} "${input.job}": refused ("${said(p)}")`, Boolean(said(p)) && re.test(said(p)) && !isCard(p) && Boolean(FIN), p);
  }

  section('job.archive: stale cards, Undo\'s limits, what each reader sees');
  await seedAll();
  p = await propose('turf.admin', 'propose_job_archive', { job: 'Willow Bend Fields' }, { message: 'archive the Willow Bend Fields job' });
  await pagePut('turf.level3', jobKey('turf', 'g5j1'), Object.assign(WILLOW(), { archived: true, archivedAt: '2026-12-21T09:00:00.000Z', archivedBy: 'turf.level3' }));
  c = isCard(p) ? await confirm('turf.admin', p.card) : null;
  ok('archived on its page since the card was made: stale, nothing written over it', statusOfC(c) === 'stale' && (await job('turf', 'g5j1')).archivedAt === '2026-12-21T09:00:00.000Z', statusOfC(c));
  await seedAll();
  p = await propose('turf.admin', 'propose_job_archive', { job: 'Willow Bend Fields' }, { message: 'archive the Willow Bend Fields job' });
  await pagePut('turf.level3', jobKey('turf', 'g5j1'), Object.assign(WILLOW(), { notes: 'Changed on the page' }));
  c = isCard(p) ? await confirm('turf.admin', p.card) : null;
  ok('another field changed on its page since: the archive lands on the newer save, that change kept', done(c) && (await job('turf', 'g5j1')).archived === true
    && (await job('turf', 'g5j1')).notes === 'Changed on the page', statusOfC(c));
  await pagePut('turf.level3', jobKey('turf', 'g5j1'), Object.assign(await job('turf', 'g5j1'), { archived: false, restoredAt: '2026-12-21T12:00:00.000Z', restoredBy: 'turf.level3' }));
  u = await undo('turf.admin', p.card);
  ok('Undo once someone restored it since: not offered', !isNewCard(u, p.card) && /archived or restored again since/.test(flat(u.body)), u.body);
  await seedAll();
  p = await propose('turf.level3', 'propose_job_archive', { job: 'Willow Bend Fields' }, { message: 'archive the Willow Bend Fields job' });
  c = isCard(p) ? await confirm('turf.level3', p.card) : null;
  await setRoles('turf.level3', { turf: 'level2' });
  let uu;
  try { uu = await undo('turf.level3', p.card); } finally { await setRoles('turf.level3', PEOPLE['turf.level3'].roles); }
  ok('Undo by the same login now at Turf level 2: refused at its own tier', done(c) && !isNewCard(uu, p.card) && /not available at your level/.test(flat(uu.body)), uu && uu.body);
  await age(p.card, 25);
  const late = await undo('turf.level3', p.card);
  ok('Undo after 25 hours: refused', !isNewCard(late, p.card) && /24 hours/.test(flat(late.body)), late.body);
  await seedAll();
  p = await propose('turf.admin', 'propose_job_archive', { job: 'WB-404' }, { message: 'archive job WB-404' });
  if (isCard(p)) {
    const l1 = preview.filterCard(p.card, await authzOf('turf.level1'));
    ok('a Turf level 1 reader: Job, Division and State, no Afterwards', l1 && same(rowKeys(l1), ['job', 'division', 'state']) && !(l1.sections || []).length, l1 && rowKeys(l1));
    const sales = preview.filterCard(p.card, await authzOf('turf.sales'));
    ok('a Turf sales reader: Job and Division only', sales && same(rowKeys(sales), ['job', 'division']) && !(sales.sections || []).length, sales && rowKeys(sales));
    const pv = preview.filterCard(p.card, await authzOf('paving.admin'));
    ok('a Paving login reading a Turf card: nothing', !pv || preview.cardHidden(pv) || !rowKeys(pv).length, pv && rowKeys(pv));
    await cancel('turf.admin', p.card);
  } else ok('(setup) a card for "WB-404"', false, p);
}

// ── An old machine name ─────────────────────────────────────────────────────

async function renamed() {
  section('A Turf job whose stored record still names a machine renamed since: its archive from chat lands (both sides renamed), the new name saved');
  await seedAll();
  await q('INSERT INTO equipment_aliases (company_code, division, old_norm, old_name, new_name) VALUES ($1, $2, $3, $4, $5)', [CO, 'turf', 'old mower', 'Old Mower', 'Mower 7']);
  await seedKey(jobKey('turf', 'g5j1'), Object.assign(WILLOW(), { assigned_equipment: ['Old Mower'] }));
  const p = await propose('turf.level3', 'propose_job_archive', { job: 'Willow Bend Fields' }, { message: 'archive the Willow Bend Fields job' });
  const c = isCard(p) ? await confirm('turf.level3', p.card) : null;
  const r = await job('turf', 'g5j1');
  ok('confirmed: archived, the machine under its new name, nothing else changed', done(c) && r.archived === true && same(r.assigned_equipment, ['Mower 7'])
    && same(without(r, ARCH.concat(['assigned_equipment'])), without(WILLOW(), ARCH.concat(['assigned_equipment']))), [statusOfC(c), c && c.body, r]);
  const v = await versionOf(jobKey('turf', 'g5j1'));
  const a = await mathisCall('turf.level3', 'PUT', jobKey('turf', 'g5j1'), { value: Object.assign({}, r, { assigned_equipment: ['Old Mower', 'Roller 2'], archived: false }), baseVersion: v });
  ok('…a marked save adding a machine beside the old name: 403 (a change beyond the archive fields)', a.status === 403 && /only by its archive or its restore/.test(a.body.detail || ''), [a.status, a.body]);
}

// ── The bonus figures ───────────────────────────────────────────────────────

async function bonusCards() {
  section('fin.bonus: the card (level 3 and admin), the three figures saved as the page saves them, on the version read; Undo sets them back');
  await seedAll();
  let p = await propose('turf.level3', 'propose_bonus_figures', { division: 'Turf Management', overhead: '8%' }, { message: 'set the bonus overhead to 8%' });
  ok('(setup) a card at Turf level 3', isCard(p), p.error || p.refused || p.needs);
  if (!isCard(p)) return;
  ok('the card: Division and Overhead % (6% to 8%), titled by the division, no figure in its title or summary', same(rowKeys(p.card), ['division', 'overhead'])
    && blockRow(p.card, 'overhead').before === '6%' && blockRow(p.card, 'overhead').after === '8%' && /^Change the bonus figures \u00b7 Turf Management$/.test(p.card.title)
    && !/\d/.test(p.card.title + (p.card.summary || '') + (p.card.record || '')), [rowsOf(p.card), p.card.title, p.card.summary]);
  const seen = [];
  const was = invokeM.HANDLERS['data/[key]'];
  invokeM.HANDLERS['data/[key]'] = () => async (req, res) => { seen.push(JSON.parse(JSON.stringify(req.body || {}))); return was()(req, res); };
  let c;
  try { c = await confirm('turf.level3', p.card); } finally { invokeM.HANDLERS['data/[key]'] = was; }
  ok('confirmed: { overhead: 8, target: 15, share: 50 } stored, one PUT with its baseVersion', done(c) && same(await blob(finKey('turf')), { overhead: 8, target: 15, share: 50 })
    && seen.length === 1 && Boolean(seen[0].baseVersion) && same(seen[0].value, { overhead: 8, target: 15, share: 50 }), [statusOfC(c), await blob(finKey('turf')), seen]);
  ok('R: the pages are told (fin-settings, turf)', done(c) && same(c.body.card.result.touched, { kind: 'fin-settings', divisions: ['turf'], ids: [] }), c.body.card && c.body.card.result);
  const u = await undoAll('turf.level3', p.card);
  ok('Undo: back to 6', u.offered && done(u.c) && same(await blob(finKey('turf')), { overhead: 6, target: 15, share: 50 }), [u.u && u.u.body, statusOfC(u.c)]);
  p = await propose('paving.admin', 'propose_bonus_figures', { division: 'Paving', target: '12', share: '45 percent' }, { message: 'set the bonus target to 12 and the bonus share to 45 percent' });
  c = isCard(p) ? await confirm('paving.admin', p.card) : null;
  ok('Paving admin, two figures on one card: both saved, the third kept', isCard(p) && same(rowKeys(p.card), ['division', 'target', 'share']) && done(c)
    && same(await blob(finKey('paving')), { overhead: 5, target: 12, share: 45 }), [p.error || p.refused, statusOfC(c), await blob(finKey('paving'))]);

  section('fin.bonus: refused below level 3 (D9), where never saved, and for a figure not typed or past 100');
  for (const [user, d, re] of [['turf.level2', 'Turf Management', /set by level 3 and admin/], ['turf.level1', 'Turf Management', /level 3 and admin/],
    ['turf.sales', 'Turf Management', /level 3 and admin/], ['mansio.level2', 'Kiewit Mansio', /level 3 and admin/]]) {
    p = await propose(user, 'propose_bonus_figures', { division: d, overhead: '8' }, { message: 'set the bonus overhead to 8' });
    ok(`${user}: refused ("${said(p)}")`, Boolean(said(p)) && re.test(said(p)) && !isCard(p), p);
  }
  const a = await mathisCall('turf.level2', 'PUT', finKey('turf'), { value: { overhead: 8, target: 15, share: 50 }, baseVersion: await versionOf(finKey('turf')) });
  ok('…and a marked PUT of the figures at Turf level 2: 403, nothing saved (the handler\'s level 3 rule, under the card\'s)', a.status === 403
    && same(await blob(finKey('turf')), BONUS.turf) && Boolean(FIN), [a.status, a.body]);
  p = await propose('kiewit.level3', 'propose_bonus_figures', { division: 'Kiewit Pinetree', overhead: '8' }, { message: 'set the bonus overhead to 8 in Kiewit Pinetree' });
  ok('Kiewit Pinetree, whose Financials tab never saved the figures: refused ("Set them once on its Financials tab")', /never been saved\. Set them once on its Financials tab/.test(said(p)), p);
  p = await propose('turf.admin', 'propose_bonus_figures', { division: 'Turf Management', overhead: '9' }, { message: 'set the bonus overhead higher' });
  const p2 = await propose('turf.admin', 'propose_bonus_figures', { division: 'Turf Management', share: '120' }, { message: 'set the bonus share to 120' });
  ok('a figure the user never typed, or past 100: no card', !isCard(p) && /not in what they typed/.test(p.error || '') && !isCard(p2) && /0 to 100/.test(p2.error || ''), [p, p2]);

  section('fin.bonus: stale cards, and who reads a card');
  await seedAll();
  p = await propose('turf.admin', 'propose_bonus_figures', { division: 'Turf Management', target: '18' }, { message: 'set the bonus target to 18' });
  await pagePut('turf.level3', finKey('turf'), { overhead: 7, target: 15, share: 50 });
  c = isCard(p) ? await confirm('turf.admin', p.card) : null;
  ok('the figures saved on the Financials tab since the card was made: stale, nothing written over them', statusOfC(c) === 'stale' && same(await blob(finKey('turf')), { overhead: 7, target: 15, share: 50 }), statusOfC(c));
  p = await propose('turf.level3', 'propose_bonus_figures', { division: 'Turf Management', share: '40' }, { message: 'set the bonus share to 40' });
  if (isCard(p)) {
    for (const [u2, hidden] of [['turf.level2', true], ['turf.level1', true], ['turf.sales', true], ['turf.level3', false], ['turf.admin', false]]) {
      const f = preview.filterCard(p.card, await authzOf(u2));
      ok(`a ${u2} reader: ${hidden ? 'the hidden card (no rows, no figure)' : 'every row'}`, hidden ? (!f || preview.cardHidden(f) || (!rowKeys(f).length && !/40%|50%/.test(cardText(Object.assign({}, f, { request: null })))))
        : f && same(rowKeys(f), rowKeys(p.card)), f && rowKeys(f));
    }
    ok('readerSees: level 3 and admin only', !rowKinds.readerSees({ kind: 'fin.bonus', division: 'turf' }, await authzOf('turf.level2'))
      && rowKinds.readerSees({ kind: 'fin.bonus', division: 'turf' }, await authzOf('turf.level3')));
    await setRoles('turf.level3', { turf: 'sales' });
    let own;
    try { own = await act('GET', `/api/ai/mathis-actions?id=${p.card.id}&thread=${p.card.thread}`, null, 'turf.level3'); } finally { await setRoles('turf.level3', PEOPLE['turf.level3'].roles); }
    const oc = own && own.body && own.body.card;
    ok('R20: its asker moved to the sales level reads the card again: the hidden card, no figure', Boolean(oc) && !rowsOf(oc).length && !/40%|50%/.test(cardText(Object.assign({}, oc, { request: null }))), oc);
    await cancel('turf.level3', p.card);
  } else ok('(setup) a share card', false, p);
}

// ── Which turns are offered these tools ─────────────────────────────────────

const CONSOLE = ['query', 'library', 'open', 'action'];
async function askTurn(user, body) {
  sent.length = 0; callIndex = 0;
  return quiet(() => call(askHandler, 'POST', '/api/ai/mathis', Object.assign({ division: 'all' }, body), user));
}
const offered = () => (sent[0] && sent[0].tools || []).map(t => t.name).filter(n => /^propose_/.test(n));
async function chat() {
  section('The chat turn offers these tools to their phrases, at their levels, and stays shut on questions and other records');
  await seedAll();
  script = () => ({ text: 'Noted.', stop: 'end_turn' });
  const N = 'propose_job_create', A = 'propose_job_archive', R = 'propose_job_restore', B = 'propose_bonus_figures';
  const cases = [
    ['create a new job called Birch Lane Park', 'turf.level3', [N]],
    ['add a project in Paving named Lot 4', 'paving.admin', [N]],
    ['set up a new job in Kiewit Mansio called Bridge Deck', 'mansio.level3', [N]],
    ['archive the Willow Bend Fields job', 'turf.level3', [A]],
    ['restore the Aspen Gate Yard project', 'turf.admin', [R]],
    ['bring the Aspen Gate Yard job back', 'turf.admin', [R]],
    ['set the bonus overhead to 8%', 'turf.level3', [B]],
    ['change the bonus share to 40 percent', 'paving.admin', [B]],
    // Below the tier, archive outside Turf, and the collisions: none of them.
    ['create a new job called Birch Lane Park', 'turf.level2', []],
    ['archive the Willow Bend Fields job', 'paving.admin', [], [A, R]],
    ['set the bonus overhead to 8%', 'turf.level2', []],
    ['set the bonus overhead to 8%', 'turf.sales', []],
    ['what is the status of job WB-404?', 'turf.admin', []],
    ['show the archived jobs', 'turf.admin', []],
    ['put PO 12 on the Willow Bend Fields job', 'turf.admin', []],
    ['add a 5% bonus to my timesheet', 'turf.admin', []],
    ['archive the Fall Protection document', 'turf.admin', []],
  ];
  for (const [message, user, want, not] of cases) {
    await askTurn(user, { message, renders: CONSOLE, turnId: turnId() });
    const got = offered();
    const mine = got.filter(n => G5_TOOL.test(n));
    const label = `${user} "${message}"`;
    // (A turn naming a job is offered every job tool its login has, as G2's are: the card takes only what was typed.)
    if (not) ok(`${label}: not ${not.join(', ')} (Turf's alone)`, Boolean(FIN) && got.includes('propose_job_create') && !not.some(n => got.includes(n)), got);
    else if (!want.length) ok(`${label}: none of these tools (each one a level 3 has)`, Boolean(FIN) && mine.length === 0, got);
    else ok(`${label}: ${want.join(', ')}`, want.every(n => got.includes(n)), got);
  }
  const before = ['doc', 'po', 'procurement', 'supplier-contact', 'deadline', 'equipment-hours', 'custom-report', 'report-contact', 'branding', 'lists', 'crm', 'cs-template', 'scale', 'job', 'conschedule'];
  await askTurn('turf.admin', { message: 'set the bonus overhead to 8%', renders: CONSOLE, listens: before, turnId: turnId() });
  const shut = offered();
  await askTurn('turf.admin', { message: 'set the bonus overhead to 8%', renders: CONSOLE, listens: before.concat(['fin-settings']), turnId: turnId() });
  ok('a panel on a page that does not list fin-settings (a page from before G5): no bonus tool; the same page listing it: offered', !shut.includes(B) && offered().includes(B), [shut, offered()]);
  await askTurn('turf.admin', { message: 'archive the Willow Bend Fields job', renders: CONSOLE, listens: before, turnId: turnId() });
  ok('…a page listing job: the archive tool (records job)', offered().includes(A), offered());
  script = null;
}

// ── The division asked; an archive's own name; the index's shapes; the stale and Exists edges ──

const newRec = id => JOBS._g5.newJobRecord(id, { 'project-name': 'Hand Made ' + id });
async function askedAndEdges() {
  section('The division asked of a login that may add a job, or set the bonus figures, in more than one division (the question shown, never the hidden card)');
  await seedAll();
  const FOUR = ['Turf Management', 'Paving', 'Kiewit Pinetree', 'Kiewit Mansio'];
  for (const [tool, input, message, what] of [
    ['propose_job_create', { project_name: 'Hazel Point Park' }, 'create a new job called Hazel Point Park', 'job.create'],
    ['propose_bonus_figures', { overhead: '8' }, 'set the bonus overhead to 8', 'fin.bonus'],
  ]) {
    const p = await propose('all.admin', tool, input, { message });
    const n = p.card && p.card.needs;
    ok(`${what}, an admin of all four, no division named: asked "Which division is the job in?", the four to pick from`, Boolean(p.card) && p.card.status === 'needs'
      && n && n.question === 'Which division is the job in?' && same((n.choices || []).map(c => c.label), FOUR), p.card && { status: p.card.status, title: p.card.title, needs: n });
    ok('…the model told to ask that question, not "not available at your level"', /Which division is the job in\?/.test(p.modelText || '') && !/not available at your level/.test(p.modelText || ''), p.modelText);
    const asL2 = p.card ? preview.filterCard(p.card, await authzOf('turf.level2')) : null;
    ok('…the same question read by a login that may do it nowhere (Turf level 2): the hidden card, no choices', Boolean(asL2) && /^A change card you made in/.test(asL2.title || '')
      && !((asL2.needs && asL2.needs.choices) || []).length, asL2 && { title: asL2.title, needs: asL2.needs });
  }

  section('An archive confirmed, its answer lost, and the job archived on a page meanwhile under another name: not this card\'s');
  await seedAll();
  let p = await propose('turf.level3', 'propose_job_archive', { job: 'Willow Bend Fields' }, { message: 'archive the Willow Bend Fields job' });
  ok('(setup) an archive card at Turf level 3', isCard(p), p.error || p.refused || p.needs);
  // Its confirm took the card and died before its write; a page archives the job meanwhile.
  if (isCard(p)) await q("UPDATE mathis_actions SET status = 'executing', confirmed_at = NOW() - INTERVAL '2 hours' WHERE id = $1", [p.card.id]);
  let pg = await pagePut('turf.admin', jobKey('turf', 'g5j1'), Object.assign(WILLOW(), { archived: true, archivedAt: new Date().toISOString(), archivedBy: 'Page Person' }));
  await quiet(() => actions.execute.sweep(pool_sql));
  let st = isCard(p) ? (await q('SELECT status FROM mathis_actions WHERE id = $1', [p.card.id]))[0] : null;
  ok('the sweep: the card is not done (the archive is Page Person\'s), the record as the page saved it', pg.statusCode === 200 && Boolean(st) && st.status !== 'done'
    && (await job('turf', 'g5j1')).archivedBy === 'Page Person', [pg.statusCode, st]);
  p = await propose('turf.level3', 'propose_job_restore', { job: 'Willow Bend Fields' }, { message: 'restore the Willow Bend Fields job' });
  if (isCard(p)) await q("UPDATE mathis_actions SET status = 'executing', confirmed_at = NOW() - INTERVAL '2 hours' WHERE id = $1", [p.card.id]);
  // This time the card's own write landed (under its login's name) before its answer was lost.
  pg = await pagePut('turf.level3', jobKey('turf', 'g5j1'), Object.assign(await job('turf', 'g5j1'), { archived: false, restoredAt: new Date().toISOString(), restoredBy: 'turf.level3' }));
  await quiet(() => actions.execute.sweep(pool_sql));
  st = isCard(p) ? (await q('SELECT status FROM mathis_actions WHERE id = $1', [p.card.id]))[0] : null;
  ok('…a restore card whose own write landed (its login\'s name): done by the sweep', isCard(p) && pg.statusCode === 200 && Boolean(st) && st.status === 'done', [p.error || p.refused, pg.statusCode, st]);

  section('An archive from chat where Turf\'s index is still a bare list of ids: refiled as the page saves one');
  await seedAll();
  await seedKey(idxKey('turf'), ['g5j1', 'g5j2', 'g5j3']);
  p = await propose('turf.level3', 'propose_job_archive', { job: 'Willow Bend Fields' }, { message: 'archive the Willow Bend Fields job' });
  let c = isCard(p) ? await confirm('turf.level3', p.card) : null;
  let ix = await idx('turf');
  ok('archived; the index now { ids: [g5j2, g5j3], archived: [g5j1], _ts } (off the list, on the archived list)', done(c) && Boolean(ix) && !Array.isArray(ix)
    && same(ix.ids, ['g5j2', 'g5j3']) && same(ix.archived, ['g5j1']) && Number.isInteger(ix._ts) && ix._ts > 0, [statusOfC(c), ix]);
  const u = isCard(p) ? await undoAll('turf.level3', p.card) : { offered: false };
  ix = await idx('turf');
  ok('…its Undo: back on the list, off the archived list', u.offered && done(u.c) && same(ix.ids, ['g5j2', 'g5j3', 'g5j1']) && same(ix.archived, []), [u.u && u.u.body, ix]);

  section('An archive card made stale by a share of a combined invoice given to the job meanwhile');
  await seedAll();
  p = await propose('turf.level3', 'propose_job_archive', { job: 'Willow Bend Fields' }, { message: 'archive the Willow Bend Fields job' });
  pg = await pagePut('turf.level3', jobKey('turf', 'g5j1'), Object.assign(WILLOW(), { invoices: [{ id: 'i9', number: '1009', amount: '100', combo: { id: 'cmb2', jobs: ['g5j1', 'g5j2'] } }] }));
  c = isCard(p) ? await confirm('turf.level3', p.card) : null;
  ok('stale ("…archived, restored or given combined invoices since this card was made"), not archived, the share kept', pg.statusCode === 200 && statusOfC(c) === 'stale'
    && /given combined invoices since this card was made/.test(flat(c.body.card.result)) && (await job('turf', 'g5j1')).archived !== true
    && ((await job('turf', 'g5j1')).invoices || []).length === 1, [pg.statusCode, statusOfC(c), c && c.body && c.body.card && c.body.card.result]);

  section('The create knob: a key holding a deleted job\'s null, and an index stamped ahead of the clock');
  await seedAll();
  await seedKey(jobKey('paving', 'g5d0'), null);
  const was = await idx('paving');
  let a = await mathisCall('paving.admin', 'PUT', jobKey('paving', 'g5d0'), { value: Object.assign(newRec('g5d0')) }, { create: true });
  ok('a create under a deleted job\'s key: 409 Exists, the key still null, the index as it was (the id not listed)', a.status === 409 && a.body.error === 'Exists'
    && (await job('paving', 'g5d0')) === null && same(await idx('paving'), was), [a.status, a.body, await idx('paving')]);
  await seedKey(idxKey('kiewit'), { ids: ['g5j1'], _ts: 99999999999999 });
  a = await mathisCall('kiewit.admin', 'PUT', jobKey('kiewit', 'g5t1'), { value: newRec('g5t1') }, { create: true });
  ok('an index stamped ahead of the clock (99999999999999): listed, the stamp one past it', a.status === 200 && same((await idx('kiewit')).ids, ['g5j1', 'g5t1'])
    && (await idx('kiewit'))._ts === 100000000000000, [a.status, await idx('kiewit')]);
}

async function phrases() {
  section('The phrases no job or bonus card is read from: a person\'s bonus, a job\'s other things, a read, another record, the Scheduler, a truck brought back');
  const fam = t => intent.readIntent(t).families;
  for (const t of ['set the crew bonus share to 40 percent', 'change the payroll bonus target to 10 percent']) {
    ok(`"${t}": not the bonus figures (a person's bonus)`, !fam(t).includes('bonus'), fam(t));
  }
  ok('"set the bonus share to 40 percent": the bonus figures', fam('set the bonus share to 40 percent').includes('bonus'), fam('set the bonus share to 40 percent'));
  for (const t of ['create a new job template', 'add a new job type', 'add a new project type', 'create a new project schedule',
    'make a new job chart of hours by week', 'create a new job in a table',
    'archive the Fall Protection document on the Elm Park job', 'create a new job PO for the Elm Park job', 'restore the deleted invoice on the Elm Park job',
    'create a new job estimate for the school district', 'create a new job safety analysis for the Elm Park crew', 'make a new job board post for a foreman opening',
    'create a new job description for the foreman role',
    'add a new job to the scheduler for Monday', 'add a new project to the crew scheduler next week',
    'bring the truck back to the yard for the Elm Park job', 'bring the mower back to the Elm Park job']) {
    ok(`"${t}": no job card read from it`, !fam(t).includes('job'), fam(t));
  }
  for (const t of ['create a new job called Elm Park', 'add a new project in Paving called Lot 4', 'set up a new job', 'bring the Maple job back',
    'bring back job 24-118', 'bring Maple Run Fields back on the job list', 'unarchive job 24-118', 'restore the Maple project']) {
    ok(`"${t}": a job's create, archive or restore`, fam(t).includes('job'), fam(t));
  }
}

// ── A new job, an archive or a restore beside a crew booking; an archive asked for a later day ──

const AT_CONFIRM = 'This change takes effect as soon as you confirm. Mathis cannot set it for a later day.';
async function besideBooking() {
  section('A new job, an archive or a restore asked with a crew booking: the job family beside the Scheduler\'s; the Scheduler\'s own words still none');
  const fam = t => intent.readIntent(t).families;
  // Before: the Scheduler's booking alone.
  for (const t of ['create a new job called Elm Park and book Pat Example on it tomorrow', 'restore job WB-404 and put Pat Example on it Monday',
    'archive the Willow Bend Fields job and take Pat Example off it tomorrow', 'unarchive job AG-909 and book Pat Example on it Monday',
    'bring the Aspen Gate Yard job back and book Pat Example on it Monday', 'restore the Aspen Gate Yard project and book Pat Example on it Monday']) {
    ok(`"${t}": the Scheduler's booking and a job's create, archive or restore`, same(fam(t), ['scheduler-booking', 'job']), fam(t));
  }
  // As before.
  for (const [t, want] of [
    ['add a new job to the scheduler for Monday', []], ['add a new project to the crew scheduler next week', ['scheduler-booking']],
    ['restore the booking for Pat Example on job WB-404 tomorrow', ['scheduler-booking']], ['schedule a new job for Monday', ['scheduler-booking']],
    ['restore the deleted invoice on the Elm Park job', ['invoice']], ['create a new job PO for the Elm Park job', []],
    ['archive the Fall Protection document on the Elm Park job and book Pat Example on it tomorrow', []],
  ]) ok(`(control) "${t}": ${want.length ? want.join(' and ') : 'no family'}, no job card read from it`, same(fam(t), want), fam(t));

  section('An archive or a restore asked for a later day: the card says it takes effect as soon as it is confirmed');
  for (const [user, tool, input, message, want] of [
    ['turf.level3', 'propose_job_archive', { job: 'WB-404' }, 'archive job WB-404 tomorrow', true],
    ['turf.level3', 'propose_job_archive', { job: 'Willow Bend Fields' }, 'archive the Willow Bend Fields job on 1/15', true],
    ['turf.admin', 'propose_job_restore', { job: 'Aspen Gate Yard' }, 'restore the Aspen Gate Yard job on Monday', true],
    ['turf.level3', 'propose_job_archive', { job: 'Willow Bend Fields' }, 'archive the Willow Bend Fields job', false],
    ['turf.level3', 'propose_job_archive', { job: 'Willow Bend Fields' }, 'archive the Willow Bend Fields job tonight', false],
    ['turf.admin', 'propose_job_restore', { job: 'Aspen Gate Yard' }, 'restore the Aspen Gate Yard job', false],
  ]) {
    await seedAll();
    const p = await propose(user, tool, input, { message });
    const seen = isCard(p) ? preview.filterCard(p.card, await authzOf(user)) : null;
    const text = seen ? sectionText(seen, 'afterwards') : '';
    ok(`${want ? '' : '(guard) '}${user} "${message}": ${want ? 'Afterwards says it takes effect as soon as it is confirmed' : 'no such line'}`,
      isCard(p) && text.includes(AT_CONFIRM) === want && /Undo for 24 hours/.test(text), p.error || p.refused || text);
    if (isCard(p)) await cancel(user, p.card);
  }

  section('A booking of a job named by its number, a new job\'s booking or crew, or the Scheduler named: no job card read from it; the line never from a job\'s name or an Undo');
  for (const t of ['restore job 7\'s booking for Pat Example', 'archive project 12\'s booking for Pat Example on Monday', 'create a new job booking for Pat Example tomorrow',
    'add a new job crew', 'add a new job to the scheduler and assign Pat Example to it Monday', 'restore job WB-404 to the scheduler and assign Pat Example to it tomorrow']) {
    ok(`(control) "${t}": the Scheduler's booking alone, as before`, same(fam(t), ['scheduler-booking']), fam(t));
  }
  // Willow Bend Fields renamed Sunday Park Fields 5/8 (a weekday and a date-like number in its name).
  const sunday = async () => { await seedAll(); await seedKey(jobKey('turf', 'g5j1'), Object.assign(WILLOW(), { 'project-name': 'Sunday Park Fields 5/8' })); };
  for (const [message, want] of [['archive the Sunday Park Fields 5/8 job', false], ['archive the Sunday Park Fields 5/8 job on Sunday', true]]) {
    await sunday();
    const p = await propose('turf.level3', 'propose_job_archive', { job: 'Sunday Park Fields 5/8' }, { message });
    const text = isCard(p) ? sectionText(preview.filterCard(p.card, await authzOf('turf.level3')), 'afterwards') : '';
    ok(`${want ? '' : '(guard) '}turf.level3 "${message}" (the job's own name holds Sunday and 5/8): ${want ? 'the line' : 'no line'}`,
      isCard(p) && text.includes(AT_CONFIRM) === want, p.error || p.refused || text);
    if (!want && isCard(p)) {
      const c = await confirm('turf.level3', p.card);
      const u = done(c) ? await undo('turf.level3', p.card) : null;
      const ut = isNewCard(u, p.card) ? sectionText(u.body.card, 'afterwards') : '';
      ok('(guard) …archived, its Undo card (a restore of "Sunday Park Fields 5/8"): no line', isNewCard(u, p.card) && /Sunday Park Fields 5\/8/.test(u.body.card.title || '')
        && Boolean(ut) && !ut.includes(AT_CONFIRM), [statusOfC(c), u && u.body]);
      if (isNewCard(u, p.card)) await cancel('turf.level3', Object.assign(u.body.card, { thread: p.card.thread }));
    } else if (isCard(p)) await cancel('turf.level3', p.card);
  }
}

const STEPS = [wiring, parity, handler, createCards, archiveCards, renamed, bonusCards, chat, askedAndEdges, phrases, besideBooking];
(async () => {
  try {
    await setUp();
    await seedAll();
    for (const f of (process.env.G5T_ONLY ? process.env.G5T_ONLY.split(',') : STEPS.map(s => s.name))) {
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
