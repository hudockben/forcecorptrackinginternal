#!/usr/bin/env node
'use strict';
/**
 * Mathis change cards for the office records (PR 3, G3), against a real
 * Postgres: the Team Directory's contact card and the Scheduler's crew list,
 * vacation hours, Custom Reporting's saved reports, their schedules and the
 * saved report contacts, the company's Auto Reports and report branding, the
 * Safety Center's documents, and the Scheduler board's rows.
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-mathis-actions-g3-sql.js
 *      (schema applied: auth-schema.sql then neon-schema.sql)
 *
 * Driven through the real handlers, in-process: api/ai/mathis.js with a
 * stand-in model, api/ai/mathis-actions.js, and the pages' own handlers
 * (api/employees.js, api/vacation.js, api/custom-reports.js,
 * api/custom-report-schedules.js, api/email/report-schedules.js,
 * api/report-contacts.js, api/company/branding.js, api/safety-documents.js,
 * api/data/[key].js, api/scheduler/board.js), with the neon driver swapped
 * for this pool. The stand-in model never reaches the network; the key below
 * is a placeholder the stub ignores.
 *
 * Covers, for each kind (the standard matrix, T1 to T7): who may at every
 * level (never looser than the handler, nor than the page: a division admin
 * who is not a company admin, Turf level 2 on report contacts, a platform
 * admin with a crew grant in the Safety Center); what the card shows and
 * never shows (no pay, no recipient address, job identity only); the card
 * equal to what lands, read back through the page's own GET, with nothing
 * else touched; stale cards; a double confirm writing once; Undo by the
 * owner's rules (24 hours, only while unchanged, only for a level holding the
 * inverse, none where the owner said none); the typed name on deletes; the
 * audit rows; and the chat turn offering these tools only to change requests.
 */

const path   = require('path');
const Module = require('module');
const { Pool } = require('pg');

const ROOT = path.resolve(__dirname, '..');
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'mathis-actions-g3-secret';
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

const jwt      = require('jsonwebtoken');
const auth     = require(path.join(ROOT, 'api/lib/auth.js'));
const mctx     = require(path.join(ROOT, 'api/lib/mathis-context.js'));
const actions  = require(path.join(ROOT, 'api/lib/mathis-actions'));
const empHandler   = require(path.join(ROOT, 'api/employees.js'));
const vacHandler   = require(path.join(ROOT, 'api/vacation.js'));
const crHandler    = require(path.join(ROOT, 'api/custom-reports.js'));
const crsHandler   = require(path.join(ROOT, 'api/custom-report-schedules.js'));
const arHandler    = require(path.join(ROOT, 'api/email/report-schedules.js'));
const rcHandler    = require(path.join(ROOT, 'api/report-contacts.js'));
const brHandler    = require(path.join(ROOT, 'api/company/branding.js'));
const sdHandler    = require(path.join(ROOT, 'api/safety-documents.js'));
const dataHandler  = require(path.join(ROOT, 'api/data/[key].js'));
const boardHandler = require(path.join(ROOT, 'api/scheduler/board.js'));
const actHandler   = require(path.join(ROOT, 'api/ai/mathis-actions.js'));
const askHandler   = require(path.join(ROOT, 'api/ai/mathis.js'));

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 900) : '')); }
};
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
const section = t => console.log('\n' + t);
const flat = c => JSON.stringify(c);

const CO = 'MATHGTHREETEST';
const TOKENS = {};
const IDS = {};
const TODAY = '2026-12-17';

async function cleanUp() {
  for (const t of ['report_contacts', 'custom_report_runs', 'report_schedules', 'report_recipient_groups', 'custom_reports',
    'company_branding', 'safety_documents', 'vacation_allowances', 'employees']) {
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

// A login's role is its Turf role where it has one (auth.js accessFromRow),
// else users.role. alex.r is the company admin; pave.a, a Paving and
// Scheduler admin whose Turf role is level 3, is an admin of a division but
// not a company admin (the branding and report-schedule handlers let such a
// login in, the pages do not); plat.c is a platform admin given a crew grant
// in the Safety Center, which wins there over the platform default. pat.s
// is sales in Turf and Paving, with a sales value set by hand on the
// Scheduler, where no screen gives one: it counts as no access there.
const PEOPLE = {
  'alex.r':   { roles: { turf: 'admin', paving: 'admin', kiewit: 'admin', mansio: 'admin', safety: 'admin', scheduler: 'admin', timesheet: 'level1' } },
  'pave.a':   { roles: { paving: 'admin', turf: 'level3', scheduler: 'admin' } },
  'sam.t':    { roles: { turf: 'level3', paving: 'level3', kiewit: 'level3', safety: 'level3', scheduler: 'level1', timesheet: 'level1' } },
  'jordan.m': { roles: { turf: 'level2', paving: 'level2', safety: 'level2', scheduler: 'level2', timesheet: 'level1' } },
  'lee.k':    { roles: { turf: 'level1', paving: 'level1', safety: 'level1', scheduler: 'level1', timesheet: 'level1' } },
  'pat.s':    { roles: { turf: 'sales', paving: 'sales', scheduler: 'sales' } },
  'kim.k':    { roles: { kiewit: 'level3' } },
  'dana.w':   { roles: { timesheet: 'level1' } },
  'yard.k':   { roles: { timesheet: 'level1' } },
  'turf.a':   { roles: { turf: 'admin', safety: 'level1' } },
  'plat.a':   { roles: null, platform: true },
  'plat.c':   { roles: { safety: 'level1' }, platform: true },
};

async function setUp() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Office Kinds Co', '{turf,paving,kiewit,mansio,safety,scheduler,timesheet}')", [CO]);
  for (const [username, p] of Object.entries(PEOPLE)) {
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
                         VALUES ($1, $2, 'x', $3, $4, $5) RETURNING id`,
      [username, CO, p.platform ? 'admin' : 'level1', p.roles ? JSON.stringify(p.roles) : null, Boolean(p.platform)]))[0].id;
    IDS[username] = id;
    TOKENS[username] = jwt.sign({ userId: id, username, name: username, companyCode: CO, role: 'level1',
      divisionRoles: p.roles || undefined, isPlatformAdmin: Boolean(p.platform) }, process.env.JWT_SECRET);
  }
}

function fakeRes() {
  return { statusCode: 200, body: null, headers: {}, chunks: [],
    setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; },
    writeHead(c) { this.statusCode = c; return this; }, write(s) { this.chunks.push(String(s)); return true; } };
}
async function call(h, method, url, body, as, extra) {
  const u = new URL(url, 'http://x');
  const res = fakeRes();
  const req = { method, query: Object.fromEntries(u.searchParams), body: body == null ? {} : body,
    headers: Object.assign({ authorization: 'Bearer ' + TOKENS[as || 'alex.r'], 'x-fct-page-rev': '99' }, extra || {}) };
  if (/\/api\/data\//.test(u.pathname)) req.query.key = decodeURIComponent(u.pathname.split('/').pop());
  await h(req, res);
  return res;
}
const act = (method, url, body, as) => call(actHandler, method, url, body, as);
const emp = (method, url, body, as) => call(empHandler, method, url, body, as);
const vac = (method, url, body, as) => call(vacHandler, method, url, body, as);
const cr = (method, url, body, as) => call(crHandler, method, url, body, as);
const crs = (method, url, body, as) => call(crsHandler, method, url, body, as);
const ar = (method, url, body, as) => call(arHandler, method, url, body, as);
const rc = (method, url, body, as) => call(rcHandler, method, url, body, as);
const br = (method, url, body, as) => call(brHandler, method, url, body, as);
const sd = (method, url, body, as) => call(sdHandler, method, url, body, as);
const data = (method, url, body, as) => call(dataHandler, method, url, body, as);
const pool_sql = makeSql(pool);

async function authzOf(user) {
  const payload = await auth.requireAuth({ headers: { authorization: 'Bearer ' + TOKENS[user] } }, fakeRes());
  return mctx.authzFrom(payload);
}
async function newThread(user) {
  return Number((await q("INSERT INTO mathis_threads (company_code, user_id, division) VALUES ($1, $2, 'all') RETURNING id", [CO, IDS[user]]))[0].id);
}
let turnSeq = 0;
const turnId = () => `g3-${Date.now().toString(36)}-${++turnSeq}`;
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
const MONEY = /\$|unit_cost|budget|pay rate|wage/i;
// Each confirm writes once: one 'executed' row in the card's log.
const executedOnce = async id => (await logOf(id)).filter(e => e.event === 'executed').length === 1;

// ── The pages' own reads ────────────────────────────────────────────────────
async function peopleNow(as) { return ((await emp('GET', '/api/employees?view=people', null, as || 'alex.r')).body || {}).employees || []; }
async function personNow(name) { return (await peopleNow()).find(p => p.name === name) || null; }
async function empRows(names) {
  return q('SELECT name, phone, email, supervisor_name, is_supervisor, is_driver FROM employees WHERE company_code = $1 AND name = ANY($2::text[]) ORDER BY name', [CO, names]);
}
async function vacTab(year) { return ((await vac('GET', `/api/vacation?year=${year}`)).body || {}).people || []; }
async function vacOf(user, year) { return (await vacTab(year)).find(p => p.username === user) || null; }
async function reportsNow(division, as, deleted) {
  return ((await cr('GET', `/api/custom-reports?division=${division}${deleted ? '&deleted=1' : ''}`, null, as || 'alex.r')).body || {}).reports || [];
}
async function reportNamed(division, name, as, deleted) { return (await reportsNow(division, as, deleted)).find(r => r.name === name) || null; }
async function contactsNow(division, as) { return ((await rc('GET', `/api/report-contacts?division=${division}`, null, as || 'alex.r')).body || {}).contacts || []; }
async function autoNow() { return ((await ar('GET', '/api/email/report-schedules')).body || {}).schedules || []; }
async function brandingNow() { return ((await br('GET', '/api/company/branding')).body || {}).branding || {}; }
async function docNow(id) { return (await q('SELECT * FROM safety_documents WHERE id = $1', [id]))[0] || null; }
async function rowsValue() { return ((await q('SELECT value FROM app_data WHERE key = $1', [`${CO}:fct_scheduler_rows`]))[0] || {}).value || null; }
async function appKeys() { return (await q('SELECT key, value FROM app_data WHERE key LIKE $1 ORDER BY key', [CO + ':%'])).map(r => [r.key, JSON.stringify(r.value)]); }

// ── Seed ────────────────────────────────────────────────────────────────────
const DEF = (title, extra) => Object.assign({ v: 2, title, description: '', jobs: { mode: 'pick' }, layout: 'combined',
  sections: [{ type: 'summary' }, { type: 'daily' }] }, extra || {});
const REPORT = {};
const SCHED = {};
const CONTACT = {};

async function seed() {
  // The roster: people in the employees table, and a login's own row
  // ("dana.w", flagged a Driver in Roles) that folds into Dana Whitt.
  const person = (name, o) => q(`INSERT INTO employees (company_code, name, phone, email, supervisor_name, is_supervisor, is_driver, active, sort_order)
                                 VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE, $8)`,
  [CO, name, o.phone || null, o.email || null, o.sup || null, Boolean(o.supervisor), Boolean(o.driver), o.order || 0]);
  await person('Sam Ortiz', { phone: '555-0101', email: 'sam.ortiz@crew.example', sup: 'Robin Hale', order: 1 });
  await person('Robin Hale', { supervisor: true, order: 2 });
  await person('Casey Lin', { order: 3 });
  await person('Dana Whitt', { email: 'dana@crew.example', order: 4 });
  await person('dana.w', { phone: '555-0199', driver: true, order: 5 });
  await person('yard.k', { phone: '555-0177', order: 6 });
  await q('INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb)', [`${CO}:fct_login_links`, JSON.stringify({ links: { 'yard.k': { none: true } } })]);
  const dana = await personNow('Dana Whitt');
  ok('(setup) the login dana.w folds into Dana Whitt, whose card shows its number', dana && flat(dana.logins) === '["dana.w"]' && dana.phone === '555-0199', dana);

  // Vacation: jordan.m has 80 hours for 2026; lee.k 40 for 2026 and 24 for 2027.
  for (const [u, y, h] of [['jordan.m', 2026, 80], ['lee.k', 2026, 40], ['lee.k', 2027, 24]]) {
    const r = await vac('PUT', `/api/vacation?user_id=${IDS[u]}&year=${y}`, { hours: h });
    ok(`(setup) ${u} has ${h} hours for ${y}`, r.statusCode === 200, r.body);
  }

  // Custom Reporting: in Paving a shared report, a shared internal one, and
  // lee.k's private one; in Turf a shared one.
  const save = async (division, as, name, visibility, def) => {
    const r = await cr('POST', `/api/custom-reports?division=${division}`, { name, description: `${name} for the owner`, visibility, definition: def }, as);
    ok(`(setup) ${name} saved in ${division}`, r.statusCode === 201, r.body);
    return r.body && r.body.report;
  };
  REPORT.weekly = await save('paving', 'alex.r', 'Weekly Owner Update', 'shared', DEF('Weekly Owner Update'));
  REPORT.internal = await save('paving', 'alex.r', 'Crew Cost Detail', 'shared', DEF('Crew Cost Detail', { includeInternal: true }));
  REPORT.leeOwn = await save('paving', 'lee.k', 'Lee Site Notes', 'private', DEF('Lee Site Notes'));
  REPORT.turf = await save('turf', 'alex.r', 'Field Install Summary', 'shared', DEF('Field Install Summary'));

  // A schedule sending the Weekly Owner Update (Custom Reporting's), and two
  // Auto Reports in Manage System, one of them Paving's.
  const g = (await q(`INSERT INTO report_recipient_groups (company_code, name, emails) VALUES ($1, 'Owners', $2::jsonb) RETURNING id`,
    [CO, JSON.stringify(['owner1@client.example', 'owner2@client.example', 'owner3@client.example'])]))[0];
  const sched = (type, division, o) => q(`INSERT INTO report_schedules (company_code, report_type, division, project_id, project_name, frequency, days_of_week,
      send_time, group_ids, enabled, run_as_user_id, run_as_username, next_run_at, custom_report_id, emails, options)
    VALUES ($1, $2, $3, $4, $5, 'weekly', '[1]'::jsonb, '07:00', $6::jsonb, TRUE, $7, 'alex.r', '2026-12-21T12:00:00Z', $8, $9::jsonb, $10::jsonb) RETURNING id`,
  [CO, type, division, o.project || null, o.projectName || null, JSON.stringify([Number(g.id)]), IDS['alex.r'], o.report || null,
    JSON.stringify(o.emails || []), JSON.stringify(o.options || {})]);
  SCHED.custom = Number((await sched('paving_custom_report', 'paving', { report: REPORT.weekly.id, emails: ['pm@client.example'],
    options: { report_id: REPORT.weekly.id, report_name: 'Weekly Owner Update', jobs_mode: 'pick' } }))[0].id);
  SCHED.daily = Number((await sched('paving_daily_summary', 'paving', { project: 'pr', projectName: 'Pine Ridge Paving' }))[0].id);
  SCHED.turf = Number((await sched('turf_job_summary', 'turf', {}))[0].id);

  // Saved report contacts in Paving.
  const contact = async (body, as) => {
    const r = await rc('POST', '/api/report-contacts?division=paving', body, as || 'alex.r');
    ok(`(setup) the contact ${body.name || body.email} saved`, r.statusCode === 201, r.body);
    return r.body && r.body.contact;
  };
  CONTACT.pat = await contact({ project_id: 'pr', name: 'Pat Kim', title: 'Owner\'s rep', organization: 'Ridge Builders', email: 'pat.kim@ridge.example', phone: '555-0110', role: 'owner' });
  CONTACT.noName = await contact({ client_name: 'Ridge Builders', email: 'billing@ridge.example', role: 'other' });

  // The branding, with a logo the cards must never touch.
  await q(`INSERT INTO company_branding (company_code, division, display_name, phone, email, report_footer, logo_mime, logo_base64, logo_width, logo_height, updated_by_username)
           VALUES ($1, '', 'Fieldline Construction', '555-0100', 'office@fieldline.example', 'Thank you for your business', 'image/png', 'iVBORw0KGgoAAAA', 40, 20, 'alex.r')`, [CO]);

  // Safety Center documents.
  const doc = (id, title, week, o) => q(`INSERT INTO safety_documents (id, company_code, title, week_of, filename, storage_key, uploaded_by, archived_at, rate_excluded_at)
    VALUES ($1, $2, $3, $4, $5, $6, 'alex.r', $7, $8)`, [id, CO, title, week, `${id}.pdf`, `${CO}/${id}`, (o || {}).archived ? new Date() : null, null]);
  await doc('sd-ladder', 'Ladder Safety', '2026-12-14');
  await doc('sd-heat', 'Heat Stress Talk', '2026-12-07');
  await doc('sd-old', 'Trenching Basics', '2026-11-30', { archived: true });

  // Paving jobs for the Scheduler board: Oak Street has crew booked on Monday.
  const blob = (k, v) => q('INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb)', [`${CO}:${k}`, JSON.stringify(v)]);
  await blob('fct_paving_projects_index', ['pr', 'os', 'hv']);
  await blob('fct_paving_project_pr', { id: 'pr', 'project-name': 'Pine Ridge Paving', 'job-number': '25-201', bidItems: [] });
  await blob('fct_paving_project_os', { id: 'os', 'project-name': 'Oak Street Resurface', 'job-number': '25-202', bidItems: [] });
  await blob('fct_paving_project_hv', { id: 'hv', 'project-name': 'Hillview Lot', 'job-number': '25-203', bidItems: [] });
  await blob('fct_scheduler_assignments', { version: 1, assignments: { '2026-12-21': [{ division: 'paving', jobId: 'os', resource: 'Sam Ortiz', kind: 'crew' }] }, siteTimes: {} });
}

// ── Shared checks ───────────────────────────────────────────────────────────

async function storedCard(id) { return ((await q('SELECT card FROM mathis_actions WHERE id = $1', [id]))[0] || {}).card || null; }
async function itemOf(cardId) { return (await q('SELECT * FROM mathis_action_items WHERE action_id = $1 ORDER BY seq LIMIT 1', [cardId]))[0] || null; }
// The card limits (60 an hour) count a login's own proposals: each part of
// this suite starts with the earlier parts' counted an hour back.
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

/** Two confirms at once write once; the second answers the first's result. */
async function confirmTwice(user, card, extra) {
  const [c1, c2] = await Promise.all([confirm(user, card, extra), confirm(user, card, extra)]);
  const once = await executedOnce(card.id);
  ok('  two confirms at once: both done, written once', c1.body.card && c1.body.card.status === 'done' && c2.body.card && c2.body.card.status === 'done' && once,
    [c1.statusCode, c1.body, c2.statusCode, c2.body]);
  return c1;
}

/** The log names the page's handler, the call and who confirmed. */
async function logged(card, handler, method, user, division) {
  const ex = (await logOf(card.id)).find(e => e.event === 'executed');
  ok(`  the log names ${handler} ${method}, ${user} confirming, under ${division}`, ex && ex.detail.handler === handler && ex.detail.method === method
    && ex.detail.confirmer === user && ex.division === division, ex);
}

/** A login demoted between propose and confirm: refused, nothing written. */
async function demoted(user, card, roles, unchanged, extra) {
  await setRoles(user, roles);
  let r;
  try { r = await confirm(user, card, extra); } finally { await setRoles(user, PEOPLE[user].roles); }
  ok('  a level taken away before the confirm: refused, nothing written', r.statusCode === 403 && r.body.card && r.body.card.status === 'refused' && await unchanged(),
    [r.statusCode, r.body]);
}

const noAddress = card => !/@/.test(shown(card));

// ── The Team Directory's contact card ───────────────────────────────────────

const ROSTER = ['Sam Ortiz', 'Robin Hale', 'Casey Lin', 'Dana Whitt', 'dana.w', 'yard.k'];

async function personCard() {
  await whoMay('Team Directory: who may change a person\'s card (a company admin, as the directory\'s Edit)',
    'propose_person_contact_change', { person: 'Sam Ortiz', phone: '555-0142' }, 'change Sam Ortiz\'s phone to 555-0142', [
      ['pave.a', 'a Paving and Scheduler admin whose role is level 3', /Only a company admin/],
      ['sam.t', 'level 3', /Only a company admin/],
      ['jordan.m', 'level 2', /Only a company admin/],
      ['lee.k', 'level 1', /Only a company admin/],
      ['pat.s', 'sales', /Only a company admin/],
      ['dana.w', 'a Timesheet login', /Only a company admin/],
      ['turf.a', 'a company admin (role admin)', true],
      ['plat.a', 'a platform admin', true],
    ]);

  section('Team Directory: a person\'s card, confirmed');
  await fresh();
  const rows0 = await empRows(ROSTER);
  const keys0 = await appKeys();
  const msg = 'change Sam Ortiz\'s phone to 555-0142';
  const tid = turnId();
  const p = await propose('alex.r', 'propose_person_contact_change', { person: 'Sam Ortiz', phone: '555-0142' }, { message: msg, turnId: tid });
  ok('the card: the person, the phone before and after, the email and who they report to', p.card && p.card.kind === 'employees.patch.person'
    && p.card.division === 'company' && flat(rowKeys(p.card)) === '["person","phone","email","supervisor"]'
    && blockRow(p.card, 'phone').before === '555-0101' && blockRow(p.card, 'phone').after === '555-0142'
    && blockRow(p.card, 'email').after === 'sam.ortiz@crew.example' && !blockRow(p.card, 'email').before
    && blockRow(p.card, 'supervisor').after === 'Robin Hale', p.error || p.card);
  if (!p.card) return;
  const it = await itemOf(p.card.id);
  ok('  it sends the directory\'s three fields, never the Supervisor or Driver flag', it && it.request.call.method === 'PATCH'
    && flat(Object.keys(it.request.call.body).sort()) === '["email","phone","supervisor_name"]' && it.request.call.query.name === 'Sam Ortiz', it && it.request);
  const st = await storedCard(p.card.id);
  ok('  the stored card and the model\'s view hold no pay and no role flag', st && !MONEY.test(flat(st)) && !/is_supervisor|is_driver|Driver/.test(flat(st))
    && !MONEY.test(p.modelText || ''), st);
  const again = await propose('alex.r', 'propose_person_contact_change', { person: 'Sam Ortiz', phone: '555-0142' }, { message: msg, turnId: tid, thread: p.thread });
  ok('  the same turn sent again: the same card, not a second', again.card && again.card.id === p.card.id && again.existing === true, again.card && again.card.id);
  const c1 = await confirmTwice('alex.r', p.card);
  const sam = await personNow('Sam Ortiz');
  ok('  read back through the directory: as the card showed', sam && sam.phone === '555-0142' && sam.email === 'sam.ortiz@crew.example'
    && sam.supervisor_name === 'Robin Hale', sam);
  const rows1 = await empRows(ROSTER);
  ok('  nothing else changed: the other people, the flags, the app data', flat(rows1.filter(r => r.name !== 'Sam Ortiz')) === flat(rows0.filter(r => r.name !== 'Sam Ortiz'))
    && flat(rows1.map(r => [r.name, r.is_supervisor, r.is_driver])) === flat(rows0.map(r => [r.name, r.is_supervisor, r.is_driver]))
    && flat(await appKeys()) === flat(keys0), rows1);
  const res = c1.body.card.result || {};
  ok('  the result says so, offers Undo, and touched people for the company', /Saved Sam Ortiz's contact card/.test(res.message || '')
    && res.undo && res.undo.offered && res.touched && res.touched.kind === 'people' && flat(res.touched.divisions) === '["company"]', res);
  await logged(p.card, 'employees', 'PATCH', 'alex.r', 'company');
  const u = await undo('alex.r', p.card);
  ok('Undo opens a card back to 555-0101', u.statusCode === 200 && u.body.card && u.body.card.kind === 'employees.patch.person'
    && blockRow(u.body.card, 'phone').after === '555-0101', u.body);
  const uc = u.body.card ? await confirm('alex.r', u.body.card) : null;
  ok('  and its confirm puts it back', uc && uc.body.card.status === 'done' && (await personNow('Sam Ortiz')).phone === '555-0101', uc && uc.body);

  section('Team Directory: a stale card, a change since, the 24 hours, a level taken away');
  const s = await propose('alex.r', 'propose_person_contact_change', { person: 'Sam Ortiz', email: 'sam.o@crew.example' }, { message: 'update Sam Ortiz\'s email to sam.o@crew.example' });
  const pg = await emp('PATCH', '/api/employees?name=Sam%20Ortiz', { phone: '555-0150', email: 'sam.ortiz@crew.example', supervisor_name: 'Robin Hale' });
  ok('(setup) the phone changed in the directory meanwhile', pg.statusCode === 200, pg.body);
  const sc = s.card ? await confirm('alex.r', s.card) : null;
  ok('the confirm: stale, nothing written', sc && sc.statusCode === 409 && sc.body.card.status === 'stale' && (await personNow('Sam Ortiz')).email === 'sam.ortiz@crew.example',
    sc && sc.body);
  const next = sc && sc.body.next;
  ok('  the card made again shows the phone now, and the email to change', next && blockRow(next, 'phone').after === '555-0150' && !blockRow(next, 'phone').before
    && blockRow(next, 'email').after === 'sam.o@crew.example', next);
  const nc = next ? await confirm('alex.r', next) : null;
  ok('  and it confirms', nc && nc.body.card.status === 'done' && (await personNow('Sam Ortiz')).email === 'sam.o@crew.example', nc && nc.body);
  await emp('PATCH', '/api/employees?name=Sam%20Ortiz', { phone: '555-0151', email: 'sam.o@crew.example', supervisor_name: 'Robin Hale' });
  const ch = await undo('alex.r', next);
  ok('Undo refused once the card changed since', ch.statusCode === 409 && /changed since, so Undo is no longer offered/.test(ch.body.error || ''), ch.body);
  const o = await propose('alex.r', 'propose_person_contact_change', { person: 'Sam Ortiz', phone: '555-0160' }, { message: 'change Sam Ortiz\'s phone to 555-0160' });
  const oc = o.card ? await confirm('alex.r', o.card) : null;
  ok('(setup) 555-0160', oc && oc.body.card.status === 'done', oc && oc.body);
  if (o.card) await age(o.card, 25);
  const old = o.card ? await undo('alex.r', o.card) : null;
  ok('Undo after 24 hours is refused', old && old.statusCode === 409 && /24 hours, and that time is up/.test(old.body.error || ''), old && old.body);
  const c = await propose('alex.r', 'propose_person_contact_change', { person: 'Sam Ortiz', clear: ['email'] }, { message: 'remove Sam Ortiz\'s email address from the directory' });
  ok('a field cleared: the email to None', c.card && blockRow(c.card, 'email').after === 'None' && blockRow(c.card, 'email').before === 'sam.o@crew.example', c.error || c.card);
  if (c.card) {
    await demoted('alex.r', c.card, Object.assign({}, PEOPLE['alex.r'].roles, { turf: 'level3' }), async () => (await personNow('Sam Ortiz')).email === 'sam.o@crew.example');
  }
  const d = await propose('alex.r', 'propose_person_contact_change', { person: 'Sam Ortiz', clear: ['email'] }, { message: 'remove Sam Ortiz\'s email address from the directory' });
  const dc = d.card ? await confirm('alex.r', d.card) : null;
  ok('  confirmed by a company admin: the email cleared', dc && dc.body.card.status === 'done' && !(await personNow('Sam Ortiz')).email, dc && dc.body);
  const own = await propose('alex.r', 'propose_person_contact_change', { person: 'Robin Hale', supervisor: 'Robin Hale' }, { message: 'make Robin Hale report to Robin Hale' });
  ok('one\'s own supervisor is never offered', !(own.card && own.card.status === 'proposed'), own.card && own.card.status);
  if (own.card) await cancel('alex.r', own.card);
  const sup = await propose('alex.r', 'propose_person_contact_change', { person: 'Casey Lin', supervisor: 'Robin' }, { message: 'make Casey Lin report to Robin in the team directory' });
  ok('who they report to, by a name the user typed: Robin Hale', sup.card && blockRow(sup.card, 'supervisor').after === 'Robin Hale' && blockRow(sup.card, 'supervisor').before === 'None',
    sup.error || sup.card);
  if (sup.card) await cancel('alex.r', sup.card);
  const nt = await propose('alex.r', 'propose_person_contact_change', { person: 'Sam Ortiz', phone: '555-0999' }, { message: 'change Sam Ortiz\'s phone' });
  ok('a number the user did not type: no card', !nt.card && /not in what they typed/.test(nt.error || ''), nt.error || nt.card);
  const bad = await propose('alex.r', 'propose_person_contact_change', { person: 'Sam Ortiz', email: 'not-an-address' }, { message: 'change Sam Ortiz\'s email to not-an-address' });
  ok('an address the directory refuses: no card, the directory\'s words', !bad.card && /email/i.test(bad.error || ''), bad.error || bad.card);

  section('Team Directory: a person with a login gets the same card on the login, as the directory saves it');
  const l = await propose('alex.r', 'propose_person_contact_change', { person: 'Dana Whitt', email: 'dana.whitt@crew.example' }, { message: 'update Dana Whitt\'s email to dana.whitt@crew.example' });
  ok('the card names the login it also goes onto', l.card && blockRow(l.card, 'logins') && blockRow(l.card, 'logins').after === 'dana.w'
    && blockRow(l.card, 'phone').after === '555-0199', l.error || l.card);
  const lc = l.card ? await confirm('alex.r', l.card) : null;
  const both = await empRows(['Dana Whitt', 'dana.w']);
  ok('  both rows carry the card, and the login\'s Driver flag is untouched', lc && lc.body.card.status === 'done'
    && both.every(r => r.email === 'dana.whitt@crew.example' && r.phone === '555-0199') && both.find(r => r.name === 'dana.w').is_driver === true, [lc && lc.body, both]);
  // The login's save fails once: the card says which, and a second confirm finishes it.
  const empPath = require.resolve(path.join(ROOT, 'api/employees.js'));
  const real = require.cache[empPath].exports;
  const failing = async (req, res) => {
    if (req.method === 'PATCH' && req.query && req.query.name === 'dana.w') return res.status(500).json({ error: 'Database error' });
    return real(req, res);
  };
  failing._test = real._test;
  const f = await propose('alex.r', 'propose_person_contact_change', { person: 'Dana Whitt', phone: '555-0198' }, { message: 'change Dana Whitt\'s phone to 555-0198' });
  require.cache[empPath].exports = failing;
  let fc;
  try { fc = f.card ? await confirm('alex.r', f.card) : null; } finally { require.cache[empPath].exports = real; }
  const half = await empRows(['Dana Whitt', 'dana.w']);
  ok('a login not saved: the card says which, as the directory does, and stops', fc && fc.statusCode === 503 && fc.body.card.status === 'interrupted'
    && /Saved Dana Whitt, but not the login dana\.w/.test(flat(fc.body.card)) && half.find(r => r.name === 'Dana Whitt').phone === '555-0198'
    && half.find(r => r.name === 'dana.w').phone === '555-0199', [fc && fc.body, half]);
  const fc2 = f.card ? await confirm('alex.r', f.card) : null;
  const done2 = await empRows(['Dana Whitt', 'dana.w']);
  ok('  confirmed again: the login is saved too', fc2 && fc2.body.card.status === 'done' && done2.every(r => r.phone === '555-0198'), [fc2 && fc2.body, done2]);
}

// ── The Scheduler's crew list ───────────────────────────────────────────────

async function schedulerCrew() {
  await whoMay('Scheduler crew list: who may (a company admin, as Manage System)', 'propose_scheduler_crew_change', { person: 'Casey Lin', on: false },
    'take Casey Lin off the scheduler', [
      ['pave.a', 'a Scheduler admin who is not a company admin', /Only a company admin/],
      ['sam.t', 'level 3', /Only a company admin/],
      ['pat.s', 'sales', /Only a company admin/],
      ['plat.a', 'a platform admin', true],
    ]);

  section('Scheduler crew list: off, read back, Undo');
  await fresh();
  const keys0 = await appKeys();
  const p = await propose('alex.r', 'propose_scheduler_crew_change', { person: 'Casey Lin', on: false }, { message: 'take Casey Lin off the scheduler' });
  ok('the card: Casey Lin, on the Scheduler to off it', p.card && p.card.kind === 'employees.patch.scheduler' && flat(rowKeys(p.card)) === '["person","scheduler"]'
    && blockRow(p.card, 'scheduler').before === 'On the Scheduler' && blockRow(p.card, 'scheduler').after === 'Off the Scheduler', p.error || p.card);
  if (!p.card) return;
  const c1 = await confirmTwice('alex.r', p.card);
  const casey = await personNow('Casey Lin');
  ok('  read back through the directory: off the Scheduler', casey && casey.offScheduler === true, casey);
  const keys1 = await appKeys();
  ok('  only the off-the-Scheduler list changed', flat(keys1.filter(k => !/fct_off_scheduler/.test(k[0]))) === flat(keys0.filter(k => !/fct_off_scheduler/.test(k[0]))), keys1);
  ok('  touched people, Undo offered', c1.body.card.result.touched.kind === 'people' && c1.body.card.result.undo.offered, c1.body.card.result);
  await logged(p.card, 'employees', 'PATCH', 'alex.r', 'company');
  const u = await undo('alex.r', p.card);
  const uc = u.body.card ? await confirm('alex.r', u.body.card) : null;
  ok('Undo puts Casey Lin back on', uc && uc.body.card.status === 'done' && !(await personNow('Casey Lin')).offScheduler, [uc && uc.body, await personNow('Casey Lin')]);
  const on = await propose('alex.r', 'propose_scheduler_crew_change', { person: 'Robin Hale', on: true }, { message: 'put Robin Hale back on the scheduler' });
  ok('already on: no card', !on.card && /already on/.test(on.error || ''), on.error || on.card);
  const yk = await propose('alex.r', 'propose_scheduler_crew_change', { person: 'yard.k', on: true }, { message: 'put yard.k back on the scheduler' });
  ok('a login marked "Not on the crew list": refused, changed in the Scheduler\'s Login names', !yk.card && /Not on the crew list/.test(yk.error || ''), yk.error || yk.card);
  const s = await propose('alex.r', 'propose_scheduler_crew_change', { person: 'Robin Hale', on: false }, { message: 'take Robin Hale off the scheduler' });
  await emp('PATCH', '/api/employees?scheduler=Robin%20Hale', { on: false });
  const sc = s.card ? await confirm('alex.r', s.card) : null;
  ok('taken off on the page meanwhile: stale, nothing more written', sc && sc.statusCode === 409 && sc.body.card.status === 'stale' && !(await executedOnce(s.card.id)), sc && sc.body);
  await emp('PATCH', '/api/employees?scheduler=Robin%20Hale', { on: true });
}

// ── Vacation hours ──────────────────────────────────────────────────────────

async function vacation() {
  await whoMay('Vacation: who may (a company admin, as the Vacation tab)', 'propose_vacation_hours', { login: 'jordan.m', year: '2026', hours: 96 },
    'set jordan.m\'s vacation hours for 2026 to 96', [
      ['pave.a', 'a Paving admin whose role is level 3', /Only a company admin/],
      ['sam.t', 'level 3', /Only a company admin/],
      ['jordan.m', 'level 2, their own', /Only a company admin/],
      ['lee.k', 'level 1', /Only a company admin/],
      ['pat.s', 'sales', /Only a company admin/],
      ['plat.a', 'a platform admin', true],
    ]);

  section('Vacation: hours set, read back on the tab, Undo');
  await fresh();
  const tab26 = await vacTab(2026), tab27 = await vacTab(2027);
  const p = await propose('alex.r', 'propose_vacation_hours', { login: 'jordan.m', year: '2026', hours: 96 }, { message: 'set jordan.m\'s vacation hours for 2026 to 96' });
  ok('the card: the login, the year, the hours before and after, taken, waiting and left', p.card && p.card.kind === 'vacation.set-hours'
    && ['login', 'year', 'hours', 'approved', 'pending', 'left'].every(k => rowKeys(p.card).includes(k))
    && blockRow(p.card, 'hours').before === '80 hours' && blockRow(p.card, 'hours').after === '96 hours' && blockRow(p.card, 'left').after === '96 hours'
    && !MONEY.test(shown(p.card)), p.error || p.card);
  if (!p.card) return;
  const c1 = await confirmTwice('alex.r', p.card);
  const j = await vacOf('jordan.m', 2026);
  ok('  read back on the Vacation tab: 96 hours', j && j.hours === 96, j);
  const t26 = await vacTab(2026), t27 = await vacTab(2027);
  ok('  nothing else changed', flat(t26.filter(x => x.username !== 'jordan.m').map(x => [x.username, x.hours])) === flat(tab26.filter(x => x.username !== 'jordan.m').map(x => [x.username, x.hours]))
    && flat(t27.map(x => [x.username, x.hours])) === flat(tab27.map(x => [x.username, x.hours])), t26);
  ok('  touched vacation for the login, Undo offered', c1.body.card.result.touched.kind === 'vacation' && flat(c1.body.card.result.touched.ids) === flat([String(IDS['jordan.m'])])
    && c1.body.card.result.undo.offered, c1.body.card.result);
  await logged(p.card, 'vacation', 'PUT', 'alex.r', 'company');
  const u = await undo('alex.r', p.card);
  const uc = u.body.card ? await confirm('alex.r', u.body.card) : null;
  ok('Undo sets 80 hours again', u.body.card && blockRow(u.body.card, 'hours').after === '80 hours' && uc && uc.body.card.status === 'done'
    && (await vacOf('jordan.m', 2026)).hours === 80, [u.body, uc && uc.body]);

  section('Vacation: stale, a change since, the 24 hours, a year not typed, a level taken away');
  const s = await propose('alex.r', 'propose_vacation_hours', { login: 'jordan.m', year: '2026', hours: 88 }, { message: 'set jordan.m\'s vacation hours for 2026 to 88' });
  await vac('PUT', `/api/vacation?user_id=${IDS['jordan.m']}&year=2026`, { hours: 90 });
  const sc = s.card ? await confirm('alex.r', s.card) : null;
  ok('changed on the tab meanwhile: stale, nothing written', sc && sc.statusCode === 409 && sc.body.card.status === 'stale' && (await vacOf('jordan.m', 2026)).hours === 90, sc && sc.body);
  ok('  the card made again: 90 hours to 88', sc && sc.body.next && blockRow(sc.body.next, 'hours').before === '90 hours' && blockRow(sc.body.next, 'hours').after === '88 hours',
    sc && sc.body.next);
  if (sc && sc.body.next) await cancel('alex.r', sc.body.next);
  const a = await propose('alex.r', 'propose_vacation_hours', { login: 'jordan.m', year: '2026', hours: 100 }, { message: 'set jordan.m\'s vacation hours for 2026 to 100' });
  const ac = a.card ? await confirm('alex.r', a.card) : null;
  await vac('PUT', `/api/vacation?user_id=${IDS['jordan.m']}&year=2026`, { hours: 101 });
  const ch = a.card ? await undo('alex.r', a.card) : null;
  ok('Undo refused once the hours changed since', ac && ac.body.card.status === 'done' && ch && ch.statusCode === 409 && /changed since/.test(ch.body.error || ''), ch && ch.body);
  const o = await propose('alex.r', 'propose_vacation_hours', { login: 'jordan.m', year: '2026', hours: 104 }, { message: 'set jordan.m\'s vacation hours for 2026 to 104' });
  const oc = o.card ? await confirm('alex.r', o.card) : null;
  if (o.card) await age(o.card, 25);
  const old = o.card ? await undo('alex.r', o.card) : null;
  ok('Undo after 24 hours is refused', oc && oc.body.card.status === 'done' && old && old.statusCode === 409 && /24 hours/.test(old.body.error || ''), old && old.body);
  const ny = await propose('alex.r', 'propose_vacation_hours', { login: 'jordan.m', year: '2026', hours: 96 }, { message: 'set jordan.m\'s vacation hours to 96' });
  ok('a year the user did not type: no card', !ny.card && /not in what they typed/.test(ny.error || ''), ny.error || ny.card);
  const ask = await propose('alex.r', 'propose_vacation_hours', { login: 'jordan.m', hours: 96 }, { message: 'set jordan.m\'s vacation hours to 96' });
  ok('  no year given: asked which', ask.card && ask.card.status === 'needs', ask.error || (ask.card && ask.card.status));
  if (ask.card) await cancel('alex.r', ask.card);
  const big = await propose('alex.r', 'propose_vacation_hours', { login: 'jordan.m', year: '2026', hours: 5000 }, { message: 'set jordan.m\'s vacation hours for 2026 to 5000' });
  ok('more than the tab allows: refused', !big.card && /from 0 to 1000/.test(big.error || ''), big.error || big.card);
  const dm = await propose('alex.r', 'propose_vacation_hours', { login: 'jordan.m', year: '2026', hours: 72 }, { message: 'set jordan.m\'s vacation hours for 2026 to 72' });
  if (dm.card) await demoted('alex.r', dm.card, Object.assign({}, PEOPLE['alex.r'].roles, { turf: 'level3' }), async () => (await vacOf('jordan.m', 2026)).hours === 104);

  section('Vacation: hours cleared (red, the login typed), and Undo');
  await fresh();
  const cl = await propose('alex.r', 'propose_vacation_clear', { login: 'lee.k', year: '2026' }, { message: 'clear lee.k\'s vacation hours for 2026' });
  ok('the card: 40 hours to not tracked, the login to type', cl.card && cl.card.kind === 'vacation.clear-hours' && cl.card.confirm && cl.card.confirm.typed === 'lee.k'
    && blockRow(cl.card, 'hours').before === '40 hours' && blockRow(cl.card, 'hours').after === 'Not tracked', cl.error || cl.card);
  if (!cl.card) return;
  const none = await confirm('alex.r', cl.card);
  const wrong = await confirm('alex.r', cl.card, { confirmText: 'lee' });
  ok('  without the login typed, or another: refused by the server, nothing written', none.statusCode === 400 && wrong.statusCode === 400
    && (await vacOf('lee.k', 2026)).hours === 40, [none.body, wrong.body]);
  const right = await confirm('alex.r', cl.card, { confirmText: 'lee.k' });
  ok('  typed: cleared for 2026, 2027 kept', right.body.card && right.body.card.status === 'done' && (await vacOf('lee.k', 2026) || { hours: null }).hours == null
    && (await vacOf('lee.k', 2027)).hours === 24, right.body);
  ok('  Undo offered as a change card back', right.body.card && right.body.card.result.undo.offered, right.body.card && right.body.card.result);
  const u2 = await undo('alex.r', cl.card);
  const u2c = u2.body.card ? await confirm('alex.r', u2.body.card) : null;
  ok('  Undo sets 40 hours again', u2.body.card && u2.body.card.kind === 'vacation.set-hours' && u2c && u2c.body.card.status === 'done'
    && (await vacOf('lee.k', 2026)).hours === 40, [u2.body, u2c && u2c.body]);
  const fromNone = await propose('alex.r', 'propose_vacation_hours', { login: 'sam.t', year: '2026', hours: 40 }, { message: 'set sam.t\'s vacation hours for 2026 to 40' });
  const fnc = fromNone.card ? await confirm('alex.r', fromNone.card) : null;
  const u3 = fromNone.card ? await undo('alex.r', fromNone.card) : null;
  ok('hours set where none were: Undo is a clear card, the login to type', fnc && fnc.body.card.status === 'done' && u3 && u3.body.card
    && u3.body.card.kind === 'vacation.clear-hours' && u3.body.card.confirm.typed === 'sam.t', u3 && u3.body);
  const u3c = u3 && u3.body.card ? await confirm('alex.r', u3.body.card, { confirmText: 'sam.t' }) : null;
  ok('  and it clears them', u3c && u3c.body.card.status === 'done' && (await vacOf('sam.t', 2026) || { hours: null }).hours == null, u3c && u3c.body);
  const nothing = await propose('alex.r', 'propose_vacation_clear', { login: 'sam.t', year: '2026' }, { message: 'clear sam.t\'s vacation hours for 2026' });
  ok('nothing to clear: no card', !nothing.card && /no vacation hours set/.test(nothing.error || ''), nothing.error || nothing.card);

  section('Vacation: a year copied into the next (its Undo is G6\'s, from the console that draws it)');
  await fresh();
  const cp = await propose('alex.r', 'propose_vacation_copy_year', { from: '2026', to: '2027' }, { message: 'copy the 2026 vacation hours into 2027' });
  ok('the card lists who gets a figure: jordan.m only (lee.k already has 2027)', cp.card && cp.card.kind === 'vacation.copy-year' && blockRow(cp.card, 'count').after === '1'
    && /jordan\.m: 104 hours/.test(sectionText(cp.card, 'logins')) && !/lee\.k/.test(sectionText(cp.card, 'logins'))
    && /Undo \(company admins, for 24 hours while no one changes the copied figures\) clears the 2027 figures this copy made/.test(sectionText(cp.card, 'afterwards')),
  cp.error || cp.card);
  await vac('PUT', `/api/vacation?user_id=${IDS['alex.r']}&year=2026`, { hours: 16 });
  const cps = cp.card ? await confirm('alex.r', cp.card) : null;
  ok('  a figure set on the tab meanwhile: stale, nothing copied', cps && cps.statusCode === 409 && cps.body.card.status === 'stale'
    && !(await vacOf('jordan.m', 2027) || {}).hours, cps && cps.body);
  const cpn = cps && cps.body.next;
  ok('  the card made again lists two', cpn && blockRow(cpn, 'count').after === '2' && /alex\.r/.test(sectionText(cpn, 'logins')), cpn);
  const cpc = cpn ? await confirmTwice('alex.r', cpn) : null;
  const t = await vacTab(2027);
  const hrs = u => ((t.find(x => x.username === u) || {}).hours);
  ok('  confirmed: copied to the two, lee.k\'s 2027 kept', cpc && hrs('jordan.m') === 104 && hrs('alex.r') === 16 && hrs('lee.k') === 24, t.map(x => [x.username, x.hours]));
  ok('  Undo offered', cpc && cpc.body.card.result.undo && cpc.body.card.result.undo.offered === true, cpc && cpc.body.card.result);
  const nu = cpn ? await undo('alex.r', cpn) : null;
  ok('  asked from a tab that cannot draw a card of several figures: refused, reload', nu && nu.statusCode === 409 && /out of date: reload the page/.test(nu.body.error || ''),
    nu && nu.body);
  ok('  and nothing cleared', (await vacOf('jordan.m', 2027)).hours === 104 && (await vacOf('alex.r', 2027)).hours === 16);
  await logged(cpn || {}, 'vacation', 'POST', 'alex.r', 'company');
  const same = await propose('alex.r', 'propose_vacation_copy_year', { from: '2026', to: '2027' }, { message: 'copy the 2026 vacation hours into 2027' });
  ok('nothing left to copy: no card', !same.card && /nothing to copy/.test(same.error || ''), same.error || same.card);
}

// ── Custom Reporting: saved reports ─────────────────────────────────────────

const versionsOf = list => flat(list.map(r => [r.id, r.name, r.version, r.visibility]).sort((a, b) => a[0] - b[0]));

async function reportCopy() {
  await whoMay('Custom reports, a copy: who may (Analytics, as the page)', 'propose_custom_report_copy',
    u => (u === 'jordan.m' ? { division: 'turf', source: 'Field Install Summary' } : { division: 'paving', source: 'Weekly Owner Update' }),
    u => (u === 'jordan.m' ? 'make a copy of the turf Field Install Summary report' : 'make a copy of the paving Weekly Owner Update report'), [
      ['pat.s', 'sales', /sales login cannot open/],
      ['jordan.m', 'Turf level 2', /your Turf level cannot open/],
      ['kim.k', 'a Kiewit login, on Paving', /do not have access to Paving/],
      ['lee.k', 'Paving level 1, a private copy', true],
      ['sam.t', 'level 3', true],
      ['plat.a', 'a platform admin', true],
    ]);
  await fresh();
  const sh = await propose('lee.k', 'propose_custom_report_copy', { division: 'paving', source: 'Weekly Owner Update', visibility: 'shared' },
    { message: 'make a copy of the paving Weekly Owner Update report and share it with the division' });
  ok('Paving level 1, a shared copy: refused (sharing is an admin\'s or level 3\'s)', !sh.card && /Only an admin or level 3 user can share/.test(sh.error || ''), sh.error || sh.card);
  const inn = await propose('alex.r', 'propose_custom_report_copy', { division: 'paving', source: 'Crew Cost Detail' }, { message: 'make a copy of the paving Crew Cost Detail report' });
  ok('a report with internal data: never copied from chat', !inn.card && /includes internal data/.test(inn.error || ''), inn.error || inn.card);

  section('Custom reports, a copy: level 1 saves a private copy, Undo deletes it');
  const before = await reportsNow('paving');
  const src = before.find(r => r.name === 'Weekly Owner Update');
  const p = await propose('lee.k', 'propose_custom_report_copy', { division: 'paving', source: 'Weekly Owner Update', name: 'Lee Owner Update' },
    { message: 'make a copy of the paving Weekly Owner Update report called Lee Owner Update' });
  ok('the card: the new name, the source, private, its sections, customer-safe', p.card && p.card.kind === 'custom-report.create' && p.card.division === 'paving'
    && blockRow(p.card, 'name').after === 'Lee Owner Update' && blockRow(p.card, 'source').after === 'Weekly Owner Update'
    && blockRow(p.card, 'visibility').after === 'Private (only the owner)' && blockRow(p.card, 'owner').after === 'lee.k'
    && /^2 sections/.test(blockRow(p.card, 'sections').after) && blockRow(p.card, 'safe').after === 'Yes' && !MONEY.test(shown(p.card)), p.error || p.card);
  if (!p.card) return;
  const it = await itemOf(p.card.id);
  ok('  the card holds no definition of its own: the source\'s is read at the confirm', it && !('definition' in it.request.call.body) && Number(it.request.sourceId) === Number(src.id), it && it.request);
  const c1 = await confirmTwice('lee.k', p.card);
  const copy = await reportNamed('paving', 'Lee Owner Update', 'lee.k');
  ok('  read back in lee.k\'s Custom Reporting: private, lee.k\'s, the source\'s sections', copy && copy.visibility === 'private' && copy.owner_username === 'lee.k'
    && flat(copy.definition.sections) === flat(src.definition.sections) && copy.definition.includeInternal !== true, copy);
  ok('  the other reports are as they were', versionsOf((await reportsNow('paving')).filter(r => r.name !== 'Lee Owner Update')) === versionsOf(before), await reportsNow('paving'));
  ok('  not listed for anyone else', !(await reportNamed('paving', 'Lee Owner Update', 'alex.r')), null);
  ok('  touched custom-report on Paving, Undo offered', c1.body.card.result.touched.kind === 'custom-report' && flat(c1.body.card.result.touched.divisions) === '["paving"]'
    && c1.body.card.result.undo.offered, c1.body.card.result);
  await logged(p.card, 'custom-reports', 'POST', 'lee.k', 'paving');
  const u = await undo('lee.k', p.card);
  ok('Undo opens a red delete card, the name to type', u.body.card && u.body.card.kind === 'custom-report.delete' && u.body.card.confirm.typed === 'Lee Owner Update', u.body);
  const uc = u.body.card ? await confirm('lee.k', u.body.card, { confirmText: 'Lee Owner Update' }) : null;
  ok('  and its confirm deletes the copy', uc && uc.body.card.status === 'done' && !(await reportNamed('paving', 'Lee Owner Update', 'lee.k'))
    && await reportNamed('paving', 'Lee Owner Update', 'lee.k', true), uc && uc.body);

  section('Custom reports, a copy: the source saved again meanwhile, a level taken away');
  const s = await propose('alex.r', 'propose_custom_report_copy', { division: 'paving', source: 'Weekly Owner Update', name: 'Owner Update B' },
    { message: 'make a copy of the paving Weekly Owner Update report called Owner Update B' });
  const pg = await cr('PUT', `/api/custom-reports?division=paving&id=${src.id}`, { description: 'Sent each Monday', version: src.version });
  ok('(setup) the source saved on the page', pg.statusCode === 200, pg.body);
  const sc = s.card ? await confirm('alex.r', s.card) : null;
  ok('the confirm: stale, nothing saved', sc && sc.statusCode === 409 && sc.body.card.status === 'stale' && !(await reportNamed('paving', 'Owner Update B')), sc && sc.body);
  if (sc && sc.body.next) await cancel('alex.r', sc.body.next);
  const d = await propose('lee.k', 'propose_custom_report_copy', { division: 'paving', source: 'Weekly Owner Update', name: 'Lee Copy Two' },
    { message: 'make a copy of the paving Weekly Owner Update report called Lee Copy Two' });
  if (d.card) await demoted('lee.k', d.card, Object.assign({}, PEOPLE['lee.k'].roles, { paving: 'sales' }), async () => !(await reportNamed('paving', 'Lee Copy Two', 'lee.k')));
}

async function reportEdit() {
  await whoMay('Custom reports, a change: who may (the owner of a private one; admin or level 3 for a shared one)', 'propose_custom_report_change',
    { division: 'paving', report: 'Weekly Owner Update', name: 'Weekly Owner Summary' }, 'rename the paving Weekly Owner Update report to Weekly Owner Summary', [
      ['jordan.m', 'level 2, a shared report', /Only an admin or level 3 user can change a shared template/],
      ['lee.k', 'level 1, a shared report', /Only an admin or level 3 user can change a shared template/],
      ['pat.s', 'sales', /sales login cannot open/],
      ['sam.t', 'level 3', true],
    ]);
  await fresh();
  const own = await propose('lee.k', 'propose_custom_report_change', { division: 'paving', report: 'Lee Site Notes', name: 'Lee Field Notes' },
    { message: 'rename my paving Lee Site Notes report to Lee Field Notes' });
  ok('level 1, its own private report: a card', own.card && own.card.status === 'proposed' && blockRow(own.card, 'name').before === 'Lee Site Notes', own.error || own.card);
  if (own.card) await cancel('lee.k', own.card);
  const shr = await propose('lee.k', 'propose_custom_report_change', { division: 'paving', report: 'Lee Site Notes', visibility: 'shared' },
    { message: 'share my paving Lee Site Notes report with the division' });
  ok('  but not shared with the division', !shr.card && /Only an admin or level 3 user can share/.test(shr.error || ''), shr.error || shr.card);
  const tf = await propose('jordan.m', 'propose_custom_report_change', { division: 'turf', report: 'Field Install Summary', name: 'Field Summary' },
    { message: 'rename the turf Field Install Summary report to Field Summary' });
  ok('Turf level 2: refused', !tf.card && /your Turf level cannot open/.test(tf.error || ''), tf.error || tf.card);

  section('Custom reports, a change: renamed, read back, Undo');
  const before = await reportsNow('paving');
  const r0 = before.find(r => r.name === 'Weekly Owner Update');
  const p = await propose('alex.r', 'propose_custom_report_change', { division: 'paving', report: 'Weekly Owner Update', name: 'Weekly Owner Summary' },
    { message: 'rename the paving Weekly Owner Update report to Weekly Owner Summary' });
  ok('the card: the name before and after; its sections stay', p.card && p.card.kind === 'custom-report.edit' && blockRow(p.card, 'name').before === 'Weekly Owner Update'
    && blockRow(p.card, 'name').after === 'Weekly Owner Summary' && !blockRow(p.card, 'visibility').before, p.error || p.card);
  if (!p.card) return;
  const it = await itemOf(p.card.id);
  ok('  it sends the name and the version compare, never the definition', it && flat(Object.keys(it.request.call.body).sort()) === '["name","version"]'
    && it.request.call.body.version === r0.version, it && it.request);
  const c1 = await confirmTwice('alex.r', p.card);
  const r1 = await reportNamed('paving', 'Weekly Owner Summary');
  ok('  read back: renamed, the next version, the same sections', r1 && r1.id === r0.id && r1.version === r0.version + 1 && flat(r1.definition) === flat(r0.definition)
    && r1.description === r0.description, r1);
  ok('  the others as they were', versionsOf((await reportsNow('paving')).filter(r => r.id !== r0.id)) === versionsOf(before.filter(r => r.id !== r0.id)));
  ok('  Undo offered', c1.body.card.result.undo.offered, c1.body.card.result);
  await logged(p.card, 'custom-reports', 'PUT', 'alex.r', 'paving');
  const u = await undo('alex.r', p.card);
  const uc = u.body.card ? await confirm('alex.r', u.body.card) : null;
  ok('Undo renames it back', u.body.card && blockRow(u.body.card, 'name').after === 'Weekly Owner Update' && uc && uc.body.card.status === 'done'
    && (await reportNamed('paving', 'Weekly Owner Update')), [u.body, uc && uc.body]);

  section('Custom reports, a change: stale (the page\'s version compare), a change since, shared');
  const cur = await reportNamed('paving', 'Weekly Owner Update');
  const s = await propose('alex.r', 'propose_custom_report_change', { division: 'paving', report: 'Weekly Owner Update', description: 'For the owner\'s Monday meeting' },
    { message: 'change the description of the paving Weekly Owner Update report to For the owner\'s Monday meeting' });
  await cr('PUT', `/api/custom-reports?division=paving&id=${cur.id}`, { description: 'Edited on the page', version: cur.version });
  const sc = s.card ? await confirm('alex.r', s.card) : null;
  ok('saved on the page meanwhile: stale, nothing written', sc && sc.statusCode === 409 && sc.body.card.status === 'stale'
    && (await reportNamed('paving', 'Weekly Owner Update')).description === 'Edited on the page', sc && sc.body);
  ok('  the card made again: from the page\'s words', sc && sc.body.next && blockRow(sc.body.next, 'description').before === 'Edited on the page', sc && sc.body.next);
  const ncf = sc && sc.body.next ? await confirm('alex.r', sc.body.next) : null;
  ok('  and it confirms', ncf && ncf.body.card.status === 'done' && (await reportNamed('paving', 'Weekly Owner Update')).description === 'For the owner\'s Monday meeting', ncf && ncf.body);
  const cur2 = await reportNamed('paving', 'Weekly Owner Update');
  await cr('PUT', `/api/custom-reports?division=paving&id=${cur2.id}`, { description: 'Edited again', version: cur2.version });
  const ch = sc && sc.body.next ? await undo('alex.r', sc.body.next) : null;
  ok('Undo refused once it changed since', ch && ch.statusCode === 409 && /changed since/.test(ch.body.error || ''), ch && ch.body);
  const vis = await propose('sam.t', 'propose_custom_report_change', { division: 'paving', report: 'Weekly Owner Update', visibility: 'private' },
    { message: 'make the paving Weekly Owner Update report private' });
  ok('level 3 may make a shared one private: the card says who sees it after', vis.card && blockRow(vis.card, 'visibility').before === 'Shared with the division'
    && blockRow(vis.card, 'visibility').after === 'Private (only the owner)', vis.error || vis.card);
  if (vis.card) await cancel('sam.t', vis.card);
}

async function reportDelete() {
  await whoMay('Custom reports, a delete: who may', 'propose_custom_report_delete', { division: 'paving', report: 'Weekly Owner Update' },
    'delete the paving Weekly Owner Update report', [
      ['jordan.m', 'level 2, a shared report', /Only an admin or level 3 user can delete a shared template/],
      ['pat.s', 'sales', /sales login cannot open/],
      ['sam.t', 'level 3', true],
    ]);

  section('Custom reports, a delete: red, the name typed, its schedules named; Undo restores');
  await fresh();
  const r0 = await reportNamed('paving', 'Weekly Owner Update');
  const p = await propose('alex.r', 'propose_custom_report_delete', { division: 'paving', report: 'Weekly Owner Update' }, { message: 'delete the paving Weekly Owner Update report' });
  ok('the card: the report, its owner, kept 30 days; the schedule that sends it named; the name to type', p.card && p.card.kind === 'custom-report.delete'
    && p.card.confirm.typed === 'Weekly Owner Update' && blockRow(p.card, 'owner').after === 'alex.r'
    && /1 schedule sends this report/.test(flat(p.card.warnings)) && /kept 30 days, then purged/.test(sectionText(p.card, 'afterwards')), p.error || p.card);
  if (!p.card) return;
  const wrong = await confirm('alex.r', p.card, { confirmText: 'Weekly Owner' });
  ok('  another name typed: refused by the server', wrong.statusCode === 400 && await reportNamed('paving', 'Weekly Owner Update'), wrong.body);
  const c = await confirmTwice('alex.r', p.card, { confirmText: 'weekly owner update' });
  const del = await reportNamed('paving', 'Weekly Owner Update', 'alex.r', true);
  ok('  typed (any case): in Recently Deleted, off the list', c.body.card.status === 'done' && del && del.id === r0.id && !(await reportNamed('paving', 'Weekly Owner Update')), del);
  await logged(p.card, 'custom-reports', 'DELETE', 'alex.r', 'paving');
  const u = await undo('alex.r', p.card);
  ok('Undo opens a card that brings it back', u.body.card && u.body.card.kind === 'custom-report.restore', u.body);
  const uc = u.body.card ? await confirm('alex.r', u.body.card) : null;
  ok('  and it is listed again', uc && uc.body.card.status === 'done' && (await reportNamed('paving', 'Weekly Owner Update')), uc && uc.body);
  const twice = await undo('alex.r', p.card);
  ok('  Undo of the delete again: nothing to undo', twice.statusCode === 409, twice.body);

  section('Custom reports, a restore from Recently Deleted');
  const p2 = await propose('alex.r', 'propose_custom_report_delete', { division: 'paving', report: 'Weekly Owner Update' }, { message: 'delete the paving Weekly Owner Update report' });
  const c2 = p2.card ? await confirm('alex.r', p2.card, { confirmText: 'Weekly Owner Update' }) : null;
  ok('(setup) deleted again', c2 && c2.body.card.status === 'done', c2 && c2.body);
  const rs = await propose('alex.r', 'propose_custom_report_restore', { division: 'paving', report: 'Weekly Owner Update' }, { message: 'restore the paving Weekly Owner Update report' });
  ok('the restore card: the report, when it was deleted and by whom', rs.card && rs.card.kind === 'custom-report.restore' && /by alex\.r/.test(blockRow(rs.card, 'deleted').after), rs.error || rs.card);
  // Review G3-CARD-5 (b) / G3-S4: its schedule stopped while it was deleted
  // and sends it again once it is back; the delete card warned, so must this.
  ok('  it warns that its schedule starts sending it again, and when', rs.card && /1 schedule starts sending it again: the next send is /.test(flat(rs.card.warnings))
    && /1 schedule starts sending it again/.test(sectionText(rs.card, 'afterwards')), rs.card && [rs.card.warnings, sectionText(rs.card, 'afterwards')]);
  const rc1 = rs.card ? await confirmTwice('alex.r', rs.card) : null;
  ok('  confirmed: back in Custom Reporting', rc1 && (await reportNamed('paving', 'Weekly Owner Update')), rc1 && rc1.body);
  ok('  and the answer says the schedule sends it again', rc1 && /1 schedule sends it again from its next run/.test(rc1.body.card.result.message || ''), rc1 && rc1.body.card.result);
  const ru = rs.card ? await undo('alex.r', rs.card) : null;
  ok('  its Undo is a red delete card', ru && ru.body.card && ru.body.card.kind === 'custom-report.delete' && ru.body.card.confirm.typed === 'Weekly Owner Update', ru && ru.body);
  if (ru && ru.body.card) await cancel('alex.r', ru.body.card);
  const live = await propose('alex.r', 'propose_custom_report_restore', { division: 'paving', report: 'Field Install Summary' }, { message: 'restore the paving Field Install Summary report' });
  ok('a report not in Recently Deleted: no card', !(live.card && live.card.status === 'proposed'), live.error || (live.card && live.card.status));
  if (live.card) await cancel('alex.r', live.card);
}

// ── Custom Reporting: a report's schedule ───────────────────────────────────

async function scheduleDelete() {
  await whoMay('A report\'s schedule, a delete: who may (canSchedule: admin and level 3)', 'propose_custom_schedule_delete', { division: 'paving', report: 'Weekly Owner Update' },
    'delete the schedule for the paving Weekly Owner Update report', [
      ['jordan.m', 'level 2', /Only an admin or level 3 user can schedule reports/],
      ['lee.k', 'level 1', /Only an admin or level 3 user can schedule reports/],
      ['pat.s', 'sales', /sales login cannot open/],
      ['plat.a', 'a platform admin', true],
    ]);

  section('A report\'s schedule, a delete: red, never an address, no Undo');
  await fresh();
  // Two sends on record: the delete takes them with it (ON DELETE CASCADE).
  await q(`INSERT INTO report_schedule_runs (schedule_id, company_code, run_kind, status, sent_count, total_count, recipient_count)
           VALUES ($1, $2, 'scheduled', 'sent', 1, 1, 4), ($1, $2, 'manual', 'sent', 1, 1, 4)`, [SCHED.custom, CO]);
  const p = await propose('sam.t', 'propose_custom_schedule_delete', { division: 'paving', report: 'Weekly Owner Update' },
    { message: 'delete the schedule for the paving Weekly Owner Update report' });
  ok('the card: the report, how often, the next send, how many it goes to (never who)', p.card && p.card.kind === 'custom-schedule.delete'
    && blockRow(p.card, 'report').after === 'Weekly Owner Update' && /^Weekly on Mon at 07:00/.test(blockRow(p.card, 'frequency').after)
    && blockRow(p.card, 'recipients').after === '1 group (3 addresses), 1 more address' && noAddress(p.card)
    && /Its emails stop/.test(sectionText(p.card, 'afterwards')), p.error || p.card);
  // Review G3-CARD-6: the schedule's typed text is not the report's name, so
  // the words that delete the report never delete its schedule.
  ok('  the text to type is the schedule\'s ("Weekly Owner Update schedule"), never the report\'s name alone',
    p.card && p.card.confirm.typed === 'Weekly Owner Update schedule', p.card && p.card.confirm);
  // Review G3-CARD-5 (c): its send history goes with it.
  ok('  it says its send history goes with it', p.card && /Its send history \(2 sends\) goes with it/.test(sectionText(p.card, 'afterwards')),
    p.card && sectionText(p.card, 'afterwards'));
  if (!p.card) return;
  const st = await storedCard(p.card.id);
  ok('  no address in the stored card or the model\'s view', !/@/.test(flat(st)) && !/@/.test(p.modelText || ''), st);
  const wrong = await confirm('sam.t', p.card, { confirmText: 'Weekly' });
  ok('  another name typed: refused', wrong.statusCode === 400, wrong.body);
  const asReport = await confirm('sam.t', p.card, { confirmText: 'Weekly Owner Update' });
  ok('  the report\'s name alone typed: refused, the schedule kept', asReport.statusCode === 400
    && (((await crs('GET', '/api/custom-report-schedules?division=paving', null, 'sam.t')).body || {}).schedules || []).some(x => Number(x.id) === SCHED.custom), asReport.body);
  const c = await confirmTwice('sam.t', p.card, { confirmText: 'Weekly Owner Update schedule' });
  const left = ((await crs('GET', '/api/custom-report-schedules?division=paving', null, 'sam.t')).body || {}).schedules || [];
  ok('  deleted: off the schedules; the report and the Auto Reports\' others stay', !left.some(x => Number(x.id) === SCHED.custom)
    && (await reportNamed('paving', 'Weekly Owner Update')) && (await autoNow()).some(x => Number(x.id) === SCHED.daily), left);
  ok('  no Undo offered', c.body.card.result.undo && c.body.card.result.undo.offered === false, c.body.card.result);
  const nu = await undo('sam.t', p.card);
  ok('  and none given', nu.statusCode === 409, nu.body);
  await logged(p.card, 'custom-report-schedules', 'DELETE', 'sam.t', 'paving');
}

// ── Manage System: Auto Reports ─────────────────────────────────────────────

async function autoReports() {
  await whoMay('Auto Reports, off: who may (a company admin, as Manage System)', 'propose_auto_report_off', { report: 'Daily Summary' },
    'turn off the paving Daily Summary Report auto report', [
      ['pave.a', 'a Paving admin (the handler lets a division admin in; the page does not)', /Only a company admin/],
      ['sam.t', 'level 3', /Only a company admin/],
      ['jordan.m', 'level 2', /Only a company admin/],
      ['pat.s', 'sales', /Only a company admin/],
      ['plat.a', 'a platform admin', true],
    ]);
  await fresh();
  const ta = await propose('turf.a', 'propose_auto_report_off', { report: 'Daily Summary' }, { message: 'turn off the paving Daily Summary auto report' });
  ok('a company admin who cannot use Paving: never Paving\'s Auto Report', !(ta.card && ta.card.status === 'proposed')
    && !((ta.card && ta.card.needs && ta.card.needs.choices) || []).some(c => /Daily Summary|Paving|Weekly Owner/.test(c.label)), ta.error || (ta.card && ta.card.needs));
  if (ta.card) await cancel('turf.a', ta.card);

  section('Auto Reports, off: confirmed, no Undo (turned back on in Manage System)');
  const before = await autoNow();
  const p = await propose('alex.r', 'propose_auto_report_off', { report: 'Daily Summary Report' }, { message: 'turn off the paving Daily Summary Report auto report' });
  ok('the card (the report type\'s label found it): the report, division, job, how often, the next send, how many groups, on to off', p.card && p.card.kind === 'autoreport.schedule.toggle'
    && p.card.division === 'company' && blockRow(p.card, 'report').after === 'Daily Summary' && blockRow(p.card, 'division').after === 'Paving'
    && blockRow(p.card, 'job').after === 'Pine Ridge Paving' && blockRow(p.card, 'recipients').after === '1'
    && blockRow(p.card, 'state').before === 'On' && blockRow(p.card, 'state').after === 'Off' && noAddress(p.card)
    && /turn it back on in Manage System/.test(sectionText(p.card, 'afterwards')), p.error || p.card);
  if (!p.card) return;
  const it = await itemOf(p.card.id);
  ok('  it sends enabled: false alone', it && flat(it.request.call.body) === '{"enabled":false}', it && it.request);
  const c = await confirmTwice('alex.r', p.card);
  const after = await autoNow();
  const was = before.find(x => Number(x.id) === SCHED.daily), now = after.find(x => Number(x.id) === SCHED.daily);
  ok('  read back in Manage System: off, the rest of it as it was', now && now.enabled === false && now.frequency === was.frequency
    && flat(now.group_ids) === flat(was.group_ids) && now.project_id === was.project_id, now);
  ok('  the others as they were', flat(after.filter(x => Number(x.id) !== SCHED.daily).map(x => [x.id, x.enabled, x.updated_at]))
    === flat(before.filter(x => Number(x.id) !== SCHED.daily).map(x => [x.id, x.enabled, x.updated_at])), after);
  ok('  touched the Auto Reports, no Undo offered', c.body.card.result.touched.kind === 'auto-report' && c.body.card.result.undo.offered === false, c.body.card.result);
  await logged(p.card, 'email/report-schedules', 'PUT', 'alex.r', 'company');
  const again = await propose('alex.r', 'propose_auto_report_off', { report: 'Daily Summary' }, { message: 'turn off the paving Daily Summary auto report' });
  ok('already off: no card, and none to turn it on', !again.card && /already off/.test(again.error || ''), again.error || again.card);
  const s = await propose('alex.r', 'propose_auto_report_off', { report: 'Weekly Owner Update' }, { message: 'turn off the Weekly Owner Update auto report' });
  ok('(setup) a card for the Weekly Owner Update schedule', !s.card || s.card.status === 'proposed', s.error);
  section('Auto Reports, a delete: red, the report\'s name typed');
  const turf = before.find(x => Number(x.id) === SCHED.turf);
  const d = await propose('alex.r', 'propose_auto_report_delete', { report: 'Job Summary - Turf' }, { message: 'delete the Job Summary - Turf auto report' });
  ok('the card: the schedule\'s name to type (the report type\'s, then "schedule")', d.card && d.card.kind === 'autoreport.schedule.delete' && d.card.confirm.typed === 'Job Summary - Turf schedule'
    && /Turf/.test(blockRow(d.card, 'division').after) && noAddress(d.card), d.error || d.card);
  const pd = await propose('pave.a', 'propose_auto_report_delete', { report: 'Job Summary - Turf' }, { message: 'delete the Job Summary - Turf auto report' });
  ok('  a division admin who is not a company admin: no card', !pd.card && /Only a company admin/.test(pd.error || ''), pd.error || pd.card);
  if (d.card) {
    await ar('PUT', `/api/email/report-schedules?id=${SCHED.turf}`, { enabled: false });
    const st = await confirm('alex.r', d.card, { confirmText: 'Job Summary - Turf schedule' });
    ok('  turned off on the page meanwhile: stale, nothing deleted', st.statusCode === 409 && st.body.card.status === 'stale'
      && (await autoNow()).some(x => Number(x.id) === SCHED.turf), st.body);
    const next = st.body.next;
    const wrong = next ? await confirm('alex.r', next, { confirmText: 'Job Summary' }) : null;
    ok('  the card made again; another name typed: refused', next && wrong && wrong.statusCode === 400 && (await autoNow()).some(x => Number(x.id) === SCHED.turf), wrong && wrong.body);
    const dc = next ? await confirmTwice('alex.r', next, { confirmText: 'job summary - turf schedule' }) : null;
    ok('  typed: gone from Manage System, no Undo', dc && !(await autoNow()).some(x => Number(x.id) === SCHED.turf) && dc.body.card.result.undo.offered === false,
      dc && dc.body);
  }
  if (s.card) {
    await ar('PUT', `/api/email/report-schedules?id=${SCHED.custom}`, { enabled: false });
    const sc = await confirm('alex.r', s.card);
    ok('turned off on the page meanwhile: stale', sc.statusCode === 409 && sc.body.card.status === 'stale', sc.body);
    await ar('PUT', `/api/email/report-schedules?id=${SCHED.custom}`, { enabled: true });
  }
  void turf;
}

// ── Custom Reporting: saved report contacts ─────────────────────────────────

const contactFor = async (email, division) => (await contactsNow(division || 'paving')).find(c => c.email === email) || null;
const NEW_CONTACT = { division: 'paving', job: 'Pine Ridge Paving', name: 'Morgan Price', email: 'morgan@ridge.example', role: 'gc' };
const NEW_MSG = 'add Morgan Price morgan@ridge.example as a report contact on the paving Pine Ridge Paving job';

async function contacts() {
  // F5: a new report contact, a change to one or one saved again is not
  // offered from chat until the owner decides on email (a saved contact is
  // someone the reports are emailed to). Its delete stays, with no Undo.
  section('Report contacts: a new one or a change is not offered from chat, at any level');
  await fresh();
  const before = flat(await contactsNow('paving'));
  for (const [user, tool, input, msg] of [
    ['jordan.m', 'propose_report_contact', NEW_CONTACT, NEW_MSG],
    ['alex.r', 'propose_report_contact', NEW_CONTACT, NEW_MSG],
    ['plat.a', 'propose_report_contact', NEW_CONTACT, NEW_MSG],
    ['sam.t', 'propose_report_contact', { division: 'turf', client: 'Ridge Builders', email: 'turf.billing@ridge.example' },
      'add turf.billing@ridge.example as a report contact for the turf client Ridge Builders'],
    ['alex.r', 'propose_report_contact_change', { division: 'paving', contact: 'Pat Kim', set: { phone: '555-0111' } }, 'change the paving report contact Pat Kim\'s phone to 555-0111'],
  ]) {
    const r = await propose(user, tool, input, { message: msg });
    ok(`${user}, ${tool}: no such tool, no card`, !r.card && /no such tool/.test(r.error || ''), r.error || r.card);
  }
  ok('  nothing saved: the Contacts manager as it was', flat(await contactsNow('paving')) === before);
  await whoMay('Report contacts, a delete: who may (admin, level 3, level 2, as the Contacts manager)', 'propose_report_contact_delete',
    { division: 'paving', contact: 'Pat Kim' }, 'delete the paving report contact Pat Kim', [
      ['lee.k', 'level 1', /Only admin, level 3 and level 2 users can change saved contacts/],
      ['pat.s', 'sales', /sales login cannot open/],
      ['kim.k', 'a Kiewit login, on Paving', /do not have access to Paving/],
      ['jordan.m', 'Paving level 2', true],
      ['plat.a', 'a platform admin', true],
    ]);
  await fresh();
  const pat0 = await contactFor('pat.kim@ridge.example');

  section('Report contacts, a delete: red, the name typed (or the email); no Undo from chat');
  const d = await propose('alex.r', 'propose_report_contact_delete', { division: 'paving', contact: 'Pat Kim' }, { message: 'delete the paving report contact Pat Kim' });
  ok('the card: the contact, the name to type', d.card && d.card.kind === 'report-contact.delete' && d.card.confirm.typed === 'Pat Kim', d.error || d.card);
  if (!d.card) return;
  const wrong = await confirm('alex.r', d.card, { confirmText: 'Pat' });
  ok('  another name typed: refused', wrong.statusCode === 400 && await contactFor('pat.kim@ridge.example'), wrong.body);
  const dc = await confirmTwice('alex.r', d.card, { confirmText: 'Pat Kim' });
  ok('  typed: off the Contacts manager', !(await contactFor('pat.kim@ridge.example')), dc.body);
  await logged(d.card, 'report-contacts', 'DELETE', 'alex.r', 'paving');
  ok('  the card says there is no Undo from chat, and the done card offers none', /No Undo from chat: to have them emailed again, save the contact again in Custom Reporting/.test(sectionText(d.card, 'afterwards'))
    && !dc.body.card.result.undo.offered && /^No Undo from chat/.test(dc.body.card.result.undo.note || ''), [sectionText(d.card, 'afterwards'), dc.body.card.result]);
  const du = await undo('alex.r', d.card);
  ok('  Undo asked for anyway: refused, nothing saved again', !(du.body.card && du.body.card.status === 'proposed') && !(await contactFor('pat.kim@ridge.example')), du.body);
  void pat0;
  const nn = await propose('alex.r', 'propose_report_contact_delete', { division: 'paving', contact: 'billing@ridge.example' }, { message: 'delete the paving report contact billing@ridge.example' });
  ok('a contact with no name: its email to type', nn.card && nn.card.confirm.typed === 'billing@ridge.example', nn.error || nn.card);
  if (nn.card) await cancel('alex.r', nn.card);
  const lv = await propose('lee.k', 'propose_report_contact_delete', { division: 'paving', contact: 'Pat Kim' }, { message: 'delete the paving report contact Pat Kim' });
  ok('level 1: no card', !lv.card && /Only admin, level 3 and level 2/.test(lv.error || ''), lv.error || lv.card);
}

// ── Manage System: report branding ──────────────────────────────────────────

async function branding() {
  await whoMay('Report branding: who may (a company admin, as Manage System)', 'propose_branding_change', { report_footer: 'Thanks for choosing Fieldline' },
    'change the report footer to Thanks for choosing Fieldline', [
      ['pave.a', 'a Paving admin (the handler lets a division admin in; the page does not)', /Only a company admin/],
      ['sam.t', 'level 3', /Only a company admin/],
      ['jordan.m', 'level 2', /Only a company admin/],
      ['plat.a', 'a platform admin', true],
    ]);
  const looser = await br('GET', '/api/company/branding', null, 'pave.a');
  ok('  (the handler would let pave.a in: the page is the stricter rule)', looser.statusCode === 200 && looser.body.canEdit === true, looser.body);

  section('Report branding: the footer changed, the logo never touched, Undo');
  await fresh();
  const logo0 = (await q('SELECT logo_mime, logo_base64, logo_width, logo_height FROM company_branding WHERE company_code = $1', [CO]))[0];
  const b0 = await brandingNow();
  const p = await propose('alex.r', 'propose_branding_change', { report_footer: 'Thanks for choosing Fieldline' }, { message: 'change the report footer to Thanks for choosing Fieldline' });
  ok('the card: the footer before and after, nothing else', p.card && p.card.kind === 'branding.edit' && flat(rowKeys(p.card)) === '["report_footer"]'
    && blockRow(p.card, 'report_footer').before === 'Thank you for your business' && blockRow(p.card, 'report_footer').after === 'Thanks for choosing Fieldline', p.error || p.card);
  if (!p.card) return;
  const it = await itemOf(p.card.id);
  const st = await storedCard(p.card.id);
  ok('  it sends the footer alone; no logo in the card, the call or the model\'s view', it && flat(it.request.call.body) === '{"report_footer":"Thanks for choosing Fieldline"}'
    && !/iVBOR|logo_base64|logo_mime|image\/png/i.test(flat(st)) && !/iVBOR|logo_base64/.test(p.modelText || ''), [it && it.request, st]);
  await confirmTwice('alex.r', p.card);
  const b1 = await brandingNow();
  const logo1 = (await q('SELECT logo_mime, logo_base64, logo_width, logo_height FROM company_branding WHERE company_code = $1', [CO]))[0];
  ok('  read back: the footer; the other fields and the logo as they were', b1.report_footer === 'Thanks for choosing Fieldline'
    && ['display_name', 'phone', 'email', 'website', 'address'].every(k => (b1[k] || null) === (b0[k] || null)) && flat(logo1) === flat(logo0), [b1, logo1]);
  await logged(p.card, 'company/branding', 'PUT', 'alex.r', 'company');
  const u = await undo('alex.r', p.card);
  const uc = u.body.card ? await confirm('alex.r', u.body.card) : null;
  ok('Undo puts the footer back', uc && uc.body.card.status === 'done' && (await brandingNow()).report_footer === 'Thank you for your business', [u.body, uc && uc.body]);
  const s = await propose('alex.r', 'propose_branding_change', { phone: '555-0109' }, { message: 'update the branding phone to 555-0109' });
  await br('PUT', '/api/company/branding', { website: 'fieldline.example' });
  const sc = s.card ? await confirm('alex.r', s.card) : null;
  ok('changed in Manage System meanwhile: stale, nothing written', sc && sc.statusCode === 409 && sc.body.card.status === 'stale' && (await brandingNow()).phone === '555-0100', sc && sc.body);
  const nx = sc && sc.body.next;
  const nxc = nx ? await confirm('alex.r', nx) : null;
  ok('  the card made again confirms', nxc && nxc.body.card.status === 'done' && (await brandingNow()).phone === '555-0109' && /fieldline\.example$/.test((await brandingNow()).website), nxc && nxc.body);
  await br('PUT', '/api/company/branding', { phone: '555-0108' });
  const ch = nx ? await undo('alex.r', nx) : null;
  ok('Undo refused once it changed since', ch && ch.statusCode === 409 && /changed since/.test(ch.body.error || ''), ch && ch.body);
  const cl = await propose('alex.r', 'propose_branding_change', { clear: ['website'] }, { message: 'remove the website from the report branding' });
  ok('a field cleared: the website to None', cl.card && blockRow(cl.card, 'website').after === 'None' && /fieldline\.example$/.test(blockRow(cl.card, 'website').before), cl.error || cl.card);
  if (cl.card) await demoted('alex.r', cl.card, Object.assign({}, PEOPLE['alex.r'].roles, { turf: 'level3' }), async () => /fieldline\.example$/.test((await brandingNow()).website || ''));
  const nt = await propose('alex.r', 'propose_branding_change', { display_name: 'Ridgeway Paving' }, { message: 'change the branding display name' });
  ok('words the user did not type: no card', !nt.card && /not in what they typed/.test(nt.error || ''), nt.error || nt.card);
}

// ── The Safety Center's documents ───────────────────────────────────────────

async function safety() {
  await whoMay('Safety documents: who may (a safety supervisor: admin and level 3)', 'propose_safety_document_rate', { document: 'Ladder Safety', exclude: true },
    'leave the Ladder Safety document out of the sign rate', [
      ['jordan.m', 'Safety level 2', /Only a safety supervisor/],
      ['lee.k', 'Safety level 1', /Only a safety supervisor/],
      ['plat.c', 'a platform admin with a crew grant in the Safety Center', /Only a safety supervisor/],
      ['kim.k', 'no Safety Center access', /do not have access to the Safety Center/],
      ['pat.s', 'sales, no Safety Center role', /do not have access to the Safety Center/],
      ['sam.t', 'Safety level 3', true],
      ['plat.a', 'a platform admin', true],
    ]);

  section('Safety documents: out of the sign rate, read back, Undo');
  await fresh();
  const docs0 = await q('SELECT id, title, archived_at, rate_excluded_at, updated_at FROM safety_documents WHERE company_code = $1 ORDER BY id', [CO]);
  const p = await propose('sam.t', 'propose_safety_document_rate', { document: 'Ladder Safety', exclude: true }, { message: 'leave the Ladder Safety document out of the sign rate' });
  ok('the card: the title, its week, counted to left out, on the list', p.card && p.card.kind === 'safety.document.exclude-rate' && p.card.division === 'safety'
    && flat(rowKeys(p.card)) === '["title","week","signed","rate","archived"]' && blockRow(p.card, 'week').after === 'Week of Dec 14, 2026'
    && blockRow(p.card, 'rate').before === 'Counted in the sign rate' && blockRow(p.card, 'rate').after === 'Left out of the sign rate', p.error || p.card);
  if (!p.card) return;
  ok('  no one has signed it: the form stays as it is, no word of its signatures', blockRow(p.card, 'signed').after === 'No one has signed it'
    && /the form stays as it is/.test(sectionText(p.card, 'afterwards')) && !/signature/.test(sectionText(p.card, 'afterwards')), sectionText(p.card, 'afterwards'));
  const c = await confirmTwice('sam.t', p.card);
  const d1 = await docNow('sd-ladder');
  ok('  read back: left out of the rate, by sam.t; the others as they were', d1.rate_excluded_at && d1.rate_excluded_by === 'sam.t' && !d1.archived_at
    && flat((await q('SELECT id, title, archived_at, rate_excluded_at, updated_at FROM safety_documents WHERE company_code = $1 AND id <> $2 ORDER BY id', [CO, 'sd-ladder'])))
    === flat(docs0.filter(x => x.id !== 'sd-ladder')), d1);
  ok('  touched safety-doc, Undo offered', c.body.card.result.touched.kind === 'safety-doc' && flat(c.body.card.result.touched.divisions) === '["safety"]'
    && c.body.card.result.undo.offered, c.body.card.result);
  await logged(p.card, 'safety-documents', 'PUT', 'sam.t', 'safety');
  const u = await undo('sam.t', p.card);
  const uc = u.body.card ? await confirm('sam.t', u.body.card) : null;
  ok('Undo counts it again', u.body.card && blockRow(u.body.card, 'rate').after === 'Counted in the sign rate' && uc && uc.body.card.status === 'done'
    && !(await docNow('sd-ladder')).rate_excluded_at, [u.body, uc && uc.body]);
  const s = await propose('sam.t', 'propose_safety_document_rate', { document: 'Heat Stress Talk', exclude: true }, { message: 'leave the Heat Stress Talk out of the sign rate' });
  await sd('PUT', '/api/safety-documents?id=sd-heat', { excludeFromRate: true }, 'alex.r');
  const sc = s.card ? await confirm('sam.t', s.card) : null;
  ok('left out on the page meanwhile: stale, nothing more written', sc && sc.statusCode === 409 && sc.body.card.status === 'stale' && !(await executedOnce(s.card.id)), sc && sc.body);
  await sd('PUT', '/api/safety-documents?id=sd-heat', { excludeFromRate: false }, 'alex.r');
  const dm = await propose('sam.t', 'propose_safety_document_rate', { document: 'Ladder Safety', exclude: true }, { message: 'leave the Ladder Safety document out of the sign rate' });
  if (dm.card) await demoted('sam.t', dm.card, Object.assign({}, PEOPLE['sam.t'].roles, { safety: 'level2' }), async () => !(await docNow('sd-ladder')).rate_excluded_at);

  section('Safety documents: archived (red, the title typed), Undo brings it back; a restore');
  await fresh();
  const a = await propose('alex.r', 'propose_safety_document_archive', { document: 'Heat Stress Talk' }, { message: 'archive the Heat Stress Talk toolbox talk' });
  ok('the card: on the list to archived, the title to type', a.card && a.card.kind === 'safety.document.archive' && a.card.confirm.typed === 'Heat Stress Talk'
    && blockRow(a.card, 'archived').after === 'Archived' && /the form is kept/.test(sectionText(a.card, 'afterwards')), a.error || a.card);
  ok('  no one has signed it: no word of signatures kept', a.card && !/signatures? on it/.test(sectionText(a.card, 'afterwards')), a.card && sectionText(a.card, 'afterwards'));
  // Review G3-CARD-4: the Safety page's rate leaves out an archived form no
  // one signed, and no one can sign an archived form.
  ok('  no one has signed it: the sign rate goes from counted to left out, and it says signing stops', a.card
    && (blockRow(a.card, 'signed') || {}).after === 'No one has signed it'
    && (blockRow(a.card, 'rate') || {}).before === 'Counted in the sign rate' && (blockRow(a.card, 'rate') || {}).after === 'Left out (archived before anyone signed)'
    && /No one can sign it while it is archived/.test(sectionText(a.card, 'afterwards'))
    && /The Employee Sign Rate stops counting it: no one has signed it/.test(sectionText(a.card, 'afterwards')), a.card && [blockRow(a.card, 'rate'), sectionText(a.card, 'afterwards')]);
  if (!a.card) return;
  await q(`INSERT INTO safety_signatures (company_code, document_id, user_id, username, full_name, statement)
           VALUES ($1, 'sd-ladder', $2, 'lee.k', 'Lee Kerr', 'I read and understood this document.')`, [CO, IDS['lee.k']]).catch(e => ok('(setup) a signature on Ladder Safety', false, e.message));
  const signedA = await propose('alex.r', 'propose_safety_document_archive', { document: 'Ladder Safety' }, { message: 'archive the Ladder Safety toolbox talk' });
  ok('  one signed: still counted (its signatures count), and signing stops', signedA.card && (blockRow(signedA.card, 'signed') || {}).after === '1 signature'
    && (blockRow(signedA.card, 'rate') || {}).after === 'Counted in the sign rate' && !(blockRow(signedA.card, 'rate') || {}).before
    && /No one can sign it while it is archived/.test(sectionText(signedA.card, 'afterwards'))
    && !/stops counting/.test(sectionText(signedA.card, 'afterwards')), signedA.error || (signedA.card && [blockRow(signedA.card, 'rate'), sectionText(signedA.card, 'afterwards')]));
  ok('  and it says the form and the signature on it are kept', signedA.card && /the form and the signature on it are kept/.test(sectionText(signedA.card, 'afterwards')),
    signedA.card && sectionText(signedA.card, 'afterwards'));
  if (signedA.card) await cancel('alex.r', signedA.card);
  const signedR = await propose('alex.r', 'propose_safety_document_rate', { document: 'Ladder Safety', exclude: true }, { message: 'leave the Ladder Safety document out of the sign rate' });
  ok('  one signed, out of the sign rate: the form and the signature on it stay', signedR.card
    && /the form and the signature on it stay as they are/.test(sectionText(signedR.card, 'afterwards')), signedR.error || (signedR.card && sectionText(signedR.card, 'afterwards')));
  if (signedR.card) await cancel('alex.r', signedR.card);
  const wrong = await confirm('alex.r', a.card, { confirmText: 'Heat Stress' });
  ok('  another title typed: refused', wrong.statusCode === 400 && !(await docNow('sd-heat')).archived_at, wrong.body);
  const ac = await confirmTwice('alex.r', a.card, { confirmText: 'Heat Stress Talk' });
  ok('  typed: archived, kept', (await docNow('sd-heat')).archived_at && ac.body.card.result.undo.offered, ac.body);
  ok('  no one had signed it: the answer says the form is kept, no word of its signatures', /^Archived "Heat Stress Talk"\. The form is kept\.$/.test(ac.body.card.result.message || ''),
    ac.body.card.result.message);
  await logged(a.card, 'safety-documents', 'DELETE', 'alex.r', 'safety');
  const au = await undo('alex.r', a.card);
  ok('Undo opens a card that brings it back', au.body.card && au.body.card.kind === 'safety.document.restore', au.body);
  ok('  no one has signed it: back on the list, no word of its signatures', au.body.card && /on the crew's list in the Safety Center again"/.test(sectionText(au.body.card, 'afterwards'))
    && !/signature/.test(sectionText(au.body.card, 'afterwards')), au.body.card && sectionText(au.body.card, 'afterwards'));
  const auc = au.body.card ? await confirm('alex.r', au.body.card) : null;
  ok('  and it is on the list again', auc && auc.body.card.status === 'done' && !(await docNow('sd-heat')).archived_at, auc && auc.body);
  const r = await propose('sam.t', 'propose_safety_document_restore', { document: 'Trenching Basics' }, { message: 'unarchive the Trenching Basics toolbox talk' });
  ok('a restore of an archived one: a card', r.card && r.card.kind === 'safety.document.restore' && blockRow(r.card, 'archived').before === 'Archived', r.error || r.card);
  ok('  unsigned: the sign rate counts it again, and crews can sign it again (review G3-CARD-4)', r.card
    && (blockRow(r.card, 'rate') || {}).before === 'Left out (archived before anyone signed)' && (blockRow(r.card, 'rate') || {}).after === 'Counted in the sign rate'
    && /Crews can sign it again/.test(sectionText(r.card, 'afterwards')) && /The Employee Sign Rate counts it again/.test(sectionText(r.card, 'afterwards')),
    r.card && [blockRow(r.card, 'rate'), sectionText(r.card, 'afterwards')]);
  ok('  unsigned: no word of its signatures', r.card && !/signature/.test(sectionText(r.card, 'afterwards')), r.card && sectionText(r.card, 'afterwards'));
  const rc2 = r.card ? await confirm('sam.t', r.card) : null;
  ok('  confirmed: back on the list', rc2 && rc2.body.card.status === 'done' && !(await docNow('sd-old')).archived_at, rc2 && rc2.body);
  const ru = r.card ? await undo('sam.t', r.card) : null;
  ok('  its Undo is a red archive card', ru && ru.body.card && ru.body.card.kind === 'safety.document.archive' && ru.body.card.confirm.typed === 'Trenching Basics', ru && ru.body);
  if (ru && ru.body.card) await cancel('sam.t', ru.body.card);
  const lv = await propose('jordan.m', 'propose_safety_document_archive', { document: 'Ladder Safety' }, { message: 'archive the Ladder Safety toolbox talk' });
  ok('Safety level 2: no archive card', !lv.card && /Only a safety supervisor/.test(lv.error || ''), lv.error || lv.card);
}

// ── The Scheduler board's rows ──────────────────────────────────────────────

async function board() {
  section('Scheduler board: no saved rows yet');
  await fresh();
  const none = await propose('alex.r', 'propose_board_row', { job: 'Hillview Lot', on: false }, { message: 'take Hillview Lot off the board' });
  ok('refused: pick it once on the Scheduler page (Mathis never writes the whole list)', !none.card && /no saved rows yet/.test(none.error || ''), none.error || none.card);
  const put = await data('PUT', '/api/data/fct_scheduler_rows', { value: { 'turf::t1': 'show' } }, 'alex.r');
  ok('(setup) the Scheduler page saves its first pick', put.statusCode === 200, put.body);

  await whoMay('Scheduler board: who may (a Scheduler login, never sales)', 'propose_board_row', { job: 'Hillview Lot', on: false }, 'take Hillview Lot off the board', [
    ['pat.s', 'sales, and a sales value set by hand on the Scheduler', /do not have access to the Scheduler/],
    ['kim.k', 'no Scheduler role', /do not have access to the Scheduler/],
    ['turf.a', 'a company admin with no Scheduler role', /do not have access to the Scheduler/],
    ['sam.t', 'Scheduler level 1', true],
    ['plat.a', 'a platform admin', true],
  ]);

  section('Scheduler board: a row off, read back, Undo');
  await fresh();
  const keys0 = await appKeys();
  const p = await propose('sam.t', 'propose_board_row', { job: 'Hillview Lot', on: false }, { message: 'take Hillview Lot off the board' });
  ok('the card: the job, its section, on to off; nothing else of the job', p.card && p.card.kind === 'sched.board-rows' && p.card.division === 'scheduler'
    && flat(rowKeys(p.card)) === '["job","division","board"]' && blockRow(p.card, 'job').after === 'Hillview Lot' && blockRow(p.card, 'division').after === 'Paving'
    && blockRow(p.card, 'board').before === 'On the board' && blockRow(p.card, 'board').after === 'Off the board' && !/25-203|bid/i.test(shown(p.card)), p.error || p.card);
  if (!p.card) return;
  const it = await itemOf(p.card.id);
  ok('  it sends one key by PATCH, never the whole list', it && it.request.call.method === 'PATCH' && flat(it.request.call.body) === '{"fields":{"paving::hv":"hide"}}', it && it.request);
  const c = await confirmTwice('sam.t', p.card);
  const rows = await rowsValue();
  ok('  read back: Hillview hidden, the earlier pick kept', rows && rows['paving::hv'] === 'hide' && rows['turf::t1'] === 'show', rows);
  ok('  no other app data changed', flat((await appKeys()).filter(k => !/fct_scheduler_rows/.test(k[0]))) === flat(keys0.filter(k => !/fct_scheduler_rows/.test(k[0]))));
  ok('  touched sched-rows, Undo offered', c.body.card.result.touched.kind === 'sched-rows' && c.body.card.result.undo.offered, c.body.card.result);
  await logged(p.card, 'data/[key]', 'PATCH', 'sam.t', 'scheduler');
  const u = await undo('sam.t', p.card);
  const uc = u.body.card ? await confirm('sam.t', u.body.card) : null;
  ok('Undo writes what the board showed before (Paving shows a job unless picked off)', uc && uc.body.card.status === 'done' && (await rowsValue())['paving::hv'] === 'show',
    [u.body, uc && uc.body]);

  section('Scheduler board: a crew booked, stale, a change since');
  const bk = await propose('sam.t', 'propose_board_row', { job: 'Oak Street Resurface', on: false }, { message: 'take Oak Street Resurface off the board' });
  ok('a row with crew booked from today on: never taken off', !bk.card && /crew booked \(from 2026-12-21\)/.test(bk.error || ''), bk.error || bk.card);
  const s = await propose('sam.t', 'propose_board_row', { job: 'Pine Ridge Paving', on: false }, { message: 'take Pine Ridge Paving off the board' });
  await data('PATCH', '/api/data/fct_scheduler_rows', { fields: { 'paving::pr': 'show' } }, 'alex.r');
  const sc = s.card ? await confirm('sam.t', s.card) : null;
  ok('picked on the page meanwhile: stale, nothing written', sc && sc.statusCode === 409 && sc.body.card.status === 'stale' && (await rowsValue())['paving::pr'] === 'show', sc && sc.body);
  const nx = sc && sc.body.next;
  const nxc = nx ? await confirm('sam.t', nx) : null;
  ok('  the card made again confirms', nxc && nxc.body.card.status === 'done' && (await rowsValue())['paving::pr'] === 'hide', nxc && nxc.body);
  await data('PATCH', '/api/data/fct_scheduler_rows', { fields: { 'paving::pr': 'show' } }, 'alex.r');
  const ch = nx ? await undo('sam.t', nx) : null;
  ok('Undo refused once it was picked again since', ch && ch.statusCode === 409 && /changed since/.test(ch.body.error || ''), ch && ch.body);
  const on = await propose('sam.t', 'propose_board_row', { job: 'Pine Ridge Paving', on: true }, { message: 'put Pine Ridge Paving on the board' });
  ok('already on: no card', !on.card && /already on/.test(on.error || ''), on.error || on.card);
  const dm = await propose('sam.t', 'propose_board_row', { job: 'Hillview Lot', on: false }, { message: 'take Hillview Lot off the board' });
  if (dm.card) await demoted('sam.t', dm.card, Object.assign({}, PEOPLE['sam.t'].roles, { scheduler: 'no_access' }), async () => (await rowsValue())['paving::hv'] === 'show');
}

// ── The change log of each division ─────────────────────────────────────────

async function logs() {
  section('The change log: the company\'s, the Safety Center\'s and the Scheduler\'s, for their admins');
  for (const [division, user, want, kinds] of [
    ['company', 'alex.r', 200, ['employees.patch.person', 'vacation.set-hours', 'branding.edit', 'autoreport.schedule.toggle']],
    ['company', 'pave.a', 403],
    ['safety', 'alex.r', 200, ['safety.document.exclude-rate', 'safety.document.archive']],
    ['safety', 'sam.t', 403],
    ['scheduler', 'pave.a', 200, ['sched.board-rows']],
    ['scheduler', 'sam.t', 403],
    ['paving', 'alex.r', 200, ['custom-report.edit', 'report-contact.delete', 'custom-schedule.delete']],
  ]) {
    const r = await act('GET', `/api/ai/mathis-actions?log=division&division=${division}`, null, user);
    if (want === 403) ok(`${division}: ${user} is refused`, r.statusCode === 403, r.body);
    else {
      const got = new Set((r.body.actions || []).map(a => a.kind));
      ok(`${division}: ${user} reads its cards (${kinds.join(', ')})`, r.statusCode === 200 && kinds.every(k => got.has(k)), [r.statusCode, [...got]]);
    }
  }
}

// ── The chat turn ───────────────────────────────────────────────────────────

const CONSOLE = ['query', 'library', 'open', 'action'];
const OLD = ['query', 'library', 'open'];
async function ask(user, body) {
  sent.length = 0; callIndex = 0;
  return call(askHandler, 'POST', '/api/ai/mathis', Object.assign({ division: 'all' }, body), user);
}
const offered = () => (sent[0] && sent[0].tools || []).map(t => t.name).filter(n => /^propose_/.test(n));
const G3_TOOL = /^propose_(person_contact|scheduler_crew|vacation_|custom_report_|custom_schedule|auto_report|report_contact|branding|safety_document|board_row)/;

async function chat() {
  section('The chat turn: which turns get these tools');
  script = () => ({ text: 'Noted.', stop: 'end_turn' });
  const cases = [
    // [message, user, renders, wanted (all offered), unwanted (none may be); null: no office-record tool at all]
    ['change Sam Ortiz\'s phone to 555-0142', 'alex.r', CONSOLE, ['propose_person_contact_change'], []],
    ['take Casey Lin off the scheduler', 'alex.r', CONSOLE, ['propose_scheduler_crew_change'], []],
    ['set jordan.m\'s vacation for 2027 to 80 hours', 'alex.r', CONSOLE, ['propose_vacation_hours'], ['propose_vacation_clear']],
    ['clear lee.k\'s vacation hours for 2027', 'alex.r', CONSOLE, ['propose_vacation_clear'], []],
    ['copy the 2026 vacation hours into 2027', 'alex.r', CONSOLE, ['propose_vacation_copy_year'], ['propose_vacation_clear']],
    ['rename the Weekly Owner Update report to Weekly Owner Report', 'alex.r', CONSOLE, ['propose_custom_report_change'], ['propose_custom_report_delete', 'propose_custom_schedule_delete', 'propose_auto_report_delete']],
    ['delete the Weekly Owner Update report', 'alex.r', CONSOLE, ['propose_custom_report_delete'], []],
    ['turn off the paving Daily Summary Report auto report', 'alex.r', CONSOLE, ['propose_auto_report_off'], ['propose_auto_report_delete']],
    // F5: no tool adds a report contact; its delete only for a delete.
    ['add Morgan Price morgan@ridge.example as a report contact on the Pine Ridge Paving job', 'jordan.m', CONSOLE, [], ['propose_report_contact', 'propose_report_contact_change', 'propose_report_contact_delete']],
    ['change the paving report contact Pat Kim\'s phone to 555-0111', 'alex.r', CONSOLE, [], ['propose_report_contact', 'propose_report_contact_change', 'propose_report_contact_delete']],
    ['delete the paving report contact Pat Kim', 'alex.r', CONSOLE, ['propose_report_contact_delete'], ['propose_report_contact', 'propose_report_contact_change']],
    ['change the report footer to Thanks for choosing us', 'alex.r', CONSOLE, ['propose_branding_change'], []],
    ['archive the Ladder Safety toolbox talk', 'sam.t', CONSOLE, ['propose_safety_document_archive'], []],
    ['leave the Ladder Safety document out of the sign rate', 'sam.t', CONSOLE, ['propose_safety_document_rate'], ['propose_safety_document_archive']],
    ['take Hillview Lot off the board', 'sam.t', CONSOLE, ['propose_board_row'], []],
    // Questions: none of these tools.
    ['what is Sam\'s phone number?', 'alex.r', CONSOLE, [], null],
    ['how much vacation does Jordan have left?', 'alex.r', CONSOLE, [], null],
    ['show me the scheduled reports', 'alex.r', CONSOLE, [], null],
    ['which safety documents need signing?', 'alex.r', CONSOLE, [], null],
    ['who is on the board tomorrow?', 'alex.r', CONSOLE, [], null],
    ['how do I add a report contact?', 'alex.r', CONSOLE, [], null],
    ['what does the report footer say?', 'alex.r', CONSOLE, [], null],
    // Review G3-CARD-1 and G3-CARD-2: read requests that use a family's own
    // verb, and a saved report's name that holds a change word: none.
    ['Count how many safety documents were signed this week', 'alex.r', CONSOLE, [], null],
    ['Include the toolbox talks in the weekly summary you write me', 'alex.r', CONSOLE, [], null],
    ['Leave the safety docs alone and tell me the sign rate', 'alex.r', CONSOLE, [], null],
    ['Take a look at the scheduler board for next week', 'alex.r', CONSOLE, [], null],
    ['Keep me posted on the scheduler board', 'alex.r', CONSOLE, [], null],
    ['Put together a summary of what is on the scheduler board', 'alex.r', CONSOLE, [], null],
    ['Bring up the scheduler board rows for paving', 'alex.r', CONSOLE, [], null],
    ['Copy the totals from the Pine Ridge custom report into your answer', 'alex.r', CONSOLE, [], null],
    ['Stop me if I am wrong, but the custom report for Pine Ridge looks short', 'alex.r', CONSOLE, [], null],
    ['Clear up which custom report I should send the owner', 'alex.r', CONSOLE, [], null],
    ['Give me the vacation balances for 2026', 'alex.r', CONSOLE, [], null],
    ['Update me on the custom reports', 'alex.r', CONSOLE, [], null],
    ['Send the Weekly Owner Update report to pat.kim@ridge.example', 'alex.r', CONSOLE, [], null],
    ['Clear up the vacation questions for me', 'alex.r', CONSOLE, [], null],
    ['I need to clear my head about the vacation hours', 'alex.r', CONSOLE, [], null],
    ['Please do not archive the Ladder Safety document', 'sam.t', CONSOLE, [], ['propose_safety_document_archive']],
    // Review G3-CARD-6: the delete offered is the record's named; the
    // requests that got none before.
    ['delete the paving Weekly Owner Update report', 'alex.r', CONSOLE, ['propose_custom_report_delete'], ['propose_custom_schedule_delete', 'propose_auto_report_delete']],
    ['Delete the Weekly Owner Update schedule', 'alex.r', CONSOLE, ['propose_custom_schedule_delete', 'propose_auto_report_delete'], ['propose_custom_report_delete']],
    ['delete the paving Daily Summary auto report', 'alex.r', CONSOLE, ['propose_auto_report_delete'], ['propose_custom_report_delete', 'propose_custom_schedule_delete']],
    ['Delete my report', 'lee.k', CONSOLE, ['propose_custom_report_delete'], ['propose_custom_schedule_delete']],
    ['Delete my report', 'jordan.m', CONSOLE, [], ['propose_custom_report_delete']],
    ['Show Hillview Lot on the scheduler board', 'sam.t', CONSOLE, ['propose_board_row'], []],
    // An older widget: none.
    ['change Sam Ortiz\'s phone to 555-0142', 'alex.r', OLD, [], null],
    ['Delete the Weekly Owner Update schedule', 'alex.r', OLD, [], null],
    ['Show Hillview Lot on the scheduler board', 'sam.t', OLD, [], null],
    ['delete the Weekly Owner Update report', 'alex.r', OLD, [], null],
    ['archive the Ladder Safety toolbox talk', 'sam.t', OLD, [], null],
    ['take Hillview Lot off the board', 'sam.t', OLD, [], null],
    // A level the kind refuses: not offered.
    ['change Sam Ortiz\'s phone to 555-0142', 'pave.a', CONSOLE, [], ['propose_person_contact_change']],
    ['archive the Ladder Safety toolbox talk', 'jordan.m', CONSOLE, [], ['propose_safety_document_archive', 'propose_safety_document_rate']],
    ['delete the paving report contact Pat Kim', 'lee.k', CONSOLE, [], ['propose_report_contact_delete']],
    ['take Hillview Lot off the board', 'pat.s', CONSOLE, [], ['propose_board_row']],
    ['change the report footer to Thanks for choosing us', 'pave.a', CONSOLE, [], ['propose_branding_change']],
  ];
  for (const [message, user, renders, want, unwanted] of cases) {
    await ask(user, { message, renders, turnId: turnId() });
    const got = offered();
    const mine = got.filter(n => G3_TOOL.test(n));
    const label = `${user} "${message}"${renders === OLD ? ' (an older widget)' : ''}`;
    if (unwanted === null) ok(`${label}: none of these tools`, mine.length === 0, got);
    else ok(`${label}: ${want.length ? want.join(', ') : 'not ' + unwanted.join(', ')}`, want.every(n => got.includes(n)) && unwanted.every(n => !got.includes(n)), got);
  }

  section('The chat turn: a card through the model');
  const tid = turnId();
  script = (body, i) => i === 0
    ? { tools: [{ name: 'propose_vacation_hours', input: { login: 'jordan.m', year: '2027', hours: 88 } }], stop: 'tool_use' }
    : { text: 'The card is ready to confirm.', stop: 'end_turn' };
  const r1 = await ask('alex.r', { message: 'set jordan.m\'s vacation for 2027 to 88 hours', renders: CONSOLE, turnId: tid, today: TODAY });
  ok('the card comes back with the answer', r1.statusCode === 200 && r1.body.proposals && r1.body.proposals.length === 1
    && r1.body.proposals[0].kind === 'vacation.set-hours' && r1.body.proposals[0].status === 'proposed', r1.body);
  ok('  nothing is written before the confirm', (await vacOf('jordan.m', 2027)).hours === 104);
  if (r1.body.proposals && r1.body.proposals[0]) await act('POST', '/api/ai/mathis-actions', { op: 'cancel', id: r1.body.proposals[0].id, thread: r1.body.threadId });
  script = (body, i) => i === 0
    ? { tools: [{ name: 'propose_custom_report_delete', input: { division: 'paving', report: 'Weekly Owner Update' } }], stop: 'tool_use' }
    : { text: 'Done.', stop: 'end_turn' };
  const r2 = await ask('alex.r', { message: 'rename the paving Weekly Owner Update report to Weekly Owner Report', renders: CONSOLE, turnId: turnId(), today: TODAY });
  ok('a delete the turn did not ask for makes no card', !(r2.body.proposals || []).length && (await reportNamed('paving', 'Weekly Owner Update')), r2.body.proposals);
  script = null;
}

// ── Review fixes (G3) ───────────────────────────────────────────────────────

const logAs = (user, division) => act('GET', `/api/ai/mathis-actions?log=division&division=${division}`, null, user);
const blobSet = (k, v) => q(`INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
  [`${CO}:${k}`, JSON.stringify(v)]);

async function reviewFixes() {
  // G3-S1: somebody else's private report is invisible on Custom Reporting,
  // admins included; so is a card that names one in the change log.
  section('Review: the change log never shows another login\'s private report');
  await fresh();
  const lc = await propose('lee.k', 'propose_custom_report_copy', { division: 'paving', source: 'Lee Site Notes', name: 'Lee Bid Notes' },
    { message: 'copy my paving report Lee Site Notes as Lee Bid Notes' });
  const lcc = lc.card ? await confirm('lee.k', lc.card) : null;
  ok('(setup) lee.k copies his private report into another private one', lcc && lcc.body.card && lcc.body.card.status === 'done', lc.error || (lcc && lcc.body));
  ok('(setup) Custom Reporting shows pave.a and alex.r none of lee.k\'s private reports',
    !(await reportsNow('paving', 'pave.a')).some(r => /^Lee /.test(r.name)) && !(await reportsNow('paving', 'alex.r')).some(r => /^Lee /.test(r.name)));
  for (const admin of ['pave.a', 'alex.r']) {
    const log = await logAs(admin, 'paving');
    const text = flat(log.body);
    ok(`the Paving change log shows ${admin} no card or event naming lee.k's private reports`, log.statusCode === 200
      && !/Lee Bid Notes|Lee Site Notes|Lee Owner Update|Lee Copy Two/.test(text), [log.statusCode, (log.body.actions || []).filter(a => /Lee /.test(flat(a))).map(a => a.kind)]);
  }
  const shared = await logAs('alex.r', 'paving');
  ok('  a shared report\'s cards are still listed for the admin', (shared.body.actions || []).some(a => a.kind === 'custom-report.edit'), (shared.body.actions || []).map(a => a.kind));

  // G3-S2: an Auto Report's card in the company log only for an admin who
  // may use its division (Manage System's own list).
  section('Review: the company log shows an Auto Report\'s card only where its division is open');
  const pageList = ((await ar('GET', '/api/email/report-schedules', null, 'turf.a')).body || {}).schedules || [];
  ok('(setup) Manage System lists turf.a no Paving Auto Report', !pageList.some(x => x.division === 'paving'), pageList.map(x => x.division));
  const tl = await logAs('turf.a', 'company');
  const kinds = (tl.body.actions || []).map(a => [a.kind, a.card && a.card.summary]);
  ok('the company log shows turf.a no card about Paving\'s Auto Report', tl.statusCode === 200
    && !(tl.body.actions || []).some(a => a.username !== 'turf.a' && /^autoreport\./.test(a.kind) && /Paving|Daily Summary|Pine Ridge/.test(flat(a.card))), kinds);
  ok('  but the Turf one\'s', (tl.body.actions || []).some(a => a.kind === 'autoreport.schedule.delete' && /Turf/.test(flat(a.card))), kinds);
  const al = await logAs('alex.r', 'company');
  ok('  and alex.r (who may use Paving) still reads the Paving one', (al.body.actions || []).some(a => a.kind === 'autoreport.schedule.toggle' && /Paving/.test(flat(a.card))),
    (al.body.actions || []).map(a => a.kind));

  // G3-S3: the person saved, a login not: Cancel says what was saved.
  section('Review: a person\'s card interrupted after the person was saved, then cancelled');
  await fresh();
  const empPath = require.resolve(path.join(ROOT, 'api/employees.js'));
  const real = require.cache[empPath].exports;
  const before = await empRows(['Dana Whitt', 'dana.w']);
  const f = await propose('alex.r', 'propose_person_contact_change', { person: 'Dana Whitt', phone: '555-0166' }, { message: 'change Dana Whitt\'s phone to 555-0166' });
  ok('(setup) a card for Dana Whitt and the login dana.w', f.card && f.card.status === 'proposed', f.error || f);
  const failing = async (req, res) => {
    if (req.method === 'PATCH' && req.query && req.query.name === 'dana.w') return res.status(500).json({ error: 'Database error' });
    return real(req, res);
  };
  Object.assign(failing, real);
  require.cache[empPath].exports = failing;
  let fc = null;
  try { fc = f.card ? await confirm('alex.r', f.card) : null; } finally { require.cache[empPath].exports = real; }
  ok('(setup) interrupted: the person saved, the login not', fc && fc.body.card && fc.body.card.status === 'interrupted'
    && (await empRows(['Dana Whitt'])).find(r => r.name === 'Dana Whitt').phone === '555-0166', fc && fc.body);
  const cx = f.card ? await cancel('alex.r', f.card) : null;
  const msg = cx && cx.body && cx.body.card && cx.body.card.result && cx.body.card.result.message;
  ok('Cancel says the person\'s card was saved and the login was not, never "Nothing was saved"', cx && cx.statusCode === 200
    && !/Nothing was saved/.test(String(msg)) && /Dana Whitt's card was already saved/.test(String(msg)) && /the login dana\.w was not/.test(String(msg))
    && /Team Directory/.test(String(msg)), [cx && cx.statusCode, msg]);
  for (const r of before) await q('UPDATE employees SET phone = $1 WHERE company_code = $2 AND name = $3', [r.phone, CO, r.name]);

  // G3-S5: a Trucking customer taken off the board after a haul was booked
  // for it since the card was made.
  section('Review: a board row\'s card, a haul booked before the confirm');
  await fresh();
  await blobSet('fct_truck_division_lists', { customers: ['Valley Aggregates'] });
  const hkey = 'trucking::fct_trucking_schedule\u00a6valley aggregates';
  await blobSet('fct_scheduler_rows', Object.assign({}, (await rowsValue()) || {}, { [hkey]: 'show' }));
  const hb = await propose('sam.t', 'propose_board_row', { job: 'Valley Aggregates', on: false }, { message: 'take Valley Aggregates off the scheduler board' });
  ok('(setup) a card to take Valley Aggregates off, no haul yet', hb.card && hb.card.status === 'proposed', hb.error || (hb.card && hb.card.needs) || hb);
  // Dated the office's day: the board serves no haul before the day before it,
  // whatever day is asked (api/scheduler/board.js).
  const haulDay = require(path.join(ROOT, 'api/lib/equipment-metrics')).todayIn('America/New_York');
  await blobSet('fct_trucking_schedule', { assignments: { [haulDay]: [{ id: 'h1', driver: 'Sam Ortiz', customer: 'Valley Aggregates', project: 'Valley Aggregates' }] } });
  const hc = hb.card ? await confirm('sam.t', hb.card) : null;
  ok('the confirm: stale (a haul is booked now), the row still shown', hc && hc.statusCode === 409 && hc.body.card.status === 'stale'
    && /booked/.test(hc.body.card.result && hc.body.card.result.message || flat(hc.body)) && ((await rowsValue()) || {})[hkey] === 'show', hc && [hc.statusCode, hc.body.card && hc.body.card.status, ((await rowsValue()) || {})[hkey]]);
  await q('DELETE FROM app_data WHERE key = $1', [`${CO}:fct_trucking_schedule`]);

  // G3-CARD-3 (a): a level 3 makes the owner's shared report private; the
  // owner can still open it, so it goes to them and the asker loses it.
  section('Review: another login\'s report made private');
  await fresh();
  const vis = await propose('sam.t', 'propose_custom_report_change', { division: 'paving', report: 'Weekly Owner Update', visibility: 'private' },
    { message: 'make the paving Weekly Owner Update report private' });
  ok('the card: it becomes alex.r\'s, the asker will no longer see it, and no Undo is promised', vis.card
    && /You will no longer see it: it becomes alex\.r's private report/.test(flat(vis.card.warnings))
    && /Only alex\.r sees it/.test(sectionText(vis.card, 'afterwards')) && /No Undo from chat/.test(sectionText(vis.card, 'afterwards'))
    && !/Undo \(for 24 hours/.test(sectionText(vis.card, 'afterwards')), vis.error || (vis.card && [vis.card.warnings, sectionText(vis.card, 'afterwards')]));
  const vc = vis.card ? await confirm('sam.t', vis.card) : null;
  ok('  confirmed: alex.r\'s private report, gone from sam.t\'s list; no Undo offered, and the note says why', vc && vc.body.card && vc.body.card.status === 'done'
    && vc.body.card.result.undo.offered === false && /No Undo from chat/.test(vc.body.card.result.undo.note || '')
    && !(await reportNamed('paving', 'Weekly Owner Update', 'sam.t')) && (await reportNamed('paving', 'Weekly Owner Update', 'alex.r')).visibility === 'private',
  vc && vc.body.card && vc.body.card.result);
  const wou = await reportNamed('paving', 'Weekly Owner Update', 'alex.r');
  if (wou) await cr('PUT', `/api/custom-reports?division=paving&id=${wou.id}`, { visibility: 'shared', version: wou.version }, 'alex.r');

  // G3-CARD-3 (b) and G3-CARD-5 (d): the owner can no longer open Custom
  // Reporting there, so it becomes the asker's; a schedule that runs as
  // another login stops sending it.
  section('Review: a report whose owner lost the division, made private');
  const recap = (await cr('POST', '/api/custom-reports?division=paving', { name: 'Paving Crew Recap', description: 'Crew recap', visibility: 'shared', definition: DEF('Paving Crew Recap') }, 'pave.a')).body.report;
  ok('(setup) pave.a saves a shared report', recap && recap.id, recap);
  const rs = (await q(`INSERT INTO report_schedules (company_code, report_type, division, frequency, days_of_week, send_time, group_ids, enabled, run_as_user_id,
      run_as_username, next_run_at, custom_report_id, emails, options)
    VALUES ($1, 'paving_custom_report', 'paving', 'weekly', '[1]'::jsonb, '07:00', '[]'::jsonb, TRUE, $2, 'alex.r', '2026-12-21T12:00:00Z', $3, '["pm@client.example"]'::jsonb, $4::jsonb) RETURNING id`,
  [CO, IDS['alex.r'], recap.id, JSON.stringify({ report_id: recap.id, report_name: 'Paving Crew Recap', jobs_mode: 'pick' })]))[0];
  await setRoles('pave.a', { turf: 'level3', scheduler: 'admin' });
  const pv = await propose('sam.t', 'propose_custom_report_change', { division: 'paving', report: 'Paving Crew Recap', visibility: 'private' },
    { message: 'make the paving Paving Crew Recap report private' });
  ok('the card: the owner goes from pave.a to sam.t, "Only you see it", and the schedule that runs as alex.r stops', pv.card
    && (blockRow(pv.card, 'owner') || {}).before === 'pave.a' && (blockRow(pv.card, 'owner') || {}).after === 'sam.t'
    && /pave\.a can no longer open Custom Reporting in Paving, so it becomes your private report/.test(flat(pv.card.warnings))
    && /Only you see it/.test(sectionText(pv.card, 'afterwards'))
    && /1 schedule sends it as another login: once it is private, it stops sending it/.test(flat(pv.card.warnings)),
  pv.error || (pv.card && [blockRow(pv.card, 'owner'), pv.card.warnings, sectionText(pv.card, 'afterwards')]));
  const pvc = pv.card ? await confirm('sam.t', pv.card) : null;
  const mine = await reportNamed('paving', 'Paving Crew Recap', 'sam.t');
  ok('  confirmed: sam.t\'s private report, as the card said', pvc && pvc.body.card.status === 'done' && mine && mine.visibility === 'private'
    && mine.owner_username === 'sam.t' && pvc.body.card.result.undo.offered === true, [pvc && pvc.body.card.result, mine]);
  await setRoles('pave.a', PEOPLE['pave.a'].roles);
  await q('DELETE FROM report_schedules WHERE id = $1', [rs.id]);

  // G3-CARD-5 (a): a contact a use_job_contacts schedule emails, deleted.
  section('Review: a report contact that a scheduled report emails, deleted');
  const jc = (await q(`INSERT INTO report_schedules (company_code, report_type, division, frequency, days_of_week, send_time, group_ids, enabled, run_as_user_id,
      run_as_username, next_run_at, custom_report_id, emails, options, use_job_contacts)
    VALUES ($1, 'paving_custom_report', 'paving', 'weekly', '[1]'::jsonb, '07:00', '[]'::jsonb, TRUE, $2, 'alex.r', '2026-12-21T12:00:00Z', $3, '[]'::jsonb, $4::jsonb, TRUE) RETURNING id`,
  [CO, IDS['alex.r'], REPORT.weekly.id, JSON.stringify({ report_id: REPORT.weekly.id, report_name: 'Weekly Owner Update', jobs_mode: 'pick' })]))[0];
  const dcard = await propose('alex.r', 'propose_report_contact_delete', { division: 'paving', contact: 'billing@ridge.example' }, { message: 'delete the paving report contact billing@ridge.example' });
  ok('a delete says those schedules stop emailing them', dcard.card && /stop emailing them/.test(sectionText(dcard.card, 'afterwards')),
    dcard.error || (dcard.card && sectionText(dcard.card, 'afterwards')));
  if (dcard.card) await cancel('alex.r', dcard.card);
  await q('DELETE FROM report_schedules WHERE id = $1', [jc.id]);
}

// ── T1: every tool, table-driven ─────────────────────────────────────────────
// Each of the eighteen tools proposed at each tier that may not use it gives no
// card, with the page's own reason (never a request the tool could not read),
// and for a report someone keeps private, another login gets none either. A
// level 1 login is refused a restore of another login's report. Then each tool
// at a tier that may use it, its level taken away before the confirm: refused,
// nothing written.
async function t1Pass() {
  section('T1 (every tool): each tier that may not use it gets no card');
  await fresh();
  // Records of its own, on names the sections above do not use.
  await vac('PUT', `/api/vacation?user_id=${IDS['dana.w']}&year=2026`, { hours: 32 });
  const save = async (as, name, visibility) => (await cr('POST', '/api/custom-reports?division=paving',
    { name, description: `${name} for the owner`, visibility, definition: DEF(name) }, as)).body.report;
  const yard = await save('alex.r', 'T1 Yard Report', 'shared');
  const leePriv = await save('lee.k', 'T1 Lee Private', 'private');
  const gone = await save('alex.r', 'T1 Gone Report', 'shared');
  const samGone = await save('sam.t', 'T1 Sam Private', 'private');
  const del1 = gone ? await cr('DELETE', `/api/custom-reports?division=paving&id=${gone.id}`, null, 'alex.r') : { statusCode: 0 };
  const del2 = samGone ? await cr('DELETE', `/api/custom-reports?division=paving&id=${samGone.id}`, null, 'sam.t') : { statusCode: 0 };
  const g = (await q('SELECT id FROM report_recipient_groups WHERE company_code = $1 ORDER BY id LIMIT 1', [CO]))[0];
  const sched = (type, o) => q(`INSERT INTO report_schedules (company_code, report_type, division, project_id, project_name, frequency, days_of_week,
      send_time, group_ids, enabled, run_as_user_id, run_as_username, next_run_at, custom_report_id, emails, options)
    VALUES ($1, $2, 'paving', $3, $4, 'weekly', '[2]'::jsonb, '06:30', $5::jsonb, TRUE, $6, 'alex.r', '2026-12-22T11:30:00Z', $7, '[]'::jsonb, $8::jsonb)`,
  [CO, type, o.project || null, o.projectName || null, JSON.stringify([Number(g.id)]), IDS['alex.r'], o.report || null, JSON.stringify(o.options || {})]);
  if (yard) await sched('paving_custom_report', { report: yard.id, options: { report_id: yard.id, report_name: 'T1 Yard Report', jobs_mode: 'pick' } });
  await sched('paving_bid_items', { project: 'os', projectName: 'Oak Street Resurface' });
  const morgan = await rc('POST', '/api/report-contacts?division=paving', { project_id: 'os', name: 'Morgan Vance', organization: 'Oak Street Owners',
    email: 'morgan.vance@oak.example', role: 'owner' }, 'alex.r');
  const sdoc = (id, title, archived) => q(`INSERT INTO safety_documents (id, company_code, title, week_of, filename, storage_key, uploaded_by, archived_at)
    VALUES ($1, $2, $3, '2026-11-23', $4, $5, 'alex.r', $6)`, [id, CO, title, `${id}.pdf`, `${CO}/${id}`, archived ? new Date() : null]);
  await sdoc('sd-t1-lock', 'Lockout Tagout Talk', false);
  await sdoc('sd-t1-silica', 'Silica Dust Talk', true);
  const rows = await data('PUT', '/api/data/fct_scheduler_rows', { value: { 'turf::t1': 'show', 'paving::os': 'show', 'paving::hv': 'show' } }, 'alex.r');
  ok('(setup) the T1 records: reports, two in Recently Deleted, a schedule, an Auto Report, a contact, two talks, the board',
    yard && leePriv && del1.statusCode === 200 && del2.statusCode === 200 && morgan.statusCode === 201 && rows.statusCode === 200,
    [del1.statusCode, del2.statusCode, morgan.statusCode, rows.statusCode]);

  const ADMIN_ONLY = /Only a company admin/;
  const NOT_ADMIN = [['pave.a', 'a Paving and Scheduler admin who is not a company admin', ADMIN_ONLY], ['sam.t', 'level 3', ADMIN_ONLY],
    ['jordan.m', 'level 2', ADMIN_ONLY], ['lee.k', 'level 1', ADMIN_ONLY], ['pat.s', 'sales', ADMIN_ONLY], ['dana.w', 'a Timesheet login', ADMIN_ONLY]];
  const NO_PAVING = [['pat.s', 'sales', /sales login cannot open/], ['kim.k', 'a Kiewit login, on Paving', /do not have access to Paving/],
    ['dana.w', 'a Timesheet login', /do not have access to Paving/]];
  const SHARED = verb => new RegExp(`Only an admin or level 3 user can ${verb} a shared template`);
  // A report the login may not see: no card, and if Mathis asks which one, it is not a choice.
  const NOT_SEEN = name => ({ hidden: new RegExp(name) });
  const NOT_SUPERVISOR = [['jordan.m', 'Safety level 2', /Only a safety supervisor/], ['lee.k', 'Safety level 1', /Only a safety supervisor/],
    ['plat.c', 'a platform admin with a crew grant in the Safety Center', /Only a safety supervisor/],
    ['kim.k', 'no Safety Center access', /do not have access to the Safety Center/], ['pat.s', 'sales, no Safety Center role', /do not have access to the Safety Center/]];
  const T1 = [
    { tool: 'propose_person_contact_change', input: { person: 'Casey Lin', phone: '555-0133' }, message: 'change Casey Lin\'s phone to 555-0133', no: NOT_ADMIN,
      by: 'alex.r', demote: { turf: 'level3' } },
    { tool: 'propose_scheduler_crew_change', input: { person: 'Robin Hale', on: false }, message: 'take Robin Hale off the scheduler', no: NOT_ADMIN,
      by: 'alex.r', demote: { turf: 'level3' } },
    { tool: 'propose_vacation_hours', input: { login: 'dana.w', year: '2026', hours: 36 }, message: 'set dana.w\'s vacation hours for 2026 to 36', no: NOT_ADMIN,
      by: 'alex.r', demote: { turf: 'level3' } },
    { tool: 'propose_vacation_clear', input: { login: 'dana.w', year: '2026' }, message: 'clear dana.w\'s vacation hours for 2026', no: NOT_ADMIN,
      by: 'alex.r', demote: { turf: 'level3' } },
    { tool: 'propose_vacation_copy_year', input: { from: '2026', to: '2028' }, message: 'copy the 2026 vacation hours into 2028', no: NOT_ADMIN,
      by: 'alex.r', demote: { turf: 'level3' } },
    { tool: 'propose_custom_report_copy', input: { division: 'paving', source: 'T1 Yard Report' }, message: 'make a copy of the paving T1 Yard Report report',
      no: NO_PAVING.concat([['jordan.m', 'Paving level 2, another login\'s private report', NOT_SEEN('T1 Lee Private'), { division: 'paving', source: 'T1 Lee Private' },
        'make a copy of the paving T1 Lee Private report']]), by: 'sam.t', demote: { paving: 'sales' } },
    { tool: 'propose_custom_report_change', input: { division: 'paving', report: 'T1 Yard Report', name: 'T1 Yard Summary' },
      message: 'rename the paving T1 Yard Report report to T1 Yard Summary',
      no: NO_PAVING.concat([['jordan.m', 'level 2, a shared report', SHARED('change')], ['lee.k', 'level 1, a shared report', SHARED('change')],
        ['jordan.m', 'level 2, another login\'s private report', NOT_SEEN('T1 Lee Private'), { division: 'paving', report: 'T1 Lee Private', name: 'T1 Lee Notes' },
          'rename the paving T1 Lee Private report to T1 Lee Notes']]), by: 'sam.t', demote: { paving: 'level2' } },
    { tool: 'propose_custom_report_delete', input: { division: 'paving', report: 'T1 Yard Report' }, message: 'delete the paving T1 Yard Report report',
      no: NO_PAVING.concat([['jordan.m', 'level 2, a shared report', SHARED('delete')], ['lee.k', 'level 1, a shared report', SHARED('delete')],
        ['jordan.m', 'level 2, another login\'s private report', NOT_SEEN('T1 Lee Private'), { division: 'paving', report: 'T1 Lee Private' }, 'delete the paving T1 Lee Private report']]),
      by: 'sam.t', demote: { paving: 'level2' } },
    { tool: 'propose_custom_report_restore', input: { division: 'paving', report: 'T1 Gone Report' }, message: 'restore the paving T1 Gone Report report',
      no: NO_PAVING.concat([['lee.k', 'level 1, another login\'s shared report', Object.assign(NOT_SEEN('T1 Gone Report'), { or: SHARED('restore') })],
        ['jordan.m', 'level 2, another login\'s shared report', Object.assign(NOT_SEEN('T1 Gone Report'), { or: SHARED('restore') })],
        ['lee.k', 'level 1, another login\'s private report', NOT_SEEN('T1 Sam Private'), { division: 'paving', report: 'T1 Sam Private' }, 'restore the paving T1 Sam Private report']]),
      by: 'sam.t', demote: { paving: 'level2' } },
    { tool: 'propose_custom_schedule_delete', input: { division: 'paving', report: 'T1 Yard Report' }, message: 'delete the schedule for the paving T1 Yard Report report',
      no: NO_PAVING.concat([['jordan.m', 'level 2', /Only an admin or level 3 user can schedule reports/], ['lee.k', 'level 1', /Only an admin or level 3 user can schedule reports/]]),
      by: 'sam.t', demote: { paving: 'level2' } },
    { tool: 'propose_auto_report_off', input: { report: 'Bid Line Items vs Actuals' }, message: 'turn off the paving Bid Line Items vs Actuals auto report', no: NOT_ADMIN,
      by: 'alex.r', demote: { turf: 'level3' } },
    { tool: 'propose_auto_report_delete', input: { report: 'Bid Line Items vs Actuals' }, message: 'delete the paving Bid Line Items vs Actuals auto report', no: NOT_ADMIN,
      by: 'alex.r', demote: { turf: 'level3' } },
    { tool: 'propose_report_contact_delete', input: { division: 'paving', contact: 'Morgan Vance' }, message: 'delete the paving report contact Morgan Vance',
      no: NO_PAVING.concat([['lee.k', 'level 1', /Only admin, level 3 and level 2 users can change saved contacts/]]), by: 'jordan.m', demote: { paving: 'level1' } },
    { tool: 'propose_branding_change', input: { report_footer: 'Built to last by Fieldline' }, message: 'change the report footer to Built to last by Fieldline', no: NOT_ADMIN,
      by: 'alex.r', demote: { turf: 'level3' } },
    { tool: 'propose_safety_document_rate', input: { document: 'Lockout Tagout Talk', exclude: true }, message: 'leave the Lockout Tagout Talk document out of the sign rate',
      no: NOT_SUPERVISOR, by: 'sam.t', demote: { safety: 'level2' } },
    { tool: 'propose_safety_document_archive', input: { document: 'Lockout Tagout Talk' }, message: 'archive the Lockout Tagout Talk toolbox talk',
      no: NOT_SUPERVISOR, by: 'sam.t', demote: { safety: 'level2' } },
    { tool: 'propose_safety_document_restore', input: { document: 'Silica Dust Talk' }, message: 'unarchive the Silica Dust Talk toolbox talk',
      no: NOT_SUPERVISOR, by: 'sam.t', demote: { safety: 'level2' } },
    { tool: 'propose_board_row', input: { job: 'Hillview Lot', on: false }, message: 'take Hillview Lot off the board',
      no: [['pat.s', 'sales, and a sales value set by hand on the Scheduler', /do not have access to the Scheduler/], ['kim.k', 'no Scheduler role', /do not have access to the Scheduler/],
        ['turf.a', 'a company admin with no Scheduler role', /do not have access to the Scheduler/], ['dana.w', 'a Timesheet login', /do not have access to the Scheduler/]],
      by: 'sam.t', demote: { scheduler: 'no_access' } },
  ];
  for (const t of T1) {
    for (const [user, who, want, input, message] of t.no) {
      const r = await propose(user, t.tool, input || t.input, { message: message || t.message });
      const refused = want instanceof RegExp ? want.test(r.error || '')
        : (want.or && want.or.test(r.error || '')) || (!r.card && Boolean(r.error) && !/not in the right shape/.test(r.error))
          || (r.card && r.card.status === 'needs' && !((r.card.needs && r.card.needs.choices) || []).some(c => want.hidden.test(flat(c))));
      ok(`${t.tool}: ${who}: no card, and the reason is the page's`, !(r.card && r.card.status === 'proposed') && refused,
        r.error || (r.card && [r.card.status, r.card.needs && r.card.needs.question]));
      if (r.card) await cancel(user, r.card);
    }
    await fresh();
  }

  section('T1 (every tool): its level taken away before the confirm: refused, nothing written');
  const TABLES = ['employees', 'vacation_allowances', 'custom_reports', 'report_schedules', 'report_contacts', 'company_branding', 'safety_documents'];
  const writes = async () => {
    const out = [];
    for (const t of TABLES) out.push((await q(`SELECT row_to_json(x)::text AS j FROM ${t} x WHERE company_code = $1 ORDER BY 1`, [CO])).map(r => r.j));
    out.push((await q('SELECT key, value::text AS v FROM app_data WHERE key LIKE $1 ORDER BY key', [CO + ':%'])).map(r => [r.key, r.v]));
    return flat(out);
  };
  for (const t of T1) {
    const p = await propose(t.by, t.tool, t.input, { message: t.message });
    if (!(p.card && p.card.status === 'proposed')) { ok(`${t.tool}: (setup) a card for ${t.by}`, false, p.error || (p.card && [p.card.status, p.card.needs])); continue; }
    const before = await writes();
    await setRoles(t.by, Object.assign({}, PEOPLE[t.by].roles, t.demote));
    let c;
    // A red card's typed text is given, so the refusal is the level's and not the text's.
    const extra = p.card.confirm && p.card.confirm.typed ? { confirmText: p.card.confirm.typed } : undefined;
    try { c = await confirm(t.by, p.card, extra); } finally { await setRoles(t.by, PEOPLE[t.by].roles); }
    ok(`${t.tool}: ${t.by} moved down before the confirm: refused, nothing written`, c.statusCode === 403 && c.body.card && c.body.card.status === 'refused'
      && (await writes()) === before, [c.statusCode, c.body && (c.body.error || (c.body.card && c.body.card.status))]);
    await fresh();
  }
}

(async () => {
  try {
    await setUp();
    await seed();
    await personCard();
    await schedulerCrew();
    await vacation();
    await reportCopy();
    await reportEdit();
    await reportDelete();
    await autoReports();
    await scheduleDelete();
    await contacts();
    await branding();
    await safety();
    await board();
    await logs();
    await chat();
    await reviewFixes();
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
