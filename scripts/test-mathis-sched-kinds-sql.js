#!/usr/bin/env node
'use strict';
/**
 * Mathis change cards on the crew Scheduler (PR 7E G3: api/lib/mathis-actions/
 * kinds/sched-bookings.js), against a real Postgres: a person or machine
 * booked on a job and day (one or several days, or several on one job and
 * day), a booking changed or taken off, a job's site or shop time or note
 * line, and a saved crew made, changed or deleted; and the Undo of each.
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-mathis-sched-kinds-sql.js
 *      (schema applied: auth-schema.sql then neon-schema.sql)
 *
 * Driven through the real handlers, in-process: api/ai/mathis.js with a
 * stand-in model, api/ai/mathis-actions.js, the board (api/scheduler/board.js)
 * and the Scheduler's own endpoint (POST /api/data/<key>,
 * api/lib/scheduler-entries.js) with the neon driver swapped for this pool.
 * The stand-in model never reaches the network; the key below is a
 * placeholder the stub ignores.
 *
 * Covers T1 to T9 for every kind: who may, at each Scheduler level, and the
 * endpoint's own refusals; what each tier's card shows (no bid value, rate or
 * contact anywhere); the card equal to what is stored; stale cards, another
 * booking's write not stale, a write between the preflight and the write
 * answered from `expect`, a whole save's lease waited out; one write for a
 * double confirm, an interrupted attempt found by its receipt; Undo for 24
 * hours only while the record is as the card left it; which turns are
 * offered these tools; and the readers after Mathis's writes. And the
 * group's own six:
 *   1  a person kept off the Scheduler is refused at the confirm with the
 *      page's words; one with a day off not yet approved gets the page's
 *      warning on the card, and is booked;
 *   2  a crew delete's Undo puts it back with its members, and is withdrawn
 *      once the crew was put back and deleted again on the page;
 *   3  a booking the endpoint re-tags shows as a change of its cost code;
 *      its Undo sets the old code back and never deletes the other
 *      scheduler's booking; one the endpoint finds already there has no Undo;
 *   4  a person taken off with the machine they run: the card names it, the
 *      Undo puts back both;
 *   5  25 days on one card, the 13th refused by a rule at its write: the 12
 *      booked are put back and the card says so; a put-back that meets Busy
 *      ends the card partly done, with Retry undo;
 *   6  a booking and a note on one card: two requests, two rids, two
 *      receipts; a replay answered from both; the note sent on a Confirm
 *      again after the answer to the booking was lost.
 * And a guard that every kind, tool, family and intent reading before G3 is
 * as it was.
 *
 * Every person, machine, job, crew and day off is invented.
 */

const fs     = require('fs');
const path   = require('path');
const { yieldsToQuarryWords } = require('./lib/quarry-words-aside');
const Module = require('module');
const { execFileSync } = require('child_process');
const { Pool, types } = require('pg');
// A DATE as the serverless driver hands it to the handlers: 'YYYY-MM-DD'.
types.setTypeParser(1082, v => v);

const ROOT = path.resolve(__dirname, '..');
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'mathis-sched-kinds-secret';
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
// The module G3 adds: missing on the code before it, so each check that
// needs it fails there rather than the whole run.
const opt = p => { try { return require(path.join(ROOT, p)); } catch (err) { if (err.code === 'MODULE_NOT_FOUND') return null; throw err; } };
const actions  = require(path.join(ROOT, 'api/lib/mathis-actions'));
const registry = require(path.join(ROOT, 'api/lib/mathis-actions/registry.js'));
const rowKinds = require(path.join(ROOT, 'api/lib/mathis-actions/kinds'));
const intent   = require(path.join(ROOT, 'api/lib/mathis-actions/intent.js'));
const preview  = require(path.join(ROOT, 'api/lib/mathis-actions/preview.js'));
const invokeM  = require(path.join(ROOT, 'api/lib/mathis-actions/invoke.js'));
const common   = require(path.join(ROOT, 'api/lib/mathis-actions/kinds/common.js'));
const E        = require(path.join(ROOT, 'api/lib/blob-entries.js'));
const LE       = require(path.join(ROOT, 'api/lib/list-entries.js'));
const SE       = require(path.join(ROOT, 'api/lib/scheduler-entries.js'));
const SK       = opt('api/lib/mathis-actions/kinds/sched-bookings.js');
const mtools   = require(path.join(ROOT, 'api/lib/mathis-tools.js'));
const dataH    = require(path.join(ROOT, 'api/data/[key].js'));
const BOARD    = require(path.join(ROOT, 'api/scheduler/board.js'));
const PLANNING = require(path.join(ROOT, 'api/lib/mathis-data/planning.js'));
const DIGESTS  = require(path.join(ROOT, 'api/lib/mathis-digests.js'));
const officeTime = require(path.join(ROOT, 'api/lib/report-schedule-time.js'));
const actHandler = require(path.join(ROOT, 'api/ai/mathis-actions.js'));
const askHandler = require(path.join(ROOT, 'api/ai/mathis.js'));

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
const STAMPS = ['_c', '_t', '_l', '_r', '_a', '_ab'];
const bare = e => { const o = Object.assign({}, e); for (const k of STAMPS) delete o[k]; return o; };

const CO = 'MATHSCHTEST';
const S = key => `${CO}:${key}`;
const AK = 'fct_scheduler_assignments';
const CK = 'fct_scheduler_crews';
const TOKENS = {};
const IDS = {};
// The board books from the office's today on: every day here is after it.
const TODAY = officeTime.localDate(new Date(), 'America/New_York');
const addDays = (ds, n) => { const d = new Date(ds + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const D = n => addDays(TODAY, 10 + n);
// A day as a person types it ("1/14/2027").
const md = ds => { const [y, m, d] = ds.split('-').map(Number); return `${m}/${d}/${y}`; };
const monD = ds => SE.rules.shortDate(ds);

// One login per Scheduler level, a second level 2 (another scheduler), a
// sales and a no-access Scheduler setting, a login whose account role is
// admin and who holds no Scheduler role, a platform admin, and the field
// login whose time off is filed under it.
const PEOPLE = {
  's.level1': { roles: { scheduler: 'level1' } },
  's.level2': { roles: { scheduler: 'level2' } },
  's.other': { roles: { scheduler: 'level2' } },
  's.level3': { roles: { scheduler: 'level3' } },
  's.admin': { roles: { scheduler: 'admin' } },
  's.sales': { roles: { scheduler: 'sales', turf: 'level2' } },
  's.none': { roles: { scheduler: 'no_access', turf: 'admin' } },
  'role.admin': { roles: { turf: 'admin' }, role: 'admin' },
  // An old account: no role map at all, its account role admin, the Scheduler in its own division list.
  'legacy.admin': { roles: null, role: 'admin', divisions: ['turf', 'scheduler'] },
  'plat.a': { roles: null, platform: true },
  's.field': { roles: { timesheet: 'level1' } },
};
const CREW = ['Pat Example', 'Sam Sample', 'Lee Sample', 'Kim Placeholder', 'Dee Offlist', 'Max Vacation', 'Jo Pending', 'Ray Partday'];
const MACHINES = ['Test Loader 10', 'Test Roller 20'];
const EMP = {};
const J100 = { division: 'turf', id: 'tj100', name: 'Test Job 100' };
const J200 = { division: 'turf', id: 'tj200', name: 'Test Job 200' };
const bk = (id, resource, job, costCode = '', extra = {}) => Object.assign({ id, resource, kind: 'emp', division: job.division, jobId: job.id,
  jobName: job.name, costCode, half: false }, extra);
const mc = (id, machine, op, job, costCode = '', extra = {}) => Object.assign({ id, resource: machine, kind: 'equip', op, division: job.division,
  jobId: job.id, jobName: job.name, costCode, half: false }, extra);

async function cleanUp() {
  await q('DELETE FROM blob_write_leases WHERE key LIKE $1', [CO + ':%']).catch(() => {});
  for (const t of ['record_tombstones', 'record_tombstone_rejects', 'timesheet_entries', 'employees', 'equipment_list']) {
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

async function setUp() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Fieldline Scheduler Co', '{turf,scheduler}')", [CO]);
  for (const [username, p] of Object.entries(PEOPLE)) {
    const role = p.platform ? 'admin' : (p.role || 'level1');
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin, divisions)
                         VALUES ($1, $2, 'x', $3, $4, $5, $6) RETURNING id`,
      [username, CO, role, p.roles ? JSON.stringify(p.roles) : null, Boolean(p.platform), p.divisions || null]))[0].id;
    IDS[username] = id;
    TOKENS[username] = jwt.sign({ userId: id, username, name: username, companyCode: CO, role,
      divisionRoles: p.roles || undefined, isPlatformAdmin: Boolean(p.platform) }, process.env.JWT_SECRET);
  }
  for (const [i, name] of CREW.entries()) {
    EMP[name] = (await q('INSERT INTO employees (company_code, name, sort_order) VALUES ($1, $2, $3) RETURNING id', [CO, name, i]))[0].id;
  }
  for (const [i, name] of MACHINES.entries()) {
    await q('INSERT INTO equipment_list (company_code, name, unit_cost, sort_order, active) VALUES ($1, $2, 125, $3, TRUE)', [CO, name, i]);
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
    headers: { authorization: 'Bearer ' + TOKENS[as || 's.admin'], 'x-fct-page-rev': String(rev || '1') } };
  await h(req, res);
  return res;
}
const act = (method, url, body, as) => call(actHandler, method, url, body, as);
let ridN = 0;
const pageRid = () => `page${process.pid}.${++ridN}`;
// The Scheduler page's own requests (build 1): one change, with its rid.
const pagePost = (as, key, body) => quiet(() => call(dataH, 'POST', `/api/data/${key}?key=${key}`, Object.assign({ rid: pageRid() }, body), as));
const pool_sql = makeSql(pool);

const seedKey = (key, value, ago = '1 minute') => q(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, clock_timestamp() - $3::interval)
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`, [S(key), JSON.stringify(value), ago]);
const blob = async key => { const r = await q('SELECT value FROM app_data WHERE key = $1', [S(key)]); return r.length ? r[0].value : undefined; };
const bookings = async () => {
  const v = await blob(AK);
  const out = [];
  const map = v && v.assignments && typeof v.assignments === 'object' ? v.assignments : {};
  for (const d of Object.keys(map)) for (const b of map[d] || []) out.push(Object.assign({ _d: d }, b));
  return out;
};
const byId = async id => (await bookings()).find(b => b.id === id) || null;
const onDay = async (date, resource) => (await bookings()).filter(b => b._d === date && (!resource || b.resource === resource));
const timeAt = async (date, key) => { const v = await blob(AK); return v && v.siteTimes && v.siteTimes[date] ? v.siteTimes[date][key] : undefined; };
const crews = async () => { const v = await blob(CK); return v && Array.isArray(v.crews) ? v.crews : []; };
const crewNamed = async name => (await crews()).find(c => c.name === name) || null;
const tombOf = async (kind, scope, id) => (await q('SELECT * FROM record_tombstones WHERE company_code = $1 AND kind = $2 AND scope = $3 AND record_id = $4',
  [CO, kind, scope, id]))[0];
const receiptOf = async (kind, rid) => (await q('SELECT * FROM record_tombstones WHERE company_code = $1 AND kind = $2 AND record_id = $3', [CO, kind, rid]))[0];
const isWrite = t => /WITH s AS \(/.test(t) && /blob_write_leases/.test(t) && /INSERT INTO app_data/.test(t);
const writes = () => statements.filter(s => isWrite(s.text)).length;

async function authzOf(user) {
  const payload = await auth.requireAuth({ headers: { authorization: 'Bearer ' + TOKENS[user] } }, fakeRes());
  return mctx.authzFrom(payload);
}
async function newThread(user) {
  return Number((await q("INSERT INTO mathis_threads (company_code, user_id, division) VALUES ($1, $2, 'all') RETURNING id", [CO, IDS[user]]))[0].id);
}
let turnSeq = 0;
const turnId = () => `g3t-${Date.now().toString(36)}-${++turnSeq}`;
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
    message: o.message, today: o.today || TODAY, attachments: [], openNeeds, multi: o.multi !== false,
  }, tool, input));
  return Object.assign(out, { thread });
}
const M18 = ['files', 'multi'];
const confirm = (user, card, extra) => quiet(() => act('POST', '/api/ai/mathis-actions', Object.assign({ op: 'confirm', id: card.id, thread: card.thread, caps: M18 }, extra || {}), user));
const undo = (user, card) => quiet(() => act('POST', '/api/ai/mathis-actions', { op: 'undo', id: card.id, thread: card.thread, caps: M18 }, user));
const cancel = (user, card) => (card ? quiet(() => act('POST', '/api/ai/mathis-actions', { op: 'cancel', id: card.id, thread: card.thread, caps: M18 }, user)) : null);
async function logOf(id) { return q('SELECT event, seq, user_id, username, division, detail FROM mathis_action_log WHERE action_id = $1 ORDER BY id', [id]); }
async function itemsOf(id) { return q('SELECT * FROM mathis_action_items WHERE action_id = $1 ORDER BY seq', [id]); }
async function setRoles(user, roles) { await q('UPDATE users SET division_roles = $1 WHERE id = $2', [JSON.stringify(roles), IDS[user]]); }
async function age(card, hours) { await q('UPDATE mathis_actions SET finished_at = NOW() - make_interval(hours => $2::int) WHERE id = $1', [card.id, hours]); }
const rowsOf = card => (card.blocks || []).flatMap(b => b.rows || []);
const rowOf = (card, key) => rowsOf(card).find(r => r.key === key) || null;
const shown = card => flat({ blocks: card.blocks, sections: card.sections, notes: card.notes, warnings: card.warnings, confirm: card.confirm, title: card.title, summary: card.summary });
const undoOffered = c => Boolean(c && c.body && c.body.card && c.body.card.result && c.body.card.result.undo && c.body.card.result.undo.offered);
const done = c => Boolean(c && c.body && c.body.card && c.body.card.status === 'done');
const statusOfC = c => (c && c.body && c.body.card ? c.body.card.status : (c && c.body && c.body.error));
const resultOf = c => (c && c.body && c.body.card && c.body.card.result) || {};
const isCard = r => Boolean(r && r.card && r.card.status === 'proposed');
const withThread = (uc, card) => { if (uc) uc.thread = card.thread; return uc; };

// ── The records ─────────────────────────────────────────────────────────────

const OFF = { people: { 'dee offlist': { at: '2026-01-01', by: 's.admin' } } };
// A job and its cost codes (with a bid value the page's pace reads, never a card).
const JOB = (id, name, number, items) => ({ id, 'project-name': name, 'job-number': number, status: 'In Progress',
  bidItems: items.map(([cost, unitCost]) => ({ cost_code: cost, sub_code: '01', description: `Item ${cost}`, quantity: 1000, unit: 'SF', unit_cost: unitCost })) });
async function offDay(name, date, status, type, hours) {
  await q(`INSERT INTO timesheet_entries (company_code, user_id, username, employee_id, entry_type, work_date, status, time_off_type, time_off_hours)
           VALUES ($1, $2, 's.field', $3, 'time_off', $4::date, $5, $6, $7)`, [CO, IDS['s.field'], EMP[name], date, status, type, hours]);
}
const BASE_ASSIGN = () => ({ version: 1, assignments: { [D(3)]: [bk('sb1', 'Lee Sample', J100, '100')] }, siteTimes: {} });
const BASE_CREWS = () => ({ version: 1, crews: [{ id: 'cS1', name: 'Test Crew South', members: [{ name: 'Kim Placeholder', kind: 'emp' }, { name: 'Lee Sample', kind: 'emp' }] }] });
async function seedAll() {
  await q('DELETE FROM blob_write_leases WHERE key LIKE $1', [CO + ':%']).catch(() => {});
  await q('DELETE FROM record_tombstones WHERE company_code = $1', [CO]);
  await q('DELETE FROM timesheet_entries WHERE company_code = $1', [CO]);
  await seedKey('fct_projects_index', { ids: ['tj100', 'tj200'], _ts: 1 });
  await seedKey('fct_project_tj100', JOB('tj100', 'Test Job 100', 'TJ-100', [['100', 7], ['200', 9]]));
  await seedKey('fct_project_tj200', JOB('tj200', 'Test Job 200', 'TJ-200', [['300', 11]]));
  // A haul on the dispatch board: its customer is a trucking job on the board.
  await seedKey('fct_trucking_schedule', { version: 1, assignments: { [D(2)]: [{ id: 'h1', driver: 'Sam Sample', project: 'Test Haul Customer', customer: 'Test Haul Customer',
    unit: 'T1', start: '06:00', end: '14:00', material: 'Stone', notes: '' }] }, hidden: [], deleted: {} });
  await seedKey('fct_off_scheduler', OFF);
  await seedKey(AK, BASE_ASSIGN());
  await seedKey(CK, BASE_CREWS());
  // Max is approved off a whole day; Jo asked for the same day, not yet
  // answered; Ray is approved off 4 hours of it.
  await offDay('Max Vacation', D(1), 'approved', 'vacation', null);
  await offDay('Jo Pending', D(1), 'submitted', 'vacation', null);
  await offDay('Ray Partday', D(1), 'approved', 'sick', 4);
}

// ── Wiring ──────────────────────────────────────────────────────────────────

const G3_KINDS = ['sched.booking.create-edit', 'sched.booking.delete', 'sched.booking.restore', 'sched.sitetimes.notes',
  'sched.crews.create-edit', 'sched.crews.delete', 'sched.crews.restore'];
const BOOK = 'propose_sched_booking', BDEL = 'propose_sched_booking_delete', TIME = 'propose_sched_time', CREWT = 'propose_sched_crew', CDEL = 'propose_sched_crew_delete';
const G3_TOOLS = { [BOOK]: 'sched.booking.create-edit', [BDEL]: 'sched.booking.delete', [TIME]: 'sched.sitetimes.notes', [CREWT]: 'sched.crews.create-edit', [CDEL]: 'sched.crews.delete' };

async function wiring() {
  section('Wiring: the G3 kinds and tools');
  ok('kinds/sched-bookings.js is registered: every G3 kind is a row kind', Boolean(SK) && G3_KINDS.every(k => rowKinds.isRowKind(k)), G3_KINDS.filter(k => !rowKinds.isRowKind(k)));
  ok('…each of family scheduler-booking, in the Scheduler; bookings, times and notes record sched-booking, crews crew', G3_KINDS.every(k => rowKinds.isRowKind(k)
    && rowKinds.spec(k).family === 'scheduler-booking' && rowKinds.spec(k).records === (k.startsWith('sched.crews.') ? 'crew' : 'sched-booking')));
  ok('…the pages listen for both (the console\'s record kinds hold them), each with its words for the panel', ['sched-booking', 'crew'].every(k => registry.RECORDS_KINDS.includes(k)
    && typeof mtools.LISTEN_LABEL[k] === 'string'), [registry.RECORDS_KINDS, mtools.LISTEN_LABEL['sched-booking'], mtools.LISTEN_LABEL.crew]);
  const tools = registry.ROW_TOOLS.filter(t => G3_TOOLS[t.name]);
  ok('five tools, each for its kind, homed in the Scheduler', tools.length === 5 && tools.every(t => t.kind === G3_TOOLS[t.name] && (t.homes || [t.home]).join() === 'scheduler'),
    tools.map(t => [t.name, t.kind, t.homes || t.home]));
  ok('…only the two deletes are red (typed)', tools.every(t => t.danger === /_delete$/.test(t.name)) && registry.DANGER.has('sched.booking.delete')
    && registry.DANGER.has('sched.crews.delete') && !registry.DANGER.has('sched.booking.create-edit') && !registry.DANGER.has('sched.crews.create-edit'));
  ok('…the restores have no tool of their own (an Undo only); no haul kind', !registry.ROW_TOOLS.some(t => /restore/.test(t.kind) && /^sched\./.test(t.kind))
    && !Object.keys(rowKinds.KINDS).some(k => /trucking|haul/.test(k) && /^sched\./.test(k)));
  ok('…the delete kinds the intent gate knows hold both deletes', intent.DELETE_KINDS.includes('sched.booking.delete') && intent.DELETE_KINDS.includes('sched.crews.delete'));
  const multi = G3_KINDS.filter(k => rowKinds.isRowKind(k) && rowKinds.spec(k).multi);
  ok('…only a booking\'s card is several records (at most 25); its tool takes a list of people and machines and of days',
    same(multi, ['sched.booking.create-edit']) && rowKinds.spec('sched.booking.create-edit').multi.max === 25
    && ['resources', 'dates'].every(p => (registry.ROW_TOOLS.find(t => t.name === BOOK).schema().properties[p] || {}).maxItems === 25), multi);
  ok('no tool takes a rate, an amount or a contact', tools.every(t => !/rate|amount|cost(?!_code)|price|phone|email|\$/i.test(Object.keys(t.schema().properties).join(' '))));
}

// ── T1: who may, at each Scheduler level ────────────────────────────────────

const ASKS = {
  [BOOK]: () => [{ resource: 'Pat Example', job: 'Test Job 100', date: D(0), cost_code: '100' }, `book Pat Example on Test Job 100 cost code 100 on ${md(D(0))}`],
  [BDEL]: () => [{ resource: 'Lee Sample', date: D(3) }, `remove Lee Sample's booking on ${md(D(3))}`],
  [TIME]: () => [{ job: 'Test Job 100', date: D(0), what: 'site', value: '6:30' }, `set the site time for Test Job 100 on ${md(D(0))} to 6:30`],
  [CREWT]: () => [{ name: 'Test Crew North', members: ['Pat Example', 'Sam Sample'] }, 'make a crew called Test Crew North with Pat Example and Sam Sample'],
  [CDEL]: () => [{ crew: 'Test Crew South' }, 'delete the Test Crew South crew'],
};
const BOOK_MAY = ['s.level2', 's.other', 's.level3', 's.admin', 'plat.a'];
const CREW_MAY = ['s.level3', 's.admin', 'plat.a'];
const MAY = { [BOOK]: BOOK_MAY, [BDEL]: BOOK_MAY, [TIME]: BOOK_MAY, [CREWT]: CREW_MAY, [CDEL]: CREW_MAY };
const WHO = ['s.level1', 's.level2', 's.level3', 's.admin', 'plat.a', 's.sales', 's.none', 'role.admin', 'legacy.admin'];

async function whoMay() {
  section('T1: who may, at each Scheduler level (a card, or refused before any card)');
  await seedAll();
  for (const tool of Object.keys(ASKS)) {
    for (const user of WHO) {
      const [input, message] = ASKS[tool]();
      const r = await propose(user, tool, input, { message });
      const may = MAY[tool].includes(user);
      if (may) ok(`${tool}: ${user} gets a card`, isCard(r), r.error || (r.card && r.card.status));
      else ok(`${tool}: ${user} is refused, nothing of the record named`, !r.card && typeof r.error === 'string'
        && !/Lee Sample|Test Crew South|Test Job 100/.test(r.error), r.error || (r.card && r.card.status));
      if (r.card) await cancel(user, r.card);
    }
  }
  section('T1: the endpoint refuses the same calls by its own levels');
  const add = { op: 'add', date: D(5), booking: { resource: 'Pat Example', kind: 'emp', division: 'turf', jobId: 'tj100', jobName: 'Test Job 100', costCode: '', half: false } };
  for (const [user, want] of [['s.level1', 403], ['s.sales', 403], ['s.none', 403], ['role.admin', 403], ['s.level2', 200]]) {
    const r = await pagePost(user, AK, Object.assign({}, add, { id: `ep${user.replace(/\W/g, '')}` }));
    ok(`a booking POSTed by ${user}: ${want}`, r.statusCode === want, [r.statusCode, r.body]);
  }
  const crew = { op: 'add', id: 'cEP1', crew: { name: 'Test Crew Endpoint', members: [{ name: 'Pat Example', kind: 'emp' }] } };
  for (const [user, want] of [['s.level2', 403], ['s.level1', 403], ['s.level3', 200]]) {
    const r = await pagePost(user, CK, user === 's.level3' ? crew : Object.assign({}, crew, { id: 'cEP0', crew: Object.assign({}, crew.crew, { name: 'Test Crew X' }) }));
    ok(`a crew POSTed by ${user}: ${want}`, r.statusCode === want, [r.statusCode, r.body]);
  }
  // A Mathis rid from a page is refused (only a Mathis call may carry one).
  const r = await quiet(() => call(dataH, 'POST', `/api/data/${AK}?key=${AK}`, Object.assign({ rid: `mathis.${'0'.repeat(32)}` }, add, { id: 'epM' }), 's.level2'));
  ok('a page sending a mathis. rid: refused', r.statusCode >= 400 && !(await byId('epM')), [r.statusCode, r.body]);
}

// ── T2 and T3: what a card shows, and what is stored ────────────────────────

const MONEY = /\$|\b7000\b|\b9000\b|\b11000\b|\bbid\b|\brate\b|\bunit cost\b|\bphone\b|\bemail\b|\b125\b/i;
async function cards() {
  section('T2: a booking card at level 2: the day, who, the job by name and number, the cost code, a half day; nothing else');
  await seedAll();
  let p = await propose('s.level2', BOOK, { resource: 'Pat Example', job: 'TJ-100', date: D(0), cost_code: '100', half: true },
    { message: `book Pat Example on TJ-100 cost code 100 for a half day on ${md(D(0))}` });
  ok('a card', isCard(p), p.error);
  if (!isCard(p)) return;
  const keys = rowsOf(p.card).map(r => r.key);
  ok('its rows: date, resource, job, cost code, half day', same(keys, ['date', 'resource', 'job', 'cost_code', 'half_day']), keys);
  ok('…the job by its name and number, the day as the page writes it', rowOf(p.card, 'job').after === 'Test Job 100 (TJ-100) \u00b7 Turf'
    && rowOf(p.card, 'date').after.endsWith(monD(D(0))) && rowOf(p.card, 'half_day').after === 'Yes', rowsOf(p.card));
  ok('no bid value, rate, unit cost or contact anywhere on it', !MONEY.test(shown(p.card)), shown(p.card));
  ok('green: not red, nothing typed', !p.card.danger && !(p.card.confirm && p.card.confirm.typed), p.card.confirm);
  let c = await confirm('s.level2', p.card);
  const stored = (await onDay(D(0), 'Pat Example'))[0];
  section('T3: what is stored is what the card said');
  ok('done; one booking stored as the card said (Pat Example, Test Job 100, code 100, a half day)', done(c) && stored && stored.jobId === 'tj100'
    && stored.costCode === '100' && stored.half === true && stored.kind === 'emp' && stored.jobName === 'Test Job 100', [statusOfC(c), stored]);
  ok('…its id the card\'s own (the record it named), stamped by the endpoint', stored && `booking:${stored.id}` === (await itemsOf(p.card.id))[0].record_id
    && typeof stored._c === 'string' && typeof stored._l === 'string', stored);
  ok('…and the answer, the Afterwards lines and the change log carry no money', !MONEY.test(flat(resultOf(c))) && !MONEY.test(flat(await logOf(p.card.id))), resultOf(c));
  const touched = resultOf(c).touched;
  ok('the console is told what changed: sched-booking in the Scheduler, its id', touched && touched.kind === 'sched-booking' && same(touched.divisions, ['scheduler'])
    && touched.ids.includes(stored && stored.id), touched);

  section('T2: a lower tier reading a higher tier\'s card sees nothing of it');
  const l1 = await authzOf('s.level1');
  ok('a level 1 reads the level 2 booking card as hidden', preview.cardHidden(c.body.card, l1) && !/Pat Example/.test(flat(preview.filterCard(c.body.card, l1))));
  p = await propose('s.level3', CREWT, { name: 'Test Crew North', members: ['Pat Example', 'Test Loader 10'] }, { message: 'make a crew called Test Crew North with Pat Example and Test Loader 10' });
  ok('a crew card at level 3: its name and members, nothing else', isCard(p) && same(rowsOf(p.card).map(r => r.key), ['crew', 'members'])
    && rowOf(p.card, 'members').after === 'Pat Example, Test Loader 10 (machine)' && !MONEY.test(shown(p.card)), p.error || rowsOf(p.card));
  if (!isCard(p)) return;
  const l2 = await authzOf('s.level2');
  ok('…read by a level 2: hidden', preview.cardHidden(p.card, l2) && !/Test Crew North/.test(flat(preview.filterCard(p.card, l2))));
  c = await confirm('s.level3', p.card);
  const north = await crewNamed('Test Crew North');
  ok('confirmed: the crew stored with the card\'s name and members', done(c) && north && same(north.members, [{ name: 'Pat Example', kind: 'emp' }, { name: 'Test Loader 10', kind: 'equip' }])
    && /^c[0-9a-f]{12}$/.test(north.id), [statusOfC(c), north]);
  ok('…the console is told: crew in the Scheduler', resultOf(c).touched && resultOf(c).touched.kind === 'crew' && resultOf(c).touched.ids.includes(north && north.id), resultOf(c).touched);

  section('T2/T3: a site time, a shop time and a note line');
  p = await propose('s.level2', TIME, { job: 'Test Job 100', date: D(0), what: 'shop', value: '5:45 am' }, { message: `set the shop time for Test Job 100 on ${md(D(0))} to 5:45 am` });
  ok('a shop time card: the day, the job, the time (05:45, from None)', isCard(p) && rowOf(p.card, 'value') && rowOf(p.card, 'value').after === '05:45'
    && rowOf(p.card, 'value').before === 'None', p.error || rowsOf(p.card));
  c = isCard(p) ? await confirm('s.level2', p.card) : null;
  ok('…stored under the page\'s own key (shop\u00a6turf::tj100)', done(c) && (await timeAt(D(0), 'shop\u00a6turf::tj100')) === '05:45', [statusOfC(c), await blob(AK)]);
  p = await propose('s.level2', TIME, { job: 'Test Job 100', date: D(0), what: 'note', line: 2, value: 'Gate code at the trailer' },
    { message: `put note line 2 on Test Job 100 on ${md(D(0))}: Gate code at the trailer` });
  c = isCard(p) ? await confirm('s.level2', p.card) : null;
  ok('a note line 2: stored under note2\u00a6turf::tj100, the user\'s words', done(c) && (await timeAt(D(0), 'note2\u00a6turf::tj100')) === 'Gate code at the trailer', [p.error, statusOfC(c)]);
  p = await propose('s.level2', TIME, { job: 'Test Job 100', date: D(0), what: 'site', value: '6:30 pm' }, { message: `set the site time on Test Job 100 to 6:30 pm on ${md(D(0))}` });
  ok('an evening time ("6:30 pm"): 18:30 on the card', isCard(p) && rowOf(p.card, 'value') && rowOf(p.card, 'value').after === '18:30', p.error || (p.card && rowsOf(p.card)));
  if (p.card) await cancel('s.level2', p.card);
  p = await propose('s.level2', TIME, { job: 'Test Job 100', date: D(0), what: 'site', value: '7' }, { message: `set the site time on Test Job 100 to 6 on ${md(D(0))}` });
  ok('a time the user did not type (the 7 of a year is not a time): no card', !isCard(p) && /own time/.test(p.error || ''), p.error);
  p = await propose('s.level2', TIME, { job: 'Test Job 100', date: D(0), what: 'note', line: 4, value: 'Gate code at the trailer' },
    { message: `put note line 4 on Test Job 100 on ${md(D(0))}: Gate code at the trailer` });
  ok('a note line 4: no card (a job has three), never line 1 instead', !isCard(p) && /1, 2 or 3/.test(p.error || ''), p.error || (p.card && rowsOf(p.card)));
  p = await propose('s.level2', TIME, { job: 'Test Job 100', date: D(0), what: 'shop', clear: true }, { message: `clear the shop time on Test Job 100 on ${md(D(0))}` });
  c = isCard(p) ? await confirm('s.level2', p.card) : null;
  ok('a time cleared: gone from the day', done(c) && (await timeAt(D(0), 'shop\u00a6turf::tj100')) === undefined, [p.error, statusOfC(c)]);

  section('T2: a booking is refused before any card where the page refuses it');
  p = await propose('s.level2', BOOK, { resource: 'Sam Sample', job: 'Test Haul Customer', date: D(2) }, { message: `put Sam Sample on Test Haul Customer on ${md(D(2))}` });
  ok('a trucking job: "Hauls are changed on the dispatch board."', !isCard(p) && /Hauls are changed on the dispatch board/.test(p.error || ''), p.error || (p.card && p.card.status));
  p = await propose('s.level2', BOOK, { resource: 'Pat Example', job: 'Test Job 100', date: addDays(TODAY, -2) }, { message: `book Pat Example on Test Job 100 on ${md(addDays(TODAY, -2))}` });
  ok('a day before today: refused, the Scheduler books from today on', !isCard(p) && /past/.test(p.error || ''), p.error);
  p = await propose('s.level2', BOOK, { resource: 'Test Loader 10', job: 'Test Job 200', date: D(6), operator: 'Kim Placeholder' },
    { message: `put Test Loader 10 on Test Job 200 on ${md(D(6))} run by Kim Placeholder` });
  ok('a machine whose operator is not on that job that day: refused in the page\'s words', !isCard(p) && /goes on a job with Kim Placeholder/.test(p.error || ''), p.error);
  p = await propose('s.level2', BOOK, { resource: 'Pat Example', job: 'Test Job 100', date: D(0), cost_code: '999' }, { message: `book Pat Example on Test Job 100 cost code 999 on ${md(D(0))}` });
  ok('a cost code the job does not have: asked which of its codes (100, 200)', p.card && p.card.status === 'needs' && same((p.card.needs.choices || []).map(x => x.label), ['100', '200']),
    p.error || (p.card && p.card.needs));
  if (p.card) await cancel('s.level2', p.card);
}

// ── 7E G3 test 1: a kept-off person, an approved day off, a pending one ─────

async function rules() {
  section('G3 test 1: the page\'s rules, at the card and again at the confirm');
  await seedAll();
  let p = await propose('s.level2', BOOK, { resource: 'Dee Offlist', job: 'Test Job 100', date: D(0) }, { message: `book Dee Offlist on Test Job 100 on ${md(D(0))}` });
  ok('a person kept off the Scheduler: no card, the page\'s words', !isCard(p) && (p.error || '').includes('Dee Offlist is off the Scheduler (Manage System \u2192 Scheduler)'), p.error);
  p = await propose('s.level2', BOOK, { resource: 'Max Vacation', job: 'Test Job 100', date: D(1) }, { message: `book Max Vacation on Test Job 100 on ${md(D(1))}` });
  ok('a person approved off the whole day: no card, the page\'s words', !isCard(p) && (p.error || '').includes(`Max Vacation is approved off ${monD(D(1))}`), p.error);
  p = await propose('s.level2', BOOK, { resource: 'Kim Placeholder', job: 'Test Job 100', date: D(4) }, { message: `book Kim Placeholder on Test Job 100 on ${md(D(4))}` });
  ok('(setup) a card for Kim Placeholder', isCard(p), p.error);
  // An admin keeps Kim off the Scheduler before the card is confirmed.
  await seedKey('fct_off_scheduler', { people: Object.assign({}, OFF.people, { 'kim placeholder': { at: '2026-01-02', by: 's.admin' } }) });
  const w0 = writes();
  let c = isCard(p) ? await confirm('s.level2', p.card) : null;
  ok('kept off since: refused at the confirm with the page\'s words, nothing written', statusOfC(c) === 'refused'
    && (resultOf(c).message || '').includes('Kim Placeholder is off the Scheduler (Manage System \u2192 Scheduler)') && writes() === w0
    && !(await onDay(D(4), 'Kim Placeholder')).length, [statusOfC(c), resultOf(c).message]);
  await seedKey('fct_off_scheduler', OFF);
  // Approved off since the card was made: refused the same way.
  p = await propose('s.level2', BOOK, { resource: 'Lee Sample', job: 'Test Job 200', date: D(7) }, { message: `book Lee Sample on Test Job 200 on ${md(D(7))}` });
  await offDay('Lee Sample', D(7), 'approved', 'vacation', null);
  c = isCard(p) ? await confirm('s.level2', p.card) : null;
  ok('approved off the whole day since: refused at the confirm, the page\'s words', statusOfC(c) === 'refused'
    && (resultOf(c).message || '').includes(`Lee Sample is approved off ${monD(D(7))}`), [statusOfC(c), resultOf(c).message]);
  // A day asked for and not yet answered, and a part day: allowed, and said.
  p = await propose('s.level2', BOOK, { resource: 'Jo Pending', job: 'Test Job 100', date: D(1) }, { message: `book Jo Pending on Test Job 100 on ${md(D(1))}` });
  const want = `${monD(D(1))}: vacation \u00b7 off (requested)`;
  ok('a day off not yet approved: the card carries the page\'s warning before Confirm', isCard(p) && (p.card.warnings || []).some(w => w.includes('Jo Pending') && w.includes(want)),
    p.error || p.card.warnings);
  c = isCard(p) ? await confirm('s.level2', p.card) : null;
  ok('…confirmed: booked, the warning said again with the answer', done(c) && (await onDay(D(1), 'Jo Pending')).length === 1
    && (resultOf(c).lines || []).some(l => l.includes(want)), [statusOfC(c), resultOf(c)]);
  p = await propose('s.level2', BOOK, { resource: 'Ray Partday', job: 'Test Job 100', date: D(1) }, { message: `book Ray Partday on Test Job 100 on ${md(D(1))}` });
  ok('a part day: the warning names the hours ("4 h off (approved)")', isCard(p) && (p.card.warnings || []).some(w => w.includes(`${monD(D(1))}: sick \u00b7 4 h off (approved)`)),
    p.error || p.card.warnings);
  if (isCard(p)) await cancel('s.level2', p.card);
  // The facts unread at the confirm: "could not be checked", nothing written.
  p = await propose('s.level2', BOOK, { resource: 'Sam Sample', job: 'Test Job 200', date: D(8) }, { message: `book Sam Sample on Test Job 200 on ${md(D(8))}` });
  failOnce = /FROM\s+timesheet_entries/i;
  const w1 = writes();
  c = isCard(p) ? await confirm('s.level2', p.card) : null;
  failOnce = null;
  ok('the time off unread at the confirm: interrupted, "could not be checked", nothing written', statusOfC(c) === 'interrupted'
    && /could not be checked/.test(resultOf(c).message || '') && writes() === w1, [statusOfC(c), resultOf(c).message]);
  c = isCard(p) ? await confirm('s.level2', p.card) : null;
  ok('…Confirm again: booked', done(c) && (await onDay(D(8), 'Sam Sample')).length === 1, statusOfC(c));
}

// ── T4: stale ───────────────────────────────────────────────────────────────

async function stale() {
  section('T4: a card goes stale where what it shows changed, and only there');
  await seedAll();
  // The booking it takes off re-tagged on the page since.
  let p = await propose('s.level2', BDEL, { resource: 'Lee Sample', date: D(3) }, { message: `delete Lee Sample's booking on ${md(D(3))}` });
  ok('(setup) a delete card for Lee Sample', isCard(p), p.error);
  let r = await pagePost('s.other', AK, { op: 'set', date: D(3), id: 'sb1', fields: { costCode: '200' } });
  let c = isCard(p) ? await confirm('s.level2', p.card, { confirmText: 'Lee Sample' }) : null;
  ok('changed on the page since: stale, nothing deleted', r.statusCode === 200 && statusOfC(c) === 'stale' && Boolean(await byId('sb1')), [r.statusCode, statusOfC(c)]);
  // Another person's booking that day: not stale.
  await seedAll();
  p = await propose('s.level2', BOOK, { resource: 'Pat Example', job: 'Test Job 100', date: D(3), cost_code: '100' }, { message: `book Pat Example on Test Job 100 cost code 100 on ${md(D(3))}` });
  r = await pagePost('s.other', AK, { op: 'add', date: D(3), id: 'oth1', booking: bk('oth1', 'Sam Sample', J100, '100') });
  c = isCard(p) ? await confirm('s.level2', p.card) : null;
  ok('another booking written that day since (the blob moved): not stale, both stand', r.statusCode === 200 && done(c)
    && (await onDay(D(3), 'Pat Example')).length === 1 && Boolean(await byId('oth1')), [r.statusCode, statusOfC(c)]);
  // A write committed between the preflight and the write: Conflict from expect.
  await seedAll();
  p = await propose('s.level2', BOOK, { resource: 'Lee Sample', job: 'Test Job 100', date: D(3), half: true }, { message: `make Lee Sample a half day on Test Job 100 on ${md(D(3))}` });
  ok('(setup) a change card: Lee Sample\'s booking to a half day (op set, with expect)', isCard(p) && rowOf(p.card, 'half_day').before === 'No', p.error);
  let once = true;
  E.hooks._retryWait = () => Promise.resolve();
  E.hooks._beforeWrite = async info => {
    if (!once || info.key !== AK) return;
    once = false;
    const v = await blob(AK);
    v.assignments[D(3)][0].costCode = '200';
    await q('UPDATE app_data SET value = $2::jsonb, updated_at = clock_timestamp() WHERE key = $1', [S(AK), JSON.stringify(v)]);
  };
  try { c = isCard(p) ? await confirm('s.level2', p.card) : null; } finally { E.hooks._beforeWrite = null; E.hooks._retryWait = null; }
  const sb1 = await byId('sb1');
  ok('a colleague\'s write between the preflight and the write: stale (Conflict), nothing written over it', statusOfC(c) === 'stale'
    && sb1 && sb1.costCode === '200' && sb1.half === false, [statusOfC(c), sb1]);
  // A whole save's lease: the op waits it out and lands.
  await seedAll();
  p = await propose('s.level2', BOOK, { resource: 'Pat Example', job: 'Test Job 200', date: D(5) }, { message: `book Pat Example on Test Job 200 on ${md(D(5))}` });
  await q(`INSERT INTO blob_write_leases (key, holder, until) VALUES ($1, 'page#1', clock_timestamp() + interval '5 seconds')
           ON CONFLICT (key) DO UPDATE SET holder = EXCLUDED.holder, until = EXCLUDED.until`, [S(AK)]);
  let waits = 0;
  E.hooks._retryWait = async () => { if (++waits === 2) await q('DELETE FROM blob_write_leases WHERE key = $1', [S(AK)]); };
  try { c = isCard(p) ? await confirm('s.level2', p.card) : null; } finally { E.hooks._retryWait = null; }
  ok('a whole save\'s lease held: the write waits it out and lands', done(c) && waits >= 2 && (await onDay(D(5), 'Pat Example')).length === 1, [statusOfC(c), waits]);
  // Deleted in between: the card says it is gone.
  await seedAll();
  p = await propose('s.level2', BDEL, { resource: 'Lee Sample', date: D(3) }, { message: `delete Lee Sample's booking on ${md(D(3))}` });
  await pagePost('s.other', AK, { op: 'remove', date: D(3), id: 'sb1' });
  c = isCard(p) ? await confirm('s.level2', p.card, { confirmText: 'Lee Sample' }) : null;
  ok('taken off on the page since: the card says it was already taken off', done(c) && resultOf(c).noop !== false && /already taken off/.test(resultOf(c).message || ''),
    [statusOfC(c), resultOf(c).message]);
  // A crew renamed on the page since.
  await seedAll();
  p = await propose('s.level3', CREWT, { crew: 'Test Crew South', add_members: ['Pat Example'] }, { message: 'add Pat Example to the Test Crew South crew' });
  r = await pagePost('s.admin', CK, { op: 'set', id: 'cS1', fields: { name: 'Test Crew Renamed' } });
  c = isCard(p) ? await confirm('s.level3', p.card) : null;
  ok('a crew renamed on the page since: stale, its members unchanged', r.statusCode === 200 && statusOfC(c) === 'stale'
    && (await crews()).find(x => x.id === 'cS1').members.length === 2, [r.statusCode, statusOfC(c)]);
}

// ── T5: idempotency, an interrupted attempt, receipts ───────────────────────

/** The endpoint's answer lost once it has written (a connection dropped after the write): run `fn` with that so. */
async function answerLost(fn, nth = 1) {
  const was = invokeM.HANDLERS['data/[key]'];
  let n = 0;
  invokeM.HANDLERS['data/[key]'] = () => async (req, res) => {
    await was()(req, res);
    if (req.method === 'POST' && ++n === nth) throw new Error('connection lost after the write');
  };
  try { return await fn(); } finally { invokeM.HANDLERS['data/[key]'] = was; }
}

async function idempotent() {
  section('T5: the same turn makes one card; an interrupted attempt is found by its receipt; a re-run writes nothing');
  await seedAll();
  const tid = turnId();
  const msg = `delete Lee Sample's booking on ${md(D(3))}`;
  const a = await propose('s.level2', BDEL, { resource: 'Lee Sample', date: D(3) }, { message: msg, turnId: tid });
  const b = await propose('s.level2', BDEL, { resource: 'Lee Sample', date: D(3) }, { message: msg, turnId: tid, thread: a.thread });
  ok('the same turnId: the same card', isCard(a) && b.card && b.card.id === a.card.id, [a.card && a.card.id, b.card && b.card.id]);
  if (!isCard(a)) return;
  const w0 = writes();
  const c1 = await answerLost(() => confirm('s.level2', a.card, { confirmText: 'Lee Sample' }));
  ok('(setup) the write landed and the attempt died after it: interrupted', statusOfC(c1) === 'interrupted' && !(await byId('sb1')) && writes() - w0 === 1,
    [statusOfC(c1), writes() - w0]);
  const rid = `mathis.${a.card.id}`;
  const rec = await receiptOf('sched_booking_req', rid);
  ok('its receipt: the rid mathis.<card>, this login\'s, applied', rec && rec.deleted_by === 's.level2' && rec.reason === 'applied' && rec.scope === AK, rec);
  await q(`UPDATE record_tombstones SET deleted_at = NOW() - INTERVAL '3 days' WHERE company_code = $1 AND kind = 'sched_booking_req' AND record_id = $2`, [CO, rid]);
  await E.sweepBlobEntries(pool_sql, { kinds: ['sched_booking', 'sched_time', 'sched_crew'] });
  ok('the receipt of an interrupted card outlives the 2-day sweep', Boolean(await receiptOf('sched_booking_req', rid)));
  const c2 = await confirm('s.level2', a.card, { confirmText: 'Lee Sample' });
  ok('Confirm again: done from the receipt, nothing written again', done(c2) && writes() - w0 === 1, [statusOfC(c2), writes() - w0]);
  ok('  …Undo still offered (the delete is the card\'s own)', undoOffered(c2), resultOf(c2));
  const c3 = await confirm('s.level2', a.card, { confirmText: 'Lee Sample' });
  ok('a second Confirm of a done card writes nothing, the card still done', writes() - w0 === 1 && done(c3) && Boolean(c3.body.card.result.undo), [c3.statusCode, statusOfC(c3), writes() - w0]);
  // The same rid sent again to the endpoint: answered from the receipt.
  const item = (await itemsOf(a.card.id))[0];
  const again = await quiet(() => invokeM.invoke('data/[key]', { method: 'POST', query: { key: AK }, body: Object.assign({ rid }, item.request.call.body),
    authorization: 'Bearer ' + TOKENS['s.level2'], mathis: {} }));
  ok('the same rid again: answered from the receipt (replayed), nothing written', again.status === 200 && again.body.replayed === true && writes() - w0 === 1, again);
  const other = await quiet(() => invokeM.invoke('data/[key]', { method: 'POST', query: { key: AK }, body: Object.assign({ rid }, item.request.call.body),
    authorization: 'Bearer ' + TOKENS['s.other'], mathis: {} }));
  ok('…by another login: refused (the rid is taken), nothing written', other.status === 409 && writes() - w0 === 1, other);
  // An add sent twice adds once.
  await seedAll();
  const p = await propose('s.level2', BOOK, { resource: 'Sam Sample', job: 'Test Job 100', date: D(9) }, { message: `book Sam Sample on Test Job 100 on ${md(D(9))}` });
  const w1 = writes();
  const [x, y] = await Promise.all([confirm('s.level2', p.card), confirm('s.level2', p.card)]);
  ok('two Confirms at once: one write, one booking', [x, y].filter(done).length >= 1 && writes() - w1 === 1 && (await onDay(D(9), 'Sam Sample')).length === 1,
    [statusOfC(x), statusOfC(y), writes() - w1]);
}

// ── T6: Undo ────────────────────────────────────────────────────────────────

async function undos() {
  section('T6: Undo for 24 hours, while the record is as the card left it, where the login may do the reverse');
  await seedAll();
  // A new booking: its Undo is a typed delete card of its own.
  let p = await propose('s.level2', BOOK, { resource: 'Pat Example', job: 'Test Job 200', date: D(4), cost_code: '300' }, { message: `book Pat Example on Test Job 200 cost code 300 on ${md(D(4))}` });
  let c = isCard(p) ? await confirm('s.level2', p.card) : null;
  ok('(setup) booked; Undo offered (it opens a delete card)', done(c) && undoOffered(c) && /delete card/.test(resultOf(c).undo.note || ''), resultOf(c).undo);
  let u = await undo('s.level2', p.card);
  let uc = withThread(u.body && u.body.card, p.card);
  ok('its Undo: a delete card, red, typed with the person\'s name, its own card', uc && uc.kind === 'sched.booking.delete' && uc.danger === true
    && uc.confirm.typed === 'Pat Example' && uc.id !== p.card.id, [u.statusCode, uc && { kind: uc.kind, confirm: uc.confirm }, u.body && u.body.error]);
  if (uc) {
    const w = await confirm('s.level2', uc, { confirmText: 'Pat Exampl' });
    ok('  a wrong name typed: nothing deleted', w.statusCode === 400 && (await onDay(D(4), 'Pat Example')).length === 1, w.body);
    const r = await confirm('s.level2', uc, { confirmText: 'Pat Example' });
    ok('  the name typed: taken off', done(r) && !(await onDay(D(4), 'Pat Example')).length, statusOfC(r));
    // The delete's own Undo: put back, nothing to type.
    const u2 = await undo('s.level2', uc);
    const uc2 = withThread(u2.body && u2.body.card, uc);
    ok('  …and that delete\'s Undo: a restore card, nothing typed, not red', uc2 && uc2.kind === 'sched.booking.restore' && !(uc2.confirm && uc2.confirm.typed) && !uc2.danger,
      [u2.statusCode, u2.body && u2.body.error]);
    const r2 = uc2 ? await confirm('s.level2', uc2) : null;
    ok('  …confirmed: the booking is back as it was', done(r2) && (await onDay(D(4), 'Pat Example')).length === 1 && (await onDay(D(4), 'Pat Example'))[0].costCode === '300',
      statusOfC(r2));
  }
  // Withdrawn after a change on the page.
  await seedAll();
  p = await propose('s.level2', BOOK, { resource: 'Lee Sample', job: 'Test Job 100', date: D(3), half: true }, { message: `make Lee Sample a half day on Test Job 100 on ${md(D(3))}` });
  c = isCard(p) ? await confirm('s.level2', p.card) : null;
  ok('(setup) a half day set; Undo offered (a change card)', done(c) && undoOffered(c) && /change card/.test(resultOf(c).undo.note || ''), resultOf(c).undo);
  await pagePost('s.other', AK, { op: 'set', date: D(3), id: 'sb1', fields: { costCode: '200' } });
  u = await undo('s.level2', p.card);
  ok('changed on the page since: Undo withdrawn ("changed since")', !(u.statusCode === 200 && u.body.card && u.body.card.id !== p.card.id) && /changed since/.test(flat(u.body)),
    [u.statusCode, u.body && u.body.error]);
  // A time set: its Undo sets the old value back.
  await seedAll();
  await seedKey(AK, Object.assign(BASE_ASSIGN(), { siteTimes: { [D(3)]: { 'turf::tj100': '07:00' } } }));
  p = await propose('s.level2', TIME, { job: 'Test Job 100', date: D(3), what: 'site', value: '6:30' }, { message: `set the site time for Test Job 100 on ${md(D(3))} to 6:30` });
  c = isCard(p) ? await confirm('s.level2', p.card) : null;
  u = await undo('s.level2', p.card);
  uc = withThread(u.body && u.body.card, p.card);
  ok('a site time\'s Undo: a change card back to 07:00', done(c) && uc && uc.kind === 'sched.sitetimes.notes' && rowOf(uc, 'value').after === '07:00', [statusOfC(c), u.body && u.body.error]);
  const ur = uc ? await confirm('s.level2', uc) : null;
  ok('…confirmed: 07:00 again', done(ur) && (await timeAt(D(3), 'turf::tj100')) === '07:00', statusOfC(ur));
  // 25 hours on: no Undo.
  await seedAll();
  p = await propose('s.level2', BOOK, { resource: 'Pat Example', job: 'Test Job 200', date: D(6) }, { message: `book Pat Example on Test Job 200 on ${md(D(6))}` });
  c = isCard(p) ? await confirm('s.level2', p.card) : null;
  await age(p.card, 25);
  u = await undo('s.level2', p.card);
  ok('Undo after 25 hours: refused', !(u.statusCode === 200 && u.body.card && u.body.card.id !== p.card.id) && /24 hours/.test(flat(u.body)), [u.statusCode, u.body && u.body.error]);
  // Only where the login may do the reverse: a crew made at level 3, the login lowered since.
  await seedAll();
  p = await propose('s.level3', CREWT, { name: 'Test Crew East', members: ['Sam Sample'] }, { message: 'make a crew called Test Crew East with Sam Sample' });
  c = isCard(p) ? await confirm('s.level3', p.card) : null;
  await setRoles('s.level3', { scheduler: 'level2' });
  try { u = await undo('s.level3', p.card); } finally { await setRoles('s.level3', PEOPLE['s.level3'].roles); }
  ok('a crew made at level 3, the login at level 2 now: no Undo card, the crew kept', done(c) && !(u.statusCode === 200 && u.body.card && u.body.card.id !== p.card.id)
    && Boolean(await crewNamed('Test Crew East')), [u.statusCode, u.body && u.body.error]);
  // A crew changed: its Undo sets it back.
  p = await propose('s.level3', CREWT, { crew: 'Test Crew South', name: 'Test Crew West', remove_members: ['Lee Sample'] },
    { message: 'rename the Test Crew South crew to Test Crew West and take Lee Sample off it' });
  ok('a crew renamed and a member taken off: the card shows both before and after', isCard(p) && rowOf(p.card, 'crew').before === 'Test Crew South'
    && rowOf(p.card, 'crew').after === 'Test Crew West' && rowOf(p.card, 'members').after === 'Kim Placeholder', p.error || rowsOf(p.card));
  c = isCard(p) ? await confirm('s.level3', p.card) : null;
  u = await undo('s.level3', p.card);
  uc = withThread(u.body && u.body.card, p.card);
  const ur2 = uc ? await confirm('s.level3', uc) : null;
  const cs = (await crews()).find(x => x.id === 'cS1');
  ok('…its Undo puts the name and members back', done(c) && done(ur2) && cs.name === 'Test Crew South' && cs.members.length === 2, [statusOfC(c), statusOfC(ur2), cs]);
}

// ── 7E G3 test 2: a crew delete and its Undo ────────────────────────────────

async function crewDelete() {
  section('G3 test 2: a crew delete\'s Undo puts it back with its members; withdrawn after another change to it');
  await seedAll();
  let p = await propose('s.admin', CDEL, { crew: 'Test Crew South' }, { message: 'delete the Test Crew South crew' });
  ok('a red card, its members named, the crew\'s name to type', isCard(p) && p.card.danger === true && p.card.confirm.typed === 'Test Crew South'
    && rowOf(p.card, 'members').after === 'Kim Placeholder, Lee Sample', p.error || p.card);
  let c = isCard(p) ? await confirm('s.admin', p.card, { confirmText: 'Test Crew South' }) : null;
  const t = await tombOf('sched_crew', CK, 'cS1');
  ok('deleted; its tombstone says Mathis, and who', done(c) && !(await crews()).some(x => x.id === 'cS1') && t && t.via === 'mathis' && t.deleted_by === 's.admin', [statusOfC(c), t]);
  let u = await undo('s.admin', p.card);
  let uc = withThread(u.body && u.body.card, p.card);
  ok('its Undo: a restore card, nothing to type', uc && uc.kind === 'sched.crews.restore' && !(uc.confirm && uc.confirm.typed), [u.statusCode, u.body && u.body.error]);
  const r = uc ? await confirm('s.admin', uc) : null;
  const back = (await crews()).find(x => x.id === 'cS1');
  ok('…confirmed: the crew is back with both members', done(r) && back && same(back.members, BASE_CREWS().crews[0].members), [statusOfC(r), back]);
  // Again; the page puts it back and deletes it again: the Undo is withdrawn.
  await seedAll();
  p = await propose('s.admin', CDEL, { crew: 'Test Crew South' }, { message: 'delete the Test Crew South crew' });
  c = isCard(p) ? await confirm('s.admin', p.card, { confirmText: 'Test Crew South' }) : null;
  const pr = await pagePost('s.admin', CK, { op: 'restore', id: 'cS1' });
  u = await undo('s.admin', p.card);
  ok('put back on the page since: Undo has nothing to undo', done(c) && pr.statusCode === 200 && !(u.statusCode === 200 && u.body.card && u.body.card.id !== p.card.id),
    [pr.statusCode, u.statusCode, u.body && u.body.error]);
  const pd = await pagePost('s.admin', CK, { op: 'remove', id: 'cS1' });
  u = await undo('s.admin', p.card);
  ok('deleted again on the page: the Undo stays withdrawn (the delete is the page\'s, not the card\'s)', pd.statusCode === 200
    && !(u.statusCode === 200 && u.body.card && u.body.card.id !== p.card.id) && !(await crews()).some(x => x.id === 'cS1'), [pd.statusCode, u.statusCode, u.body && u.body.error]);
  // A crew saved before crews had ids: changed in the crews window only (Q18).
  await seedKey(CK, { version: 1, crews: BASE_CREWS().crews.concat([{ name: 'Test Crew Old', members: [{ name: 'Pat Example', kind: 'emp' }] }]) });
  p = await propose('s.admin', CDEL, { crew: 'Test Crew Old' }, { message: 'delete the Test Crew Old crew' });
  ok('a crew with no id: refused, changed in the crews window only', !isCard(p) && /no id/.test(p.error || ''), p.error);
  p = await propose('s.admin', CREWT, { name: 'test crew south', members: ['Pat Example'] }, { message: 'make a crew called test crew south with Pat Example' });
  ok('a new crew named as a saved one: refused', !isCard(p) && /already saved/.test(p.error || ''), p.error);
}

// ── 7E G3 test 3: a re-tag, and one already there ──────────────────────────

async function retag() {
  section('G3 test 3: a booking the endpoint re-tags is a change of its cost code; its Undo sets the old code back');
  await seedAll();
  await seedKey(AK, { version: 1, assignments: { [D(2)]: [bk('bB1', 'Pat Example', J100, '100')] }, siteTimes: {} });
  let p = await propose('s.level2', BOOK, { resource: 'Pat Example', job: 'Test Job 100', date: D(2), cost_code: '200' }, { message: `book Pat Example on Test Job 100 cost code 200 on ${md(D(2))}` });
  ok('the card: a change of the booking\'s cost code (100 to 200), green', isCard(p) && /cost code/.test(p.card.title) && rowOf(p.card, 'cost_code').before === '100'
    && rowOf(p.card, 'cost_code').after === '200' && !p.card.danger, p.error || rowsOf(p.card));
  let c = isCard(p) ? await confirm('s.level2', p.card) : null;
  let mine = await onDay(D(2), 'Pat Example');
  ok('confirmed: the other scheduler\'s booking re-tagged, no second booking', done(c) && mine.length === 1 && mine[0].id === 'bB1' && mine[0].costCode === '200', [statusOfC(c), mine]);
  let u = await undo('s.level2', p.card);
  let uc = withThread(u.body && u.body.card, p.card);
  ok('its Undo: a change card setting 100 back (never a delete)', uc && uc.kind === 'sched.booking.create-edit' && !uc.danger && rowOf(uc, 'cost_code').after === '100',
    [u.statusCode, u.body && u.body.error, uc && rowsOf(uc)]);
  const r = uc ? await confirm('s.level2', uc) : null;
  mine = await onDay(D(2), 'Pat Example');
  ok('…confirmed: the other scheduler\'s booking kept, on 100 again', done(r) && mine.length === 1 && mine[0].id === 'bB1' && mine[0].costCode === '100', [statusOfC(r), mine]);
  // Already there: on a card of two days, the day it is there on is not an item.
  p = await propose('s.level2', BOOK, { resource: 'Pat Example', job: 'Test Job 100', dates: [D(2), D(3)], cost_code: '100' },
    { message: `book Pat Example on Test Job 100 cost code 100 on ${md(D(2))} and ${md(D(3))}` });
  ok('two days, one already booked as asked: one item, the other said on the card', isCard(p) && (await itemsOf(p.card.id)).length === 1
    && (p.card.notes || []).some(n => /Already booked as asked/.test(n) && n.includes(monD(D(2)))), p.error || p.card.notes);
  if (isCard(p)) await cancel('s.level2', p.card);
  p = await propose('s.level2', BOOK, { resource: 'Pat Example', job: 'Test Job 100', date: D(2), cost_code: '100' }, { message: `book Pat Example on Test Job 100 cost code 100 on ${md(D(2))}` });
  ok('one day, already booked as asked: no card', !isCard(p) && /already booked/.test(p.error || ''), p.error);
  // The endpoint answers 'exists' at the write: done, nothing changed, no Undo.
  p = await propose('s.level2', BOOK, { resource: 'Sam Sample', job: 'Test Job 100', date: D(2), cost_code: '100' }, { message: `book Sam Sample on Test Job 100 cost code 100 on ${md(D(2))}` });
  const K = rowKinds.spec('sched.booking.create-edit');
  const pre = K.preflight;
  K.preflight = async (...a) => {
    const out = await pre(...a);
    // The same booking put there in the blob, after the card's read.
    const v = await blob(AK);
    v.assignments[D(2)].push(bk('bB2', 'Sam Sample', J100, '100'));
    await q('UPDATE app_data SET value = $2::jsonb WHERE key = $1', [S(AK), JSON.stringify(v)]);
    return out;
  };
  try { c = isCard(p) ? await confirm('s.level2', p.card) : null; } finally { K.preflight = pre; }
  ok('the endpoint finds it already there: done, nothing changed, no Undo', done(c) && resultOf(c).noop === true && !undoOffered(c)
    && (await onDay(D(2), 'Sam Sample')).length === 1, [statusOfC(c), resultOf(c)]);
}

// ── 7E G3 test 4: a person and the machine they run ─────────────────────────

async function paired() {
  section('G3 test 4: a person taken off with the machine they run; the Undo puts back both');
  await seedAll();
  await seedKey(AK, { version: 1, assignments: { [D(4)]: [bk('p1', 'Pat Example', J100, '100'), mc('m1', 'Test Loader 10', 'Pat Example', J100, '100'),
    bk('k1', 'Kim Placeholder', J200, '300')] }, siteTimes: {} });
  const p = await propose('s.level2', BDEL, { resource: 'Pat Example', date: D(4) }, { message: `take Pat Example's booking off on ${md(D(4))}, delete it` });
  ok('the card names the machine that goes with them; one typed name covers both', isCard(p) && rowOf(p.card, 'machines') && rowOf(p.card, 'machines').after === 'Test Loader 10'
    && p.card.confirm.typed === 'Pat Example' && p.card.danger === true, p.error || rowsOf(p.card));
  const c = isCard(p) ? await confirm('s.level2', p.card, { confirmText: 'Pat Example' }) : null;
  ok('confirmed: both taken off, Kim\'s booking kept', done(c) && !(await byId('p1')) && !(await byId('m1')) && Boolean(await byId('k1')), statusOfC(c));
  ok('…the console is told both ids', resultOf(c).touched && same(resultOf(c).touched.ids.slice().sort(), ['m1', 'p1']), resultOf(c).touched);
  const u = await undo('s.level2', p.card);
  const uc = withThread(u.body && u.body.card, p.card);
  ok('its Undo: a restore card naming the machine put back with them', uc && uc.kind === 'sched.booking.restore' && /Test Loader 10/.test(shown(uc)),
    [u.statusCode, u.body && u.body.error]);
  const r = uc ? await confirm('s.level2', uc) : null;
  const p1 = await byId('p1'), m1 = await byId('m1');
  ok('…confirmed: both back, as they were', done(r) && p1 && m1 && m1.op === 'Pat Example' && p1.costCode === '100' && m1.costCode === '100', [statusOfC(r), p1, m1]);
}

// ── 7E G3 test 5: 25 days, the 13th refused at its write ────────────────────

async function multiDays() {
  section('G3 test 5: 25 days on one card, the 13th refused by a rule at its write: the 12 are put back');
  await seedAll();
  await seedKey(AK, { version: 1, assignments: {}, siteTimes: {} });
  const days = Array.from({ length: 25 }, (_, i) => D(i));
  const msg = `book Pat Example on Test Job 100 every day from ${md(days[0])} to ${md(days[24])}`;
  let p = await propose('s.level2', BOOK, { resource: 'Pat Example', job: 'Test Job 100', from: days[0], to: days[24] }, { message: msg });
  ok('one card, 25 bookings, all or nothing said first', isCard(p) && (await itemsOf(p.card.id)).length === 25
    && /All or nothing/.test(flat(p.card.sections)), p.error || (p.card && p.card.status));
  ok('…a 26th day: no card', !isCard(await propose('s.level2', BOOK, { resource: 'Pat Example', job: 'Test Job 100', from: days[0], to: addDays(days[24], 1) },
    { message: `book Pat Example on Test Job 100 every day from ${md(days[0])} to ${md(addDays(days[24], 1))}` })));
  if (!isCard(p)) return;
  const K = rowKinds.spec('sched.booking.create-edit');
  const pre = K.preflight;
  let n = 0;
  K.preflight = async (...a) => {
    const out = await pre(...a);
    // Every record checked: Pat is approved off the 13th day since.
    if (++n === 25) await offDay('Pat Example', days[12], 'approved', 'vacation', null);
    return out;
  };
  let c;
  try { c = await confirm('s.level2', p.card); } finally { K.preflight = pre; }
  const left = (await bookings()).filter(b => b.resource === 'Pat Example');
  ok('refused; nothing of the card stands', statusOfC(c) === 'refused' && left.length === 0, [statusOfC(c), left.length]);
  ok('…the card says the 13th was refused in the page\'s words, and the 12 were put back', /approved off/.test(resultOf(c).message || '')
    && /put back/.test(resultOf(c).message || '') && /Nothing of this card is changed now/.test(resultOf(c).message || ''), resultOf(c).message);
  const its = await itemsOf(p.card.id);
  ok('…its items: 12 undone, the 13th refused, 12 never run', its.filter(i => i.status === 'undone').length === 12 && its[12].status === 'refused'
    && its.slice(13).every(i => !['done', 'undone'].includes(i.status)), its.map(i => i.status));

  section('G3 test 5: a put-back that meets Busy ends the card partly done, with Retry undo');
  await seedAll();
  await seedKey(AK, { version: 1, assignments: {}, siteTimes: {} });
  const four = days.slice(0, 4);
  p = await propose('s.level2', BOOK, { resource: 'Sam Sample', job: 'Test Job 100', dates: four }, { message: `book Sam Sample on Test Job 100 on ${four.map(md).join(', ')}` });
  if (!isCard(p)) { ok('(setup) a card of four days', false, p.error); return; }
  const run = K.run;
  n = 0;
  K.preflight = async (...a) => {
    const out = await pre(...a);
    if (++n === 4) await offDay('Sam Sample', four[2], 'approved', 'vacation', null);
    return out;
  };
  // Once the third is refused, every write of the blob misses (Busy).
  K.run = async (...a) => {
    const out = await run(...a);
    if (out.outcome === 'refused') {
      E.hooks._retryWait = () => Promise.resolve();
      E.hooks._beforeWrite = async info => { if (info.key === AK) await q('UPDATE app_data SET updated_at = clock_timestamp() WHERE key = $1', [S(AK)]); };
    }
    return out;
  };
  try { c = await confirm('s.level2', p.card); } finally { K.preflight = pre; K.run = run; E.hooks._beforeWrite = null; E.hooks._retryWait = null; }
  ok('partly done: the two booked still stand, Retry undo offered', statusOfC(c) === 'partial' && resultOf(c).undo && resultOf(c).undo.retry === true
    && (await bookings()).filter(b => b.resource === 'Sam Sample').length === 2, [statusOfC(c), resultOf(c)]);
  const rr = await undo('s.level2', p.card);
  ok('Retry undo, the blob free again: both put back, nothing of the card stands', rr.statusCode === 200 && rr.body.card.status === 'refused'
    && !(await bookings()).some(b => b.resource === 'Sam Sample'), [rr.statusCode, rr.body && rr.body.card && rr.body.card.result]);

  section('Multi: several people on one job and day');
  await seedAll();
  p = await propose('s.level2', BOOK, { resources: ['Pat Example', 'Sam Sample', 'Test Roller 20'], job: 'Test Job 200', date: D(5) },
    { message: `put Pat Example, Sam Sample and Test Roller 20 on Test Job 200 on ${md(D(5))}` });
  c = isCard(p) ? await confirm('s.level2', p.card) : null;
  ok('three on one job and day: one card, all three booked', done(c) && (await onDay(D(5))).length === 3, [p.error, statusOfC(c)]);
  ok('…a card of several new bookings offers no Undo of them all (one delete card each)', !undoOffered(c) && /one record per card/.test((resultOf(c).undo || {}).note || ''), resultOf(c).undo);
  p = await propose('s.level2', BOOK, { resources: ['Pat Example', 'Sam Sample'], job: 'Test Job 200', dates: [D(6), D(7)] },
    { message: `put Pat Example and Sam Sample on Test Job 200 on ${md(D(6))} and ${md(D(7))}` });
  ok('several people across several days: one card at a time', !isCard(p) && /one card at a time/i.test(p.error || ''), p.error);
}

// ── 7E G3 test 6: a booking and a note, two rids ────────────────────────────

async function withNote() {
  section('G3 test 6: a booking and a note line on one card: two requests, two rids, two receipts');
  await seedAll();
  const msg = `book Sam Sample on Test Job 100 on ${md(D(6))} with a note: bring the roller`;
  let p = await propose('s.level2', BOOK, { resource: 'Sam Sample', job: 'Test Job 100', date: D(6), note: 'bring the roller' }, { message: msg });
  ok('the card shows the note line (1) beside the booking', isCard(p) && rowOf(p.card, 'note') && rowOf(p.card, 'note').after === 'bring the roller', p.error || rowsOf(p.card));
  if (!isCard(p)) return;
  const w0 = writes();
  let c = await confirm('s.level2', p.card);
  const r1 = await receiptOf('sched_booking_req', `mathis.${p.card.id}`), r2 = await receiptOf('sched_time_req', `mathis.${p.card.id}.note.1`);
  ok('done: the booking and the note, two writes', done(c) && writes() - w0 === 2 && (await onDay(D(6), 'Sam Sample')).length === 1
    && (await timeAt(D(6), 'note\u00a6turf::tj100')) === 'bring the roller', [statusOfC(c), writes() - w0]);
  ok('…two receipts: mathis.<card> for the booking, mathis.<card>.note.1 for the note', r1 && r2 && r1.deleted_by === 's.level2' && r2.deleted_by === 's.level2', [r1, r2]);
  const item = (await itemsOf(p.card.id))[0];
  const replay = async (rid, body) => quiet(() => invokeM.invoke('data/[key]', { method: 'POST', query: { key: AK }, body: Object.assign({ rid }, body),
    authorization: 'Bearer ' + TOKENS['s.level2'], mathis: {} }));
  const a1 = await replay(`mathis.${p.card.id}`, item.request.call.body);
  const a2 = await replay(`mathis.${p.card.id}.note.1`, item.request.note.call.body);
  ok('a replay of the card is answered from both receipts, nothing written', a1.body.replayed === true && a2.body.replayed === true && writes() - w0 === 2, [a1.body, a2.body]);
  // Its Undo takes the booking off and sets the note back.
  const u = await undo('s.level2', p.card);
  const uc = withThread(u.body && u.body.card, p.card);
  const ur = uc ? await confirm('s.level2', uc, { confirmText: 'Sam Sample' }) : null;
  ok('its Undo (a typed delete card) takes the booking off and clears the note line', done(ur) && !(await onDay(D(6), 'Sam Sample')).length
    && (await timeAt(D(6), 'note\u00a6turf::tj100')) === undefined, [statusOfC(ur), await timeAt(D(6), 'note\u00a6turf::tj100')]);
  // The answer to the booking lost: Confirm again sends the note, once.
  await seedAll();
  p = await propose('s.level2', BOOK, { resource: 'Sam Sample', job: 'Test Job 100', date: D(6), note: 'bring the roller' }, { message: msg });
  const w1 = writes();
  c = await answerLost(() => confirm('s.level2', p.card));
  ok('(setup) the booking written, its answer lost: interrupted, the note not yet sent', statusOfC(c) === 'interrupted' && writes() - w1 === 1
    && (await timeAt(D(6), 'note\u00a6turf::tj100')) === undefined, [statusOfC(c), writes() - w1]);
  c = await confirm('s.level2', p.card);
  ok('Confirm again: the booking found by its receipt, the note sent, one booking', done(c) && writes() - w1 === 2 && (await onDay(D(6), 'Sam Sample')).length === 1
    && (await timeAt(D(6), 'note\u00a6turf::tj100')) === 'bring the roller' && Boolean(await receiptOf('sched_time_req', `mathis.${p.card.id}.note.1`)), [statusOfC(c), writes() - w1]);
  p = await propose('s.level2', BOOK, { resources: ['Pat Example', 'Lee Sample'], job: 'Test Job 100', date: D(7), note: 'bring the roller' },
    { message: `book Pat Example and Lee Sample on Test Job 100 on ${md(D(7))} with a note: bring the roller` });
  ok('a note on a card of several bookings: refused, a note is its own card', !isCard(p) && /its own card/.test(p.error || ''), p.error);
}

// ── T7: which turns are offered these tools ─────────────────────────────────

const CONSOLE = ['query', 'library', 'open', 'action'];
const OLD = ['query', 'library', 'open'];
async function ask(user, body) {
  sent.length = 0; callIndex = 0;
  return quiet(() => call(askHandler, 'POST', '/api/ai/mathis', Object.assign({ division: 'all' }, body), user));
}
const offered = () => (sent[0] && sent[0].tools || []).map(t => t.name).filter(n => /^propose_/.test(n));
const G3_TOOL = /^propose_sched_(booking|time|crew)/;
async function chat() {
  section('T7: the chat turn offers these tools to their phrases, and stays shut on questions and the collisions');
  await seedAll();
  script = () => ({ text: 'Noted.', stop: 'end_turn' });
  const d3 = md(D(3));
  const cases = [
    // [message, user, renders, wanted (all offered), unwanted (none may be); null: no G3 tool at all]
    ['book Pat Example on Test Job 100 tomorrow', 's.level2', CONSOLE, [BOOK, TIME], [BDEL, CREWT, CDEL]],
    ['put Pat Example on Test Job 100 tomorrow', 's.level2', CONSOLE, [BOOK], [BDEL]],
    ['schedule Sam Sample and Test Loader 10 on Test Job 200 on Monday', 's.admin', CONSOLE, [BOOK], [BDEL]],
    ['move Lee Sample from Test Job 100 to Test Job 200 on ' + d3, 's.level2', CONSOLE, [BOOK], [BDEL]],
    ['remove Lee Sample from Test Job 100 on ' + d3, 's.level2', CONSOLE, [BDEL], []],
    ['delete Lee Sample\'s booking on ' + d3, 's.level3', CONSOLE, [BDEL], [CDEL]],
    ['set the site time for Test Job 100 tomorrow to 6:30', 's.level2', CONSOLE, [TIME], [BDEL]],
    ['clear the shop time on Test Job 100 tomorrow', 's.level2', CONSOLE, [TIME], [BDEL]],
    ['make a crew called Test Crew North with Pat Example and Sam Sample', 's.level3', CONSOLE, [CREWT], [CDEL]],
    ['add Pat Example to the Test Crew South crew', 's.admin', CONSOLE, [CREWT], [CDEL]],
    ['delete the Test Crew South crew', 's.level3', CONSOLE, [CDEL], [BDEL]],
    ['remove Kim Placeholder from the Test Crew South crew', 's.level3', CONSOLE, [CREWT], [CDEL, BDEL]],
    // Below the tier: none (a level 2 has no crew tools).
    ['delete the Test Crew South crew', 's.level2', CONSOLE, [], [CREWT, CDEL]],
    ['book Pat Example on Test Job 100 tomorrow', 's.level1', CONSOLE, [], null],
    ['book Pat Example on Test Job 100 tomorrow', 's.sales', CONSOLE, [], null],
    ['book Pat Example on Test Job 100 tomorrow', 'role.admin', CONSOLE, [], null],
    // Questions: none.
    ['who is on Test Job 100 tomorrow?', 's.admin', CONSOLE, [], null],
    ['show the crews', 's.admin', CONSOLE, [], null],
    ['which bookings does Pat Example have this week?', 's.admin', CONSOLE, [], null],
    ['is Pat Example booked tomorrow?', 's.admin', CONSOLE, [], null],
    ['what is the site time for Test Job 100 tomorrow?', 's.admin', CONSOLE, [], null],
    // The collisions: none of these open the family.
    ['put Test Job 100 on the scheduler board', 's.admin', CONSOLE, [], null],
    ['take Pat Example off the scheduler', 's.admin', CONSOLE, [], null],
    ['add Pat Example to the crew list', 's.admin', CONSOLE, [], null],
    ['submit my timesheet for Monday', 's.admin', CONSOLE, [], null],
    ['delete the haul for Sam Sample tomorrow', 's.admin', CONSOLE, [], null],
    ['put in time off for Pat Example on Monday', 's.admin', CONSOLE, [], null],
    ['save the Test Job 100 schedule as a construction template', 's.admin', CONSOLE, [], null],
    ['update the crew\'s timesheet entries for Monday', 's.admin', CONSOLE, [], null],
    ['send 12 loads with 300 tons to Test Haul Customer tomorrow', 's.admin', CONSOLE, [], null],
    // An older widget: none.
    ['book Pat Example on Test Job 100 tomorrow', 's.admin', OLD, [], null],
    // A weekday (the owner's answer of 26 December): offered as any day; an older widget none.
    ['put Pat Example on Test Job 100 next Monday', 's.level2', CONSOLE, [BOOK], [BDEL]],
    ['put Pat Example on Test Job 100 Monday to Wednesday', 's.level2', CONSOLE, [BOOK], [BDEL]],
    ['put Pat Example on Test Job 100 Monday', 's.admin', OLD, [], null],
  ];
  for (const [message, user, renders, want, unwanted] of cases) {
    await ask(user, { message, renders, turnId: turnId() });
    const got = offered();
    const mine = got.filter(n => G3_TOOL.test(n));
    const label = `${user} "${message}"${renders === OLD ? ' (an older widget)' : ''}`;
    if (unwanted === null) ok(`${label}: none of these tools`, mine.length === 0, got);
    else ok(`${label}: ${want.length ? want.join(', ') : 'not ' + unwanted.join(', ')}`, want.every(n => got.includes(n)) && unwanted.every(n => !got.includes(n)), got);
  }
  await ask('s.level2', { message: 'put Pat Example on Test Job 100 Monday', renders: CONSOLE, turnId: turnId() });
  const sys = sent[0] && Array.isArray(sent[0].system) ? sent[0].system.map(x => x && x.text).join('\n') : String((sent[0] && sent[0].system) || '');
  ok('the model is told to pass a day as the user typed it, a weekday too, and that "next Monday" is asked',
    /Pass each day as the user typed it \(a date, today, tomorrow, or a weekday such as Monday\)/.test(sys)
    && /"next Monday" could be either of two Mondays/.test(sys), offered());
  // A panel on a page that lists what it reads again.
  await ask('s.admin', { message: 'book Pat Example on Test Job 100 tomorrow', renders: CONSOLE, listens: ['sched-rows', 'people'], turnId: turnId() });
  ok('a panel whose page does not read bookings again (an old Scheduler tab): no booking tool', !offered().some(n => G3_TOOL.test(n)), offered());
  await ask('s.admin', { message: 'book Pat Example on Test Job 100 tomorrow', renders: CONSOLE, listens: ['sched-rows', 'people', 'sched-booking', 'crew', 'dispatch'], turnId: turnId() });
  ok('…the Scheduler at build 1: the booking tools', offered().includes(BOOK), offered());
  await ask('s.admin', { message: 'delete the Test Crew South crew', renders: CONSOLE, listens: ['sched-booking'], turnId: turnId() });
  ok('…a page that reads bookings and not crews: no crew tool', !offered().some(n => /crew/.test(n)), offered());

  section('T7: the intent reader on its own');
  const fams = t => { const r = intent.readIntent(t); return [r.families.includes('scheduler-booking'), r.delFamilies.includes('scheduler-booking'), (r.delKinds || {})['scheduler-booking'] || []]; };
  const IR = [
    ['book Pat Example on Test Job 100 tomorrow', true, false],
    ['rebook Pat Example on Test Job 200 for Friday', true, false],
    ['book Pat Example on Test Job 100 cost code 100 tomorrow', true, false],
    ['put Sam Sample on Test Job 100 under cost code 200 on Monday', true, false],
    ['assign Test Loader 10 to Test Job 100 on Monday', true, false],
    ['take Pat Example off Test Job 100 tomorrow', true, false],
    ['remove Pat Example from Test Job 100 tomorrow', true, true, ['sched.booking.delete']],
    ['delete the Test Crew South crew', true, true, ['sched.crews.delete']],
    ['remove Lee Sample from the Test Crew South crew', true, false],
    ['do not delete Pat Example\'s booking for tomorrow', true, false],
    ['set the shop time for Test Job 100 on Monday to 5:45', true, false],
    ['put a scheduler note on Test Job 100 tomorrow: gate code 1234', true, false],
    // Shut.
    ['who is booked tomorrow?', false, false],
    ['Pat Example is booked on Test Job 100 tomorrow', false, false],
    ['take a look at the bookings', false, false],
    ['put Test Job 100 on the scheduler board', false, false],
    ['take Pat Example off the scheduler', false, false],
    ['delete Pat Example from the crew list', false, false],
    ['delete cost code 100 from the list on Monday', false, false],
    ['add cost code 300 to Test Job 100 on Monday', false, false],
    ['approve Pat Example\'s time off for Monday', false, false],
    ['delete my time sheet entry for Monday', false, false],
    ['delete the 6:00 haul for Test Haul Customer tomorrow', false, false],
    ['move the meeting to Monday', false, false],
    ['delete the Pads construction template', false, false],
    ['update the crew\'s timesheet entries for Monday', false, false],
  ];
  for (const [t, open, del, kinds] of IR) {
    const [o, d, k] = fams(t);
    ok(`"${t}": ${open ? 'opens' : 'shut'}${del ? ', its delete' : ''}`, o === open && d === del && (!kinds || same(k, kinds)), [o, d, k]);
  }
}

// ── T9: the readers after Mathis's writes ───────────────────────────────────

async function readers() {
  section('T9: the readers read Mathis\'s bookings, times and crews as the page\'s');
  await seedAll();
  await seedKey(AK, { version: 1, assignments: {}, siteTimes: {} });
  const book = await propose('s.level2', BOOK, { resource: 'Pat Example', job: 'Test Job 100', date: TODAY, cost_code: '100' }, { message: `book Pat Example on Test Job 100 cost code 100 today` });
  let c = isCard(book) ? await confirm('s.level2', book.card) : null;
  const time = await propose('s.level2', TIME, { job: 'Test Job 100', date: TODAY, what: 'site', value: '6:30' }, { message: 'set the site time for Test Job 100 today to 6:30' });
  const c2 = isCard(time) ? await confirm('s.level2', time.card) : null;
  const two = await propose('s.level2', BOOK, { resource: 'Pat Example', job: 'Test Job 200', date: TODAY }, { message: `put Pat Example on Test Job 200 today too` });
  const c4 = isCard(two) ? await confirm('s.level2', two.card) : null;
  ok('(setup) a booking, a site time and a second job for Pat today, through Mathis', done(c) && done(c2) && done(c4),
    [book.error, statusOfC(c), time.error, statusOfC(c2), two.error, statusOfC(c4)]);
  const board = await quiet(() => BOARD.buildBoard(pool_sql, CO, TODAY));
  const ctx = { sql: pool_sql, companyCode: CO, authz: { isPlatformAdmin: true, divisionRoles: {} } };
  const ds = PLANNING.datasets.find(d => d.key === 'scheduler_assignments');
  PLANNING._deps.today = () => TODAY;
  const rows = await quiet(() => ds.load(ctx));
  const digest = await quiet(() => DIGESTS.buildDigest(ctx, 'scheduler', { today: TODAY }));
  ok('the board\'s job list still reads; the roster names Pat Example', board && Array.isArray(board.jobs) && board.employees.some(e => e.name === 'Pat Example'), board && Object.keys(board));
  ok('scheduler_assignments (planning.js) reads Mathis\'s booking', JSON.stringify(rows).includes('Pat Example') && JSON.stringify(rows).includes('Test Job 100'), JSON.stringify(rows).slice(0, 400));
  ok('the Scheduler digest reads the bookings: Pat on two jobs today is a double-booking', digest && !digest.unavailableParts.length
    && ((digest.conflicts || {}).rows || []).some(x => x.resource === 'Pat Example' && x.date === TODAY && x.jobs === 2), digest && digest.conflicts);
  const g = await quiet(() => call(BOARD, 'GET', `/api/scheduler/board?today=${TODAY}`, null, 's.level2'));
  ok('the board GET answers as before', g.statusCode === 200 && Array.isArray(g.body.jobs), g.statusCode);
  const del = await propose('s.level2', BDEL, { resource: 'Pat Example', job: 'Test Job 200', date: TODAY }, { message: 'delete Pat Example\'s booking on Test Job 200 today' });
  const c3 = isCard(del) ? await confirm('s.level2', del.card, { confirmText: 'Pat Example' }) : null;
  const g2 = await quiet(() => call(BOARD, 'GET', `/api/scheduler/board?today=${TODAY}`, null, 's.level2'));
  ok('…after Mathis takes it off, the board lists it as deleted (goneBookings), so no open page puts it back', done(c3) && g2.statusCode === 200
    && (g2.body.goneBookings || []).length === 1, [statusOfC(c3), g2.body && g2.body.goneBookings]);
  const v = await blob(AK);
  ok('the blob keeps its shape: { version, assignments, siteTimes }', v && v.version === 1 && typeof v.assignments === 'object' && typeof v.siteTimes === 'object'
    && v.siteTimes[TODAY]['turf::tj100'] === '06:30', v);
}

// ── Guard: the kinds, tools, families and intent readings before G3 ─────────

function baseRev() {
  const git = args => execFileSync('git', ['-C', ROOT].concat(args), { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  let rev, added;
  try {
    added = git(['log', '--diff-filter=A', '--format=%H', '--', 'api/lib/mathis-actions/kinds/sched-bookings.js']).split('\n').filter(Boolean).pop();
    rev = added ? `${added}^` : 'HEAD';
  } catch (err) { return { rev: null, why: 'git could not be run here' }; }
  try { git(['cat-file', '-e', `${rev}:api/lib/mathis-actions/registry.js`]); } catch (err) {
    return { rev: null, why: `the commit before G3 (${rev}) is not in this clone (a shallow clone?)` };
  }
  // G3's own commit, when G3 is not the newest: what came after it is set aside below.
  return { rev, g3: added || null, why: '' };
}
function baseTree(rev) {
  const dir = fs.mkdtempSync(path.join(ROOT, '.g3s-base-'));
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
  const { rev, g3, why } = baseRev();
  section(`Guard: every kind, tool, family and intent reading before G3 is as it was (${rev || 'not readable'})`);
  if (!rev) { console.log(`  - skipped: ${why}; nothing to compare`); return; }
  let dir = null, dirG3 = null;
  try {
    dir = baseTree(rev);
    const reqBase = p => require(path.join(dir, p));
    const base = summaryOf(reqBase('api/lib/mathis-actions/registry.js'), reqBase('api/lib/mathis-actions/kinds'));
    const now = summaryOf(registry, rowKinds);
    // F0 gave the three Manage Lists tools Manage Lists' Scope of Work (their
    // list's enum entry, and its words after the list's own sentence): as
    // before G3 aside from exactly those.
    const F0 = require(path.join(ROOT, 'api/lib/mathis-actions/kinds/lists.js'));
    for (const n of ['propose_list_entry', 'propose_list_entry_change', 'propose_list_entry_delete']) {
      if (F0.SOW_WORDS && now.tools[n]) now.tools[n] = now.tools[n].split(JSON.stringify(' ' + F0.SOW_WORDS).slice(1, -1)).join('').split(',"scope_of_work"').join('');
    }
    // What the commits stacked on G3 added (PR 4's job kinds: kinds, tools,
    // families, records kinds), read off G3's own tree, is set aside, as the
    // F0 guard sets aside what came after it. Additions only: anything from
    // before G3 that a later commit changed or took away still fails here.
    const since = { kinds: [], tools: [], families: [], records: [] };
    if (g3) {
      dirG3 = baseTree(g3);
      const reqG3 = p => require(path.join(dirG3, p));
      const atG3 = summaryOf(reqG3('api/lib/mathis-actions/registry.js'), reqG3('api/lib/mathis-actions/kinds'));
      const newer = (a, b) => (a || []).filter(k => !(b || []).includes(k));
      Object.assign(since, { kinds: newer(Object.keys(now.kinds), Object.keys(atG3.kinds)), tools: newer(Object.keys(now.tools), Object.keys(atG3.tools)),
        families: newer(now.families, atG3.families), records: newer(now.records, atG3.records) });
      console.log(`  - set aside, added after G3 (${g3.slice(0, 8)}): kinds ${since.kinds.join(', ') || 'none'}; tools ${since.tools.join(', ') || 'none'}; `
        + `families ${since.families.join(', ') || 'none'}; records kinds ${since.records.join(', ') || 'none'}`);
    }
    for (const k of since.kinds) delete now.kinds[k];
    for (const t of since.tools) delete now.tools[t];
    now.families = now.families.filter(f => !since.families.includes(f));
    if (now.records) now.records = now.records.filter(r => !since.records.includes(r));
    const changedK = Object.keys(base.kinds).filter(k => base.kinds[k] !== now.kinds[k]);
    const addedK = Object.keys(now.kinds).filter(k => !(k in base.kinds));
    ok('every kind before G3 unchanged (family, records, verb, red, tool, multi, card fields)', !changedK.length, changedK);
    ok('…and G3\'s kinds are added (none of them there before)', G3_KINDS.every(k => addedK.includes(k)) && same(addedK.slice().sort(), G3_KINDS.slice().sort()), addedK);
    const changedT = Object.keys(base.tools).filter(t => base.tools[t] !== now.tools[t]);
    const addedT = Object.keys(now.tools).filter(t => !(t in base.tools));
    ok('every row tool before G3 unchanged (kind, family, homes, description, schema)', !changedT.length, changedT);
    ok('…and G3\'s tools are added', same(addedT.slice().sort(), Object.keys(G3_TOOLS).sort()), addedT);
    ok('the families: those before, in their order, then scheduler-booking', same(now.families.slice(0, base.families.length), base.families)
      && same(now.families.slice(base.families.length), ['scheduler-booking']), now.families);
    ok('the records kinds: those before, then sched-booking and crew (the Scheduler page\'s, E2)', base.records && same(now.records.slice(0, base.records.length), base.records)
      && ['sched-booking', 'crew'].every(k => now.records.includes(k)), now.records);
    ok('the purchase-order tools unchanged', same(now.poTools, base.poTools));
    const baseTools = reqBase('api/lib/mathis-tools.js');
    ok('the panel\'s words for every records kind before G3 unchanged', Object.keys(baseTools.LISTEN_LABEL).every(k => baseTools.LISTEN_LABEL[k] === mtools.LISTEN_LABEL[k]));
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
      delKinds: Object.fromEntries(Object.entries(r.delKinds || {}).filter(([f]) => OLDF.has(f))),
      change: r.poChange || r.families.filter(f => OLDF.has(f)).length > 0 });
    const diff = [];
    for (const str of corpus) {
      let a;
      try { a = baseIntent.readIntent(str); } catch (err) { continue; }
      const r = strip(intent.readIntent(str));
      if (flat(a) !== flat(r) && !yieldsToQuarryWords(str, a, r)) diff.push(str);   // 7B-0's quarry words aside
    }
    ok(`the intent reader: ${corpus.size} phrases from the Mathis suites read as before, the family added aside`, corpus.size > 5000 && !diff.length, diff.slice(0, 5));
    ok('…and the delete kinds before G3 are all still there, G3\'s two added', baseIntent.DELETE_KINDS.every(k => intent.DELETE_KINDS.includes(k))
      && ['sched.booking.delete', 'sched.crews.delete'].every(k => !baseIntent.DELETE_KINDS.includes(k) && intent.DELETE_KINDS.includes(k)));
  } catch (err) {
    ok('the code before G3 could be read for the guard', false, err.message);
  } finally {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    if (dirG3) fs.rmSync(dirG3, { recursive: true, force: true });
  }
}


// ── Follow-ups: machines that go with a move, a put-back weighed, the rest ──

async function moves() {
  section('A move or a re-tag takes the machines the person runs there with them, and the card says so');
  await seedAll();
  await seedKey(AK, { version: 1, assignments: { [D(4)]: [bk('p1', 'Pat Example', J100, '100'), mc('m1', 'Test Loader 10', 'Pat Example', J100, '100')],
    [D(3)]: [bk('sb1', 'Lee Sample', J100, '100'), mc('m2', 'Test Roller 20', 'Lee Sample', J100, '100')] }, siteTimes: {} });
  let p = await propose('s.level2', BOOK, { resource: 'Pat Example', job: 'Test Job 200', from_job: 'Test Job 100', date: D(4) },
    { message: `move Pat Example from Test Job 100 to Test Job 200 on ${md(D(4))}` });
  ok('a move card names the machine that goes with them (before: not said, and left behind)', isCard(p) && rowOf(p.card, 'machines')
    && rowOf(p.card, 'machines').label === 'Machines moved with them' && rowOf(p.card, 'machines').after === 'Test Loader 10', p.error || (p.card && rowsOf(p.card)));
  let c = isCard(p) ? await confirm('s.level2', p.card) : null;
  let m1 = await byId('m1');
  ok('…confirmed: the machine on the new job with them, its operator still Pat Example; the answer says it went', done(c) && m1 && m1.jobId === 'tj200' && m1.op === 'Pat Example'
    && /Test Loader 10 went with them/.test(resultOf(c).message || ''), [statusOfC(c), m1, resultOf(c).message]);
  p = await propose('s.level2', BOOK, { resource: 'Lee Sample', job: 'Test Job 100', date: D(3), cost_code: '200' },
    { message: `put Lee Sample on Test Job 100 cost code 200 on ${md(D(3))}` });
  ok('a re-tag card names the machine too', isCard(p) && rowOf(p.card, 'machines') && rowOf(p.card, 'machines').after === 'Test Roller 20', p.error || (p.card && rowsOf(p.card)));
  c = isCard(p) ? await confirm('s.level2', p.card) : null;
  const m2 = await byId('m2');
  ok('…confirmed: the machine on cost code 200 with them', done(c) && m2 && m2.costCode === '200', [statusOfC(c), m2]);
  // The machines they run changed since the card was made: stale.
  await seedKey(AK, { version: 1, assignments: { [D(4)]: [bk('p1', 'Pat Example', J100, '100'), mc('m1', 'Test Loader 10', 'Pat Example', J100, '100')] }, siteTimes: {} });
  p = await propose('s.level2', BOOK, { resource: 'Pat Example', job: 'Test Job 200', from_job: 'Test Job 100', date: D(4) },
    { message: `move Pat Example from Test Job 100 to Test Job 200 on ${md(D(4))}` });
  const r = await pagePost('s.other', AK, { op: 'add', date: D(4), id: 'm3', booking: mc('m3', 'Test Roller 20', 'Pat Example', J100, '100') });
  c = isCard(p) ? await confirm('s.level2', p.card) : null;
  ok('a machine put with them since the card was made: stale, nothing moved', r.statusCode === 200 && statusOfC(c) === 'stale' && (await byId('p1')).jobId === 'tj100',
    [r.statusCode, statusOfC(c)]);
  // Their bookings that day changed since: stale.
  await seedAll();
  p = await propose('s.level2', BOOK, { resource: 'Kim Placeholder', job: 'Test Job 100', date: D(5) }, { message: `book Kim Placeholder on Test Job 100 on ${md(D(5))}` });
  await pagePost('s.other', AK, { op: 'add', date: D(5), id: 'k9', booking: bk('k9', 'Kim Placeholder', J200, '300') });
  c = isCard(p) ? await confirm('s.level2', p.card) : null;
  ok('a booking card whose person was booked elsewhere that day since: stale, not booked twice', statusOfC(c) === 'stale'
    && (await onDay(D(5), 'Kim Placeholder')).length === 1, [statusOfC(c), await onDay(D(5), 'Kim Placeholder')]);
}

async function putBack() {
  section('A put-back is booked again: the page\'s rules at the Undo and at the confirm');
  await seedAll();
  await seedKey(AK, { version: 1, assignments: { [D(2)]: [bk('kp1', 'Kim Placeholder', J100, '100'), bk('jp1', 'Jo Pending', J100, '100')],
    [D(4)]: [bk('p1', 'Pat Example', J100, '100'), mc('m1', 'Test Loader 10', 'Pat Example', J100, '100')],
    [D(6)]: [bk('ss1', 'Sam Sample', J200, '300')] }, siteTimes: {} });
  // Approved off since the delete: no put-back card.
  let p = await propose('s.level2', BDEL, { resource: 'Kim Placeholder', date: D(2) }, { message: `delete Kim Placeholder's booking on ${md(D(2))}` });
  let c = isCard(p) ? await confirm('s.level2', p.card, { confirmText: 'Kim Placeholder' }) : null;
  await offDay('Kim Placeholder', D(2), 'approved', 'vacation', null);
  let u = await undo('s.level2', p.card);
  ok('approved off that day since the delete: its Undo makes no card, the page\'s words (before: a card that booked them)', done(c)
    && !(u.statusCode === 200 && u.body.card && u.body.card.id !== p.card.id) && flat(u.body).includes(`Kim Placeholder is approved off ${monD(D(2))}`),
    [u.statusCode, u.body && (u.body.error || u.body.card && u.body.card.kind)]);
  // A request nobody has answered: the put-back card says so.
  await offDay('Jo Pending', D(2), 'submitted', 'vacation', null);
  p = await propose('s.level2', BDEL, { resource: 'Jo Pending', date: D(2) }, { message: `delete Jo Pending's booking on ${md(D(2))}` });
  c = isCard(p) ? await confirm('s.level2', p.card, { confirmText: 'Jo Pending' }) : null;
  u = await undo('s.level2', p.card);
  let uc = withThread(u.body && u.body.card, p.card);
  ok('a day off asked for and not answered: the put-back card carries the warning', uc && uc.kind === 'sched.booking.restore'
    && (uc.warnings || []).some(w => w.includes(`Jo Pending has time off: ${monD(D(2))}: vacation \u00b7 off (requested)`)), [u.body && u.body.error, uc && uc.warnings]);
  if (uc) await cancel('s.level2', uc);
  // Kept off the Scheduler after the put-back card was made: refused at its confirm.
  p = await propose('s.level2', BDEL, { resource: 'Sam Sample', date: D(6) }, { message: `delete Sam Sample's booking on ${md(D(6))}` });
  c = isCard(p) ? await confirm('s.level2', p.card, { confirmText: 'Sam Sample' }) : null;
  u = await undo('s.level2', p.card);
  uc = withThread(u.body && u.body.card, p.card);
  await seedKey('fct_off_scheduler', { people: Object.assign({}, OFF.people, { 'sam sample': { at: '2026-01-02', by: 's.admin' } }) });
  const w0 = writes();
  const r = uc ? await confirm('s.level2', uc) : null;
  await seedKey('fct_off_scheduler', OFF);
  ok('kept off the Scheduler after the put-back card was made: refused at its confirm, the page\'s words, nothing written', statusOfC(r) === 'refused'
    && (resultOf(r).message || '').includes('Sam Sample is off the Scheduler (Manage System \u2192 Scheduler)') && writes() === w0 && !(await byId('ss1')),
    [statusOfC(r), resultOf(r).message]);
  // A machine whose operator was taken off since: no put-back card.
  p = await propose('s.level2', BDEL, { resource: 'Test Loader 10', date: D(4) }, { message: `delete Test Loader 10's booking on ${md(D(4))}` });
  c = isCard(p) ? await confirm('s.level2', p.card, { confirmText: 'Test Loader 10' }) : null;
  await pagePost('s.other', AK, { op: 'remove', date: D(4), id: 'p1' });
  u = await undo('s.level2', p.card);
  ok('a machine whose operator is no longer booked there: its Undo makes no card (before: put back alone)', done(c)
    && !(u.statusCode === 200 && u.body.card && u.body.card.id !== p.card.id) && /goes on a job with Pat Example/.test(flat(u.body)),
    [u.statusCode, u.body && (u.body.error || u.body.card && u.body.card.kind)]);
}

async function edges() {
  section('The Undo of a delete is only this login\'s; Busy is said as Busy');
  await seedAll();
  let p = await propose('s.level2', BDEL, { resource: 'Lee Sample', date: D(3) }, { message: `delete Lee Sample's booking on ${md(D(3))}` });
  let c = isCard(p) ? await confirm('s.level2', p.card, { confirmText: 'Lee Sample' }) : null;
  // The delete that stands is another login's (as when two cards took it off).
  await q(`UPDATE record_tombstones SET deleted_by = 's.other' WHERE company_code = $1 AND kind = 'sched_booking' AND record_id = 'sb1'`, [CO]);
  const u = await undo('s.level2', p.card);
  ok('a delete that stands as another login\'s: no Undo card', done(c) && !(u.statusCode === 200 && u.body.card && u.body.card.id !== p.card.id),
    [u.statusCode, u.body && (u.body.error || u.body.card && u.body.card.kind)]);
  // Every write attempt misses: the endpoint answers Busy, and the card says to confirm again.
  await seedAll();
  p = await propose('s.level2', BOOK, { resource: 'Pat Example', job: 'Test Job 200', date: D(7) }, { message: `book Pat Example on Test Job 200 on ${md(D(7))}` });
  E.hooks._retryWait = () => Promise.resolve();
  E.hooks._beforeWrite = async info => { if (info.key === AK) await q('UPDATE app_data SET updated_at = clock_timestamp() WHERE key = $1', [S(AK)]); };
  try { c = isCard(p) ? await confirm('s.level2', p.card) : null; } finally { E.hooks._beforeWrite = null; E.hooks._retryWait = null; }
  ok('the endpoint busy: not refused, "Confirm again", nothing booked', c && statusOfC(c) !== 'refused' && /Someone else was saving the Scheduler/.test(resultOf(c).message || '')
    && !(await onDay(D(7), 'Pat Example')).length, [statusOfC(c), resultOf(c).message]);
}

// ── A change to the job itself asked with a booking: both families' tools, each at its own level ──

async function jobBeside() {
  section('A change to the job itself asked with a booking: the job tools beside the Scheduler\'s, each at its own level and division');
  await seedAll();
  script = () => ({ text: 'Noted.', stop: 'end_turn' });
  const F = 'propose_job_fields', N = 'propose_job_create', R = 'propose_job_restore', A = 'propose_job_archive';
  const JOB = /^propose_job_/;
  const user = 's.other';
  try {
    // A Scheduler level 2 who is Turf level 3.
    await setRoles(user, { scheduler: 'level2', turf: 'level3' });
    for (const [message, want] of [
      ['put job MR-101 on hold tomorrow', [F, BOOK]],
      ['take job MR-101 off hold on Monday', [F, BOOK]],
      ['restore job MR-101 and put Pat Example on it Monday', [R, BOOK]],
      ['archive job MR-101 and take Pat Example off it tomorrow', [A, BOOK]],
      ['create a new job called Elm Park and book Pat Example on it tomorrow', [N, BOOK]],
      ['mark job MR-101 complete and put Pat Example on it Monday', [F, BOOK]],
    ]) {
      await ask(user, { message, renders: CONSOLE, turnId: turnId() });
      ok(`Scheduler level 2 and Turf level 3 "${message}": ${want.join(' and ')}`, want.every(n => offered().includes(n)), offered());
    }
    for (const message of ['assign Pat Example to job MR-101 tomorrow', 'put Pat Example on job MR-101 on hold tomorrow', 'restore the booking for Pat Example on job MR-101 tomorrow',
      // A booking or crew of a job named by its number, a new job's booking or
      // crew, the Scheduler named, a change order beside the job change.
      'restore job 7\'s booking for Pat Example', 'restore project 12\'s crew tomorrow', 'create a new job booking for Pat Example tomorrow', 'create a new job crew',
      'create a new job for the crew tomorrow', 'add a new job to the scheduler and assign Pat Example to it Monday',
      'put job MR-101 on hold tomorrow and add a change order']) {
      await ask(user, { message, renders: CONSOLE, turnId: turnId() });
      ok(`(guard) Scheduler level 2 and Turf level 3 "${message}": the booking tool, no job tool`, offered().includes(BOOK) && !offered().some(n => JOB.test(n)), offered());
    }
    // Each tool keeps its own level: Turf level 1 is offered no job tool; no Scheduler role, no Scheduler tool.
    await setRoles(user, { scheduler: 'level2', turf: 'level1' });
    await ask(user, { message: 'put job MR-101 on hold tomorrow', renders: CONSOLE, turnId: turnId() });
    ok('(guard) Scheduler level 2 and Turf level 1 "put job MR-101 on hold tomorrow": the booking tool, no job tool', offered().includes(BOOK) && !offered().some(n => JOB.test(n)), offered());
    await setRoles(user, { turf: 'level3' });
    await ask(user, { message: 'put job MR-101 on hold tomorrow', renders: CONSOLE, turnId: turnId() });
    ok('Turf level 3 with no Scheduler role "put job MR-101 on hold tomorrow": propose_job_fields, no Scheduler tool', offered().includes(F) && !offered().some(n => G3_TOOL.test(n)), offered());
    // The booking's own cost or sub code is the booking's: the job tools stay
    // beside it. A new job's file (a memo, a spreadsheet) is no new job.
    await setRoles(user, { scheduler: 'level2', turf: 'level3' });
    for (const [message, renders, want] of [
      ['put job TJ-100 on hold tomorrow and book Pat Example on job TJ-200 cost code 300 tomorrow', CONSOLE, true],
      ['mark job TJ-100 complete and put Pat Example on job TJ-200 sub code 01 tomorrow', CONSOLE, true],
      ['create a new job memo and book Pat Example on job TJ-100 tomorrow', CONSOLE.concat(['files', 'make']), false],
      ['create a new job spreadsheet and assign Pat Example to job TJ-100 tomorrow', CONSOLE.concat(['files', 'make']), false],
    ]) {
      await ask(user, { message, renders, turnId: turnId() });
      ok(want ? `Scheduler level 2 and Turf level 3 "${message}" (the booking names its code): ${F} and ${BOOK}`
        : `(guard) Scheduler level 2 and Turf level 3 "${message}" (a new job's file): the booking tool, no ${N}`,
      want ? offered().includes(F) && offered().includes(BOOK) : offered().includes(BOOK) && !offered().includes(N), offered());
    }
    // A crew booking's question open, asked of "…on Monday"; the next message
    // asks a job change with no day: its card carries no later-day line.
    const LINE = 'This change takes effect as soon as you confirm. Mathis cannot set it for a later day.';
    const hold = { name: F, input: { job: 'TJ-100', fields: { status: 'On Hold' } } };
    const afterOf = async thread => {
      const row = (await q('SELECT status, card FROM mathis_actions WHERE thread_id = $1 AND kind = $2 ORDER BY created_at DESC LIMIT 1', [thread, 'job.fields']))[0];
      return row ? { status: row.status, text: flat(((row.card.sections || []).find(x => x.key === 'afterwards') || {}).items || []) } : { status: null, text: '' };
    };
    const monday = (() => { let d = addDays(TODAY, 1); while (new Date(d + 'T12:00:00Z').getUTCDay() !== 1) d = addDays(d, 1); return d; })();
    for (const [message, want] of [['actually just put job TJ-100 on hold', false], ['put job TJ-100 on hold tomorrow', true]]) {
      const thread = await newThread(user);
      script = (body, i) => i === 0 ? { tools: [{ name: BOOK, input: { resource: 'Pat Example', job: 'Test Job', date: monday } }], stop: 'tool_use' } : { text: 'Which one?', stop: 'end_turn' };
      await ask(user, { message: 'book Pat Example on the test job on Monday', renders: CONSOLE, turnId: turnId(), threadId: thread });
      const open = (await q('SELECT kind FROM mathis_actions WHERE thread_id = $1 AND status = $2', [thread, 'needs']))[0];
      ok('(setup) "book Pat Example on the test job on Monday": the Scheduler asks which job', Boolean(open) && open.kind === 'sched.booking.create-edit', open);
      script = (body, i) => i === 0 ? { tools: [hold], stop: 'tool_use' } : { text: 'Noted.', stop: 'end_turn' };
      await ask(user, { message, renders: CONSOLE, turnId: turnId(), threadId: thread });
      const a = await afterOf(thread);
      ok(`…then "${message}": the job card ${want ? 'carries the later-day line (its own words)' : 'carries no later-day line'}`,
        a.status === 'proposed' && a.text.includes(LINE) === want, a);
    }
    script = () => ({ text: 'Noted.', stop: 'end_turn' });
  } finally {
    await setRoles(user, PEOPLE[user].roles);
    script = null;
  }
}

// ── The owner's answer (26 December): a weekday name on the Scheduler's cards ─
//
// "Monday" is the next Monday after the card's today (the office's day), read
// from the user's own typed words; on a Monday it is a week from today.
// "next Monday" is asked, the coming Monday or the one a week later, each a
// button. A run of weekdays goes through from/to; "every Monday" is asked
// which days. The model may pass the weekday or the date, and a date only
// where it is what the user's words read as. Every card shows the weekday and
// the date before Confirm, and that date is the one saved. Each "today" here
// is fixed: a week well after every seeded day, on each of its seven days.

const WD3 = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const WDL = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const wdOf = ds => new Date(ds + 'T12:00:00Z').getUTCDay();
const dayLong = ds => `${WD3[wdOf(ds)]} ${monD(ds)}`;
const SUN0 = (() => { let d = addDays(TODAY, 28); while (wdOf(d) !== 0) d = addDays(d, 1); return d; })();
const dayOn = wd => addDays(SUN0, wd);
const nextAfter = (today, wd) => addDays(today, ((wd - wdOf(today) + 6) % 7) + 1);
const dayRows = card => rowsOf(card).filter(r => r.key === 'date').map(r => r.after);
const needsOf = r => (r && r.card && r.card.status === 'needs' ? r.card.needs : null);
const itemDays = async card => (await itemsOf(card.id)).map(i => i.request && i.request.date);
const asks = (r, a, b) => { const n = needsOf(r); return Boolean(n) && same((n.choices || []).map(c => [c.label, c.value]), [[dayLong(a), dayLong(a)], [dayLong(b), dayLong(b)]]); };
const pat100 = (date, extra) => Object.assign({ resource: 'Pat Example', job: 'Test Job 100', date }, extra || {});

async function weekdays() {
  section('Weekday names: "Monday" is the next Monday after the card\'s today, for today on each day of the week');
  await seedAll();
  for (let t = 0; t < 7; t++) {
    const today = dayOn(t);
    for (const wd of [1, t, (t + 3) % 7]) {
      const p = await propose('s.level2', BOOK, pat100(WDL[wd]), { message: `put Pat Example on Test Job 100 ${WDL[wd]}`, today });
      const want = nextAfter(today, wd);
      ok(`today ${dayLong(today)}, "${WDL[wd]}": a card for ${dayLong(want)}${wd === t ? ' (a week from today)' : ''}, the weekday and date on it`,
        isCard(p) && same(dayRows(p.card), [dayLong(want)]) && same(await itemDays(p.card), [want]) && p.card.summary.endsWith(dayLong(want)),
        p.error || (p.card && [dayRows(p.card), p.card.status]));
      if (p.card) await cancel('s.level2', p.card);
    }
  }
  const SAT = dayOn(6), MON = dayOn(1), TUE = dayOn(2), WED = dayOn(3);
  for (const [said, value] of [['Mon', 'Mon'], ['on Monday', 'on Monday'], ['this Monday', 'this Monday'], ['this coming Monday', 'Monday'], ['Monday', 'monday']]) {
    const p = await propose('s.level2', BOOK, pat100(value), { message: `book Pat Example on Test Job 100 ${said}`, today: SAT });
    ok(`"${said}" (the model passes "${value}"), today a Saturday: ${dayLong(nextAfter(SAT, 1))}`, isCard(p) && same(await itemDays(p.card), [nextAfter(SAT, 1)]), p.error || (p.card && p.card.status));
    if (p.card) await cancel('s.level2', p.card);
  }
  let p = await propose('s.level2', BOOK, pat100('today'), { message: 'book Pat Example on Test Job 100 today', today: MON });
  ok('"today" on a Monday is still today', isCard(p) && same(await itemDays(p.card), [MON]) && same(dayRows(p.card), [dayLong(MON)]), p.error);
  if (p.card) await cancel('s.level2', p.card);
  p = await propose('s.level2', BOOK, pat100('Sat'), { message: 'book Pat Example on Test Job 100 Sat', today: TUE });
  ok('"Sat" with a capital S: the next Saturday', isCard(p) && same(await itemDays(p.card), [nextAfter(TUE, 6)]), p.error);
  if (p.card) await cancel('s.level2', p.card);
  p = await propose('s.level2', BOOK, pat100('sat'), { message: 'Pat Example sat out, book him on Test Job 100 on sat', today: TUE });
  ok('…a lower-case "sat" is a word, not a day: no card', !isCard(p) && /not a day this card can read/.test(p.error || ''), p.error || (p.card && p.card.status));

  section('Weekday names: the model may pass the date, only where it is what the user\'s words read as');
  const mon = nextAfter(SAT, 1);
  p = await propose('s.level2', BOOK, pat100(mon), { message: 'put Pat Example on Test Job 100 Monday', today: SAT });
  ok('"Monday", the model passes its date (ISO): the card', isCard(p) && same(await itemDays(p.card), [mon]), p.error);
  if (p.card) await cancel('s.level2', p.card);
  p = await propose('s.level2', BOOK, pat100(md(mon).replace(/\/\d{4}$/, '')), { message: 'put Pat Example on Test Job 100 Monday', today: SAT });
  ok('…or as a short date (12/28): the card', isCard(p) && same(await itemDays(p.card), [mon]), p.error);
  if (p.card) await cancel('s.level2', p.card);
  for (const [wrong, why] of [[addDays(mon, 1), 'the Tuesday after'], [addDays(mon, 7), 'the Monday a week later'], [SAT, 'today']]) {
    p = await propose('s.level2', BOOK, pat100(wrong), { message: 'put Pat Example on Test Job 100 Monday', today: SAT });
    ok(`…a wrong date (${why}): no card, and the model is told what "Monday" reads as`, !isCard(p) && /Use the user's own day/.test(p.error || '')
      && (p.error || '').includes(`"Monday" is ${dayLong(mon)}`), p.error || (p.card && p.card.status));
  }
  p = await propose('s.level2', BOOK, pat100(MON), { message: 'put Pat Example on Test Job 100 Monday', today: MON });
  ok('…on a Monday, the model\'s "today" for "Monday": no card (Monday is a week from today)', !isCard(p) && (p.error || '').includes(`"Monday" is ${dayLong(addDays(MON, 7))}`), p.error || (p.card && p.card.status));
  p = await propose('s.level2', BOOK, pat100('Monday'), { message: 'put Pat Example on Test Job 100 tomorrow', today: SAT });
  ok('…a weekday the user never typed: no card', !isCard(p) && /Use the user's own day/.test(p.error || ''), p.error || (p.card && p.card.status));
  p = await propose('s.level2', BOOK, pat100('last Monday'), { message: 'put Pat Example on Test Job 100 last Monday', today: SAT });
  ok('…"last Monday" is not read: no card', !isCard(p) && /not a day this card can read/.test(p.error || ''), p.error || (p.card && p.card.status));
  p = await propose('s.level2', BOOK, pat100('Monday after next'), { message: 'put Pat Example on Test Job 100 Monday after next', today: SAT });
  ok('…nor "Monday after next"', !isCard(p) && /not a day this card can read/.test(p.error || ''), p.error || (p.card && p.card.status));

  section('Weekday names: "next Monday" is asked, two buttons, the coming Monday and the one a week later');
  for (const today of [SAT, MON, WED]) {
    const a = nextAfter(today, 1), b = addDays(a, 7);
    for (const value of ['next Monday', 'Monday', a, b]) {
      p = await propose('s.level2', BOOK, pat100(value), { message: 'put Pat Example on Test Job 100 next Monday', today });
      ok(`today ${dayLong(today)}, "next Monday" (the model passes "${value}"): asked, ${dayLong(a)} or ${dayLong(b)}; no card`, asks(p, a, b)
        && /could be/.test(needsOf(p).question) && !(await itemsOf(p.card.id)).length, p.error || (p.card && [p.card.status, p.card.needs]));
      if (p.card) await cancel('s.level2', p.card);
    }
  }
  p = await propose('s.level2', BOOK, pat100('Monday next week'), { message: 'put Pat Example on Test Job 100 Monday next week', today: WED });
  ok('"Monday next week": asked the same way', asks(p, nextAfter(WED, 1), addDays(nextAfter(WED, 1), 7)), p.error || (p.card && p.card.needs));
  if (p.card) await cancel('s.level2', p.card);
  // The owner's rule: "this Monday" is the next Monday after today, as "Monday" is; on a Monday, a week from today.
  for (const value of ['this Monday', 'Monday', addDays(MON, 7)]) {
    p = await propose('s.level2', BOOK, pat100(value), { message: 'put Pat Example on Test Job 100 this Monday', today: MON });
    ok(`"this Monday" said on a Monday (the model passes "${value}"): the card for a week from today, ${dayLong(addDays(MON, 7))}, no question`,
      isCard(p) && same(await itemDays(p.card), [addDays(MON, 7)]) && same(dayRows(p.card), [dayLong(addDays(MON, 7))]), p.error || (p.card && [p.card.status, p.card.needs]));
    if (p.card) await cancel('s.level2', p.card);
  }
  p = await propose('s.level2', BOOK, pat100(MON), { message: 'put Pat Example on Test Job 100 this Monday', today: MON });
  ok('…the model passes today for it: no card', !isCard(p) && /Use the user's own day/.test(p.error || ''), p.error || (p.card && p.card.status));
  if (p.card) await cancel('s.level2', p.card);

  section('Weekday names: the button pressed makes the card, and its date is the one saved');
  const A = nextAfter(SAT, 1), B = addDays(A, 7);
  let q1 = await propose('s.level2', BOOK, pat100('next Monday'), { message: 'put Pat Example on Test Job 100 next Monday', today: SAT });
  ok('(setup) the question', asks(q1, A, B), q1.error);
  const later = needsOf(q1) ? needsOf(q1).choices[1].value : dayLong(B);
  // The button is sent as the next message, as if typed; the model passes the weekday again.
  p = await propose('s.level2', BOOK, pat100('next Monday'), { message: later, thread: q1.thread, today: SAT });
  ok(`"${later}" pressed, the model passes "next Monday" again: the card for ${dayLong(B)}`, isCard(p) && same(await itemDays(p.card), [B]) && same(dayRows(p.card), [dayLong(B)]),
    p.error || (p.card && [p.card.status, p.card.needs]));
  let c = isCard(p) ? await confirm('s.level2', p.card) : null;
  ok('…confirmed: Pat Example is booked on that day, and on no other', done(c) && (await onDay(B, 'Pat Example')).length === 1 && !(await onDay(A, 'Pat Example')).length,
    [statusOfC(c), (await bookings()).filter(x => x.resource === 'Pat Example').map(x => x._d)]);
  // Each answer on a question of its own (a card made from one closes it).
  for (const [value, want] of [[dayLong(A), A], [A, A], [md(A).replace(/\/\d{4}$/, ''), A], [B, null]]) {
    q1 = await propose('s.level2', BOOK, pat100('next Monday', { job: 'Test Job 200' }), { message: 'put Pat Example on Test Job 200 next Monday', today: SAT });
    p = await propose('s.level2', BOOK, pat100(value, { job: 'Test Job 200' }), { message: dayLong(A), thread: q1.thread, today: SAT });
    if (want) ok(`"${dayLong(A)}" pressed, the model passes "${value}": the card for ${dayLong(want)}`, isCard(p) && same(await itemDays(p.card), [want]), p.error || (p.card && p.card.status));
    else ok(`…the model passes the other Monday (${value}) after "${dayLong(A)}" was pressed: no card`, !isCard(p) && /Use the user's own day/.test(p.error || ''), p.error || (p.card && p.card.status));
    if (p.card) await cancel('s.level2', p.card);
  }

  section('Weekday names: a date typed with another weekday beside it is asked');
  await seedAll();
  const tue = nextAfter(SAT, 2);
  const mis = addDays(tue, 6);   // a Monday, typed as "Tuesday"
  p = await propose('s.level2', BOOK, pat100(md(mis)), { message: `put Pat Example on Test Job 100 Tuesday ${md(mis)}`, today: SAT });
  ok(`"Tuesday ${md(mis)}" (a Monday): asked, ${dayLong(mis)} or ${dayLong(addDays(mis, 1))}`, asks(p, mis, addDays(mis, 1)) && /not the same day/.test(needsOf(p).question),
    p.error || (p.card && p.card.needs));
  const q2 = p;
  p = await propose('s.level2', BOOK, pat100(md(mis)), { message: dayLong(addDays(mis, 1)), thread: q2.thread, today: SAT });
  ok('…the user picks the Tuesday, the model still passes the typed date: asked again, no card', !isCard(p) && needsOf(p), p.error || (p.card && p.card.status));
  p = await propose('s.level2', BOOK, pat100(dayLong(addDays(mis, 1))), { message: dayLong(addDays(mis, 1)), thread: q2.thread, today: SAT });
  ok('…the model passes the Tuesday picked: the card for it', isCard(p) && same(await itemDays(p.card), [addDays(mis, 1)]), p.error || (p.card && p.card.status));
  if (p.card) await cancel('s.level2', p.card);
  p = await propose('s.level2', BOOK, pat100(md(mis)), { message: `put Pat Example on Test Job 100 Monday ${md(mis)}`, today: SAT });
  ok('…a date typed with its own weekday: the card, no question', isCard(p) && same(await itemDays(p.card), [mis]), p.error || (p.card && p.card.status));
  if (p.card) await cancel('s.level2', p.card);

  section('Weekday names: a run of days through from and to; "every Monday" is asked which days');
  await seedAll();
  p = await propose('s.level2', BOOK, { resource: 'Pat Example', job: 'Test Job 100', from: 'Monday', to: 'Wednesday' }, { message: 'put Pat Example on Test Job 100 Monday to Wednesday', today: TUE });
  const run = [0, 1, 2].map(i => addDays(nextAfter(TUE, 1), i));
  ok(`"Monday to Wednesday", today a Tuesday: ${run.map(dayLong).join(', ')} (the Wednesday after that Monday), each with its weekday and date`, isCard(p)
    && same(await itemDays(p.card), run) && same(dayRows(p.card), run.map(dayLong)), p.error || (p.card && p.card.status));
  if (p.card) await cancel('s.level2', p.card);
  p = await propose('s.level2', BOOK, { resource: 'Pat Example', job: 'Test Job 100', from: nextAfter(TUE, 1), to: addDays(nextAfter(TUE, 1), 2) },
    { message: 'put Pat Example on Test Job 100 Monday through Wednesday', today: TUE });
  ok('…the model passes both dates (ISO): the same card', isCard(p) && same(await itemDays(p.card), run), p.error || (p.card && p.card.status));
  if (p.card) await cancel('s.level2', p.card);
  p = await propose('s.level2', BOOK, { resource: 'Pat Example', job: 'Test Job 100', from: nextAfter(TUE, 1), to: addDays(nextAfter(TUE, 1), 9) },
    { message: 'put Pat Example on Test Job 100 Monday through Wednesday', today: TUE });
  ok('…a last day a week too late: no card', !isCard(p) && /Use the user's own day/.test(p.error || ''), p.error || (p.card && p.card.status));
  p = await propose('s.level2', BOOK, { resource: 'Pat Example', job: 'Test Job 100', from: 'Monday', to: 'Friday', weekdays: true }, { message: 'put Pat Example on Test Job 100 Monday through Friday', today: SAT });
  ok('"Monday through Friday", today a Saturday: five days', isCard(p) && same(await itemDays(p.card), [0, 1, 2, 3, 4].map(i => addDays(nextAfter(SAT, 1), i))), p.error || (p.card && p.card.status));
  if (p.card) await cancel('s.level2', p.card);
  p = await propose('s.level2', BOOK, { resource: 'Pat Example', job: 'Test Job 100', from: 'next Monday', to: 'Wednesday' }, { message: 'put Pat Example on Test Job 100 next Monday to Wednesday', today: SAT });
  ok('"next Monday to Wednesday": the first day asked first', asks(p, nextAfter(SAT, 1), addDays(nextAfter(SAT, 1), 7)), p.error || (p.card && p.card.status));
  if (p.card) await cancel('s.level2', p.card);
  for (const [said, input] of [['every Monday', { date: 'every Monday' }], ['every Monday', { date: 'Monday' }], ['Mondays', { date: 'Mondays' }],
    ['every Monday', { dates: [nextAfter(SAT, 1), addDays(nextAfter(SAT, 1), 7)] }]]) {
    p = await propose('s.level2', BOOK, Object.assign({ resource: 'Pat Example', job: 'Test Job 100' }, input), { message: `put Pat Example on Test Job 100 ${said}`, today: SAT });
    ok(`"${said}" (the model passes ${JSON.stringify(input)}): asked which days, no buttons, no card`, Boolean(needsOf(p)) && /Which days\?/.test(needsOf(p).question)
      && !(needsOf(p).choices || []).length && !(await itemsOf(p.card.id)).length, p.error || (p.card && p.card.status));
    if (p.card) await cancel('s.level2', p.card);
  }
  p = await propose('s.level2', BOOK, { resources: ['Pat Example', 'Sam Sample'], job: 'Test Job 200', date: 'Thursday' }, { message: 'put Pat Example and Sam Sample on Test Job 200 Thursday', today: SAT });
  ok('two people on one day: the card\'s title and each booking show the weekday and date', isCard(p) && p.card.title.endsWith(dayLong(nextAfter(SAT, 4)))
    && same(dayRows(p.card), [dayLong(nextAfter(SAT, 4)), dayLong(nextAfter(SAT, 4))]), p.error || (p.card && [p.card.title, dayRows(p.card)]));
  if (p.card) await cancel('s.level2', p.card);

  section('Weekday names: the delete and the site time cards read them the same way');
  await seedAll();
  const thu = nextAfter(SAT, 4);
  await seedKey(AK, { version: 1, assignments: { [thu]: [bk('wk1', 'Lee Sample', J100, '100')] }, siteTimes: {} });
  p = await propose('s.level2', BDEL, { resource: 'Lee Sample', date: 'Thursday' }, { message: 'delete Lee Sample\'s booking on Thursday', today: SAT });
  ok('a delete, "Thursday": the card for Lee Sample\'s booking that day, its weekday and date shown', isCard(p) && same(dayRows(p.card), [dayLong(thu)]), p.error || (p.card && p.card.status));
  c = isCard(p) ? await confirm('s.level2', p.card, { confirmText: 'Lee Sample' }) : null;
  ok('…confirmed: that day\'s booking is gone', done(c) && !(await byId('wk1')), statusOfC(c));
  p = await propose('s.level2', BDEL, { resource: 'Lee Sample', date: 'next Thursday' }, { message: 'delete Lee Sample\'s booking next Thursday', today: SAT });
  ok('…"next Thursday" on a delete: asked, two buttons', asks(p, thu, addDays(thu, 7)), p.error || (p.card && p.card.status));
  if (p.card) await cancel('s.level2', p.card);
  p = await propose('s.level2', TIME, { job: 'Test Job 100', date: 'Thursday', what: 'site', value: '6:30' }, { message: 'set the site time for Test Job 100 Thursday to 6:30', today: SAT });
  ok('a site time, "Thursday": the card for that day', isCard(p) && same(dayRows(p.card), [dayLong(thu)]), p.error || (p.card && p.card.status));
  c = isCard(p) ? await confirm('s.level2', p.card) : null;
  ok('…confirmed: stored on that day', done(c) && (await timeAt(thu, 'turf::tj100')) === '06:30', statusOfC(c));

  section('Weekday names: a stale card made again keeps its day');
  await seedAll();
  p = await propose('s.level2', BOOK, pat100('Friday'), { message: 'book Pat Example on Test Job 100 Friday', today: SAT });
  const fri = nextAfter(SAT, 5);
  await pagePost('s.other', AK, { op: 'add', date: fri, id: 'wkf', booking: bk('wkf', 'Pat Example', J200, '300') });
  c = isCard(p) ? await confirm('s.level2', p.card) : null;
  const nxt = c && c.body && c.body.next;
  ok('changed on the page since: stale, and the card made again shows the same day', statusOfC(c) === 'stale' && nxt && same(dayRows(nxt), [dayLong(fri)]),
    [statusOfC(c), nxt && dayRows(nxt)]);
  const c2 = nxt ? await confirm('s.level2', Object.assign({ thread: p.thread }, nxt)) : null;
  ok('…confirmed: booked on that day', done(c2) && (await onDay(fri, 'Pat Example')).some(x => x.jobId === 'tj100'), statusOfC(c2));

  section('Weekday names: an older console, and the levels as before');
  await seedAll();
  p = await propose('s.level2', BOOK, pat100('Monday'), { message: 'put Pat Example on Test Job 100 Monday', today: SAT, multi: false });
  ok('a console that draws one record a card: the weekday card', isCard(p) && same(await itemDays(p.card), [nextAfter(SAT, 1)]), p.error);
  if (p.card) await cancel('s.level2', p.card);
  p = await propose('s.level2', BOOK, pat100('next Monday'), { message: 'put Pat Example on Test Job 100 next Monday', today: SAT, multi: false });
  ok('…and the two-button question (a question every console draws)', asks(p, nextAfter(SAT, 1), addDays(nextAfter(SAT, 1), 7)), p.error);
  if (p.card) await cancel('s.level2', p.card);
  p = await propose('s.level2', BOOK, { resource: 'Pat Example', job: 'Test Job 100', from: 'Monday', to: 'Wednesday' }, { message: 'put Pat Example on Test Job 100 Monday to Wednesday', today: SAT, multi: false });
  ok('…a run of days there: told to reload, as any card of several', !isCard(p) && /cannot show a card of several records/.test(p.error || ''), p.error || (p.card && p.card.status));
  p = await propose('s.level2', BOOK, pat100(md(D(2))), { message: `book Pat Example on Test Job 100 on ${md(D(2))}`, today: SAT });
  ok('a date typed as before: the card as before', isCard(p) && same(await itemDays(p.card), [D(2)]), p.error);
  if (p.card) await cancel('s.level2', p.card);
  for (const user of ['s.level1', 's.sales', 's.none', 'role.admin', 'legacy.admin']) {
    for (const said of ['Monday', 'next Monday', 'every Monday']) {
      p = await propose(user, BOOK, pat100(said), { message: `put Pat Example on Test Job 100 ${said}`, today: SAT });
      ok(`${user}, "${said}": refused before any question or card`, !p.card && typeof p.error === 'string', p.error || (p.card && p.card.status));
    }
  }
  for (const user of ['s.level3', 's.admin', 'plat.a']) {
    p = await propose(user, BOOK, pat100('Monday'), { message: 'put Pat Example on Test Job 100 Monday', today: SAT });
    ok(`${user}, "Monday": the card`, isCard(p), p.error);
    if (p.card) await cancel(user, p.card);
  }

  section('Weekday names: a weekday inside a job, crew, person or machine name, or the note\'s own text, is not a day the user said');
  await seedAll();
  await seedKey('fct_projects_index', { ids: ['tj100', 'tj200', 'tjsun', 'tjmon'], _ts: 3 });
  await seedKey('fct_project_tjsun', JOB('tjsun', 'Sunday Park Fields', 'SP-1', [['100', 7]]));
  await seedKey('fct_project_tjmon', JOB('tjmon', 'Mon Valley Turf', 'MV-1', [['100', 7]]));
  await seedKey(CK, { version: 1, crews: [{ id: 'cF1', name: 'Friday Crew', members: [{ name: 'Kim Placeholder', kind: 'emp' }, { name: 'Lee Sample', kind: 'emp' }] }] });
  for (const [msg, input] of [
    ['put Pat Example on Sunday Park Fields', { resource: 'Pat Example', job: 'Sunday Park Fields', date: 'Sunday' }],
    ['put Pat Example on Sunday Park Fields', { resource: 'Pat Example', job: 'Sunday Park Fields', date: nextAfter(SAT, 0) }],
    ['put Pat Example on Sunday Park Fields', { resource: 'Pat Example', job: 'Sunday Park Fields', date: nextAfter(SAT, 3) }],
    ['put Pat Example on Mon Valley Turf', { resource: 'Pat Example', job: 'Mon Valley Turf', date: nextAfter(SAT, 1) }],
    ['book the Friday Crew on Test Job 100', { crew: 'Friday Crew', job: 'Test Job 100', date: 'Friday' }],
    // A name shortened as people type it.
    ['put Pat Example on Sunday Park', { resource: 'Pat Example', job: 'Sunday Park', date: 'Sunday' }],
    ['put Pat Example on Mon Valley', { resource: 'Pat Example', job: 'Mon Valley', date: 'Monday' }],
  ]) {
    p = await propose('s.level2', BOOK, input, { message: msg, today: SAT });
    ok(`"${msg}" (the model passes ${JSON.stringify(input.date)}): no card, a name is not a day, and no day is offered to the model`,
      !isCard(p) && /Use the user's own day/.test(p.error || '') && !/The user's "/.test(p.error || ''), p.error || (p.card && p.card.status));
    if (p.card) await cancel('s.level2', p.card);
  }
  p = await propose('s.level2', BOOK, { resource: 'Pat Example', job: 'Sunday Park Fields', date: 'Monday' }, { message: 'put Pat Example on Sunday Park Fields Monday', today: SAT });
  ok('…a day typed beside that name still reads', isCard(p) && same(await itemDays(p.card), [nextAfter(SAT, 1)]) && same(dayRows(p.card), [dayLong(nextAfter(SAT, 1))]),
    p.error || (p.card && p.card.status));
  if (p.card) await cancel('s.level2', p.card);
  p = await propose('s.level2', BOOK, { resource: 'Pat Example', job: 'Sunday Park', date: 'Monday' }, { message: 'put Pat Example on Sunday Park Monday', today: SAT });
  ok('…and beside a shortened name', isCard(p) && same(await itemDays(p.card), [nextAfter(SAT, 1)]), p.error || (p.card && p.card.status));
  if (p.card) await cancel('s.level2', p.card);
  p = await propose('s.level2', BOOK, pat100('Sunday'), { message: 'put Pat Example on Test Job 100 Sunday, park the roller', today: SAT });
  ok('…a weekday followed by a word of such a name in another sense ("Sunday, park the roller") still reads', isCard(p) && same(await itemDays(p.card), [nextAfter(SAT, 0)]),
    p.error || (p.card && p.card.status));
  if (p.card) await cancel('s.level2', p.card);
  p = await propose('s.level2', BOOK, { resource: 'Pat Example', job: 'Sunday Park Fields', date: 'Sunday' }, { message: 'put Pat Example on Sunday Park Fields on Sunday', today: SAT });
  ok('…and that name\'s own weekday, typed again as the day, reads', isCard(p) && same(await itemDays(p.card), [nextAfter(SAT, 0)]), p.error || (p.card && p.card.status));
  if (p.card) await cancel('s.level2', p.card);
  p = await propose('s.level2', TIME, { job: 'Sunday Park Fields', date: 'Sunday', what: 'site', value: '6:30' }, { message: 'set the site time on Sunday Park Fields to 6:30', today: SAT });
  ok('a site time on that job, the model passes "Sunday": no card', !isCard(p) && /Use the user's own day/.test(p.error || ''), p.error || (p.card && p.card.status));
  p = await propose('s.level2', TIME, { job: 'Test Job 100', date: 'Monday', what: 'note', line: 1, value: 'crew meeting Monday' },
    { message: `set note line 1 on Test Job 100 for ${md(D(2))} to crew meeting Monday`, today: SAT });
  ok('a weekday inside the note\'s own text is not the note\'s day', !isCard(p) && /Use the user's own day/.test(p.error || ''), p.error || (p.card && p.card.status));
  p = await propose('s.level2', TIME, { job: 'Test Job 100', date: md(D(2)), what: 'note', line: 1, value: 'crew meeting Monday' },
    { message: `set note line 1 on Test Job 100 for ${md(D(2))} to crew meeting Monday`, today: SAT });
  ok('…the date the user typed for it: the card', isCard(p) && same(dayRows(p.card), [dayLong(D(2))]), p.error || (p.card && p.card.status));
  if (p.card) await cancel('s.level2', p.card);
  const JSUN = { division: 'turf', id: 'tjsun', name: 'Sunday Park Fields' };
  for (const [job, where] of [[JSUN, 'booked on that job'], [J100, 'booked on another job']]) {
    await seedKey(AK, { version: 1, assignments: { [nextAfter(SAT, 0)]: [bk('wsun', 'Lee Sample', job, '100')] }, siteTimes: {} });
    p = await propose('s.level2', BDEL, { resource: 'Lee Sample', date: 'Sunday' }, { message: 'take Lee Sample off Sunday Park Fields', today: SAT });
    ok(`a delete, "take Lee Sample off Sunday Park Fields" with no day (Lee ${where} that Sunday), the model passes "Sunday": no card`,
      !isCard(p) && /Use the user's own day/.test(p.error || ''), p.error || (p.card && p.card.status));
    if (p.card) await cancel('s.level2', p.card);
  }
  p = await propose('s.level2', BDEL, { resource: 'Lee Sample', date: 'Sunday' }, { message: 'take Lee Sample off his Sunday booking', today: SAT });
  ok('…"his Sunday booking": the card for that Sunday', isCard(p) && same(dayRows(p.card), [dayLong(nextAfter(SAT, 0))]), p.error || (p.card && p.card.status));
  if (p.card) await cancel('s.level2', p.card);
  // Through the chat handler, with a scripted stand-in model that passes the weekday in the job's name.
  script = (body, i) => (i === 0 ? { tools: [{ name: BOOK, input: { resource: 'Pat Example', job: 'Sunday Park Fields', date: 'Sunday' } }], stop: 'tool_use' }
    : { text: 'Which day?', stop: 'end_turn' });
  const rn = await ask('s.level2', { message: 'put Pat Example on Sunday Park Fields', renders: CONSOLE, turnId: turnId() });
  const tr = JSON.stringify(sent[1] && sent[1].messages && sent[1].messages[sent[1].messages.length - 1]);
  ok('…through the chat: no card, and the model is told the day is not in what the user typed', rn.statusCode === 200
    && !((rn.body && rn.body.proposals) || []).some(x => x && x.status === 'proposed') && /is_error/.test(tr) && /Use the user's own day/.test(tr), [rn.statusCode, tr.slice(0, 300)]);
  script = null;
  await seedAll();

  section('Weekday names: a weekday moved by the words around it is not the coming one');
  for (const [said, val] of [['a week from Monday', 'Monday'], ['a week from Monday', 'a week from Monday'], ['Monday week', 'Monday'], ['two weeks from Friday', 'Friday'],
    ['Monday in two weeks', 'Monday'], ['the first Monday in January', 'Monday'], ['the second Tuesday of March', 'Tuesday'], ["the Monday after New Year's", 'Monday'],
    ['the day before Friday', 'Friday']]) {
    p = await propose('s.level2', BOOK, pat100(val), { message: `put Pat Example on Test Job 100 ${said}`, today: SAT });
    ok(`"${said}" (the model passes "${val}"): not read as the coming one, no card, no day offered`, !isCard(p) && !/The user's "/.test(p.error || ''), p.error || (p.card && p.card.status));
    if (p.card) await cancel('s.level2', p.card);
  }
  p = await propose('s.level2', BOOK, pat100(addDays(nextAfter(SAT, 1), 7)), { message: 'put Pat Example on Test Job 100 a week from Monday', today: SAT });
  ok('…the model\'s own date for "a week from Monday" is not steered to the coming Monday', !isCard(p) && !(p.error || '').includes(dayLong(nextAfter(SAT, 1))), p.error || (p.card && p.card.status));
  for (const said of ['Monday after lunch', 'Monday before 7', 'Monday in Marysville', 'Monday after work', 'Monday weekly crew']) {
    p = await propose('s.level2', BOOK, pat100('Monday'), { message: `put Pat Example on Test Job 100 ${said}`, today: SAT });
    ok(`"${said}": still the coming Monday`, isCard(p) && same(await itemDays(p.card), [nextAfter(SAT, 1)]), p.error || (p.card && p.card.status));
    if (p.card) await cancel('s.level2', p.card);
  }

  section('Weekday names: "Monday 1/2 day" is a half day on Monday, not Jan 2');
  const halfToday = '2026-12-26';
  p = await propose('s.level2', BOOK, pat100('Monday', { half: true }), { message: 'put Pat Example on Test Job 100 Monday 1/2 day', today: halfToday });
  ok('"Monday 1/2 day": the card for the Monday (Mon Dec 28), a half day', isCard(p) && same(await itemDays(p.card), ['2026-12-28']) && same(dayRows(p.card), ['Mon Dec 28']),
    p.error || (p.card && p.card.needs));
  if (p.card) await cancel('s.level2', p.card);
  for (const val of ['1/2', 'Monday 1/2']) {
    p = await propose('s.level2', BOOK, pat100(val, { half: true }), { message: 'put Pat Example on Test Job 100 Monday 1/2 day', today: halfToday });
    ok(`…the model passes "${val}": no card, no question offering Jan 2 or Jan 4, and told the user's Monday`, !isCard(p) && !needsOf(p) && /"Monday" is Mon Dec 28/.test(p.error || ''),
      p.error || (p.card && [p.card.status, p.card.needs]));
    if (p.card) await cancel('s.level2', p.card);
  }
  p = await propose('s.level2', BOOK, pat100('1/2', { half: true }), { message: 'put Pat Example on Test Job 100 for a 1/2 day', today: halfToday });
  ok('"a 1/2 day" with no day: no card for Jan 2', !isCard(p) && !needsOf(p), p.error || (p.card && p.card.status));
  if (p.card) await cancel('s.level2', p.card);
  const shortD2 = md(D(2)).replace(/\/\d{4}$/, '');
  p = await propose('s.level2', BOOK, pat100(shortD2), { message: `put Pat Example on Test Job 100 for the ${shortD2} day shift`, today: SAT });
  ok(`a date followed by "day shift" ("${shortD2} day shift") still reads as that date`, isCard(p) && same(await itemDays(p.card), [D(2)]), p.error || (p.card && p.card.status));
  if (p.card) await cancel('s.level2', p.card);

  section('Weekday names: "c\'mon" is not Monday');
  for (const msg of ["c'mon, put Pat Example on Test Job 100", 'c\u2019mon, put Pat Example on Test Job 100']) {
    p = await propose('s.level2', BOOK, pat100('Monday'), { message: msg, today: SAT });
    ok(`"${msg.slice(0, 6)}…" (the model passes "Monday"): no card`, !isCard(p) && /Use the user's own day/.test(p.error || ''), p.error || (p.card && p.card.status));
    if (p.card) await cancel('s.level2', p.card);
  }
  p = await propose('s.level2', BOOK, pat100('Mon'), { message: "c'mon, put Pat Example on Test Job 100 Mon", today: SAT });
  ok('…a "Mon" typed after it still reads', isCard(p) && same(await itemDays(p.card), [nextAfter(SAT, 1)]), p.error || (p.card && p.card.status));
  if (p.card) await cancel('s.level2', p.card);

  section('Weekday names: only the Scheduler\'s cards read them');
  const R_ = require(path.join(ROOT, 'api/lib/mathis-actions/resolve.js'));
  ok('dateValue reads no weekday, for every other card', ['Monday', 'next Monday', 'Mon', 'this Monday'].every(v => R_.dateValue(v, SAT) === null));
  ok('anchoredDate without the Scheduler\'s option takes no weekday', !R_.anchoredDate(nextAfter(SAT, 1), ['put Pat Example on Test Job 100 Monday'], SAT)
    && R_.anchoredDate(nextAfter(SAT, 1), ['put Pat Example on Test Job 100 Monday'], SAT, { weekdays: true }));
  const ye = R_.weekdaysIn('put Pat Example on Test Job 100 next Monday', '2026-12-26')[0] || {};
  ok('across the year\'s end (today Sat Dec 26 2026): "Monday" is 2026-12-28; "next Monday" asks Dec 28 or 2027-01-04; "Mon Jan 4" reads 2027-01-04',
    (R_.weekdaysIn('Monday', '2026-12-26')[0] || {}).iso === '2026-12-28' && same(ye.isos, ['2026-12-28', '2027-01-04'])
    && (R_.dayValue('Mon Jan 4', '2026-12-26') || {}).iso === '2027-01-04', [R_.weekdaysIn('Monday', '2026-12-26'), ye, R_.dayValue('Mon Jan 4', '2026-12-26')]);
  const lab = t => (R_.weekdaysIn(t, '2026-12-26')[0] || {});
  ok('a weekday beside a date is its label, either side ("Mon Dec 28", "Monday: 12/28", "12/28 (Mon)"); a wrong one is marked',
    ['Mon Dec 28', 'Monday: 12/28', '12/28 (Mon)', 'Dec 28, Monday'].every(t => lab(t).kind === 'label' && lab(t).iso === '2026-12-28' && lab(t).ok)
    && lab('Tuesday 12/28').kind === 'label' && lab('Tuesday 12/28').ok === false && lab('12/28 (Tue)').ok === false
    // A run's last date is not the label of the weekday after it.
    && ['12/28-12/30 Monday to Wednesday', '12/28 - 12/30 Monday'].every(t => lab(t).kind === 'day' && lab(t).iso === '2026-12-28'),
    ['Mon Dec 28', 'Monday: 12/28', '12/28 (Mon)', 'Dec 28, Monday', 'Tuesday 12/28', '12/28 (Tue)', '12/28 - 12/30 Monday'].map(lab));
  const kindOf = (t, today) => (R_.weekdaysIn(t, today || '2026-12-26')[0] || {}).kind || null;
  ok('unit: a weekday moved by the words around it is not read; "c\'mon" is no weekday; a place or a time beside it leaves it the coming one',
    ['a week from Monday', 'Monday week', 'two weeks from Friday', 'Monday in two weeks', 'the first Monday in January', 'the Monday after New Year\'s', 'the day before Friday']
      .every(t => kindOf(t) === 'unread')
    && !R_.weekdaysIn("c'mon", '2026-12-26').length && !R_.weekdaysIn('c\u2019mon', '2026-12-26').length
    && ['Monday after lunch', 'Monday in Marysville', 'Monday of Decatur week', 'Monday weekly', 'Monday before 7'].every(t => kindOf(t) === 'day')
    && kindOf('this Monday', '2027-01-04') === 'day' && (R_.weekdaysIn('this Monday', '2027-01-04')[0] || {}).iso === '2027-01-11',
    ['a week from Monday', 'Monday week', 'Monday in Marysville', 'Monday of Decatur week', 'Monday weekly', 'this Monday'].map(t => [t, R_.weekdaysIn(t, '2026-12-26')]));
  const users = [];
  const walk = dir => { for (const f of fs.readdirSync(dir)) { const full = path.join(dir, f); if (fs.statSync(full).isDirectory()) walk(full); else if (f.endsWith('.js')) users.push(full); } };
  walk(path.join(ROOT, 'api'));
  const readers_ = users.filter(f => /weekdays:\s*true|\.dayValue\(|\.weekdaysIn\(|\.weekdayAnswer\(|\.weekdayOpen\(|\.weekdayConflict\(/.test(fs.readFileSync(f, 'utf8'))
    && !f.endsWith(path.join('mathis-actions', 'resolve.js'))).map(f => path.relative(ROOT, f));
  ok('…the weekday reading is used by kinds/sched-bookings.js alone', same(readers_, ['api/lib/mathis-actions/kinds/sched-bookings.js']), readers_);
}

const STEPS = [wiring, whoMay, cards, rules, stale, idempotent, undos, crewDelete, retag, paired, multiDays, withNote, moves, putBack, edges, weekdays, chat, readers, guard, jobBeside];
(async () => {
  try {
    await setUp();
    await seedAll();
    // Each step on its own: one that throws is counted and the next still runs.
    for (const f of (process.env.G3S_ONLY ? process.env.G3S_ONLY.split(',') : STEPS.map(s => s.name))) {
      try { await STEPS.find(s => s.name === f)(); }
      catch (err) { ok(`${f} ran to the end`, false, (err && err.stack || String(err)).split('\n').slice(0, 4).join(' | ')); }
      E.hooks._beforeWrite = null; E.hooks._retryWait = null; failOnce = null; script = null;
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
