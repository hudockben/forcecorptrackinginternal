#!/usr/bin/env node
'use strict';
/**
 * Mathis change cards on timesheet entries (PR 3, G4), against a real
 * Postgres: one's own entries on the Timesheet (a new entry, a draft's
 * change, its submit, its delete), and payroll's paths on everyone's (an
 * entry's edit, which job carries a day's lunch break, the rate refresh, and
 * the coding: a day pre-coded and sent on for approval).
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-mathis-actions-g4-sql.js
 *      (schema applied: auth-schema.sql then neon-schema.sql)
 *
 * Driven through the real handlers, in-process: api/ai/mathis.js with a
 * stand-in model, api/ai/mathis-actions.js, and the Timesheet's own handlers
 * (api/timesheet-entries.js, api/timesheet-jobs.js,
 * api/timesheet-supervisors.js), with the neon driver swapped for this pool.
 * The stand-in model never reaches the network; the key below is a
 * placeholder the stub ignores.
 *
 * Covers, for each kind: who may at every level (T1: no Timesheet refused,
 * another login's draft refused, a coder refused the edit and the refresh, an
 * approver allowed); what the card shows and never shows (T2: no rate and no
 * labor dollar, a coder's least of all); the card equal to what lands, read
 * back through the page's own GET, with nothing else touched; stale cards; a
 * double confirm writing once; Undo by the owner's rules (24 hours, only
 * while unchanged, none where the owner said none); the typed day and job on
 * a delete; the handler's audit rows and the change log; and the chat turn
 * offering these tools only to change requests. And the two regressions of
 * the handler's new optional fields: a PUT with a stale expectUpdatedAt is
 * refused with nothing saved, and a dry refresh leaves the cost rows
 * byte-identical.
 */

const path   = require('path');
const Module = require('module');
const { Pool } = require('pg');

const ROOT = path.resolve(__dirname, '..');
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'mathis-actions-g4-secret';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://stub/neondb';
// The model is stubbed below; this placeholder only gets the handler past its
// "configured?" check. Nothing here reaches the network.
process.env.ANTHROPIC_API_KEY = 'sk-ant-test-stub';

const pool = new Pool({ connectionString: URL_, max: 8 });
// A database fault, once: the next statement matching failOnce throws (an
// attempt that dies part way, leaving an interrupted card).
let failOnce = null;
const makeSql = c => async (strings, ...values) => {
  if (typeof strings === 'string') return c.query(strings, values[0] || []).then(r => r.rows);
  let text = '';
  strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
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
const actions  = require(path.join(ROOT, 'api/lib/mathis-actions'));
const tsHandler  = require(path.join(ROOT, 'api/timesheet-entries.js'));
const actHandler = require(path.join(ROOT, 'api/ai/mathis-actions.js'));
const askHandler = require(path.join(ROOT, 'api/ai/mathis.js'));

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 900) : '')); }
};
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
const section = t => console.log('\n' + t);
const flat = c => JSON.stringify(c);

const CO = 'MATHGFOURTEST';
const TOKENS = {};
const IDS = {};
const EMP = {};
// A Friday. Monday is 12/14, Tuesday 12/15, Wednesday 12/16, Thursday 12/17.
const TODAY = '2026-12-18';

async function cleanUp() {
  await q('DELETE FROM daily_tracking WHERE company_code = $1', [CO]).catch(() => {});
  for (const t of ['timesheet_audit_log', 'timesheet_entries', 'employees', 'vacation_allowances']) {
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

// casey.r and drew.p are field logins (the Timesheet only); lee.c a foreman
// holding Payroll's coder grant (level 2); pat.a a payroll approver (level 3);
// office.a Payroll's and the Timesheet's admin, who reads their change logs;
// ts.admin the Timesheet's admin with no payroll grant; turf.x a company
// admin (users.role admin) with no Timesheet; none.n a login whose Timesheet
// grant is no_access; plat.a a platform admin.
const PEOPLE = {
  'casey.r':  { roles: { timesheet: 'level1' } },
  'drew.p':   { roles: { timesheet: 'level1' } },
  'lee.c':    { roles: { timesheet: 'level1', payroll: 'level2' } },
  'pat.a':    { roles: { timesheet: 'level1', payroll: 'level3' } },
  'office.a': { roles: { timesheet: 'admin', payroll: 'admin' } },
  'ts.admin': { roles: { timesheet: 'admin' } },
  'turf.x':   { roles: { turf: 'admin' }, role: 'admin' },
  'none.n':   { roles: { timesheet: 'no_access' } },
  'plat.a':   { roles: null, platform: true },
};

async function setUp() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Fieldline Sports Co', '{turf,paving,timesheet,payroll}')", [CO]);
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
    setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; },
    writeHead(c) { this.statusCode = c; return this; }, write(s) { this.chunks.push(String(s)); return true; } };
}
async function call(h, method, url, body, as) {
  const u = new URL(url, 'http://x');
  const res = fakeRes();
  const req = { method, query: Object.fromEntries(u.searchParams), body: body == null ? {} : body,
    headers: { authorization: 'Bearer ' + TOKENS[as || 'casey.r'], 'x-fct-page-rev': '99' } };
  await h(req, res);
  return res;
}
const act = (method, url, body, as) => call(actHandler, method, url, body, as);
const ts = (method, url, body, as) => call(tsHandler, method, url, body, as);
const pool_sql = makeSql(pool);

async function authzOf(user) {
  const payload = await auth.requireAuth({ headers: { authorization: 'Bearer ' + TOKENS[user] } }, fakeRes());
  return mctx.authzFrom(payload);
}
async function newThread(user) {
  return Number((await q("INSERT INTO mathis_threads (company_code, user_id, division) VALUES ($1, $2, 'all') RETURNING id", [CO, IDS[user]]))[0].id);
}
let turnSeq = 0;
const turnId = () => `g4-${Date.now().toString(36)}-${++turnSeq}`;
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
async function logOf(id) { return q('SELECT event, user_id, username, division, detail FROM mathis_action_log WHERE action_id = $1 ORDER BY id', [id]); }
async function setRoles(user, roles) { await q('UPDATE users SET division_roles = $1 WHERE id = $2', [JSON.stringify(roles), IDS[user]]); }
async function age(card, hours) { await q(`UPDATE mathis_actions SET finished_at = NOW() - make_interval(hours => $2::int) WHERE id = $1`, [card.id, hours]); }
const blockRow = (card, key) => (card.blocks || []).flatMap(b => b.rows || []).find(r => r.key === key) || null;
const rowKeys = card => (card.blocks || []).flatMap(b => b.rows || []).map(r => r.key);
const sectionKeys = card => (card.sections || []).map(s => s.key);
const sectionText = (card, key) => flat(((card.sections || []).find(s => s.key === key) || {}).items || []);
const shown = card => flat({ blocks: card.blocks, sections: card.sections, notes: card.notes, warnings: card.warnings, confirm: card.confirm, title: card.title, summary: card.summary });
// No pay rate, no labor dollar, no price: on no card at any level.
// (The refresh card is titled "Refresh rates" and says the rates are not
// shown: a word, never a figure.)
const MONEY = /\$|labor dollar|labor_cost|wage|unit_cost|prevailing (?:rate|wage)|pay rate|\brates?\s*[:=]?\s*\d/i;
const executedOnce = async id => (await logOf(id)).filter(e => e.event === 'executed').length === 1;

// ── The pages' own reads ────────────────────────────────────────────────────
async function ownList(user, extra) { return ((await ts('GET', `/api/timesheet-entries?from=2026-11-01&to=2026-12-31${extra || ''}`, null, user)).body || {}).entries || []; }
async function filedList(user) { return ((await ts('GET', '/api/timesheet-entries?scope=all&status=submitted_approved&from=2026-11-01&to=2026-12-31', null, user || 'pat.a')).body || {}).entries || []; }
async function crewList(user) { return ((await ts('GET', '/api/timesheet-entries?scope=crew&from=2026-11-01&to=2026-12-31', null, user || 'lee.c')).body || {}).entries || []; }
async function rowOf(id) { return (await q('SELECT * FROM timesheet_entries WHERE id = $1', [id]))[0] || null; }
async function snapEntries() {
  return flat(await q(`SELECT id, user_id, status, work_date::text, job_id, start_time, end_time, lunch_break, computed_hours, supervisor_name,
    proposed_split, sent_at, notes, updated_at FROM timesheet_entries WHERE company_code = $1 ORDER BY id`, [CO]));
}
async function snapCost() { return flat(await q('SELECT * FROM daily_tracking WHERE company_code = $1 ORDER BY row_id', [CO])); }
async function auditOf(id, action) {
  return q('SELECT action, user_id, username, changes FROM timesheet_audit_log WHERE company_code = $1 AND entry_id = $2 AND ($3::text IS NULL OR action = $3) ORDER BY id',
    [CO, id, action || null]);
}

// ── Seed ────────────────────────────────────────────────────────────────────
const blob = (k, v) => q(`INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
  [`${CO}:${k}`, JSON.stringify(v)]);
const OAK = { division: 'paving', job_id: 'oak', job_label: 'Oak Street Resurface \u00b7 26-101' };
const PINE = { division: 'paving', job_id: 'pine', job_label: 'Pine Ridge Lot \u00b7 26-102' };

async function seed() {
  // The roster: lee.c and pat.a are supervisors (the Timesheet's picker joins
  // employees to logins by name); the field logins have rows of their own.
  for (const [name, o] of [['lee.c', { sup: true }], ['pat.a', { sup: true }], ['casey.r', {}], ['drew.p', {}]]) {
    EMP[name] = Number((await q(`INSERT INTO employees (company_code, name, is_supervisor, is_driver, active, sort_order)
      VALUES ($1, $2, $3, FALSE, TRUE, 1) RETURNING id`, [CO, name, Boolean(o.sup)]))[0].id);
  }
  // Two Paving jobs, and Paving's list with drew.p and casey.r on it.
  await blob('fct_paving_projects_index', ['oak', 'pine']);
  await blob('fct_paving_project_oak', { id: 'oak', 'project-name': 'Oak Street Resurface', 'job-number': '26-101', prevailing_wage: false });
  await blob('fct_paving_project_pine', { id: 'pine', 'project-name': 'Pine Ridge Lot', 'job-number': '26-102', prevailing_wage: false });
  await rosterAt(30);
  const jobs = await call(require(path.join(ROOT, 'api/timesheet-jobs.js')), 'GET', '/api/timesheet-jobs?division=paving', null, 'casey.r');
  ok('(setup) the Timesheet lists the two Paving jobs', jobs.statusCode === 200 && (jobs.body.jobs || []).length === 2, jobs.body);
  const sups = await call(require(path.join(ROOT, 'api/timesheet-supervisors.js')), 'GET', '/api/timesheet-supervisors', null, 'casey.r');
  ok('(setup) and lee.c and pat.a as supervisors', sups.statusCode === 200 && flat((sups.body.supervisors || []).map(s => s.name)) === '["lee.c","pat.a"]', sups.body);
}
async function rosterAt(rate) {
  await blob('fct_paving_lists', { employees: [
    { name: 'drew.p', job_class: 'Paving Laborer', non_prevailing_rate: rate, prevailing_rate: rate + 20 },
    { name: 'casey.r', job_class: 'Paving Laborer', non_prevailing_rate: rate, prevailing_rate: rate + 20 },
  ], equipment: [] });
}

/** A day filed through the Timesheet's own POST, as the form saves it. */
async function filed(user, date, job, o = {}) {
  const body = Object.assign({ entry_type: 'daily', work_date: date, division: job.division, job_id: job.job_id, job_label: job.job_label,
    start_time: o.start || '07:00', end_time: o.end || '15:30', lunch_break: o.lunch === undefined ? true : o.lunch, operated_equipment: false,
    travel_to_site_hours: '', travel_to_shop_hours: '', supervisor_id: String(EMP[o.sup || 'lee.c']), supervisor_name: o.sup || 'lee.c', notes: o.notes || '' },
  o.group ? { split_group_id: o.group, split_index: o.index, split_count: o.count } : {});
  const r = await ts('POST', '/api/timesheet-entries', body, user);
  if (!(r.statusCode === 200 && r.body.entry)) throw new Error(`could not file ${date}: ${r.statusCode} ${flat(r.body)}`);
  const id = Number(r.body.entry.id);
  if (o.submit || o.approve) {
    const s = await ts('POST', `/api/timesheet-entries?action=submit&id=${id}`, {}, user);
    if (s.statusCode !== 200) throw new Error(`could not submit ${id}: ${flat(s.body)}`);
  }
  if (o.approve) {
    const hours = Number((await rowOf(id)).computed_hours);
    const a = await ts('POST', `/api/timesheet-entries?action=approve&id=${id}`, { split: [{ cost_code: '02-100', sub_code: 'A', quantity: 0, equipment: '',
      labor_hours: hours, equip_hours: 0, is_travel: false }] }, 'pat.a');
    if (!(a.statusCode === 200 && a.body.entry && a.body.entry.status === 'approved')) throw new Error(`could not approve ${id}: ${a.statusCode} ${flat(a.body)}`);
  }
  return id;
}

// ── Shared checks ───────────────────────────────────────────────────────────

async function storedCard(id) { return ((await q('SELECT card FROM mathis_actions WHERE id = $1', [id]))[0] || {}).card || null; }
async function itemOf(cardId) { return (await q('SELECT * FROM mathis_action_items WHERE action_id = $1 ORDER BY seq LIMIT 1', [cardId]))[0] || null; }
async function fresh() {
  await q(`UPDATE mathis_action_log SET created_at = created_at - INTERVAL '2 hours'
           WHERE company_code = $1 AND event IN ('proposed', 'confirmed', 'refused', 'stale')`, [CO]);
}

/** Who may: each [user, who, true | a reason pattern]. */
async function whoMay(title, tool, input, message, cases) {
  section(title);
  await fresh();
  for (const [user, who, want] of cases) {
    const inp = typeof input === 'function' ? input(user) : input;
    const msg = typeof message === 'function' ? message(user) : message;
    const r = await propose(user, tool, inp, { message: msg });
    if (want === true) {
      ok(`${who}: a card`, r.card && r.card.status === 'proposed', r.error || (r.card && { status: r.card.status, needs: r.card.needs }));
      if (r.card) await cancel(user, r.card);
    } else {
      ok(`${who}: no card`, !(r.card && r.card.status === 'proposed') && want.test(r.error || ''), r.error || (r.card && r.card.status));
      if (r.card) await cancel(user, r.card);
    }
  }
}

async function confirmTwice(user, card, extra) {
  const [c1, c2] = await Promise.all([confirm(user, card, extra), confirm(user, card, extra)]);
  const once = await executedOnce(card.id);
  ok('  two confirms at once: both done, written once', c1.body.card && c1.body.card.status === 'done' && c2.body.card && c2.body.card.status === 'done' && once,
    [c1.statusCode, c1.body, c2.statusCode, c2.body]);
  return c1;
}

async function logged(card, method, user, division) {
  const ex = (await logOf(card.id)).find(e => e.event === 'executed');
  ok(`  the log names timesheet-entries ${method}, ${user} confirming, under ${division}`, ex && ex.detail.handler === 'timesheet-entries' && ex.detail.method === method
    && ex.detail.confirmer === user && ex.division === division, ex);
}

async function demoted(user, card, roles, unchanged, extra) {
  await setRoles(user, roles);
  let r;
  try { r = await confirm(user, card, extra); } finally { await setRoles(user, PEOPLE[user].roles); }
  ok('  a grant taken away before the confirm: refused, nothing written', r.statusCode === 403 && r.body.card && r.body.card.status === 'refused' && await unchanged(),
    [r.statusCode, r.body]);
}

// ── timesheet.create ────────────────────────────────────────────────────────

const DAY_MSG = 'add my day on Oak Street today to my timesheet, 7am to 3:30pm with a lunch break, no equipment, supervisor lee.c';
const DAY_IN = { kind: 'work', date: 'today', job: 'Oak Street', start: '7am', end: '3:30pm', lunch: true, operated_equipment: false, supervisor: 'lee.c' };

async function create() {
  await whoMay('A new entry: who may (a login with the Timesheet, on its own Timesheet)', 'propose_timesheet_entry', DAY_IN, DAY_MSG, [
    ['none.n', 'a login whose Timesheet grant is no_access', /do not have access to the Timesheet/],
    ['turf.x', 'a company admin with no Timesheet', /do not have access to the Timesheet/],
    ['casey.r', 'a field login', true],
    ['lee.c', 'a foreman (coder) on his own Timesheet', true],
    ['plat.a', 'a platform admin', true],
  ]);

  section('A new entry: the card, the confirm, read back, Undo');
  await fresh();
  const before = await snapEntries();
  const tid = turnId();
  const p = await propose('casey.r', 'propose_timesheet_entry', DAY_IN, { message: DAY_MSG, turnId: tid });
  ok('the card: the day, the job, the clock, the lunch, 8 hours, the supervisor, a draft', p.card && p.card.kind === 'timesheet.create' && p.card.division === 'timesheet'
    && blockRow(p.card, 'date') && blockRow(p.card, 'date').after === 'Fri 12/18/2026' && /Oak Street Resurface/.test(blockRow(p.card, 'job').after)
    && blockRow(p.card, 'start').after === '7:00 AM' && blockRow(p.card, 'end').after === '3:30 PM' && /Yes/.test(blockRow(p.card, 'lunch').after)
    && blockRow(p.card, 'hours').after === '8 hours' && blockRow(p.card, 'supervisor').after === 'lee.c' && /Draft/.test(blockRow(p.card, 'status').after),
  p.error || p.card);
  if (!p.card) return;
  ok('  no rate or pay on the card or the model\'s view', !MONEY.test(shown(p.card)) && !MONEY.test(p.modelText || ''), shown(p.card));
  ok('  nothing written before the confirm', await snapEntries() === before);
  const again = await propose('casey.r', 'propose_timesheet_entry', DAY_IN, { message: DAY_MSG, turnId: tid, thread: p.thread });
  ok('  the same turn sent again: the same card', again.card && again.card.id === p.card.id, again.card && again.card.id);
  const c1 = await confirmTwice('casey.r', p.card);
  const mine = (await ownList('casey.r')).filter(e => e.work_date === TODAY);
  ok('  read back through the Timesheet\'s own list: one draft, as the card showed', mine.length === 1 && mine[0].status === 'draft' && mine[0].job_id === 'oak'
    && mine[0].start_time === '07:00' && mine[0].end_time === '15:30' && mine[0].lunch_break === true && Number(mine[0].computed_hours) === 8
    && mine[0].supervisor_name === 'lee.c' && Number(mine[0].user_id) === IDS['casey.r'], mine);
  const res = c1.body.card.result || {};
  ok('  the result: saved, Undo offered, the Timesheet told which entry', /Saved a draft on your Timesheet/.test(res.message || '') && res.undo && res.undo.offered
    && res.touched && res.touched.kind === 'timesheet' && flat(res.touched.divisions) === '["timesheet"]' && flat(res.touched.ids) === flat([String(mine[0] && mine[0].id)]), res);
  await logged(p.card, 'POST', 'casey.r', 'timesheet');
  const audit = mine[0] ? await auditOf(Number(mine[0].id), 'INSERT') : [];
  ok('  the handler\'s own audit row, in casey.r\'s name', audit.length === 1 && Number(audit[0].user_id) === IDS['casey.r'], audit);

  section('A new entry: a near copy warns, a stale card, Undo by a typed delete');
  const near = await propose('casey.r', 'propose_timesheet_entry', DAY_IN, { message: DAY_MSG });
  ok('the same day again: a warning that it would be a second one', near.card && /You already have a draft for 12\/18 Oak Street/.test(flat(near.card.warnings)), near.error || near.card);
  if (near.card) await cancel('casey.r', near.card);
  const st = await propose('casey.r', 'propose_timesheet_entry', Object.assign({}, DAY_IN, { date: 'Monday', start: '6am', end: '2:30pm' }),
    { message: 'add Oak Street for Monday to my timesheet, 6am to 2:30pm with a lunch break, no equipment, supervisor lee.c' });
  await filed('casey.r', '2026-12-14', OAK, { start: '06:00', end: '14:30' });
  const stc = st.card ? await confirm('casey.r', st.card) : null;
  ok('the same day filed on the page meanwhile: the confirm is stale, and nothing more is written', stc && stc.statusCode === 409 && stc.body.card.status === 'stale'
    && (await ownList('casey.r')).filter(e => e.work_date === '2026-12-14').length === 1, stc && stc.body);
  ok('  the card made again warns of the copy', stc && stc.body.next && /You already have a draft for 12\/14 Oak Street/.test(flat(stc.body.next.warnings)), stc && stc.body.next);
  if (stc && stc.body.next) await cancel('casey.r', stc.body.next);
  const u = await undo('casey.r', p.card);
  ok('Undo opens a red delete card that asks for the day and job typed', u.statusCode === 200 && u.body.card && u.body.card.kind === 'timesheet.delete-own-draft'
    && u.body.card.confirm && u.body.card.confirm.typed === '12/18 Oak Street Resurface', u.body);
  const wrong = u.body.card ? await confirm('casey.r', u.body.card, { confirmText: '12/18' }) : null;
  ok('  the wrong text typed: refused, the draft still there', wrong && wrong.statusCode !== 200 && (await ownList('casey.r')).some(e => e.work_date === TODAY), wrong && wrong.body);
  const uc = u.body.card ? await confirm('casey.r', u.body.card, { confirmText: '12/18 Oak Street Resurface' }) : null;
  ok('  typed as shown: the draft is deleted', uc && uc.body.card.status === 'done' && !(await ownList('casey.r')).some(e => e.work_date === TODAY), uc && uc.body);

  section('A new entry: time off, and the questions a card asks first');
  const off = await propose('casey.r', 'propose_timesheet_entry', { kind: 'time_off', date: 'Wednesday', time_off_type: 'sick', time_off_hours: 8, supervisor: 'lee.c' },
    { message: 'add a sick day for Wednesday to my timesheet, a full day, supervisor lee.c' });
  ok('a sick day: the type, the full day, the supervisor', off.card && /Sick/.test(blockRow(off.card, 'off_type').after) && /8/.test(blockRow(off.card, 'off_hours').after)
    && !blockRow(off.card, 'job'), off.error || off.card);
  const offc = off.card ? await confirm('casey.r', off.card) : null;
  const offRow = (await ownList('casey.r')).find(e => e.work_date === '2026-12-16' && e.entry_type === 'time_off');
  ok('  confirmed: the Timesheet lists it as a sick day', offc && offc.body.card.status === 'done' && offRow && offRow.time_off_type === 'sick' && Number(offRow.time_off_hours) === 8, offRow);
  const ask = await propose('casey.r', 'propose_timesheet_entry', { kind: 'work', date: 'today', job: 'Oak Street' }, { message: 'add my day on Oak Street today to my timesheet' });
  ok('no start time: the card asks for it', ask.card && ask.card.status === 'needs' && ask.card.needs && ask.card.needs.field === 'start', ask.error || ask.card);
  if (ask.card) await cancel('casey.r', ask.card);
  const made = await propose('casey.r', 'propose_timesheet_entry', Object.assign({}, DAY_IN, { end: '5pm' }), { message: DAY_MSG });
  ok('a time the user did not type: no card', !(made.card && made.card.status === 'proposed') && /not in what they typed/.test(made.error || ''), made.error || made.card);
}

// ── timesheet.edit-own-draft ────────────────────────────────────────────────

// Regression on the handler: a PUT with an expectUpdatedAt the entry no
// longer has is refused, 409 { error: 'changed' }, and nothing is saved. It
// runs on its own, with no card, so it holds whatever the tools do.
async function stalePut() {
  section('The entry PUT: the compare (regression)');
  const id = await filed('casey.r', '2026-12-11', OAK);
  const cur = await rowOf(id);
  const body = (end, stamp) => ({ entry_type: 'daily', work_date: '2026-12-11', division: 'paving', job_id: 'oak', job_label: OAK.job_label,
    start_time: '07:00', end_time: end, lunch_break: true, operated_equipment: false, supervisor_id: String(EMP['lee.c']), supervisor_name: 'lee.c', notes: '',
    expectUpdatedAt: stamp });
  const page = await ts('PUT', `/api/timesheet-entries?id=${id}`, Object.assign(body('15:00'), { expectUpdatedAt: undefined }), 'casey.r');
  ok('(setup) the page saves 15:00, sending no compare, as before', page.statusCode === 200 && (await rowOf(id)).end_time === '15:00', page.body);
  const old = await ts('PUT', `/api/timesheet-entries?id=${id}`, body('17:00', new Date(cur.updated_at).toISOString()), 'casey.r');
  ok('regression: a PUT with a stale expectUpdatedAt is refused, and nothing is saved', old.statusCode === 409 && old.body && old.body.error === 'changed'
    && (await rowOf(id)).end_time === '15:00', [old.statusCode, old.body, (await rowOf(id)).end_time]);
  const fresher = await rowOf(id);
  const good = await ts('PUT', `/api/timesheet-entries?id=${id}`, body('15:30', new Date(fresher.updated_at).toISOString()), 'casey.r');
  ok('  …and with the entry\'s own, it saves', good.statusCode === 200 && (await rowOf(id)).end_time === '15:30', good.body);
  const bad = await ts('PUT', `/api/timesheet-entries?id=${id}`, body('15:30', 'yesterday-ish'), 'casey.r');
  ok('  an expectUpdatedAt that is not a time: 400', bad.statusCode === 400, bad.body);
  await q('DELETE FROM timesheet_entries WHERE id = $1', [id]);
}

async function editOwn() {
  section('A draft\'s change: who may (its owner only)');
  await fresh();
  const id = await filed('casey.r', '2026-12-15', OAK);
  const msg = 'change the end time on my Tuesday entry to 4:30pm';
  const other = await propose('drew.p', 'propose_timesheet_entry_change', { date: 'Tuesday', set: { end: '4:30pm' } }, { message: msg });
  ok('drew.p, who has no draft that day: no card, casey.r\'s draft is not his', !(other.card && other.card.status === 'proposed')
    && /no draft for 12\/15/.test(other.error || ''), other.error || other.card);
  const no = await propose('turf.x', 'propose_timesheet_entry_change', { date: 'Tuesday', set: { end: '4:30pm' } }, { message: msg });
  ok('a login with no Timesheet: no card', !(no.card && no.card.status === 'proposed') && /do not have access to the Timesheet/.test(no.error || ''), no.error);

  section('A draft\'s change: the card, the confirm, read back, Undo');
  const others = async () => flat((JSON.parse(await snapEntries())).filter(e => Number(e.id) !== id));
  const before = await others();
  const p = await propose('casey.r', 'propose_timesheet_entry_change', { date: 'Tuesday', set: { end: '4:30pm' } }, { message: msg });
  ok('the card: the end and the hours, before and after, and only those', p.card && p.card.kind === 'timesheet.edit-own-draft'
    && blockRow(p.card, 'end').before === '3:30 PM' && blockRow(p.card, 'end').after === '4:30 PM' && blockRow(p.card, 'hours').before === '8 hours'
    && blockRow(p.card, 'hours').after === '9 hours' && !blockRow(p.card, 'start') && !MONEY.test(shown(p.card)), p.error || p.card);
  if (!p.card) return;
  const it = await itemOf(p.card.id);
  ok('  it sends the whole entry with the compare (expectUpdatedAt), as the form saves it', it && it.request.call.method === 'PUT'
    && it.request.call.body.expectUpdatedAt && it.request.call.body.end_time === '16:30' && it.request.call.body.start_time === '07:00', it && it.request);
  const forged = await confirm('drew.p', p.card);
  ok('  another login cannot confirm it', forged.statusCode >= 400 && (await rowOf(id)).end_time === '15:30', [forged.statusCode, forged.body]);
  const c1 = await confirmTwice('casey.r', p.card);
  const now = (await ownList('casey.r')).find(e => Number(e.id) === id);
  ok('  read back: ends 16:30, 9 hours, still a draft', now && now.end_time === '16:30' && Number(now.computed_hours) === 9 && now.status === 'draft', now);
  ok('  nothing else changed', await others() === before);
  ok('  Undo offered; the Timesheet told', c1.body.card.result.undo.offered && c1.body.card.result.touched.kind === 'timesheet', c1.body.card.result);
  await logged(p.card, 'PUT', 'casey.r', 'timesheet');
  const u = await undo('casey.r', p.card);
  ok('Undo opens a card back to 15:30', u.body.card && u.body.card.kind === 'timesheet.edit-own-draft' && blockRow(u.body.card, 'end').after === '3:30 PM', u.body);
  const uc = u.body.card ? await confirm('casey.r', u.body.card) : null;
  ok('  and its confirm puts it back', uc && uc.body.card.status === 'done' && (await rowOf(id)).end_time === '15:30', uc && uc.body);

  section('A draft\'s change: stale, the 24 hours, submitted');
  const s = await propose('casey.r', 'propose_timesheet_entry_change', { date: 'Tuesday', set: { notes: 'patched the north lane' } },
    { message: 'add the note patched the north lane to my Tuesday entry' });
  const page = await ts('PUT', `/api/timesheet-entries?id=${id}`, { entry_type: 'daily', work_date: '2026-12-15', division: 'paving', job_id: 'oak', job_label: OAK.job_label,
    start_time: '07:00', end_time: '15:00', lunch_break: true, operated_equipment: false, supervisor_id: String(EMP['lee.c']), supervisor_name: 'lee.c', notes: '' }, 'casey.r');
  ok('(setup) the draft saved on the page meanwhile', page.statusCode === 200, page.body);
  const sc = s.card ? await confirm('casey.r', s.card) : null;
  ok('the confirm: stale, the note not written', sc && sc.statusCode === 409 && sc.body.card.status === 'stale' && !(await rowOf(id)).notes, sc && sc.body);
  const next = sc && sc.body.next;
  ok('  the card made again shows the page\'s 15:00 and the note to add', next && blockRow(next, 'notes') && /north lane/.test(blockRow(next, 'notes').after)
    && !blockRow(next, 'end'), next);
  if (next) await cancel('casey.r', next);
  const o = await propose('casey.r', 'propose_timesheet_entry_change', { date: 'Tuesday', set: { start: '6:30am' } }, { message: 'change my Tuesday entry to start at 6:30am' });
  const oc = o.card ? await confirm('casey.r', o.card) : null;
  ok('(setup) 06:30', oc && oc.body.card.status === 'done', o.error || (oc && oc.body));
  if (o.card) await age(o.card, 25);
  const old = o.card ? await undo('casey.r', o.card) : null;
  ok('Undo after 24 hours is refused', old && old.statusCode === 409 && /24 hours/.test(old.body.error || ''), old && old.body);
  const o2 = await propose('casey.r', 'propose_timesheet_entry_change', { date: 'Tuesday', set: { start: '7am' } }, { message: 'change my Tuesday entry to start at 7am' });
  const o2c = o2.card ? await confirm('casey.r', o2.card) : null;
  await ts('POST', `/api/timesheet-entries?action=submit&id=${id}`, {}, 'casey.r');
  const sub = o2.card ? await undo('casey.r', o2.card) : null;
  ok('Undo once the draft is submitted: refused', o2c && sub && sub.statusCode === 409 && /no longer/.test(sub.body.error || ''), sub && sub.body);
  const filedNow = await propose('casey.r', 'propose_timesheet_entry_change', { date: 'Tuesday', set: { end: '4pm' } }, { message: 'change my Tuesday entry to end at 4pm' });
  ok('a submitted entry: no card, it is payroll\'s', !(filedNow.card && filedNow.card.status === 'proposed') && /submitted: a submitted day is payroll's/.test(filedNow.error || ''),
    filedNow.error || filedNow.card);
}

// ── timesheet.submit ────────────────────────────────────────────────────────

async function submit() {
  section('A submit: the card, the confirm, no Undo');
  await fresh();
  const id = await filed('casey.r', '2026-12-11', PINE, { start: '06:00', end: '14:30' });
  const p = await propose('casey.r', 'propose_timesheet_submit', { date: '12/11' }, { message: 'submit my timesheet for 12/11' });
  ok('the card: the entry, Draft to Submitted (sent to payroll)', p.card && p.card.kind === 'timesheet.submit' && /Submitted/.test(blockRow(p.card, 'status').after)
    && blockRow(p.card, 'status').before === 'Draft' && /Pine Ridge Lot/.test(blockRow(p.card, 'job').after) && /un-submit/.test(sectionText(p.card, 'afterwards')), p.error || p.card);
  if (!p.card) return;
  const c1 = await confirmTwice('casey.r', p.card);
  const row = (await ownList('casey.r')).find(e => Number(e.id) === id);
  ok('  read back: submitted', row && row.status === 'submitted', row);
  ok('  no Undo, and the card says why', c1.body.card.result && c1.body.card.result.undo && !c1.body.card.result.undo.offered
    && /un-submit/.test(c1.body.card.result.undo.note || ''), c1.body.card.result);
  const again = await propose('casey.r', 'propose_timesheet_submit', { date: '12/11' }, { message: 'submit my timesheet for 12/11' });
  ok('nothing left to submit that day: no card', !(again.card && again.card.status === 'proposed') && /no draft for 12\/11 to submit/.test(again.error || ''), again.error);
  const dup = await filed('casey.r', '2026-12-11', PINE, { start: '06:00', end: '14:30' });
  const d = await propose('casey.r', 'propose_timesheet_submit', { date: '12/11' }, { message: 'submit my timesheet for 12/11' });
  ok('a second copy of a filed day: refused, as the handler would', !(d.card && d.card.status === 'proposed') && /already have a submitted entry/.test(d.error || ''), d.error);
  await ts('DELETE', `/api/timesheet-entries?id=${dup}`, null, 'casey.r');
}

// ── timesheet.delete-own-draft ──────────────────────────────────────────────

async function deleteOwn() {
  section('A draft\'s delete: who may, the typed day and job, Undo saves it again');
  await fresh();
  const id = await filed('drew.p', '2026-12-16', PINE, { notes: 'sealcoat prep' });
  const other = await propose('casey.r', 'propose_timesheet_entry_delete', { date: 'Wednesday', job: 'Pine Ridge' }, { message: 'delete my Wednesday Pine Ridge draft' });
  ok('casey.r: drew.p\'s draft is not hers to delete', !(other.card && other.card.status === 'proposed') && (await rowOf(id)), other.error || other.card);
  const p = await propose('drew.p', 'propose_timesheet_entry_delete', { date: 'Wednesday' }, { message: 'delete my Wednesday draft' });
  ok('the card is red and asks for "12/16 Pine Ridge Lot"', p.card && p.card.kind === 'timesheet.delete-own-draft' && p.card.confirm
    && p.card.confirm.typed === '12/16 Pine Ridge Lot' && /Deleted/.test(blockRow(p.card, 'status').after), p.error || p.card);
  if (!p.card) return;
  const none = await confirm('drew.p', p.card);
  ok('  confirmed with nothing typed: refused, still there', none.statusCode !== 200 && await rowOf(id), [none.statusCode, none.body]);
  const c = await confirm('drew.p', p.card, { confirmText: '12/16 pine ridge lot' });
  ok('  typed (any case): deleted, gone from the Timesheet\'s list', c.body.card && c.body.card.status === 'done' && !(await rowOf(id))
    && !(await ownList('drew.p')).some(e => Number(e.id) === id), c.body);
  await logged(p.card, 'DELETE', 'drew.p', 'timesheet');
  const u = await undo('drew.p', p.card);
  ok('Undo opens a card saving it again as a new draft', u.body.card && u.body.card.kind === 'timesheet.create' && /Pine Ridge Lot/.test(blockRow(u.body.card, 'job').after)
    && /sealcoat prep/.test(blockRow(u.body.card, 'notes').after), u.body);
  const uc = u.body.card ? await confirm('drew.p', u.body.card) : null;
  const back = (await ownList('drew.p')).find(e => e.work_date === '2026-12-16');
  ok('  and its confirm does: the same day, job, clock and note, a draft', uc && uc.body.card.status === 'done' && back && back.job_id === 'pine'
    && back.start_time === '07:00' && back.end_time === '15:30' && back.notes === 'sealcoat prep' && back.status === 'draft', back);

  // Regression: a draft carrying split destinations (rows its delete would
  // take off other jobs' blobs) is refused at the preview.
  await q('UPDATE timesheet_entries SET split_destinations = $1::jsonb WHERE id = $2', [JSON.stringify([{ division: 'dust', job_id: 'd1', row_id: 'x1' }]), back.id]);
  const inj = await propose('drew.p', 'propose_timesheet_entry_delete', { date: 'Wednesday' }, { message: 'delete my Wednesday draft' });
  ok('regression: a draft carrying split_destinations is refused at the preview', !(inj.card && inj.card.status === 'proposed')
    && /cost rows posted from it/.test(inj.error || '') && await rowOf(back.id), inj.error || inj.card);
  await q('UPDATE timesheet_entries SET split_destinations = NULL WHERE id = $1', [back.id]);
  const st = await propose('drew.p', 'propose_timesheet_entry_delete', { date: 'Wednesday' }, { message: 'delete my Wednesday draft' });
  await q('UPDATE timesheet_entries SET split_destinations = $1::jsonb WHERE id = $2', [JSON.stringify([{ division: 'dust', job_id: 'd1', row_id: 'x1' }]), back.id]);
  const stc = st.card ? await confirm('drew.p', st.card, { confirmText: '12/16 Pine Ridge Lot' }) : null;
  ok('  …and at the confirm, when they came after the card', stc && stc.statusCode === 409 && stc.body.card.status === 'stale' && await rowOf(back.id), stc && stc.body);
  await q('UPDATE timesheet_entries SET split_destinations = NULL WHERE id = $1', [back.id]);
  const nd = await propose('none.n', 'propose_timesheet_entry_delete', { date: 'Wednesday' }, { message: 'delete my Wednesday draft' });
  ok('a login with no Timesheet: no card', !(nd.card && nd.card.status === 'proposed') && /do not have access to the Timesheet/.test(nd.error || ''), nd.error);
}

// ── payroll.edit-entry ──────────────────────────────────────────────────────

async function payrollEdit() {
  const id = await filed('casey.r', '2026-12-17', OAK, { submit: true });
  const msg = 'change casey.r\'s Thursday entry to start at 6:30am';
  const input = { employee: 'casey.r', date: 'Thursday', set: { start: '6:30am' } };
  await whoMay('Payroll\'s edit: who may (a payroll approver)', 'propose_payroll_entry_change', input, msg, [
    ['lee.c', 'a coder (payroll level 2)', /Only a payroll approver/],
    ['casey.r', 'the entry\'s own login (no payroll)', /do not have access to Payroll/],
    ['ts.admin', 'the Timesheet\'s admin with no payroll grant', /do not have access to Payroll/],
    ['turf.x', 'a company admin with no payroll', /do not have access to Payroll/],
    ['pat.a', 'a payroll approver', true],
    ['plat.a', 'a platform admin', true],
  ]);

  section('Payroll\'s edit: the card, the confirm, read back, Undo');
  await fresh();
  const p = await propose('pat.a', 'propose_payroll_entry_change', input, { message: msg });
  ok('the card: whose, the start and hours before and after', p.card && p.card.kind === 'payroll.edit-entry' && p.card.division === 'payroll'
    && blockRow(p.card, 'employee').after === 'casey.r' && blockRow(p.card, 'start').before === '7:00 AM' && blockRow(p.card, 'start').after === '6:30 AM'
    && blockRow(p.card, 'hours').after === '8.5 hours' && !MONEY.test(shown(p.card)), p.error || p.card);
  if (!p.card) return;
  const c1 = await confirmTwice('pat.a', p.card);
  const row = (await filedList('pat.a')).find(e => Number(e.id) === id);
  ok('  read back through Payroll\'s list: 06:30, 8.5 hours, still submitted', row && row.start_time === '06:30' && Number(row.computed_hours) === 8.5 && row.status === 'submitted', row);
  const audit = await auditOf(id, 'ADMIN_EDIT');
  ok('  the handler\'s admin-edit audit row, in pat.a\'s name', audit.length === 1 && Number(audit[0].user_id) === IDS['pat.a'], audit);
  ok('  the Payroll grid told', c1.body.card.result.touched.kind === 'timesheet' && flat(c1.body.card.result.touched.divisions) === '["payroll"]', c1.body.card.result);
  await logged(p.card, 'PUT', 'pat.a', 'payroll');
  const lc = await undo('lee.c', p.card);
  ok('Undo by a coder: refused', lc.statusCode >= 400 && (await rowOf(id)).start_time === '06:30', [lc.statusCode, lc.body]);
  const u = await undo('pat.a', p.card);
  const uc = u.body.card ? await confirm('pat.a', u.body.card) : null;
  ok('Undo by the approver puts 07:00 back', uc && uc.body.card.status === 'done' && (await rowOf(id)).start_time === '07:00', u.body);
  const p2 = await propose('pat.a', 'propose_payroll_entry_change', input, { message: msg });
  if (p2.card) await demoted('pat.a', p2.card, { timesheet: 'level1', payroll: 'level2' }, async () => (await rowOf(id)).start_time === '07:00');
  const draftId = await filed('drew.p', '2026-12-17', PINE);
  const d = await propose('pat.a', 'propose_payroll_entry_change', { employee: 'drew.p', date: 'Thursday', set: { start: '6am' } },
    { message: 'change drew.p\'s Thursday entry to start at 6am' });
  ok('a draft is its owner\'s: payroll gets no card for it', !(d.card && d.card.status === 'proposed') && await rowOf(draftId), d.error || (d.card && d.card.status));
  if (d.card) await cancel('pat.a', d.card);
}

// ── payroll.lunch-holder ────────────────────────────────────────────────────

async function lunch() {
  section('The lunch break: one\'s own split draft (the Timesheet)');
  await fresh();
  const a = await filed('casey.r', '2026-12-14', OAK, { start: '07:00', end: '11:00', lunch: true, group: 'gcasey14', index: 1, count: 2 });
  const b = await filed('casey.r', '2026-12-14', PINE, { start: '11:00', end: '15:30', lunch: false, group: 'gcasey14', index: 2, count: 2 });
  const msg = 'move the lunch break to Pine Ridge on Monday';
  const p = await propose('casey.r', 'propose_lunch_break_move', { date: 'Monday', job: 'Pine Ridge' }, { message: msg });
  ok('the card (the Timesheet\'s): carried by Oak Street before, Pine Ridge after; each job\'s hours', p.card && p.card.kind === 'payroll.lunch-holder' && p.card.division === 'timesheet'
    && /Oak Street Resurface 07:00-11:00/.test(blockRow(p.card, 'holder').before) && /Pine Ridge Lot 11:00-15:30/.test(blockRow(p.card, 'holder').after)
    && /4(\.00)? h/.test(sectionText(p.card, 'day')), p.error || p.card);
  if (!p.card) return;
  const c1 = await confirmTwice('casey.r', p.card);
  const [ra, rb] = [await rowOf(a), await rowOf(b)];
  ok('  read back: the break on Pine Ridge, each job 4 hours', ra.lunch_break === false && Number(ra.computed_hours) === 4 && rb.lunch_break === true && Number(rb.computed_hours) === 4, [ra, rb]);
  ok('  the Timesheet told both entries', c1.body.card.result.touched && flat(c1.body.card.result.touched.ids.slice().sort()) === flat([String(a), String(b)].sort()), c1.body.card.result);
  const u = await undo('casey.r', p.card);
  const uc = u.body.card ? await confirm('casey.r', u.body.card) : null;
  ok('Undo puts it back on Oak Street', uc && uc.body.card.status === 'done' && (await rowOf(a)).lunch_break === true && (await rowOf(b)).lunch_break === false, u.body);
  const no = await propose('drew.p', 'propose_lunch_break_move', { date: 'Monday', job: 'Pine Ridge' }, { message: msg });
  ok('drew.p, with no day of his own then: no card', !(no.card && no.card.status === 'proposed'), no.error || no.card);

  section('The lunch break: a filed day (a payroll approver)');
  const c = await filed('drew.p', '2026-12-10', OAK, { start: '07:00', end: '11:00', lunch: true, group: 'gdrew10', index: 1, count: 2, submit: true });
  const d = await filed('drew.p', '2026-12-10', PINE, { start: '11:00', end: '15:30', lunch: false, group: 'gdrew10', index: 2, count: 2, submit: true });
  const fmsg = 'take the lunch break off drew.p\'s 12/10';
  const coder = await propose('lee.c', 'propose_lunch_break_move', { employee: 'drew.p', date: '12/10', none: true }, { message: fmsg });
  ok('a coder: no card (it rewrites a filed day\'s hours)', !(coder.card && coder.card.status === 'proposed') && /approver/.test(coder.error || ''), coder.error || coder.card);
  const own = await propose('drew.p', 'propose_lunch_break_move', { date: '12/10', none: true }, { message: 'take the lunch break off my 12/10' });
  ok('its own login, once submitted: no card', !(own.card && own.card.status === 'proposed') && /approver|own draft|access to Payroll/.test(own.error || ''), own.error || own.card);
  const pa = await propose('pat.a', 'propose_lunch_break_move', { employee: 'drew.p', date: '12/10', none: true }, { message: fmsg });
  ok('the approver: a Payroll card, no lunch break after', pa.card && pa.card.division === 'payroll' && blockRow(pa.card, 'holder').after === 'No lunch break'
    && blockRow(pa.card, 'employee').after === 'drew.p', pa.error || pa.card);
  const pac = pa.card ? await confirm('pat.a', pa.card) : null;
  ok('  confirmed: no break that day, Oak Street 4 hours', pac && pac.body.card.status === 'done' && (await rowOf(c)).lunch_break === false
    && Number((await rowOf(c)).computed_hours) === 4 && (await rowOf(d)).lunch_break === false, pac && pac.body);
  await logged(pa.card, 'POST', 'pat.a', 'payroll');
  await ts('PUT', `/api/timesheet-entries?id=${d}`, { entry_type: 'daily', work_date: '2026-12-10', division: 'paving', job_id: 'pine', job_label: PINE.job_label,
    start_time: '11:00', end_time: '15:45', lunch_break: false, operated_equipment: false, supervisor_id: String(EMP['lee.c']), supervisor_name: 'lee.c', notes: '' }, 'pat.a');
  const ch = pa.card ? await undo('pat.a', pa.card) : null;
  ok('Undo once the day changed since: refused', ch && ch.statusCode === 409 && /changed since/.test(ch.body.error || ''), ch && ch.body);
}

// ── payroll.refresh-rates ───────────────────────────────────────────────────

async function refresh() {
  section('Refresh rates: the dry run writes nothing (regression)');
  await fresh();
  const id = await filed('drew.p', '2026-12-09', OAK, { approve: true });
  const rows0 = await q('SELECT row_id, rate FROM daily_tracking WHERE company_code = $1 AND timesheet_entry_id = $2', [CO, id]);
  ok('(setup) drew.p\'s approved day posted its cost row at the list\'s 30', rows0.length === 1 && Number(rows0[0].rate) === 30, rows0);
  await rosterAt(33);
  const cost0 = await snapCost();
  const audit0 = (await auditOf(0)).length;
  const dry = await ts('POST', '/api/timesheet-entries?action=refresh-rates&from=2026-12-01&to=2026-12-18&dry=1', {}, 'pat.a');
  ok('regression: after dry=1 the cost rows are byte-identical, and no audit row', dry.statusCode === 200 && await snapCost() === cost0 && (await auditOf(0)).length === audit0,
    [dry.statusCode, dry.body]);
  ok('  and it answers the counts a run would, with the rows it would re-price', dry.body && dry.body.dry === true && dry.body.updated === 1
    && flat(dry.body.rowIds) === flat([rows0[0] && rows0[0].row_id]), dry.body);

  await whoMay('Refresh rates: who may (a payroll approver)', 'propose_rate_refresh', { from: '12/1', to: '12/18' },
    'refresh the rates for approved days from 12/1 to 12/18', [
      ['lee.c', 'a coder', /Only a payroll approver/],
      ['casey.r', 'a field login', /do not have access to Payroll/],
      ['pat.a', 'a payroll approver', true],
    ]);

  section('Refresh rates: the card shows counts only; the confirm re-prices');
  await fresh();
  const p = await propose('pat.a', 'propose_rate_refresh', { from: '12/1', to: '12/18' }, { message: 'refresh the rates for approved days from 12/1 to 12/18' });
  ok('the card: the days, the counts, no rate anywhere', p.card && p.card.kind === 'payroll.refresh-rates' && blockRow(p.card, 'to_update').after === '1'
    && blockRow(p.card, 'scanned') && !/\$|\b3[03]\b/.test(shown(p.card)) && !/No Undo/.test('') , p.error || p.card);
  if (!p.card) return;
  ok('  nothing written before the confirm', await snapCost() === cost0);
  const c1 = await confirmTwice('pat.a', p.card);
  const rows1 = await q('SELECT rate FROM daily_tracking WHERE company_code = $1 AND timesheet_entry_id = $2', [CO, id]);
  ok('  the cost row re-priced at the list\'s 33', Number(rows1[0].rate) === 33, rows1);
  const audit = (await auditOf(0, 'ADMIN_EDIT')).filter(x => x.changes && x.changes.refresh_rates === true);
  ok('  the handler\'s audit row, in pat.a\'s name', audit.length === 1 && Number(audit[0].user_id) === IDS['pat.a'], audit);
  ok('  no Undo, and the card says why; the result carries counts, no rate', !c1.body.card.result.undo.offered && /No Undo/.test(c1.body.card.result.undo.note || '')
    && !/\$|\b33\b/.test(flat(c1.body.card.result)), c1.body.card.result);
  await logged(p.card, 'POST', 'pat.a', 'payroll');
  const none = await propose('pat.a', 'propose_rate_refresh', { from: '12/1', to: '12/18' }, { message: 'refresh the rates for approved days from 12/1 to 12/18' });
  ok('nothing left to re-price: no card', !none.card && /Nothing between/.test(none.error || ''), none.error || none.card);
  await rosterAt(35);
  const s = await propose('pat.a', 'propose_rate_refresh', { from: '12/1', to: '12/18' }, { message: 'refresh the rates for approved days from 12/1 to 12/18' });
  await ts('POST', '/api/timesheet-entries?action=refresh-rates&from=2026-12-01&to=2026-12-18', {}, 'pat.a');
  const sc = s.card ? await confirm('pat.a', s.card) : null;
  ok('refreshed on the page meanwhile: the confirm is stale', sc && sc.statusCode === 409 && sc.body.card.status === 'stale', sc && sc.body);
  const ap = await propose('pat.a', 'propose_payroll_entry_change', { employee: 'drew.p', date: '12/9', set: { end: '4pm' } }, { message: 'change drew.p\'s 12/9 entry to end at 4pm' });
  ok('payroll\'s edit of an approved day with cost rows posted: refused, as the handler would', !(ap.card && ap.card.status === 'proposed') && /Un-approve it on Payroll first/.test(ap.error || ''),
    ap.error || ap.card);
}

// ── coding.precode, coding.send ─────────────────────────────────────────────

async function coding() {
  const id = await filed('casey.r', '2026-12-08', OAK, { submit: true, sup: 'lee.c' });
  const dId = await filed('drew.p', '2026-12-08', PINE, { submit: true, sup: 'pat.a' });
  const msg = 'pre-code casey.r\'s 12/8 to 02-100 A 6 hours and 02-200 B 2 hours';
  const input = { employee: 'casey.r', date: '12/8', rows: [{ cost_code: '02-100', sub_code: 'A', hours: 6 }, { cost_code: '02-200', sub_code: 'B', hours: 2 }] };
  await whoMay('Pre-coding: who may (a coder on his crew, or an approver)', 'propose_precode', input, msg, [
    ['casey.r', 'a field login', /do not have access to Payroll/],
    ['ts.admin', 'the Timesheet\'s admin', /do not have access to Payroll/],
    ['lee.c', 'the coder the day names', true],
    ['pat.a', 'an approver', true],
  ]);
  const far = await propose('lee.c', 'propose_precode', { employee: 'drew.p', date: '12/8', rows: [{ cost_code: '02-100', sub_code: 'A', hours: 8 }] },
    { message: 'pre-code drew.p\'s 12/8 to 02-100 A 8 hours' });
  ok('a day that neither names the coder nor is on his job: no card', !(far.card && far.card.status === 'proposed') && !(await rowOf(dId)).proposed_split, far.error || far.card);

  section('Pre-coding: the coder\'s card (no rate, no labor dollar), the confirm, read back');
  await fresh();
  const p = await propose('lee.c', 'propose_precode', input, { message: msg });
  ok('the card: the day, 8 hours to code, the two rows', p.card && p.card.kind === 'coding.precode' && p.card.division === 'payroll'
    && blockRow(p.card, 'employee').after === 'casey.r' && /^8/.test(blockRow(p.card, 'hours').after) && /02-100 \/ A/.test(sectionText(p.card, 'codes'))
    && /02-200 \/ B/.test(sectionText(p.card, 'codes')), p.error || p.card);
  if (!p.card) return;
  const keys = rowKeys(p.card).concat(sectionKeys(p.card));
  ok('T2: the coder\'s card has no rate or labor-dollar key, and no figure of either', !keys.some(k => /rate|pay|labor|cost|dollar|wage|prevailing/.test(k))
    && !MONEY.test(shown(p.card)) && !MONEY.test(flat(await storedCard(p.card.id))), keys);
  const c1 = await confirmTwice('lee.c', p.card);
  const row = (await crewList('lee.c')).find(e => Number(e.id) === id);
  ok('  read back through the coder\'s own list: the two rows proposed, still submitted', row && row.status === 'submitted' && Array.isArray(row.proposed_split)
    && flat(row.proposed_split.map(r => [r.cost_code, r.sub_code, Number(r.labor_hours)])) === '[["02-100","A",6],["02-200","B",2]]', row);
  const audit = await auditOf(id, 'PRECODE');
  ok('  the handler\'s audit row, in lee.c\'s name', audit.length === 1 && Number(audit[0].user_id) === IDS['lee.c'], audit);
  ok('  no Undo: the day had no codes before', !c1.body.card.result.undo.offered && /No Undo/.test(c1.body.card.result.undo.note || ''), c1.body.card.result);
  await logged(p.card, 'POST', 'lee.c', 'payroll');
  const p2 = await propose('lee.c', 'propose_precode', { employee: 'casey.r', date: '12/8', rows: [{ cost_code: '02-100', sub_code: 'A', hours: 8 }] },
    { message: 'pre-code casey.r\'s 12/8 to 02-100 A 8 hours' });
  ok('re-coding shows the codes on the day now', p2.card && /02-200 \/ B/.test(sectionText(p2.card, 'before')), p2.error || p2.card);
  const p2c = p2.card ? await confirm('lee.c', p2.card) : null;
  ok('  confirmed, Undo offered', p2c && p2c.body.card.status === 'done' && p2c.body.card.result.undo.offered, p2c && p2c.body);
  const u = p2.card ? await undo('lee.c', p2.card) : null;
  const uc = u && u.body.card ? await confirm('lee.c', u.body.card) : null;
  ok('  Undo puts the two rows back', uc && uc.body.card.status === 'done' && (await rowOf(id)).proposed_split.length === 2, u && u.body);
  const bad = await propose('lee.c', 'propose_precode', { employee: 'casey.r', date: '12/8', rows: [{ cost_code: '02-100', sub_code: 'A', hours: 6 }] },
    { message: 'pre-code casey.r\'s 12/8 to 02-100 A 6 hours' });
  ok('rows that do not add up to the day: no card, in plain words', !bad.card && /add up to 6(\.00)? h/.test(bad.error || ''), bad.error || bad.card);
  const nosub = await propose('lee.c', 'propose_precode', { employee: 'casey.r', date: '12/8', rows: [{ cost_code: '02-100', hours: 8 }] },
    { message: 'pre-code casey.r\'s 12/8 to 02-100 8 hours' });
  ok('a row with no sub code: no card', !nosub.card && /sub code/.test(nosub.error || ''), nosub.error || nosub.card);

  section('Sending a coded day on: the card, the confirm, no Undo');
  const sendMsg = 'send casey.r\'s 12/8 to pat.a for approval';
  const s = await propose('lee.c', 'propose_send_for_approval', { employee: 'casey.r', date: '12/8', to: 'pat.a' }, { message: sendMsg });
  ok('the card: from lee.c to pat.a, with the codes', s.card && s.card.kind === 'coding.send' && blockRow(s.card, 'to').before === 'lee.c' && blockRow(s.card, 'to').after === 'pat.a'
    && /02-100 \/ A/.test(sectionText(s.card, 'codes')) && !MONEY.test(shown(s.card)), s.error || s.card);
  if (!s.card) return;
  const sc = await confirmTwice('lee.c', s.card);
  const sentRow = (await filedList('pat.a')).find(e => Number(e.id) === id);
  ok('  read back on Payroll: supervisor pat.a, sent, still submitted', sentRow && sentRow.supervisor_name === 'pat.a' && sentRow.sent_at && sentRow.status === 'submitted', sentRow);
  ok('  no Undo', !sc.body.card.result.undo.offered && /No Undo/.test(sc.body.card.result.undo.note || ''), sc.body.card.result);
  const after = await propose('lee.c', 'propose_precode', { employee: 'casey.r', date: '12/8', rows: [{ cost_code: '02-100', sub_code: 'A', hours: 8 }] },
    { message: 'pre-code casey.r\'s 12/8 to 02-100 A 8 hours' });
  ok('the coder cannot code it once sent', !(after.card && after.card.status === 'proposed'), after.error || after.card);
  const uncoded = await filed('casey.r', '2026-12-07', OAK, { submit: true, sup: 'lee.c' });
  const s2 = await propose('lee.c', 'propose_send_for_approval', { employee: 'casey.r', date: '12/7', to: 'pat.a' }, { message: 'send casey.r\'s 12/7 to pat.a for approval' });
  ok('a day not coded yet: no card', !(s2.card && s2.card.status === 'proposed') && /Code .* before you send it/.test(s2.error || ''), s2.error || s2.card);
  ok('(the day stays as it was)', !(await rowOf(uncoded)).sent_at);
}

// ── The change logs ─────────────────────────────────────────────────────────

const logAs = (user, division) => act('GET', `/api/ai/mathis-actions?log=division&division=${division}`, null, user);
async function logs() {
  section('The change logs: Payroll\'s and the Timesheet\'s, their admins\' only');
  const pay = await logAs('office.a', 'payroll');
  ok('Payroll\'s admin reads Payroll\'s log: the edit, the lunch, the refresh, the coding', pay.statusCode === 200
    && ['payroll.edit-entry', 'payroll.lunch-holder', 'payroll.refresh-rates', 'coding.precode', 'coding.send'].every(k => (pay.body.actions || []).some(a => a.kind === k)),
  [pay.statusCode, (pay.body.actions || []).map(a => a.kind)]);
  ok('  and no rate or labor dollar in it', !MONEY.test(flat((pay.body.actions || []).map(a => a.card))), (pay.body.actions || []).map(a => a.card).filter(c => MONEY.test(flat(c))));
  for (const [user, d] of [['pat.a', 'payroll'], ['lee.c', 'payroll'], ['casey.r', 'timesheet'], ['turf.x', 'payroll']]) {
    const r = await logAs(user, d);
    ok(`${user} reading the ${d} log: refused`, r.statusCode === 403, [r.statusCode, r.body]);
  }
  const tsLog = await logAs('ts.admin', 'timesheet');
  ok('the Timesheet\'s admin with no payroll grant reads its log, but no field login\'s own cards', tsLog.statusCode === 200
    && !(tsLog.body.actions || []).some(a => /^timesheet\./.test(a.kind)), [tsLog.statusCode, (tsLog.body.actions || []).map(a => [a.kind, a.username])]);
  const tsLog2 = await logAs('office.a', 'timesheet');
  ok('  a payroll approver who is its admin sees them', tsLog2.statusCode === 200 && (tsLog2.body.actions || []).some(a => a.kind === 'timesheet.create'),
    [tsLog2.statusCode, (tsLog2.body.actions || []).map(a => a.kind)]);
}

// ── The chat turn ───────────────────────────────────────────────────────────

const CONSOLE = ['query', 'library', 'open', 'action'];
const OLD = ['query', 'library', 'open'];
async function ask(user, body) {
  sent.length = 0; callIndex = 0;
  return call(askHandler, 'POST', '/api/ai/mathis', Object.assign({ division: 'all' }, body), user);
}
const offered = () => (sent[0] && sent[0].tools || []).map(t => t.name).filter(n => /^propose_/.test(n));
const G4_TOOL = /^propose_(timesheet_|payroll_entry|lunch_break|rate_refresh|precode|send_for_approval)/;

async function chat() {
  section('The chat turn: which turns get these tools');
  script = () => ({ text: 'Noted.', stop: 'end_turn' });
  const cases = [
    // [message, user, renders, wanted (all offered), unwanted (none may be); null: no G4 tool at all]
    ['add 8 hours on Oak Street for today to my timesheet', 'casey.r', CONSOLE, ['propose_timesheet_entry', 'propose_timesheet_entry_change'], ['propose_timesheet_entry_delete', 'propose_payroll_entry_change']],
    ['pre-code Alex\'s Tuesday to Oak Street 6 hours and Pine Ridge 2', 'lee.c', CONSOLE, ['propose_precode', 'propose_send_for_approval'], ['propose_rate_refresh', 'propose_payroll_entry_change']],
    ['pre-code Alex\'s Tuesday to Oak Street 6 hours and Pine Ridge 2', 'pat.a', CONSOLE, ['propose_precode'], []],
    ['submit my timesheet for today', 'casey.r', CONSOLE, ['propose_timesheet_submit'], ['propose_timesheet_entry_delete']],
    ['delete my Wednesday draft', 'drew.p', CONSOLE, ['propose_timesheet_entry_delete'], []],
    ['do not delete my Wednesday draft', 'drew.p', CONSOLE, [], ['propose_timesheet_entry_delete']],
    ['move the lunch break to Pine Ridge on Monday', 'casey.r', CONSOLE, ['propose_lunch_break_move'], []],
    ['refresh the rates for approved days from 12/1 to 12/18', 'pat.a', CONSOLE, ['propose_rate_refresh'], []],
    ['refresh the rates for approved days from 12/1 to 12/18', 'lee.c', CONSOLE, [], ['propose_rate_refresh']],
    ['change casey.r\'s Thursday entry to start at 6:30am', 'pat.a', CONSOLE, ['propose_payroll_entry_change'], []],
    ['change casey.r\'s Thursday entry to start at 6:30am', 'lee.c', CONSOLE, [], ['propose_payroll_entry_change']],
    ['add 8 hours on Oak Street for today to my timesheet', 'turf.x', CONSOLE, [], null],
    // Questions: none of these tools.
    ['how many hours did I work this week?', 'casey.r', CONSOLE, [], null],
    ['what is waiting in payroll?', 'pat.a', CONSOLE, [], null],
    ['did I submit my timesheet?', 'casey.r', CONSOLE, [], null],
    ['Take a look at my timesheet for this week', 'casey.r', CONSOLE, [], null],
    ['which days are coded?', 'lee.c', CONSOLE, [], null],
    // An older widget: none.
    ['add 8 hours on Oak Street for today to my timesheet', 'casey.r', OLD, [], null],
    ['pre-code Alex\'s Tuesday to Oak Street 6 hours and Pine Ridge 2', 'lee.c', OLD, [], null],
    ['delete my Wednesday draft', 'drew.p', OLD, [], null],
  ];
  for (const [message, user, renders, want, unwanted] of cases) {
    await ask(user, { message, renders, turnId: turnId() });
    const got = offered();
    const mine = got.filter(n => G4_TOOL.test(n));
    const label = `${user} "${message}"${renders === OLD ? ' (an older widget)' : ''}`;
    if (unwanted === null) ok(`${label}: none of these tools`, mine.length === 0, got);
    else ok(`${label}: ${want.length ? want.join(', ') : 'not ' + unwanted.join(', ')}`, want.every(n => got.includes(n)) && unwanted.every(n => !got.includes(n)), got);
  }

  section('The chat turn: a card through the model');
  const before = await snapEntries();
  script = (body, i) => i === 0
    ? { tools: [{ name: 'propose_timesheet_entry', input: Object.assign({}, DAY_IN, { date: '12/18' }) }], stop: 'tool_use' }
    : { text: 'The card is ready to confirm.', stop: 'end_turn' };
  const r1 = await ask('casey.r', { message: `${DAY_MSG} (12/18)`, renders: CONSOLE, turnId: turnId(), today: TODAY });
  ok('the card comes back with the answer', r1.statusCode === 200 && r1.body.proposals && r1.body.proposals.length === 1
    && r1.body.proposals[0].kind === 'timesheet.create' && r1.body.proposals[0].status === 'proposed', r1.body);
  ok('  nothing is written before the confirm', await snapEntries() === before);
  if (r1.body.proposals && r1.body.proposals[0]) await act('POST', '/api/ai/mathis-actions', { op: 'cancel', id: r1.body.proposals[0].id, thread: r1.body.threadId }, 'casey.r');
  script = (body, i) => i === 0
    ? { tools: [{ name: 'propose_timesheet_entry_delete', input: { date: 'Wednesday' } }], stop: 'tool_use' }
    : { text: 'Done.', stop: 'end_turn' };
  const r2 = await ask('drew.p', { message: 'change my Wednesday draft to end at 4pm', renders: CONSOLE, turnId: turnId(), today: TODAY });
  ok('a delete the turn did not ask for makes no card', !(r2.body.proposals || []).length, r2.body.proposals);
  script = null;
}

// ── Regressions: the review's findings ──────────────────────────────────────

const rateOf = async id => Number(((await q('SELECT rate FROM daily_tracking WHERE company_code = $1 AND timesheet_entry_id = $2', [CO, id]))[0] || {}).rate);
const statusOf = async id => ((await q('SELECT status FROM mathis_actions WHERE id = $1', [id]))[0] || {}).status;

/** A day off filed through the Timesheet's own POST. */
async function offDay(user, date, type, hours, o = {}) {
  const r = await ts('POST', '/api/timesheet-entries', { entry_type: 'time_off', work_date: date, time_off_type: type, time_off_hours: hours,
    supervisor_id: String(EMP['lee.c']), supervisor_name: 'lee.c', notes: '' }, user);
  if (!(r.statusCode === 200 && r.body.entry)) throw new Error(`could not file ${date} off: ${r.statusCode} ${flat(r.body)}`);
  const id = Number(r.body.entry.id);
  if (o.submit) {
    const s = await ts('POST', `/api/timesheet-entries?action=submit&id=${id}`, {}, user);
    if (s.statusCode !== 200) throw new Error(`could not submit ${id}: ${flat(s.body)}`);
  }
  return id;
}
const split = (group, index, piece) => Object.assign({ group, index, count: 2 },
  index === 1 ? { start: '07:00', end: '11:00', lunch: true } : { start: '11:00', end: '15:30', lunch: false }, piece || {});

async function refreshRetry() {
  section('Regression: a refresh confirmed again after an interrupted attempt re-prices its own range');
  await fresh();
  await rosterAt(30);
  const early = await filed('drew.p', '2026-11-10', OAK, { approve: true });
  const late = await filed('drew.p', '2026-11-24', PINE, { approve: true });
  await rosterAt(41);
  ok('(setup) both rows at 30, the list now at 41', await rateOf(early) === 30 && await rateOf(late) === 30);
  const msgA = 'refresh the rates for approved days from 11/1 to 11/15';
  const a = await propose('pat.a', 'propose_rate_refresh', { from: '11/1', to: '11/15' }, { message: msgA });
  if (!a.card) { ok('(setup) card A for 11/1 - 11/15', false, a.error); return; }
  failOnce = /FROM daily_tracking dt\s+JOIN timesheet_entries te/;
  const a1 = await confirm('pat.a', a.card);
  failOnce = null;
  ok('(setup) card A\'s first confirm is interrupted, nothing written', a1.body.card && a1.body.card.status === 'interrupted' && await rateOf(early) === 30,
    [a1.statusCode, a1.body.card && a1.body.card.status]);
  const b = await propose('pat.a', 'propose_rate_refresh', { from: '11/16', to: '11/30' }, { message: 'refresh the rates for approved days from 11/16 to 11/30' });
  const bc = b.card ? await confirm('pat.a', b.card) : null;
  ok('(setup) card B (11/16 - 11/30) done: its row at 41, card A\'s still at 30', bc && bc.body.card.status === 'done' && await rateOf(late) === 41
    && await rateOf(early) === 30, bc && bc.body);
  const ac = await confirm('pat.a', a.card);
  ok('card A confirmed again: done only by re-pricing its own row (another range\'s refresh is not taken for it)', ac.body.card && ac.body.card.status === 'done'
    && await rateOf(early) === 41 && /2026-11-01 to 2026-11-15/.test(ac.body.card.result.message || ''), [ac.statusCode, ac.body.card && ac.body.card.result, await rateOf(early)]);

  // The stuck-card sweep: a card left executing, and another range refreshed since.
  await rosterAt(43);
  const c = await propose('pat.a', 'propose_rate_refresh', { from: '11/1', to: '11/15' }, { message: msgA });
  if (!c.card) { ok('(setup) card C for 11/1 - 11/15', false, c.error); return; }
  await q(`UPDATE mathis_actions SET status = 'executing', attempts = 1, confirmed_by = $2, confirmed_at = NOW() - INTERVAL '10 minutes' WHERE id = $1`,
    [c.card.id, IDS['pat.a']]);
  const page = await ts('POST', '/api/timesheet-entries?action=refresh-rates&from=2026-11-16&to=2026-11-30', {}, 'pat.a');
  await actions.execute.settleStuck(pool_sql, { id: c.card.id }, null);
  const st = await statusOf(c.card.id);
  ok('  the stuck-card sweep does not call card C done on that other refresh', page.statusCode === 200 && st === 'interrupted' && await rateOf(early) === 41,
    [page.statusCode, st, await rateOf(early)]);
  await cancel('pat.a', c.card);
}

async function createRetry() {
  section('Regression: a create confirmed again after an interrupted attempt never takes an entry saved on the page for its own');
  await fresh();
  const on = date => q('SELECT id, notes FROM timesheet_entries WHERE company_code = $1 AND user_id = $2 AND work_date = $3::date ORDER BY id', [CO, IDS['casey.r'], date]);
  const p = await propose('casey.r', 'propose_timesheet_entry', Object.assign({}, DAY_IN, { date: '11/11' }), { message: DAY_MSG.replace('today', '11/11') });
  if (!p.card) { ok('(setup) a create card for 11/11', false, p.error); return; }
  failOnce = /INSERT INTO timesheet_entries/;
  const c1 = await confirm('casey.r', p.card);
  failOnce = null;
  ok('(setup) its first confirm is interrupted, nothing written', c1.body.card && c1.body.card.status === 'interrupted' && !(await on('2026-11-11')).length,
    [c1.statusCode, c1.body.card && c1.body.card.status]);
  const pageId = await filed('casey.r', '2026-11-11', OAK, { notes: 'filed on the page' });
  const c = await confirm('casey.r', p.card);
  const card = c.body.card || {};
  const offered = Boolean(card.result && card.result.undo && card.result.undo.offered);
  const row = await rowOf(pageId);
  ok('the same day and times saved on the page with other notes: not this card\'s, no Undo to delete it, kept as saved',
    !(card.status === 'done' && offered) && row && row.notes === 'filed on the page' && (await on('2026-11-11')).length === 1,
    { status: card.status, result: card.result, rows: await on('2026-11-11') });
  if (c.body.next) await cancel('casey.r', c.body.next);

  const p2 = await propose('casey.r', 'propose_timesheet_entry', Object.assign({}, DAY_IN, { date: '11/12' }), { message: DAY_MSG.replace('today', '11/12') });
  if (!p2.card) { ok('(setup) a create card for 11/12', false, p2.error); return; }
  failOnce = /INSERT INTO timesheet_entries/;
  await confirm('casey.r', p2.card);
  failOnce = null;
  const same = await filed('casey.r', '2026-11-12', OAK);
  const d = await confirm('casey.r', p2.card);
  const dc = d.body.card || {};
  ok('  an entry saved on the page just as the card showed it: done, but no Undo (it cannot be told from the page\'s), and kept',
    dc.status === 'done' && dc.result && !dc.result.undo.offered && /cannot be told from one saved on the page/.test(dc.result.undo.note || '') && await rowOf(same),
    { status: dc.status, result: dc.result });
}

async function splitDays() {
  section('Regression: a split day is submitted whole, as the Timesheet\'s Submit sends it');
  await fresh();
  const a = await filed('casey.r', '2026-11-09', OAK, split('gcasey1109', 1));
  const b = await filed('casey.r', '2026-11-09', PINE, split('gcasey1109', 2));
  const p = await propose('casey.r', 'propose_timesheet_submit', { date: '11/9', job: 'Oak Street' }, { message: 'submit my 11/9 Oak Street timesheet' });
  ok('one job named: the card covers the whole day, both jobs listed', p.card && p.card.status === 'proposed' && /Oak Street/.test(sectionText(p.card, 'jobs'))
    && /Pine Ridge/.test(sectionText(p.card, 'jobs')), p.error || (p.card && { status: p.card.status, sections: p.card.sections }));
  const pc = p.card && p.card.status === 'proposed' ? await confirm('casey.r', p.card) : null;
  ok('  confirmed: both jobs submitted', pc && pc.body.card.status === 'done' && (await rowOf(a)).status === 'submitted' && (await rowOf(b)).status === 'submitted',
    pc && pc.body.card);
  if (p.card && p.card.status !== 'proposed') await cancel('casey.r', p.card);
  const c = await filed('casey.r', '2026-11-13', OAK, split('gcasey1113', 1));
  const d = await filed('casey.r', '2026-11-13', PINE, split('gcasey1113', 2));
  const q2 = await propose('casey.r', 'propose_timesheet_submit', { date: '11/13' }, { message: 'submit my timesheet for 11/13' });
  ok('the day only: no question which job, one card', q2.card && q2.card.status === 'proposed', q2.error || (q2.card && { status: q2.card.status, needs: q2.card.needs }));
  const qc = q2.card && q2.card.status === 'proposed' ? await confirm('casey.r', q2.card) : null;
  ok('  confirmed: both jobs submitted', qc && qc.body.card.status === 'done' && (await rowOf(c)).status === 'submitted' && (await rowOf(d)).status === 'submitted',
    qc && qc.body.card);
  if (q2.card && q2.card.status !== 'proposed') await cancel('casey.r', q2.card);

  section('Regression: payroll\'s lunch card on a split day with a job still a draft');
  const e = await filed('casey.r', '2026-11-02', OAK, split('gcasey1102', 1));
  const f = await filed('casey.r', '2026-11-02', PINE, split('gcasey1102', 2));
  const s = await ts('POST', `/api/timesheet-entries?action=submit&id=${f}`, {}, 'casey.r');
  ok('(setup) Pine Ridge submitted alone through the handler, Oak Street (with the break) still a draft', s.statusCode === 200 && (await rowOf(e)).status === 'draft', s.body);
  const pa = await propose('pat.a', 'propose_lunch_break_move', { employee: 'casey.r', date: '11/2', none: true }, { message: 'take the lunch break off casey.r\'s 11/2' });
  ok('the approver\'s card finds the break on the draft job and says it is still a draft', pa.card && pa.card.status === 'proposed'
    && /Oak Street Resurface 07:00-11:00/.test((blockRow(pa.card, 'holder') || {}).before || '') && /still a draft/.test(sectionText(pa.card, 'day')), pa.error || pa.card);
  const pac = pa.card && pa.card.status === 'proposed' ? await confirm('pat.a', pa.card) : null;
  ok('  confirmed: done, not stale; no break that day', pac && pac.body.card.status === 'done' && (await rowOf(e)).lunch_break === false
    && Number((await rowOf(e)).computed_hours) === 4, pac && [pac.statusCode, pac.body.card.result]);

  section('Regression: one job of a split draft is not deleted from a card');
  const g = await filed('drew.p', '2026-11-17', OAK, split('gdrew1117', 1));
  const h = await filed('drew.p', '2026-11-17', PINE, split('gdrew1117', 2));
  const del = await propose('drew.p', 'propose_timesheet_entry_delete', { date: '11/17', job: 'Pine Ridge' }, { message: 'delete my 11/17 Pine Ridge draft' });
  ok('refused, pointing to the Timesheet page; both jobs kept as they were', !(del.card && del.card.status === 'proposed') && /split day/.test(del.error || '')
    && /Remove job/.test(del.error || '') && await rowOf(g) && (await rowOf(h)).split_count === 2, del.error || del.card);
  if (del.card) await cancel('drew.p', del.card);
}

async function payrollSays() {
  section('Regression: payroll\'s edit says what the handler drops');
  await fresh();
  const code = (id, hours) => ts('POST', `/api/timesheet-entries?action=precode&id=${id}`, { split: [
    { cost_code: '02-100', sub_code: 'A', labor_hours: hours, equipment: '', equip_hours: 0, is_travel: false }] }, 'lee.c');
  const id = await filed('casey.r', '2026-11-05', OAK, { submit: true, sup: 'lee.c' });
  const pc = await code(id, 8);
  const tg = await ts('GET', '/api/timesheet-entries?action=send_targets', null, 'lee.c');
  const target = (tg.body.targets || []).find(t => /pat\.a/.test(t.name));
  const sd = target ? await ts('POST', `/api/timesheet-entries?action=send&id=${id}`, { to: target.id }, 'lee.c') : null;
  ok('(setup) coded by lee.c and sent to pat.a', pc.statusCode === 200 && sd && sd.statusCode === 200 && (await rowOf(id)).sent_at, [pc.body, tg.body, sd && sd.body]);
  const p = await propose('pat.a', 'propose_payroll_entry_change', { employee: 'casey.r', date: '11/5', set: { supervisor: 'lee.c' } },
    { message: 'change casey.r\'s 11/5 entry supervisor to lee.c' });
  ok('a new supervisor on a sent day: the card says the send is dropped, and that Undo does not bring it back', p.card && p.card.status === 'proposed'
    && /no longer marked sent to pat\.a/.test(flat(p.card.notes || [])) && /not what this change dropped/.test(sectionText(p.card, 'afterwards')),
    p.error || (p.card && { notes: p.card.notes, afterwards: sectionText(p.card, 'afterwards') }));
  if (p.card) await cancel('pat.a', p.card);
  const id2 = await filed('casey.r', '2026-11-06', OAK, { submit: true, sup: 'lee.c' });
  await code(id2, 8);
  const t = await propose('pat.a', 'propose_payroll_entry_change', { employee: 'casey.r', date: '11/6', set: { travel_to_site_hours: 1 } },
    { message: 'change casey.r\'s 11/6 entry to 1 hour driving to the site' });
  ok('the drive changed on a coded day: a warning that the codes no longer add up', t.card && t.card.status === 'proposed' && /no longer add up/.test(flat(t.card.warnings || [])),
    t.error || (t.card && { warnings: t.card.warnings, notes: t.card.notes }));
  if (t.card) await cancel('pat.a', t.card);
}

async function twoPats() {
  section('Regression: "Pat\'s" day with two Pats is a question; one\'s own day names the employee');
  await fresh();
  const roles = { timesheet: 'level1' };
  const pk = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles) VALUES ('pat.k', $1, 'x', 'level1', $2) RETURNING id`,
    [CO, JSON.stringify(roles)]))[0].id;
  IDS['pat.k'] = pk;
  TOKENS['pat.k'] = jwt.sign({ userId: pk, username: 'pat.k', name: 'pat.k', companyCode: CO, role: 'level1', divisionRoles: roles }, process.env.JWT_SECRET);
  await filed('pat.k', '2026-11-16', OAK, split('gpatk1116', 1, { submit: true }));
  await filed('pat.k', '2026-11-16', PINE, split('gpatk1116', 2, { submit: true }));
  await filed('pat.a', '2026-11-16', OAK, split('gpata1116', 1));
  await filed('pat.a', '2026-11-16', PINE, split('gpata1116', 2));
  const p = await propose('pat.a', 'propose_lunch_break_move', { employee: 'Pat', date: '11/16', job: 'Pine Ridge' },
    { message: 'move the lunch break on Pat\'s 11/16 to Pine Ridge' });
  ok('pat.a asking about "Pat\'s" day: a question naming pat.k, not a card for his own day', p.card && p.card.status === 'needs' && /pat\.k/.test(flat(p.card.needs || {})),
    p.error || (p.card && { status: p.card.status, record: p.card.record, needs: p.card.needs }));
  if (p.card) await cancel('pat.a', p.card);
  const own = await propose('pat.a', 'propose_lunch_break_move', { date: '11/16', job: 'Pine Ridge' }, { message: 'move my lunch break to Pine Ridge on 11/16' });
  ok('  his own day: the card names him, "You (pat.a)"', own.card && own.card.status === 'proposed' && (blockRow(own.card, 'employee') || {}).after === 'You (pat.a)',
    own.error || (own.card && own.card.blocks));
  if (own.card) await cancel('pat.a', own.card);
}

async function vacationSays() {
  section('Regression: a vacation submit or change that goes over the year\'s vacation says so');
  await fresh();
  await q(`INSERT INTO vacation_allowances (company_code, user_id, year, hours, set_by_user_id, set_by_name)
           VALUES ($1, $2, 2026, 8, $3, 'office.a'), ($1, $4, 2026, 4, $3, 'office.a')`, [CO, IDS['casey.r'], IDS['office.a'], IDS['drew.p']]);
  await offDay('casey.r', '2026-11-19', 'vacation', 8, { submit: true });
  await offDay('casey.r', '2026-11-20', 'vacation', 8);
  const p = await propose('casey.r', 'propose_timesheet_submit', { date: '11/20' }, { message: 'submit my timesheet for 11/20' });
  const vr = p.card && blockRow(p.card, 'vacation');
  ok('her submit card: vacation left 0 h before, -8 h after, and the page\'s warning', p.card && p.card.status === 'proposed' && vr && vr.before === '0 h' && vr.after === '-8 h'
    && /puts you 8 h over your vacation for 2026/.test(flat(p.card.warnings || [])), p.error || (p.card && { rows: rowKeys(p.card), warnings: p.card.warnings }));
  if (p.card) await cancel('casey.r', p.card);
  await offDay('drew.p', '2026-11-23', 'sick', 8, { submit: true });
  const e = await propose('pat.a', 'propose_payroll_entry_change', { employee: 'drew.p', date: '11/23', set: { time_off_type: 'vacation' } },
    { message: 'change drew.p\'s 11/23 sick day to vacation' });
  ok('  payroll making his sick day vacation: the card warns it puts drew.p 4 h over', e.card && e.card.status === 'proposed'
    && /puts drew\.p 4 h over their vacation for 2026/.test(flat(e.card.warnings || [])) && blockRow(e.card, 'vacation'),
    e.error || (e.card && { rows: rowKeys(e.card), warnings: e.card.warnings }));
  if (e.card) await cancel('pat.a', e.card);
}

async function summarySays() {
  section('Regression: an edit card\'s summary is in the rows\' own words');
  await fresh();
  await filed('casey.r', '2026-11-25', OAK);
  const p = await propose('casey.r', 'propose_timesheet_entry_change', { date: '11/25', set: { end: '4pm' } }, { message: 'change my 11/25 entry to end at 4pm' });
  ok('an end-time change reads "end time, hours worked"', p.card && p.card.summary === 'end time, hours worked', p.error || (p.card && p.card.summary));
  if (p.card) await cancel('casey.r', p.card);
}

async function pageSaves() {
  section('Regression: the Timesheet form\'s own split-day save, sending expectUpdatedAt, is not refused by its own first write');
  await fresh();
  const wire = o => JSON.parse(JSON.stringify(o));
  const a = await filed('casey.r', '2026-11-26', OAK, split('gcasey1126', 1, { lunch: false }));
  const b = await filed('casey.r', '2026-11-26', PINE, split('gcasey1126', 2, { lunch: true }));
  const read = wire(await ownList('casey.r'));
  const at = id => (read.find(e => Number(e.id) === id) || {}).updated_at;
  const put = (id, job, start, end, lunch, expect) => ts('PUT', `/api/timesheet-entries?id=${id}`, { entry_type: 'daily', work_date: '2026-11-26',
    division: 'paving', job_id: job.job_id, job_label: job.job_label, start_time: start, end_time: end, lunch_break: lunch, operated_equipment: false,
    supervisor_id: String(EMP['lee.c']), supervisor_name: 'lee.c', notes: '', split_group_id: 'gcasey1126', split_index: job === OAK ? 1 : 2, split_count: 2,
    expectUpdatedAt: expect }, 'casey.r');
  const first = await put(a, OAK, '07:00', '11:00', true, at(a));
  const rel = wire(first.body.released || []);
  ok('the break moved onto job 1: the answer names job 2\'s row, its time before (as the form read it) and after', first.statusCode === 200 && rel.length === 1
    && Number(rel[0].id) === b && Date.parse(rel[0].was) === Date.parse(at(b)) && Date.parse(rel[0].updated_at) === new Date((await rowOf(b)).updated_at).getTime(),
    [first.statusCode, first.body.released]);
  const stale = await put(b, PINE, '11:00', '15:30', false, at(b));
  ok('  job 2 sent with the time first read: refused (what the form would hit without the note)', stale.statusCode === 409 && stale.body.error === 'changed', [stale.statusCode, stale.body.error]);
  const next = rel[0] ? await put(b, PINE, '11:00', '15:30', false, rel[0].updated_at) : null;
  ok('  sent with the time the note gives: saved', next && next.statusCode === 200 && (await rowOf(a)).lunch_break === true && (await rowOf(b)).lunch_break === false,
    next && [next.statusCode, next.body.error]);
  const none = await put(a, OAK, '07:00', '11:30', true, wire(first.body).entry.updated_at);
  ok('  a save that takes the break off no other row: no note', none.statusCode === 200 && !('released' in none.body), [none.statusCode, none.body.released]);
}

async function precodeCompare() {
  section('Regression: a pre-code sends the day as it was read (expectUpdatedAt), from the Coding page and from a card');
  await fresh();
  const wire = o => JSON.parse(JSON.stringify(o));
  const id = await filed('casey.r', '2026-11-24', OAK, { submit: true, sup: 'lee.c' });
  const rows = (code, hours) => [{ cost_code: '02-100', sub_code: code, labor_hours: hours, equipment: '', equip_hours: 0, is_travel: false }];
  const pre = (body) => ts('POST', `/api/timesheet-entries?action=precode&id=${id}`, body, 'lee.c');
  const read1 = wire((await crewList('lee.c')).find(e => Number(e.id) === id) || {}).updated_at;
  const plain = await pre({ split: rows('A', 8) });
  ok('(no compare sent, as an older open page) it saves as before', plain.statusCode === 200 && (await rowOf(id)).proposed_split[0].sub_code === 'A', [plain.statusCode, plain.body.error]);
  const audits = (await auditOf(id, 'PRECODE')).length;
  const stale = await pre({ split: rows('B', 8), expectUpdatedAt: read1 });
  ok('a sheet opened before that save, sent with the time it read: 409, and nothing is written', stale.statusCode === 409
    && /changed since you opened it/.test(stale.body.error || '') && (await rowOf(id)).proposed_split[0].sub_code === 'A'
    && (await auditOf(id, 'PRECODE')).length === audits, [stale.statusCode, stale.body.error, (await rowOf(id)).proposed_split]);
  const read2 = wire(await rowOf(id)).updated_at;
  const good = await pre({ split: rows('C', 8), expectUpdatedAt: read2 });
  ok('  sent with the day\'s own time: it saves', good.statusCode === 200 && (await rowOf(id)).proposed_split[0].sub_code === 'C', [good.statusCode, good.body.error]);
  const bad = await pre({ split: rows('D', 8), expectUpdatedAt: 'last tuesday-ish' });
  ok('  an expectUpdatedAt that is not a time: 400, nothing written', bad.statusCode === 400 && (await rowOf(id)).proposed_split[0].sub_code === 'C', [bad.statusCode, bad.body.error]);

  const p = await propose('lee.c', 'propose_precode', { employee: 'casey.r', date: '11/24', rows: [{ cost_code: '02-100', sub_code: 'E', hours: 8 }] },
    { message: 'pre-code casey.r\'s 11/24 to 02-100 E 8 hours' });
  const item = p.card ? await itemOf(p.card.id) : null;
  const body = item && item.request && item.request.call && item.request.call.body;
  ok('the pre-code card\'s call carries the day\'s updated_at as the card read it', body && Date.parse(body.expectUpdatedAt) === new Date((await rowOf(id)).updated_at).getTime(),
    p.error || body);
  if (!body) return;
  // A pre-code landing between the card's own check and its write: the
  // handler, sent the card's compare, keeps it.
  const between = await pre({ split: rows('F', 8) });
  const late = await pre(body);
  ok('  sent after another pre-code landed: 409, and the other pre-code stands', between.statusCode === 200 && late.statusCode === 409
    && (await rowOf(id)).proposed_split[0].sub_code === 'F', [between.statusCode, late.statusCode, late.body.error]);
  await cancel('lee.c', p.card);
}

// ── T1: every tool, table-driven ─────────────────────────────────────────────
// Each tool proposed at each tier that may not use it gives no card: another
// login for one's own entries, and a coder for a day out of his scope (one
// that neither names him nor is on a job he worked); and each tool's card,
// its grant taken away before the confirm, is refused with nothing written.
// Days of its own, in October, so no earlier section decides it.
async function t1Pass() {
  section('T1 (every tool): each tier that may not use it gets no card');
  await fresh();
  await filed('casey.r', '2026-10-06', OAK);
  await filed('casey.r', '2026-10-07', OAK);
  await filed('casey.r', '2026-10-08', OAK);
  await filed('casey.r', '2026-10-09', OAK, { submit: true, sup: 'lee.c' });
  await filed('casey.r', '2026-10-13', OAK, { start: '07:00', end: '11:00', lunch: true, group: 'gt1lunch', index: 1, count: 2 });
  await filed('casey.r', '2026-10-13', PINE, { start: '11:00', end: '15:30', lunch: false, group: 'gt1lunch', index: 2, count: 2 });
  await filed('casey.r', '2026-10-14', OAK, { submit: true, sup: 'lee.c' });
  const sendId = await filed('casey.r', '2026-10-15', OAK, { submit: true, sup: 'lee.c' });
  const farId = await filed('drew.p', '2026-10-15', PINE, { submit: true, sup: 'pat.a' });
  await filed('drew.p', '2026-10-16', PINE, { approve: true });
  const split8 = [{ cost_code: '02-100', sub_code: 'A', labor_hours: 8, equipment: '', equip_hours: 0, is_travel: false }];
  const c1 = await ts('POST', `/api/timesheet-entries?action=precode&id=${sendId}`, { split: split8 }, 'lee.c');
  const c2 = await ts('POST', `/api/timesheet-entries?action=precode&id=${farId}`, { split: split8 }, 'pat.a');
  ok('(setup) two coded days on 10/15', c1.statusCode === 200 && c2.statusCode === 200, [c1.body.error, c2.body.error]);
  await rosterAt(37);
  const FIELD = [['none.n', 'a login whose Timesheet grant is no_access'], ['turf.x', 'a company admin with no Timesheet']];
  const OWN = FIELD.concat([['drew.p', 'another login (the entry is casey.r\'s)']]);
  const PAY = [['lee.c', 'a coder (payroll level 2)'], ['casey.r', 'a field login'], ['ts.admin', 'the Timesheet\'s admin'], ['turf.x', 'a company admin with no payroll']];
  const CODE = [['casey.r', 'a field login'], ['ts.admin', 'the Timesheet\'s admin'], ['turf.x', 'a company admin with no payroll']];
  const NO_TS = { timesheet: 'no_access' };
  const T1 = [
    { tool: 'propose_timesheet_entry', input: { kind: 'work', date: '10/5', job: 'Oak Street', start: '7am', end: '3:30pm', lunch: true, operated_equipment: false, supervisor: 'lee.c' },
      message: 'add my day on Oak Street on 10/5 to my timesheet, 7am to 3:30pm with a lunch break, no equipment, supervisor lee.c', by: 'casey.r', no: FIELD, demote: NO_TS },
    { tool: 'propose_timesheet_entry_change', input: { date: '10/6', set: { end: '4pm' } }, message: 'change my 10/6 entry to end at 4pm', by: 'casey.r', no: OWN, demote: NO_TS },
    { tool: 'propose_timesheet_submit', input: { date: '10/7' }, message: 'submit my timesheet for 10/7', by: 'casey.r', no: OWN, demote: NO_TS },
    { tool: 'propose_timesheet_entry_delete', input: { date: '10/8', job: 'Oak Street' }, message: 'delete my 10/8 Oak Street draft', by: 'casey.r', no: OWN, demote: NO_TS },
    { tool: 'propose_lunch_break_move', input: { date: '10/13', job: 'Pine Ridge' }, message: 'move the lunch break to Pine Ridge on 10/13', by: 'casey.r', no: OWN, demote: NO_TS },
    { tool: 'propose_payroll_entry_change', input: { employee: 'casey.r', date: '10/9', set: { end: '4pm' } }, message: 'change casey.r\'s 10/9 entry to end at 4pm',
      by: 'pat.a', no: PAY, demote: { timesheet: 'level1', payroll: 'level2' } },
    { tool: 'propose_rate_refresh', input: { from: '10/1', to: '10/31' }, message: 'refresh the rates for approved days from 10/1 to 10/31',
      by: 'pat.a', no: PAY, demote: { timesheet: 'level1', payroll: 'level2' } },
    { tool: 'propose_precode', input: { employee: 'casey.r', date: '10/14', rows: [{ cost_code: '02-100', sub_code: 'A', hours: 8 }] },
      message: 'pre-code casey.r\'s 10/14 to 02-100 A 8 hours', by: 'lee.c',
      no: CODE.concat([['lee.c', 'the coder, for a day out of his scope', { employee: 'drew.p', date: '10/15', rows: [{ cost_code: '02-100', sub_code: 'A', hours: 8 }] },
        'pre-code drew.p\'s 10/15 to 02-100 A 8 hours']]), demote: { timesheet: 'level1' } },
    { tool: 'propose_send_for_approval', input: { employee: 'casey.r', date: '10/15', to: 'pat.a' }, message: 'send casey.r\'s 10/15 to pat.a for approval', by: 'lee.c',
      no: CODE.concat([['lee.c', 'the coder, for a day out of his scope', { employee: 'drew.p', date: '10/15', to: 'pat.a' }, 'send drew.p\'s 10/15 to pat.a for approval']]),
      demote: { timesheet: 'level1' } },
  ];
  const writes = async () => flat([await q(`SELECT * FROM timesheet_entries WHERE company_code = $1 ORDER BY id`, [CO]), await snapCost()]);
  for (const t of T1) {
    for (const [user, who, input, message] of t.no) {
      const r = await propose(user, t.tool, input || t.input, { message: message || t.message });
      // No change card: refused, or (a day he may not touch) asked which of his own days.
      // The refusal is the page's rule, not a request the tool cannot read.
      ok(`${t.tool}: ${who}: no card`, !(r.card && r.card.status === 'proposed') && !/not in the right shape/.test(r.error || '') && (r.error || (r.card && r.card.status === 'needs'
        && !(r.card.needs.choices || []).some(c => /drew\.p/.test(flat(c))))), r.error || (r.card && [r.card.status, r.card.needs]));
      if (r.card) await cancel(user, r.card);
    }
    await fresh();
  }
  section('T1 (every tool): the grant taken away before the confirm: refused, nothing written');
  for (const t of T1) {
    const p = await propose(t.by, t.tool, t.input, { message: t.message });
    if (!(p.card && p.card.status === 'proposed')) { ok(`${t.tool}: (setup) a card for ${t.by}`, false, p.error || (p.card && p.card.status)); continue; }
    const before = await writes();
    await setRoles(t.by, t.demote);
    let c;
    try { c = await confirm(t.by, p.card, p.card.confirm && p.card.confirm.typed ? { confirmText: p.card.confirm.typed } : null); }
    finally { await setRoles(t.by, PEOPLE[t.by].roles); }
    ok(`${t.tool}: ${t.by} moved down before the confirm: refused, nothing written`, c.statusCode === 403 && c.body.card && c.body.card.status === 'refused'
      && (await writes()) === before, [c.statusCode, c.body && (c.body.error || (c.body.card && c.body.card.status))]);
    await fresh();
  }
}

(async () => {
  try {
    await setUp();
    await seed();
    await create();
    await stalePut();
    await editOwn();
    await submit();
    await deleteOwn();
    await payrollEdit();
    await lunch();
    await refresh();
    await coding();
    await logs();
    await chat();
    await refreshRetry();
    await createRetry();
    await splitDays();
    await payrollSays();
    await twoPats();
    await vacationSays();
    await summarySays();
    await pageSaves();
    await precodeCompare();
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
