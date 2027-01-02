#!/usr/bin/env node
'use strict';
/**
 * Mathis change cards on a division's CRM (PR 5, G7:
 * api/lib/mathis-actions/kinds/crm.js), against a real Postgres: a contact,
 * a company or school, an opportunity or a Turf field added, changed
 * (several of one type on one card) or deleted; a value of one of Turf's CRM
 * pick lists added or deleted.
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-mathis-crm-kinds-sql.js
 *      (schema applied: auth-schema.sql then neon-schema.sql)
 *
 * Driven through the real handlers, in-process: api/ai/mathis.js with a
 * stand-in model, api/ai/mathis-actions.js, and the pages' own endpoint
 * (POST /api/data/<key>, api/lib/list-entries.js) with the neon driver
 * swapped for this pool. The stand-in model never reaches the network; the
 * key below is a placeholder the stub ignores.
 *
 * Covers T1 to T9 for every kind (who may, at each tier in each division,
 * and the endpoint's own refusals; what each tier's card shows; the card
 * equal to what is stored; stale cards, the endpoint's expect and a
 * colleague's write between the preflight and the write; one write for a
 * double confirm, an interrupted attempt found by its receipt, the receipt
 * kept while its card is interrupted; Undo within 24 hours and only while
 * the record is as the change left it; which turns are offered these tools;
 * the CRM datasets Mathis reads after its writes), and G7's own: a Turf
 * opportunity's Stage or Status move adds its Status Changes entry; a pick
 * list's value deleted leaves the records holding it off-list, and the card
 * says how many; the typed-delete chains (the name, a contact's email, else
 * PERSON / COMPANY / OPPORTUNITY / FIELD / VALUE and its place); every
 * request's rid (11.3 item 10); and a guard that the kinds, tools and
 * families before G7 are as they were (against the commit before the one
 * that added kinds/crm.js, found from the history).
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

process.env.JWT_SECRET = 'mathis-crm-kinds-secret';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://stub/neondb';
// The model is stubbed below; this placeholder only gets the handler past its
// "configured?" check. Nothing here reaches the network.
process.env.ANTHROPIC_API_KEY = 'sk-ant-test-stub';

const pool = new Pool({ connectionString: URL_, max: 8 });
// `stand` (when set) may answer a statement in its place ({ rows }) or throw.
let stand = null;
const statements = [];
const makeSql = c => async (strings, ...values) => {
  if (typeof strings === 'string') return c.query(strings, values[0] || []).then(r => r.rows);
  let text = '';
  strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
  statements.push({ text, values });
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
// The module G7 adds: missing on the code before it, so each check that needs
// it fails there rather than the whole run.
const opt = p => { try { return require(path.join(ROOT, p)); } catch (err) { if (err.code === 'MODULE_NOT_FOUND') return null; throw err; } };
const actions  = require(path.join(ROOT, 'api/lib/mathis-actions'));
const registry = require(path.join(ROOT, 'api/lib/mathis-actions/registry.js'));
const rowKinds = require(path.join(ROOT, 'api/lib/mathis-actions/kinds'));
const intent   = require(path.join(ROOT, 'api/lib/mathis-actions/intent.js'));
const invokeM  = require(path.join(ROOT, 'api/lib/mathis-actions/invoke.js'));
const LE       = require(path.join(ROOT, 'api/lib/list-entries.js'));
const CK       = opt('api/lib/mathis-actions/kinds/crm.js');
const dataH    = require(path.join(ROOT, 'api/data/[key].js'));
const actHandler = require(path.join(ROOT, 'api/ai/mathis-actions.js'));
const askHandler = require(path.join(ROOT, 'api/ai/mathis.js'));
const mdata      = require(path.join(ROOT, 'api/lib/mathis-data'));
const executeM   = require(path.join(ROOT, 'api/lib/mathis-actions/execute.js'));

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

const CO = 'MATHCRMTEST';
const S = key => `${CO}:${key}`;
const TOKENS = {};
const IDS = {};
const TODAY = '2026-12-18';
const DIVS = ['turf', 'paving', 'kiewit', 'mansio'];
const DLABEL = { turf: 'Turf Management', paving: 'Paving', kiewit: 'Kiewit Pinetree', mansio: 'Kiewit Mansio' };
const TIERS = ['sales', 'level1', 'level2', 'level3', 'admin', 'no_access'];
const K = {
  turf: { person: 'fct_crm_people', company: 'fct_crm_companies', opportunity: 'fct_crm_opportunities', field: 'fct_crm_fields' },
  paving: { person: 'fct_paving_crm_people', company: 'fct_paving_crm_companies', opportunity: 'fct_paving_crm_opportunities' },
  kiewit: { person: 'fct_kiewit_crm_people' },
  mansio: { person: 'fct_mansio_crm_people' },
};
const LOG = 'fct_crm_status_log';
const LISTS_KEY = 'fct_lists';

async function cleanUp() {
  await q('DELETE FROM record_tombstones WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM record_tombstone_rejects WHERE company_code = $1', [CO]).catch(() => {});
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

// One login per tier in each division (`turf.sales`...), a login holding
// admin in all four (all.admin), a platform admin, a login whose account
// role is admin and who holds no Turf role (role.admin), and a Turf level 3
// who is level 1 in Paving (mixed).
const PEOPLE = {};
for (const d of DIVS) for (const t of TIERS) PEOPLE[`${d}.${t}`] = { roles: { [d]: t } };
Object.assign(PEOPLE, {
  'all.admin': { roles: { turf: 'admin', paving: 'admin', kiewit: 'admin', mansio: 'admin' } },
  'both.sales': { roles: { turf: 'sales', paving: 'sales' } },
  'plat.a': { roles: null, platform: true },
  'role.admin': { roles: { paving: 'level1' }, role: 'admin' },
  'mixed': { roles: { turf: 'level3', paving: 'level1' } },
});

async function setUp() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Fieldline CRM Co', '{turf,paving,kiewit,mansio}')", [CO]);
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
const recs = async key => (await blob(key)) || [];
const byId = (arr, id) => (Array.isArray(arr) ? arr : []).find(x => x && x.id === id);
const byName = (arr, n, f = 'name') => (Array.isArray(arr) ? arr : []).find(x => x && x[f] === n);
const listOf = async list => ((await blob(LISTS_KEY)) || {})[list] || [];
const tombOf = async (scope, id) => (await q(`SELECT * FROM record_tombstones WHERE company_code = $1 AND kind = 'list_entry' AND scope = $2 AND record_id = $3`,
  [CO, scope, id]))[0];
const receiptOf = async rid => (await q(`SELECT * FROM record_tombstones WHERE company_code = $1 AND kind = 'list_req' AND record_id = $2`, [CO, rid]))[0];
const receiptsLike = async pat => (await q(`SELECT record_id, scope FROM record_tombstones WHERE company_code = $1 AND kind = 'list_req' AND record_id LIKE $2 ORDER BY record_id`, [CO, pat]));
const crmWrites = () => statements.filter(s => /WITH w AS \(\s*(UPDATE app_data|INSERT INTO app_data)/.test(s.text)).length;

async function authzOf(user) {
  const payload = await auth.requireAuth({ headers: { authorization: 'Bearer ' + TOKENS[user] } }, fakeRes());
  return mctx.authzFrom(payload);
}
async function newThread(user) {
  return Number((await q("INSERT INTO mathis_threads (company_code, user_id, division) VALUES ($1, $2, 'all') RETURNING id", [CO, IDS[user]]))[0].id);
}
let turnSeq = 0;
const turnId = () => `g7c-${Date.now().toString(36)}-${++turnSeq}`;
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
async function setRoles(user, roles) { await q('UPDATE users SET division_roles = $1 WHERE id = $2', [JSON.stringify(roles), IDS[user]]); }
async function age(card, hours) { await q(`UPDATE mathis_actions SET finished_at = NOW() - make_interval(hours => $2::int) WHERE id = $1`, [card.id, hours]); }
const rowsOf = card => (card.blocks || []).flatMap(b => b.rows || []);
const blockRow = (card, key) => rowsOf(card).find(r => r.key === key) || null;
const rowKeys = card => rowsOf(card).map(r => r.key);
const sectionText = (card, key) => (((card.sections || []).find(s => s.key === key) || {}).items || []).join('\n');
const shown = card => flat({ blocks: card.blocks, sections: card.sections, notes: card.notes, warnings: card.warnings, confirm: card.confirm, title: card.title, summary: card.summary });
const undoOffered = c => Boolean(c && c.body && c.body.card && c.body.card.result && c.body.card.result.undo && c.body.card.result.undo.offered);
async function fresh() {
  await q(`UPDATE mathis_action_log SET created_at = created_at - INTERVAL '2 hours'
           WHERE company_code = $1 AND event IN ('proposed', 'confirmed', 'refused', 'stale', 'propose_refused')`, [CO]);
}
const isCard = r => Boolean(r && r.card && r.card.status === 'proposed');
const cardOf = r => (r && r.body && r.body.card) || {};
const statusOfC = r => cardOf(r).status;
async function cardItem(card) { return (await itemsOfCard(card.id))[0]; }
// The undo card a done card offers, made and ready to confirm.
async function undoCard(user, card) {
  const u = await undo(user, card);
  const c = u.body && u.body.card;
  if (c && c.id !== card.id) c.thread = card.thread;
  return { res: u, card: c && c.id !== card.id ? c : null };
}

// ── The CRM (invented names, round figures) ─────────────────────────────────

const LISTS = () => ({
  field_types: ['Natural', 'Synthetic'], job_classes: [], infill_types: [], employees: [], equipment: [], cost_codes: [], suppliers: [],
  crm_contact_types: ['Coach', 'Athletic Director', 'Owner'],
  crm_org_types: ['Contractor', 'High School', 'College'],
  crm_field_types: ['Hybrid', 'Natural', 'Synthetic'],
  crm_turf_products: ['Pro Blade', '', 'Field Max'],
  crm_sources: ['Referral', 'Trade show'],
  crm_loss_reasons: ['Budget', 'Timing'],
  crm_lead_contacts: ['Pat Doe', 'Kim Ross', 'Pat Doe'],
  _crm_lists_seeded: true,
});
const TURF = () => ({
  person: [
    { id: 'tp1', tag: 'Hot', lead_contact: 'Pat Doe', name: 'Dana Reyes', company: 'Mill Park High', work_email: 'dana@millpark.test', title: 'Coach',
      contact_type: 'Coach', work_phone: '555-0101', work_website: '', address: '', city: 'Springfield', state: 'PA', zip: '', linkedin: '', personal_interest: '',
      turf_product: 'Pro Blade', description: '' },
    { id: 'tp2', name: 'Lee Ash', company: 'Elm Builders', title: '', work_email: 'lee@elm.test', contact_type: '', turf_product: '' },
    { id: 'tp3', name: '', work_email: 'nobody@elm.test', company: 'Elm Builders' },
    { id: 'tp4', name: '', work_email: '' },
    { id: 'tp5', name: 'Sam Fox', company: 'Elm Builders', title: 'Estimator' },
    { id: 'tp6', name: 'Sam Fox', company: 'Mill Park High', title: 'Coach' },
  ],
  company: [
    { id: 'tc1', company_name: 'Elm Builders', contact_type: 'Contractor', work_phone: '555-0200', field_type: 'Hybrid', turf_product: 'Pro Blade', lead_contact: 'Kim Ross' },
    { id: 'tc2', company_name: 'Mill Park High', contact_type: 'High School', sector: 'Public', enrollment: '1200', state: 'PA', city: 'Springfield', turf_product: '' },
  ],
  opportunity: [
    { id: 'to1', name: 'Mill Park turf', company: 'Mill Park High', stage: 'Prospecting', status: 'Open', value: '500000', win_pct: '40', close_date: '2027-03-01',
      source: 'Referral', loss_reason: '', turf_product: 'Pro Blade', created_at: '2026-11-01T12:00:00.000Z' },
    { id: 'to2', name: 'Elm practice field', company: 'Elm Builders', stage: 'Proposal', status: 'Open', value: '120000', win_pct: '25', source: 'Trade show' },
    { id: 'to3', name: 'Oak Ridge track', stage: 'Qualification', status: 'Open', value: '80000', win_pct: '10' },
    { id: 'to4', name: '', stage: '', status: '' },
  ],
  field: [
    { id: 'tf1', company_id: 'tc2', company_name: 'Mill Park High', field_name: 'Main stadium', field_type: 'Hybrid', field_size: '', installed_year: '2014',
      turf_product: 'Pro Blade', notes: '', osm_id: 'w100', osm_lat: 40.1, osm_lng: -75.1 },
    { id: 'tf2', company_id: 'tc2', company_name: 'Mill Park High', field_name: 'Practice field', field_type: 'Natural' },
    { id: 'tf3', company_id: '', company_name: '', field_name: '' },
  ],
});
const PAVING = () => ({
  person: [{ id: 'pp1', name: 'Ray Cole', company: 'Stone Lot Co', title: 'Owner', work_email: 'ray@stonelot.test', contact_type: 'Owner' },
    { id: 'pp2', name: 'Uma Vance', company: 'Stone Lot Co', title: 'Estimator' }],
  company: [{ id: 'pc1', company_name: 'Stone Lot Co', contact_type: 'Owner', work_phone: '555-0300' }],
  opportunity: [{ id: 'po1', name: 'Stone Lot paving', company: 'Stone Lot Co', stage: 'Proposal', status: 'Open', value: '90000', win_pct: '50' }],
});
async function seedAll() {
  await q(`DELETE FROM record_tombstones WHERE company_code = $1`, [CO]);
  const t = TURF(), p = PAVING();
  for (const ty of Object.keys(K.turf)) await seedKey(K.turf[ty], t[ty]);
  for (const ty of Object.keys(K.paving)) await seedKey(K.paving[ty], p[ty]);
  await seedKey(K.kiewit.person, [{ id: 'kp1', name: 'Kai Lund' }]);
  await seedKey(K.mansio.person, [{ id: 'mp1', name: 'Kai Lund' }]);
  await seedKey(LOG, []);
  await seedKey(LISTS_KEY, LISTS());
  await seedKey('fct_paving_lists', { field_types: [], job_classes: [], employees: [], equipment: [], cost_codes: [], suppliers: [] });
}

// ── Wiring ──────────────────────────────────────────────────────────────────

const TYPES = ['person', 'company', 'opportunity', 'field'];
const G7_KINDS = TYPES.flatMap(t => ['add', 'edit', 'delete', 'restore'].map(v => `crm.${t}.${v}`)).concat(['crm.list.add', 'crm.list.delete', 'crm.list.restore']);
const G7_TOOLS = { propose_crm_record: 'crm.person.add', propose_crm_record_change: 'crm.person.edit', propose_crm_record_delete: 'crm.person.delete',
  propose_crm_list_value: 'crm.list.add', propose_crm_list_value_delete: 'crm.list.delete' };
const G7_DELETES = ['crm.person.delete', 'crm.company.delete', 'crm.opportunity.delete', 'crm.field.delete', 'crm.list.delete'];

async function wiring() {
  section('Wiring: the G7 kinds and tools');
  ok('kinds/crm.js is registered: every G7 kind is a row kind of records "crm", family crm', Boolean(CK) && G7_KINDS.every(k => rowKinds.isRowKind(k)
    && rowKinds.spec(k).records === 'crm' && rowKinds.spec(k).family === 'crm'), G7_KINDS.filter(k => !rowKinds.isRowKind(k)));
  ok('…the pages listen for "crm" (the console\'s record kinds hold it)', registry.RECORDS_KINDS.includes('crm'), registry.RECORDS_KINDS);
  const tools = registry.ROW_TOOLS.filter(t => G7_TOOLS[t.name]);
  ok('five tools, each for its kind: records homed in Turf and Paving, the pick lists in Turf', tools.length === 5 && tools.every(t => t.kind === G7_TOOLS[t.name]
    && same((t.homes || []).slice().sort(), /list_value/.test(t.name) ? ['turf'] : ['paving', 'turf'])), tools.map(t => [t.name, t.kind, t.homes]));
  ok('…only the deletes are red (typed), each kind\'s', tools.every(t => t.danger === /_delete$/.test(t.name)) && G7_DELETES.every(k => registry.DANGER.has(k))
    && !registry.DANGER.has('crm.opportunity.edit') && !registry.DANGER.has('crm.list.add'));
  ok('…the restores have no tool of their own (an Undo only)', !registry.ROW_TOOLS.some(t => /^crm\..*\.restore$/.test(t.kind)));
  ok('…several records on one card for the four edits only (never a delete, nor a list value)', G7_KINDS.filter(k => rowKinds.isRowKind(k) && rowKinds.spec(k).multi).sort().join()
    === TYPES.map(t => `crm.${t}.edit`).sort().join());
  const ch = registry.ROW_TOOLS.find(t => t.name === 'propose_crm_record_change');
  ok('…the change tool\'s one-at-a-time description (an old console) names no list of records', ch && ch.oneDescription && !/records\)|\brecords\b \(/.test(ch.oneDescription)
    && !/several records/i.test(ch.oneDescription));
  ok('intent: the crm family and its five deletes', Boolean(intent.FAMILY_NOUNS.crm) && G7_DELETES.every(k => intent.DELETE_KINDS.includes(k)));
  ok('the model is told the CRM\'s rules (mathis.js CHANGES)', /propose_crm_record/.test(fs.readFileSync(path.join(ROOT, 'api/ai/mathis.js'), 'utf8')));
}

// ── T1: who may, at each tier in each division ─────────────────────────────

const NM = { turf: { opp: 'Mill Park turf', person: 'Lee Ash', company: 'Elm Builders' }, paving: { opp: 'Stone Lot paving', person: 'Ray Cole', company: 'Stone Lot Co' },
  kiewit: { opp: 'Pine Lot', person: 'Kai Lund', company: 'Pine Co' }, mansio: { opp: 'Pine Lot', person: 'Kai Lund', company: 'Pine Co' } };
const ASKS = {
  'contact add': ['propose_crm_record', 'person', d => [{ division: DLABEL[d], type: 'person', name: 'Ada Lin', fields: { title: 'Coach' } },
    `add Ada Lin to the ${DLABEL[d]} CRM as a contact, title Coach`]],
  'company change': ['propose_crm_record_change', 'company', d => [{ division: DLABEL[d], type: 'company', record: NM[d].company, set: { work_phone: '555-0299' } },
    `change ${NM[d].company}'s phone in the ${DLABEL[d]} CRM to 555-0299`]],
  'opportunity change': ['propose_crm_record_change', 'opportunity', d => [{ division: DLABEL[d], type: 'opportunity', record: NM[d].opp, set: { status: 'Won' } },
    `mark the ${NM[d].opp} opportunity as Won in the ${DLABEL[d]} CRM`]],
  'contact delete': ['propose_crm_record_delete', 'person', d => [{ division: DLABEL[d], type: 'person', record: NM[d].person },
    `delete the contact ${NM[d].person} from the ${DLABEL[d]} CRM`]],
  'field add': ['propose_crm_record', 'field', d => [{ division: DLABEL[d], type: 'field', name: 'North field', fields: { company: 'Mill Park High' } },
    `add North field at Mill Park High to the ${DLABEL[d]} CRM fields`]],
  'list value add': ['propose_crm_list_value', 'list', d => [{ list: 'crm_sources', value: 'Website' }, `add Website to the ${DLABEL[d]} CRM sources`]],
  'list value delete': ['propose_crm_list_value_delete', 'list', d => [{ list: 'crm_loss_reasons', value: 'Timing' }, `delete Timing from the ${DLABEL[d]} CRM loss reasons`]],
};
// What each tier got, for the report: TIER_SEEN[ask][division][tier] = 'card' | 'refused'.
const TIER_SEEN = {};
const BELOW = /changed by sales, level 3 and admin only|do not have access|do not hold a role/;
function wantOf(ask, d, tier) {
  const [, type] = ASKS[ask];
  if (d === 'kiewit' || d === 'mansio') return { card: false, why: /This division has no CRM/ };
  if (type === 'field' && d === 'paving') return { card: false, why: /Fields list is kept in Turf Management's CRM only/ };
  if (type === 'list' && d === 'paving') return { card: false, why: /pick lists are Turf Management's only/ };
  return ['sales', 'level3', 'admin', 'platform'].includes(tier) ? { card: true } : { card: false, why: BELOW };
}

async function whoMay() {
  section('T1: who may, at each tier in each division (sales, level 3, admin and platform; Turf and Paving; the Fields list and pick lists Turf only)');
  await seedAll();
  for (const [name, [tool, , ask]] of Object.entries(ASKS)) {
    TIER_SEEN[name] = {};
    for (const d of DIVS) {
      TIER_SEEN[name][d] = {};
      const [input, message] = ask(d);
      for (const who of TIERS.map(t => `${d}.${t}`).concat(['plat.a'])) {
        await fresh();
        const tier = who === 'plat.a' ? 'platform' : who.split('.')[1];
        const r = await propose(who, tool, input, { message });
        const want = wantOf(name, d, tier);
        TIER_SEEN[name][d][tier] = isCard(r) ? 'card' : 'refused';
        if (want.card) ok(`${name} ${d} ${tier}: a card`, isCard(r), r.error || (r.card && { status: r.card.status, needs: r.card.needs }));
        else ok(`${name} ${d} ${tier}: no card, refused in words`, !isCard(r) && !(r.card) && want.why.test(r.error || ''), r.error || (r.card && r.card.status));
        if (r.card) await cancel(who, r.card);
      }
    }
  }
  await fresh();
  const [ri, rm] = ASKS['contact add'][2]('turf');
  const ra = await propose('role.admin', 'propose_crm_record', ri, { message: rm });
  ok('an account role of admin with no Turf role: refused Turf (the division check first)', !isCard(ra) && /do not have access to Turf Management/.test(ra.error || ''), ra.error);
  const [pi, pm] = ASKS['opportunity change'][2]('paving');
  const mx = await propose('mixed', 'propose_crm_record_change', pi, { message: pm });
  ok('Turf level 3 who is level 1 in Paving: refused Paving\'s CRM', !isCard(mx) && /sales, level 3 and admin only/.test(mx.error || ''), mx.error);
  const [ti, tm] = ASKS['opportunity change'][2]('turf');
  const mt = await propose('mixed', 'propose_crm_record_change', ti, { message: tm });
  ok('…and given Turf\'s', isCard(mt), mt.error);
  if (mt.card) await cancel('mixed', mt.card);
  const kn = await propose('kiewit.admin', 'propose_crm_record', { type: 'person', name: 'Ada Lin' }, { message: 'add Ada Lin to the CRM as a contact' });
  ok('a Kiewit admin naming no division: refused, Kiewit has no CRM', !isCard(kn) && /This division has no CRM/.test(kn.error || ''), kn.error);

  section('T1: the endpoint refuses the same calls by LIST_LEVELS (the CRM rows of 2.12)');
  let r = await pagePost('turf.level2', K.turf.person, [{ op: 'add', list: '', entry: { id: 'ep1', name: 'Gil Moe' } }]);
  ok('the CRM at Turf level 2: 403 with the page\'s words', r.statusCode === 403 && /The CRM is changed by sales, level 3 and admin only/.test(r.body.detail || ''), [r.statusCode, r.body]);
  r = await pagePost('paving.level1', K.paving.opportunity, [{ op: 'set', list: '', match: 'po1', fields: { status: 'Won' }, expect: { status: 'Open' } }]);
  ok('…at Paving level 1: 403', r.statusCode === 403, [r.statusCode, r.body]);
  r = await pagePost('kiewit.admin', K.kiewit.person, [{ op: 'add', list: '', entry: { id: 'ep2', name: 'Gil Moe' } }]);
  ok('a Kiewit CRM key, even at admin: 403 "This division has no CRM."', r.statusCode === 403 && /This division has no CRM/.test(r.body.detail || ''), [r.statusCode, r.body]);
  r = await pagePost('plat.a', K.mansio.person, [{ op: 'add', list: '', entry: { id: 'ep3', name: 'Gil Moe' } }]);
  ok('…and for a platform admin', r.statusCode === 403, [r.statusCode, r.body]);
  r = await pagePost('turf.level2', LISTS_KEY, [{ op: 'add', list: 'crm_sources', entry: 'Radio' }]);
  ok('a CRM pick list at Turf level 2: 403 with the page\'s words', r.statusCode === 403 && /CRM's lists are changed by sales, level 3 and admin only/.test(r.body.detail || ''), [r.statusCode, r.body]);
  r = await pagePost('turf.sales', LISTS_KEY, [{ op: 'add', list: 'crm_sources', entry: 'Radio' }]);
  ok('…at Turf sales: taken', r.statusCode === 200 && R0(r).status === 'ok', [r.statusCode, r.body]);
  r = await pagePost('turf.sales', K.turf.person, [{ op: 'add', list: '', entry: { id: 'ep4', name: 'Gil Moe' } }]);
  ok('a contact at Turf sales: taken', r.statusCode === 200 && R0(r).status === 'ok', [r.statusCode, r.body]);
  await seedAll();
}

// ── Adds ────────────────────────────────────────────────────────────────────

const UID = /^[0-9a-z]{12,}$/;
async function adds() {
  section('Add: a record of each type, as the CRM tab makes it; Turf\'s at the top, Paving\'s at the end; the card equal to what is stored (T3)');
  await seedAll();
  const cases = [
    ['turf', 'person', { name: 'Ada Lin', fields: { company: 'Mill Park High', title: 'Coach', contact_type: 'coach', work_email: 'ada@millpark.test', state: 'pa', turf_product: 'pro blade' } },
      'add Ada Lin to the Turf Management CRM as a contact at Mill Park High, title Coach, contact type coach, email ada@millpark.test, state pa, turf product pro blade',
      { name: 'Ada Lin', company: 'Mill Park High', title: 'Coach', contact_type: 'Coach', work_email: 'ada@millpark.test', state: 'PA', turf_product: 'Pro Blade', lead_contact: '', linkedin: '' }],
    ['turf', 'company', { name: 'Birch Hollow Club', fields: { contact_type: 'Contractor', field_type: 'Natural', work_phone: '555-0400' } },
      'add the company Birch Hollow Club to the Turf Management CRM, type Contractor, field type Natural, phone 555-0400',
      { company_name: 'Birch Hollow Club', contact_type: 'Contractor', field_type: 'Natural', work_phone: '555-0400', email_domain: '' }],
    ['turf', 'school', { name: 'Oak Ridge Academy', fields: { sector: 'private', enrollment: 640, state: 'OH' } },
      'add the school Oak Ridge Academy to the Turf Management CRM, private, enrollment 640, state OH',
      { company_name: 'Oak Ridge Academy', contact_type: 'High School', sector: 'Private', enrollment: '640', state: 'OH', nces_id: '', athletics_url: '' }],
    ['turf', 'opportunity', { name: 'Birch Hollow turf', fields: { company: 'Birch Hollow Club', stage: 'Prospecting', status: 'Open', value: 250000, win_pct: 20, close_date: '2027-06-30', source: 'Referral' } },
      'add an opportunity Birch Hollow turf for Birch Hollow Club to the Turf Management CRM: stage Prospecting, status Open, value $250,000, win 20%, close 2027-06-30, source Referral',
      { name: 'Birch Hollow turf', company: 'Birch Hollow Club', stage: 'Prospecting', status: 'Open', value: '250000', win_pct: '20', close_date: '2027-06-30', source: 'Referral', loss_reason: '' }],
    ['turf', 'field', { name: 'North field', fields: { company: 'Mill Park High', field_type: 'Synthetic', installed_year: 2019 } },
      'add North field at Mill Park High to the Turf Management CRM fields, Synthetic, installed 2019',
      { field_name: 'North field', company_id: 'tc2', company_name: 'Mill Park High', field_type: 'Synthetic', installed_year: '2019', osm_lat: null, osm_lng: null, osm_id: '' }],
    ['paving', 'person', { name: 'Ivy Moss', fields: { company: 'Stone Lot Co', contact_type: 'Estimator' } },
      'add Ivy Moss to the Paving CRM as a contact at Stone Lot Co, contact type Estimator',
      { name: 'Ivy Moss', company: 'Stone Lot Co', contact_type: 'Estimator', title: '' }],
    ['paving', 'opportunity', { name: 'Quarry Rd lot', fields: { company: 'Stone Lot Co', status: 'Open', value: 45000 } },
      'add an opportunity Quarry Rd lot for Stone Lot Co to the Paving CRM, status Open, value 45000',
      { name: 'Quarry Rd lot', company: 'Stone Lot Co', status: 'Open', value: '45000', stage: '' }],
  ];
  for (const [d, t, input, message, want] of cases) {
    const type = t === 'school' ? 'company' : t;
    const key = K[d][type];
    const before = await recs(key);
    const logBefore = (await recs(LOG)).length;
    const p = await propose('both.sales', 'propose_crm_record', Object.assign({ division: DLABEL[d], type: t }, input), { message });
    ok(`${d} ${t}: a card, its kind crm.${type}.add`, isCard(p) && p.card.kind === `crm.${type}.add`, p.error || (p.card && p.card.status));
    if (!isCard(p)) continue;
    const it = await cardItem(p.card);
    const c = await confirm('both.sales', p.card);
    const now = await recs(key);
    const rec = d === 'turf' ? now[0] : now[now.length - 1];
    ok(`  confirmed: done, ${d === 'turf' ? 'first' : 'last'} on the list, an id of the page's kind, the fields as asked`, statusOfC(c) === 'done' && now.length === before.length + 1
      && rec && UID.test(rec.id) && Object.entries(want).every(([f, v]) => same(rec[f], v)), [statusOfC(c), cardOf(c).result, rec]);
    ok('  T3: the card\'s record is the one stored, whole', rec && same(it.after && it.after.entry, rec), [it.after, rec]);
    const blank = Object.keys(it.after.entry).filter(f => !(f in want) && !['id', 'created_at', 'contact_type'].includes(f));
    ok('  every other field the tab keeps is there, blank', blank.length >= 2 && blank.every(f => rec[f] === '' || rec[f] === null), blank.filter(f => !(rec[f] === '' || rec[f] === null)));
    if (d === 'turf' && type === 'opportunity') {
      const log = await recs(LOG);
      const mine = log.slice(logBefore);
      ok('  a Turf opportunity: its created date, and both moves in the Status Changes log as the page writes them', typeof rec.created_at === 'string' && /T/.test(rec.created_at)
        && mine.length === 2 && mine.every(e => UID.test(e.id) && e.opp_id === rec.id && e.opp_name === 'Birch Hollow turf' && e.company === 'Birch Hollow Club' && e.from === '(blank)'
          && e.by === 'both.sales' && typeof e.at === 'string') && same(mine.map(e => [e.field, e.to]).sort(), [['Stage', 'Prospecting'], ['Status', 'Open']]), mine);
      ok('  …sent under the card\'s log rid (mathis.<card>.log.1)', Boolean(await receiptOf(`mathis.${p.card.id}.log.1`)));
      ok('  the card says the move is logged, and shows the weighted value', /Status Changes report/.test(shown(p.card)) && blockRow(p.card, 'weighted_value')
        && blockRow(p.card, 'weighted_value').after === '$50,000.00', rowKeys(p.card));
    }
    if (d === 'paving' && type === 'opportunity') {
      ok('  Paving keeps no status log: nothing logged', (await recs(LOG)).length === logBefore && !(await receiptOf(`mathis.${p.card.id}.log.1`)));
    }
    if (t === 'school') ok('  a school lands on the Schools tab (its type names one)', /school/i.test(rec.contact_type), rec.contact_type);
    ok('  the done card names the record and the CRM', /Added .+ to the (Turf Management|Paving) CRM\./.test(flat(cardOf(c).result)), cardOf(c).result);
  }

  section('Add: what the CRM tab takes, and nothing else');
  await seedAll();
  const tries = [
    ['a Turf contact type not on its list: refused, pointing to the list', { division: 'Turf Management', type: 'person', name: 'Gil Moe', fields: { contact_type: 'Groundskeeper' } },
      'add Gil Moe to the Turf Management CRM as a Groundskeeper contact', /not on the CRM's Contact Type list.*added to that list first/],
    ['a company\'s type from the organisation types, not the contact types', { division: 'Turf Management', type: 'company', name: 'Gil Co', fields: { contact_type: 'Coach' } },
      'add the company Gil Co to the Turf Management CRM, type Coach', /Organisation Type list/],
    ['a value the user did not type', { division: 'Turf Management', type: 'person', name: 'Gil Moe', fields: { title: 'Coach' } },
      'add Gil Moe to the Turf Management CRM', /not in what they typed/],
    ['a win % over 100', { division: 'Turf Management', type: 'opportunity', name: 'Gil deal', fields: { win_pct: 120 } },
      'add an opportunity Gil deal to the Turf Management CRM, win 120%', /between 0 and 100/],
    ['a stage the CRM does not offer', { division: 'Turf Management', type: 'opportunity', name: 'Gil deal', fields: { stage: 'Won' } },
      'add an opportunity Gil deal to the Turf Management CRM, stage Won', /not a stage the CRM offers/],
    ['a school\'s field on a company', { division: 'Turf Management', type: 'company', name: 'Gil Co', fields: { enrollment: 500 } },
      'add the company Gil Co to the Turf Management CRM, enrollment 500', /kept on the Schools tab/],
    ['a field Paving\'s tab does not keep', { division: 'Paving', type: 'person', name: 'Gil Moe', fields: { turf_product: 'Pro Blade' } },
      'add Gil Moe to the Paving CRM, turf product Pro Blade', /has no Turf Product/],
    ['a state that is not one', { division: 'Turf Management', type: 'person', name: 'Gil Moe', fields: { state: 'ZZ' } },
      'add Gil Moe to the Turf Management CRM, state ZZ', /not a state the CRM offers/],
  ];
  for (const [label, input, message, re] of tries) {
    const p = await propose('all.admin', 'propose_crm_record', input, { message });
    ok(`${label}: no card`, !isCard(p) && re.test(p.error || ''), p.error || (p.card && p.card.status));
  }
  const pv = await propose('paving.sales', 'propose_crm_record', { division: 'Paving', type: 'person', name: 'Gil Moe', fields: { contact_type: 'Groundskeeper' } },
    { message: 'add Gil Moe to the Paving CRM as a Groundskeeper contact' });
  ok('Paving types a contact type in (no pick lists there): a card', isCard(pv) && blockRow(pv.card, 'contact_type').after === 'Groundskeeper', pv.error);
  const fq = await propose('turf.admin', 'propose_crm_record', { division: 'Turf Management', type: 'field', name: 'West field', fields: { company: 'Lakeside Prep' } },
    { message: 'add West field at Lakeside Prep to the Turf Management CRM fields' });
  ok('a field\'s company not in the CRM: a question, not a card', fq.card && fq.card.status !== 'proposed' && fq.card.needs, fq.error || (fq.card && fq.card.status));
  const dup = await propose('turf.admin', 'propose_crm_record', { division: 'Turf Management', type: 'person', name: 'Lee Ash' }, { message: 'add Lee Ash to the Turf Management CRM as a contact' });
  ok('a contact named as one already there: a card, saying so (the tab allows two)', isCard(dup) && /already in the CRM; this adds another/.test(flat(dup.card.notes)), dup.error || (dup.card && dup.card.notes));
  for (const r of [pv, fq, dup]) if (r && r.card) await cancel(r === pv ? 'paving.sales' : 'turf.admin', r.card);
}

// ── Changes ─────────────────────────────────────────────────────────────────

async function edits() {
  section('Change: a record\'s fields set, cleared or renamed; a Turf opportunity\'s move logged');
  await seedAll();
  let p = await propose('turf.level3', 'propose_crm_record_change', { division: 'Turf Management', type: 'person', record: 'Lee Ash', set: { title: 'Athletic Director', contact_type: 'athletic director' } },
    { message: 'change Lee Ash\'s title in the Turf Management CRM to Athletic Director, contact type athletic director' });
  ok('a card: each field before and after, the list\'s spelling', isCard(p) && blockRow(p.card, 'title').before === 'Blank' && blockRow(p.card, 'title').after === 'Athletic Director'
    && blockRow(p.card, 'contact_type').after === 'Athletic Director', p.error || rowsOf(p.card || {}));
  let it = p.card && await cardItem(p.card);
  let c = await confirm('turf.level3', p.card);
  let rec = byId(await recs(K.turf.person), 'tp2');
  ok('  confirmed: stored; T3: the card\'s after-state is the record stored', statusOfC(c) === 'done' && rec.title === 'Athletic Director' && rec.contact_type === 'Athletic Director'
    && same(it.request.call.body.ops[0].expect, { title: '', contact_type: '' }) && same(Object.assign({}, it.after.entry), rec), [statusOfC(c), rec, it && it.request.call.body.ops]);
  p = await propose('turf.admin', 'propose_crm_record_change', { division: 'Turf Management', type: 'person', record: 'Dana Reyes', clear: ['title', 'linkedin'] },
    { message: 'clear the title of Dana Reyes in the Turf Management CRM' });
  ok('a field cleared (the user asked to clear it): a card', isCard(p) && blockRow(p.card, 'title').after === 'Blank' && !blockRow(p.card, 'linkedin'), p.error || rowsOf(p.card || {}));
  c = await confirm('turf.admin', p.card);
  ok('  confirmed: the title blank', statusOfC(c) === 'done' && byId(await recs(K.turf.person), 'tp1').title === '', statusOfC(c));
  p = await propose('turf.admin', 'propose_crm_record_change', { division: 'Turf Management', type: 'person', record: 'Dana Reyes', clear: ['company'] },
    { message: 'Dana Reyes in the Turf Management CRM has moved on' });
  ok('a clear the user did not ask for: no card', !isCard(p) && /only when the user asked/.test(p.error || ''), p.error);
  p = await propose('turf.admin', 'propose_crm_record_change', { division: 'Turf Management', type: 'person', record: 'Dana Reyes', set: { name: 'Dana Reyes-Hart' } },
    { message: 'rename Dana Reyes in the Turf Management CRM to Dana Reyes-Hart' });
  c = p.card ? await confirm('turf.admin', p.card) : null;
  ok('a rename: the name row before and after, stored', isCard(p) && blockRow(p.card, 'name').before === 'Dana Reyes' && statusOfC(c) === 'done'
    && byId(await recs(K.turf.person), 'tp1').name === 'Dana Reyes-Hart', p.error || (c && cardOf(c)));
  p = await propose('turf.admin', 'propose_crm_record_change', { division: 'Turf Management', type: 'person', record: 'Lee Ash', set: { title: 'Athletic Director' } },
    { message: 'change Lee Ash\'s title in the Turf Management CRM to Athletic Director' });
  ok('a change that changes nothing: no card', !isCard(p) && /Nothing would change/.test(p.error || ''), p.error);
  p = await propose('turf.admin', 'propose_crm_record_change', { division: 'Turf Management', type: 'company', record: 'Elm Builders', set: { contact_type: 'College' } },
    { message: 'change Elm Builders\' type in the Turf Management CRM to College' });
  ok('a company whose new type names a school: the card says it moves to the Schools tab', isCard(p) && /moves it to the Schools tab/.test(flat(p.card.notes)), p.error || (p.card && p.card.notes));
  if (p.card) await cancel('turf.admin', p.card);

  section('Change: a Turf opportunity\'s Stage or Status adds its Status Changes entry (G7); Paving\'s none');
  await seedAll();
  p = await propose('turf.sales', 'propose_crm_record_change', { division: 'Turf Management', type: 'opportunity', record: 'Mill Park turf', set: { status: 'Won', stage: 'Closed Won' } },
    { message: 'mark the Mill Park turf opportunity as Won in the Turf Management CRM, stage Closed Won' });
  ok('the card says both moves will be logged', isCard(p) && /Logs the move Stage: Prospecting \u2192 Closed Won/.test(sectionText(p.card, 'log'))
    && /Logs the move Status: Open \u2192 Won/.test(sectionText(p.card, 'log')), p.error || (p.card && p.card.sections));
  c = await confirm('turf.sales', p.card);
  const opp = byId(await recs(K.turf.opportunity), 'to1');
  const log = await recs(LOG);
  ok('  confirmed: the opportunity stored, and two entries in the log as the page writes them', statusOfC(c) === 'done' && opp.status === 'Won' && opp.stage === 'Closed Won'
    && log.length === 2 && log.every(e => e.opp_id === 'to1' && e.opp_name === 'Mill Park turf' && e.company === 'Mill Park High' && e.by === 'turf.sales' && UID.test(e.id))
    && same(log.map(e => [e.field, e.from, e.to]).sort(), [['Stage', 'Prospecting', 'Closed Won'], ['Status', 'Open', 'Won']]), [statusOfC(c), opp, log]);
  ok('  the log\'s request under mathis.<card>.log.1, the record\'s under mathis.<card>', Boolean(await receiptOf(`mathis.${p.card.id}.log.1`))
    && Boolean(await receiptOf(`mathis.${p.card.id}`)) && (await receiptOf(`mathis.${p.card.id}.log.1`)).scope === LOG);
  p = await propose('turf.admin', 'propose_crm_record_change', { division: 'Turf Management', type: 'opportunity', record: 'Elm practice field', set: { win_pct: 30 } },
    { message: 'set the win % of the Elm practice field opportunity in the Turf Management CRM to 30' });
  c = p.card ? await confirm('turf.admin', p.card) : null;
  ok('a change of another field: nothing logged; the card shows the weighted value before and after', isCard(p) && blockRow(p.card, 'weighted_value').before === '$30,000.00'
    && blockRow(p.card, 'weighted_value').after === '$36,000.00' && statusOfC(c) === 'done' && (await recs(LOG)).length === 2, p.error || rowsOf(p.card || {}));
  p = await propose('paving.admin', 'propose_crm_record_change', { division: 'Paving', type: 'opportunity', record: 'Stone Lot paving', set: { status: 'Lost', loss_reason: 'Budget' } },
    { message: 'mark the Stone Lot paving opportunity as Lost in the Paving CRM, loss reason Budget' });
  c = p.card ? await confirm('paving.admin', p.card) : null;
  ok('Paving: stored, no log (its page keeps none), no log section on the card', statusOfC(c) === 'done' && byId(await recs(K.paving.opportunity), 'po1').status === 'Lost'
    && byId(await recs(K.paving.opportunity), 'po1').loss_reason === 'Budget' && (await recs(LOG)).length === 2 && !sectionText(p.card, 'log'), [p.error, statusOfC(c)]);

  section('Change: the status log could not be written: the move stands, the done card says it is not in the report');
  await seedAll();
  p = await propose('turf.admin', 'propose_crm_record_change', { division: 'Turf Management', type: 'opportunity', record: 'Oak Ridge track', set: { stage: 'Proposal' } },
    { message: 'move the Oak Ridge track opportunity in the Turf Management CRM to stage Proposal' });
  stand = (text, values) => { if (/WITH w AS/.test(text) && values.includes(S(LOG))) throw new Error('injected log fault'); return null; };
  try { c = await confirm('turf.admin', p.card); } finally { stand = null; }
  ok('done, the stage stored, and a line: not in the Status Changes report', statusOfC(c) === 'done' && byId(await recs(K.turf.opportunity), 'to3').stage === 'Proposal'
    && (cardOf(c).result.lines || []).some(l => /Not in the Status Changes report: the Stage move was saved on the opportunity, but not logged/.test(l)) && !(await recs(LOG)).length,
    [statusOfC(c), cardOf(c).result]);

  section('Change: several records of one type on one card (all or nothing), each move logged under its own rid');
  await seedAll();
  const m = await propose('turf.admin', 'propose_crm_record_change', { division: 'Turf Management', type: 'opportunity', record: 'Mill Park turf', records: ['Mill Park turf', 'Elm practice field'],
    set: { status: 'Lost', loss_reason: 'Budget' } }, { message: 'mark the Mill Park turf and Elm practice field opportunities as Lost in the Turf Management CRM, loss reason Budget' });
  ok('one card, two records', isCard(m) && (await itemsOfCard(m.card.id)).length === 2 && /All or nothing/.test(sectionText(m.card, 'afterwards')), m.error || (m.card && m.card.status));
  if (isCard(m)) {
    const mc = await confirm('turf.admin', m.card);
    const o = await recs(K.turf.opportunity);
    ok('  confirmed: both Lost', statusOfC(mc) === 'done' && byId(o, 'to1').status === 'Lost' && byId(o, 'to2').status === 'Lost', [statusOfC(mc), cardOf(mc).result]);
    ok('  rids: mathis.<card> and mathis.<card>.item.2; the log\'s .log.1 and .log.2', Boolean(await receiptOf(`mathis.${m.card.id}`)) && Boolean(await receiptOf(`mathis.${m.card.id}.item.2`))
      && Boolean(await receiptOf(`mathis.${m.card.id}.log.1`)) && Boolean(await receiptOf(`mathis.${m.card.id}.log.2`)) && (await recs(LOG)).length === 2,
      await receiptsLike(`mathis.${m.card.id}%`));
    const u = await undoCard('turf.admin', m.card);
    ok('  Undo: one card setting both back', u.card && u.card.kind === 'crm.opportunity.edit' && (await itemsOfCard(u.card.id)).length === 2, u.res.body);
    if (u.card) {
      const uc = await confirm('turf.admin', u.card);
      const o2 = await recs(K.turf.opportunity);
      ok('  …confirmed: both Open again, and the moves back logged', statusOfC(uc) === 'done' && byId(o2, 'to1').status === 'Open' && byId(o2, 'to2').status === 'Open'
        && (await recs(LOG)).filter(e => e.to === 'Open' && e.from === 'Lost').length === 2, [statusOfC(uc), o2.map(x => x.status)]);
    }
  }
  await seedAll();
  const m2 = await propose('turf.admin', 'propose_crm_record_change', { division: 'Turf Management', type: 'opportunity', record: 'Mill Park turf', records: ['Mill Park turf', 'Oak Ridge track'],
    set: { status: 'On Hold' } }, { message: 'put the Mill Park turf and Oak Ridge track opportunities On Hold in the Turf Management CRM' });
  if (isCard(m2)) {
    let n = 0;
    LE.hooks._beforeWrite = async ({ key }) => {
      if (key !== K.turf.opportunity || ++n !== 2) return;
      LE.hooks._beforeWrite = null;
      await pagePost('turf.admin', K.turf.opportunity, [{ op: 'set', list: '', match: 'to3', fields: { status: 'Won' }, expect: { status: 'Open' } }]);
    };
    let m2c;
    try { m2c = await confirm('turf.admin', m2.card); } finally { LE.hooks._beforeWrite = null; }
    const o = await recs(K.turf.opportunity);
    ok('  a colleague\'s change to the second between its read and its write: the first put back, the colleague\'s value stands', statusOfC(m2c) !== 'done'
      && byId(o, 'to1').status === 'Open' && byId(o, 'to3').status === 'Won', [statusOfC(m2c), o.map(x => [x.id, x.status])]);
    ok('  …the put-back under its own rid (mathis.<card>.back.1), its log under .backlog.1', Boolean(await receiptOf(`mathis.${m2.card.id}.back.1`))
      && Boolean(await receiptOf(`mathis.${m2.card.id}.backlog.1`)) && (await recs(LOG)).some(e => e.opp_id === 'to1' && e.from === 'On Hold' && e.to === 'Open'),
      await receiptsLike(`mathis.${m2.card.id}%`));
  } else ok('(setup) a second multi card', false, m2.error);
  const many = await propose('turf.admin', 'propose_crm_record_change', { division: 'Turf Management', type: 'person', record: 'x', records: Array.from({ length: 26 }, (_, i) => `P${i}`), set: { title: 'Coach' } },
    { message: 'set these 26 contacts\' title to Coach in the Turf Management CRM' });
  ok('26 records: no card', !isCard(many), many.card && many.card.status);
  const mixedT = await propose('turf.admin', 'propose_crm_record_change', { division: 'Turf Management', type: 'person', record: 'Lee Ash', records: ['Lee Ash', 'Lee Ash'], set: { title: 'Coach' } },
    { message: 'set Lee Ash and Lee Ash\'s title to Coach in the Turf Management CRM' });
  ok('the same record twice: no card', !isCard(mixedT), mixedT.error);
}

// ── Deletes ─────────────────────────────────────────────────────────────────

async function deletes() {
  section('Delete: red, its own card, the record\'s name typed (the CRM chains); Undo puts it back where it was');
  await seedAll();
  const chains = [
    ['a contact by name', 'person', 'Lee Ash', 'Lee Ash'],
    ['a contact with no name, by its email', 'person', 'nobody@elm.test', 'nobody@elm.test'],
    ['a contact with neither, by PERSON and its place', 'person', 'PERSON 4', 'PERSON 4'],
    ['an opportunity with no name, OPPORTUNITY and its place', 'opportunity', 'OPPORTUNITY 4', 'OPPORTUNITY 4'],
    ['a field with no name, FIELD and its place', 'field', 'FIELD 3', 'FIELD 3'],
    ['a company by name', 'company', 'Elm Builders', 'Elm Builders'],
  ];
  for (const [label, type, ref, typed] of chains) {
    const p = await propose('turf.admin', 'propose_crm_record_delete', { division: 'Turf Management', type, record: ref }, { message: `delete ${ref} from the Turf Management CRM` });
    ok(`${label}: a red card asking for "${typed}"`, isCard(p) && p.card.danger === true && p.card.confirm && p.card.confirm.typed === typed && p.card.confirm.label === 'Delete'
      && p.card.kind === `crm.${type}.delete`, p.error || (p.card && p.card.confirm));
    if (p.card) await cancel('turf.admin', p.card);
  }
  const dq = await propose('turf.admin', 'propose_crm_record_delete', { division: 'Turf Management', type: 'person', record: 'Sam Fox' }, { message: 'delete Sam Fox from the Turf Management CRM' });
  ok('two contacts of one name: asked which, each by its place', dq.card && dq.card.needs && same((dq.card.needs.choices || []).map(x => x.label).sort(), ['Sam Fox #5', 'Sam Fox #6']), dq.card && dq.card.needs);
  const dp = await propose('turf.admin', 'propose_crm_record_delete', { division: 'Turf Management', type: 'person', record: 'Sam Fox #6' },
    { message: 'Sam Fox #6', thread: dq.thread });
  ok('…the second chosen: a card for it, its name typed', isCard(dp) && dp.card.confirm.typed === 'Sam Fox' && (await cardItem(dp.card)).request.id === 'tp6', dp.error || (dp.card && dp.card.confirm));
  if (dp.card) await cancel('turf.admin', dp.card);
  const co = await propose('turf.admin', 'propose_crm_record_delete', { division: 'Turf Management', type: 'school', record: 'Mill Park High' }, { message: 'delete the school Mill Park High from the Turf Management CRM' });
  ok('a school with fields on the Fields list: the card says they stay', isCard(co) && /2 fields on the Fields list stay, still naming it/.test(sectionText(co.card, 'stays')), co.error || (co.card && co.card.sections));
  if (co.card) await cancel('turf.admin', co.card);

  const p = await propose('turf.admin', 'propose_crm_record_delete', { division: 'Turf Management', type: 'person', record: 'Lee Ash' }, { message: 'delete the contact Lee Ash from the Turf Management CRM' });
  const wrong = await confirm('turf.admin', p.card, { confirmText: 'Lee' });
  ok('the wrong name typed: refused, the card still open, nothing deleted', wrong.statusCode === 400 && /Type \u201cLee Ash\u201d to delete/.test(wrong.body.error || '')
    && Boolean(byId(await recs(K.turf.person), 'tp2')), [wrong.statusCode, wrong.body.error]);
  const c = await confirm('turf.admin', p.card, { confirmText: 'lee ash' });
  const t = await tombOf(`${K.turf.person}/`, 'tp2');
  ok('typed (any case): done, gone, its tombstone by this login through Mathis, after the record before it', statusOfC(c) === 'done' && !byId(await recs(K.turf.person), 'tp2')
    && t && t.reason === 'deleted' && t.deleted_by === 'turf.admin' && t.via === 'mathis' && t.parent_id === 'tp1' && byId([t.snapshot], 'tp2'), [statusOfC(c), t]);
  ok('  Undo offered (24 hours)', undoOffered(c), cardOf(c).result);
  const u = await undoCard('turf.admin', p.card);
  ok('  Undo: a put-back card, not red, nothing to type', u.card && u.card.kind === 'crm.person.restore' && !u.card.danger && !(u.card.confirm && u.card.confirm.typed), u.res.body);
  if (u.card) {
    const uc = await confirm('turf.admin', u.card);
    const now = await recs(K.turf.person);
    ok('  …confirmed: back in its place, as it was', statusOfC(uc) === 'done' && now[1] && now[1].id === 'tp2' && same(now[1], TURF().person[1]), [statusOfC(uc), now.map(x => x.id)]);
  }
}

// ── Turf's CRM pick lists ───────────────────────────────────────────────────

async function listValues() {
  section('A pick list\'s value: added at the end; deleted (red, typed), the records holding it kept off-list and counted on the card');
  await seedAll();
  let p = await propose('turf.sales', 'propose_crm_list_value', { list: 'crm_sources', value: 'Website' }, { message: 'add Website to the CRM sources' });
  ok('a card for Turf\'s Opportunity Source list', isCard(p) && p.card.kind === 'crm.list.add' && p.card.division === 'turf' && blockRow(p.card, 'list').after === 'Opportunity Source',
    p.error || (p.card && p.card.status));
  let c = p.card ? await confirm('turf.sales', p.card) : null;
  ok('  confirmed: at the end of the list', statusOfC(c) === 'done' && same(await listOf('crm_sources'), ['Referral', 'Trade show', 'Website']), [statusOfC(c), await listOf('crm_sources')]);
  ok('  the pages are told: the CRM and the lists', cardOf(c).result && cardOf(c).result.touched && cardOf(c).result.touched.kind === 'crm'
    && (cardOf(c).result.touched.also || []).some(x => x.kind === 'lists'), cardOf(c).result && cardOf(c).result.touched);
  p = await propose('turf.sales', 'propose_crm_list_value', { list: 'crm_sources', value: 'referral' }, { message: 'add referral to the CRM sources' });
  ok('a value already there (any case): no card', !isCard(p) && /already on the CRM's Opportunity Source list/.test(p.error || ''), p.error);

  p = await propose('turf.level3', 'propose_crm_list_value_delete', { list: 'crm_turf_products', value: 'Pro Blade' }, { message: 'delete Pro Blade from the CRM turf products' });
  ok('a delete: red, its value typed, and the card counts the records still holding it (off-list)', isCard(p) && p.card.danger && p.card.confirm.typed === 'Pro Blade'
    && /^4 records still hold it: they keep the value, and the CRM tab shows it as off-list$/.test(sectionText(p.card, 'stays')), p.error || (p.card && p.card.sections));
  c = await confirm('turf.level3', p.card, { confirmText: 'Pro Blade' });
  ok('  confirmed: off the list; every record holding it keeps it', statusOfC(c) === 'done' && same(await listOf('crm_turf_products'), ['', 'Field Max'])
    && byId(await recs(K.turf.person), 'tp1').turf_product === 'Pro Blade' && byId(await recs(K.turf.company), 'tc1').turf_product === 'Pro Blade'
    && byId(await recs(K.turf.opportunity), 'to1').turf_product === 'Pro Blade' && byId(await recs(K.turf.field), 'tf1').turf_product === 'Pro Blade', [statusOfC(c), await listOf('crm_turf_products')]);
  const off = await propose('turf.admin', 'propose_crm_record_change', { division: 'Turf Management', type: 'company', record: 'Mill Park High', set: { turf_product: 'Pro Blade' } },
    { message: 'set Mill Park High\'s turf product in the Turf Management CRM to Pro Blade' });
  ok('  an off-list value is not set from chat (the tab offers only the list\'s)', !isCard(off) && /not on the CRM's Turf Product list/.test(off.error || ''), off.error);
  const u = await undoCard('turf.level3', p.card);
  if (u.card) {
    const uc = await confirm('turf.level3', u.card);
    ok('  Undo: put back where it was', statusOfC(uc) === 'done' && same(await listOf('crm_turf_products'), ['Pro Blade', '', 'Field Max']), [statusOfC(uc), await listOf('crm_turf_products')]);
  } else ok('  Undo offered', false, u.res.body);
  p = await propose('turf.admin', 'propose_crm_list_value_delete', { list: 'crm_turf_products', value: 'VALUE 2' }, { message: 'delete VALUE 2 from the CRM turf products' });
  ok('a blank value: VALUE and its place typed', isCard(p) && p.card.confirm.typed === 'VALUE 2', p.error || (p.card && p.card.confirm));
  if (p.card) await cancel('turf.admin', p.card);
  p = await propose('turf.admin', 'propose_crm_list_value_delete', { list: 'crm_sources', value: 'Trade show' }, { message: 'delete Trade show from the CRM sources' });
  ok('a value one opportunity holds: "1 record still holds it"', isCard(p) && /^1 record still holds it: it keeps the value/.test(sectionText(p.card, 'stays')), p.card && p.card.sections);
  if (p.card) await cancel('turf.admin', p.card);
  const dq = await propose('turf.admin', 'propose_crm_list_value_delete', { list: 'crm_lead_contacts', value: 'Pat Doe' }, { message: 'delete Pat Doe from the CRM lead contacts' });
  ok('a value on the list twice: asked which', dq.card && dq.card.needs && same((dq.card.needs.choices || []).map(x => x.label), ['Pat Doe #1', 'Pat Doe #2']), dq.card && dq.card.needs);
  const d2 = await propose('turf.admin', 'propose_crm_list_value_delete', { list: 'crm_lead_contacts', value: 'Pat Doe #2' }, { message: 'Pat Doe #2', thread: dq.thread });
  c = isCard(d2) ? await confirm('turf.admin', d2.card, { confirmText: 'Pat Doe' }) : null;
  ok('…the second: deleted, the first kept, no Undo (the card says why)', isCard(d2) && /no Undo/.test(flat(d2.card.notes)) && statusOfC(c) === 'done'
    && same(await listOf('crm_lead_contacts'), ['Pat Doe', 'Kim Ross']) && !undoOffered(c), [d2.error, c && cardOf(c).result]);
}

// ── T4: stale cards ─────────────────────────────────────────────────────────

async function stale() {
  section('T4: a shown field changed before the confirm is stale; another record\'s change, or a field the card does not show, lets an edit land');
  await seedAll();
  const mk = () => propose('turf.admin', 'propose_crm_record_change', { division: 'Turf Management', type: 'person', record: 'Lee Ash', set: { title: 'Owner' } },
    { message: 'change Lee Ash\'s title in the Turf Management CRM to Owner' });
  let p = await mk();
  await pagePost('turf.admin', K.turf.person, [{ op: 'set', list: '', match: 'tp2', fields: { work_email: 'lee.ash@elm.test' }, expect: { work_email: 'lee@elm.test' } }]);
  let c = await confirm('turf.admin', p.card);
  ok('the email (shown) changed on the page since: stale at the preflight, a fresh card, nothing written over it', statusOfC(c) === 'stale'
    && byId(await recs(K.turf.person), 'tp2').title === '' && Boolean(c.body.next), [c.statusCode, statusOfC(c), Object.keys(c.body)]);
  await seedAll();
  p = await mk();
  await pagePost('turf.admin', K.turf.person, [{ op: 'set', list: '', match: 'tp1', fields: { title: 'Head Coach' }, expect: { title: 'Coach' } }]);
  await pagePost('turf.admin', K.turf.person, [{ op: 'set', list: '', match: 'tp2', fields: { x_note: 'met at expo' }, expect: { x_note: '' } }]);
  c = await confirm('turf.admin', p.card);
  ok('another contact changed, and a field this one\'s card does not show: the change lands, both kept', statusOfC(c) === 'done' && byId(await recs(K.turf.person), 'tp2').title === 'Owner'
    && byId(await recs(K.turf.person), 'tp2').x_note === 'met at expo' && byId(await recs(K.turf.person), 'tp1').title === 'Head Coach', [statusOfC(c), cardOf(c).result]);

  section('T4: a colleague\'s write between the preflight and the write (the endpoint\'s expect answers Conflict)');
  const between = async (cardP, user, key, ops, typed) => {
    LE.hooks._beforeWrite = async () => { LE.hooks._beforeWrite = null; await pagePost('turf.admin', key, ops); };
    try { return await confirm(user, cardP.card, typed ? { confirmText: typed } : undefined); } finally { LE.hooks._beforeWrite = null; }
  };
  await seedAll();
  p = await mk();
  c = await between(p, 'turf.admin', K.turf.person, [{ op: 'set', list: '', match: 'tp2', fields: { title: 'Foreman' }, expect: { title: '' } }]);
  ok('the same field: Conflict, stale with a fresh card, the colleague\'s value stands (each set sends expect)', statusOfC(c) === 'stale'
    && byId(await recs(K.turf.person), 'tp2').title === 'Foreman', [statusOfC(c), byId(await recs(K.turf.person), 'tp2')]);
  await seedAll();
  p = await propose('turf.admin', 'propose_crm_record_delete', { division: 'Turf Management', type: 'person', record: 'Lee Ash' }, { message: 'delete the contact Lee Ash from the Turf Management CRM' });
  c = await between(p, 'turf.admin', K.turf.person, [{ op: 'set', list: '', match: 'tp2', fields: { city: 'Elmwood' }, expect: { city: '' } }], 'Lee Ash');
  ok('D5: a delete, the record changed between: Conflict, stale, the record kept with the change (a remove sends the record whole)', statusOfC(c) === 'stale'
    && (byId(await recs(K.turf.person), 'tp2') || {}).city === 'Elmwood', [statusOfC(c), byId(await recs(K.turf.person), 'tp2')]);
  await seedAll();
  p = await propose('turf.admin', 'propose_crm_record_delete', { division: 'Turf Management', type: 'field', record: 'Main stadium' }, { message: 'delete the Main stadium field from the Turf Management CRM' });
  await pagePost('turf.admin', K.turf.field, [{ op: 'set', list: '', match: 'tf1', fields: { osm_id: 'w200' }, expect: { osm_id: 'w100' } }]);
  c = await confirm('turf.admin', p.card, { confirmText: 'Main stadium' });
  ok('a delete, a field the card does not show changed since: stale (a delete is of the record whole)', statusOfC(c) === 'stale' && Boolean(byId(await recs(K.turf.field), 'tf1')),
    [statusOfC(c)]);
  await seedAll();
  p = await propose('turf.admin', 'propose_crm_record_delete', { division: 'Turf Management', type: 'person', record: 'Lee Ash' }, { message: 'delete the contact Lee Ash from the Turf Management CRM' });
  await pagePost('turf.admin', K.turf.person, [{ op: 'remove', list: '', match: 'tp2', expect: TURF().person[1] }]);
  c = await confirm('turf.admin', p.card, { confirmText: 'Lee Ash' });
  ok('a delete of a record already deleted: done as already gone, nothing more deleted', statusOfC(c) === 'done' && /already deleted/.test(flat(cardOf(c).result)),
    [statusOfC(c), cardOf(c).result]);
  await seedAll();
  p = await mk();
  await pagePost('turf.admin', K.turf.person, [{ op: 'remove', list: '', match: 'tp2', expect: TURF().person[1] }]);
  c = await confirm('turf.admin', p.card);
  ok('a change to a record deleted since: not done, said gone, it stays deleted', statusOfC(c) !== 'stale' && /someone deleted it/.test(flat(cardOf(c).result))
    && !byId(await recs(K.turf.person), 'tp2'), [statusOfC(c), cardOf(c).result]);
  await seedAll();
  p = await propose('turf.admin', 'propose_crm_list_value', { list: 'crm_sources', value: 'Website' }, { message: 'add Website to the CRM sources' });
  await pagePost('turf.admin', LISTS_KEY, [{ op: 'add', list: 'crm_sources', entry: 'website' }]);
  c = await confirm('turf.admin', p.card);
  ok('a list value the page added since: stale, nothing added twice', statusOfC(c) === 'stale' && (await listOf('crm_sources')).filter(x => /website/i.test(x)).length === 1,
    [statusOfC(c), await listOf('crm_sources')]);
}

// ── T5: one write; an interrupted attempt; receipts and the sweep ───────────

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
  const input = { division: 'Turf Management', type: 'person', name: 'Ada Lin' };
  const a = await propose('turf.admin', 'propose_crm_record', input, { message: 'add Ada Lin to the Turf Management CRM as a contact', turnId: tid });
  const b = await propose('turf.admin', 'propose_crm_record', input, { message: 'add Ada Lin to the Turf Management CRM as a contact', turnId: tid, thread: a.thread });
  ok('the same turnId: the same card (and the same new id)', isCard(a) && b.card && b.card.id === a.card.id, [a.card && a.card.id, b.card && b.card.id]);
  if (!isCard(a)) return;
  const w0 = crmWrites();
  const c1 = await answerLost(() => confirm('turf.admin', a.card));
  const count = async () => (await recs(K.turf.person)).filter(x => x.name === 'Ada Lin').length;
  ok('(setup) the write landed and the attempt died after it: interrupted', statusOfC(c1) === 'interrupted' && (await count()) === 1 && crmWrites() - w0 === 1,
    [c1.statusCode, statusOfC(c1), crmWrites() - w0]);
  const rid = `mathis.${a.card.id}`;
  await q(`UPDATE record_tombstones SET deleted_at = NOW() - INTERVAL '3 days' WHERE company_code = $1 AND kind = 'list_req' AND record_id = $2`, [CO, rid]);
  await q(`UPDATE mathis_actions SET finished_at = NOW() - INTERVAL '3 days' WHERE id = $1`, [a.card.id]);
  await LE.sweepListRows(pool_sql);
  await q(`UPDATE mathis_actions SET finished_at = NULL WHERE id = $1 AND status = 'interrupted'`, [a.card.id]);
  ok('the receipt of an interrupted card outlives the 2-day sweep (D12)', Boolean(await receiptOf(rid)));
  const c2 = await confirm('turf.admin', a.card);
  ok('Confirm again: done from the receipt, nothing written again, one Ada Lin', statusOfC(c2) === 'done' && crmWrites() - w0 === 1 && (await count()) === 1,
    [statusOfC(c2), crmWrites() - w0, await count()]);
  const c3 = await confirm('turf.admin', a.card);
  ok('a third confirm of the done card: nothing written', crmWrites() - w0 === 1 && (await count()) === 1, [c3.statusCode, statusOfC(c3)]);
  await age(a.card, 72);
  await LE.sweepListRows(pool_sql);
  ok('once the card is done, the next sweep after 2 days removes the receipt', !(await receiptOf(rid)));

  section('T5: a Turf opportunity\'s move interrupted after it landed: Confirm again settles it done and logs the move then');
  await seedAll();
  const o = await propose('turf.admin', 'propose_crm_record_change', { division: 'Turf Management', type: 'opportunity', record: 'Oak Ridge track', set: { status: 'Won' } },
    { message: 'mark the Oak Ridge track opportunity as Won in the Turf Management CRM' });
  const oc = await answerLost(() => confirm('turf.admin', o.card));
  ok('(setup) interrupted, the status stored, nothing logged yet', statusOfC(oc) === 'interrupted' && byId(await recs(K.turf.opportunity), 'to3').status === 'Won' && !(await recs(LOG)).length,
    [statusOfC(oc)]);
  const ow = crmWrites();
  const oc2 = await confirm('turf.admin', o.card);
  const olog = await recs(LOG);
  ok('Confirm again: done, the opportunity not written again, and the move in the Status Changes log now, under the card\'s log rid (nothing said missing)',
    statusOfC(oc2) === 'done' && olog.length === 1 && olog[0].opp_id === 'to3' && olog[0].opp_name === 'Oak Ridge track' && olog[0].field === 'Status'
    && olog[0].from === 'Open' && olog[0].to === 'Won' && olog[0].by === 'turf.admin' && Boolean(await receiptOf(`mathis.${o.card.id}.log.1`))
    && crmWrites() - ow === 1 && !(cardOf(oc2).result.lines || []).some(l => /Not in the Status Changes report/.test(l)), [statusOfC(oc2), cardOf(oc2).result, olog]);
  await confirm('turf.admin', o.card);
  ok('  a third confirm: nothing logged twice', (await recs(LOG)).length === 1, await recs(LOG));

  section('T5: the same move settled by the sweep (no sign-in): done, and the card says it is not in the report');
  await seedAll();
  const os = await propose('turf.admin', 'propose_crm_record_change', { division: 'Turf Management', type: 'opportunity', record: 'Elm practice field', set: { status: 'Won' } },
    { message: 'mark the Elm practice field opportunity as Won in the Turf Management CRM' });
  await answerLost(() => confirm('turf.admin', os.card));
  await q(`UPDATE mathis_actions SET status = 'executing', confirmed_at = NOW() - INTERVAL '1 hour' WHERE id = $1`, [os.card.id]);
  await quiet(() => executeM.settleStuck(pool_sql, { id: os.card.id }, null));
  const srow = (await q('SELECT status, card FROM mathis_actions WHERE id = $1', [os.card.id]))[0] || {};
  ok('settled done, nothing logged, and the line that the move is not in the Status Changes report', srow.status === 'done' && !(await recs(LOG)).length
    && ((srow.card && srow.card.result && srow.card.result.lines) || []).some(l => /Not in the Status Changes report: the Status move was saved on the opportunity, but not logged/.test(l)),
    [srow.status, srow.card && srow.card.result]);

  section('T5: a Refused answer is shown as refused, never as stale');
  await seedAll();
  const rf = await propose('turf.admin', 'propose_crm_record', { division: 'Turf Management', type: 'person', name: 'Gil Moe' }, { message: 'add Gil Moe to the Turf Management CRM as a contact' });
  await q(`INSERT INTO record_tombstones (company_code, kind, scope, record_id, deleted_by, snapshot, division, via)
           VALUES ($1, 'list_req', $2, $3, 'paving.admin', '{"results":[],"ops":"x"}'::jsonb, 'turf', 'page')`, [CO, K.turf.person, `mathis.${rf.card.id}`]);
  const rfc = await confirm('turf.admin', rf.card);
  ok('another login\'s request holds the card\'s rid: refused in the endpoint\'s words, nothing added', statusOfC(rfc) === 'refused' && /could not be saved/.test(flat(cardOf(rfc).result))
    && !byName(await recs(K.turf.person), 'Gil Moe'), [rfc.statusCode, statusOfC(rfc), cardOf(rfc).result]);
  const viaInvoke = () => quiet(() => invokeM.invoke('data/[key]', { method: 'POST', query: { key: K.turf.person }, authorization: 'Bearer ' + TOKENS['turf.admin'],
    body: { rid: 'mathis.0123456789abcdef0123456789abcdef', atomic: true, ops: [{ op: 'add', list: '', entry: { id: 'g7x1', name: 'Rex Hill' } }] } }));
  const r1 = await viaInvoke();
  const w1 = crmWrites();
  const r2 = await viaInvoke();
  ok('a re-run under the same rid is answered from its receipt and writes nothing', R0(r1).status === 'ok' && r2.body.replayed === true && crmWrites() === w1, [r2.status, r2.body]);
}

// ── T6: Undo ────────────────────────────────────────────────────────────────

async function undoRules() {
  section('T6: Undo within 24 hours, only while the record is as the change left it, at the login\'s tier now');
  await seedAll();
  let p = await propose('turf.sales', 'propose_crm_record', { division: 'Turf Management', type: 'person', name: 'Ada Lin' }, { message: 'add Ada Lin to the Turf Management CRM as a contact' });
  let c = await confirm('turf.sales', p.card);
  ok('an add, done: Undo offered', statusOfC(c) === 'done' && undoOffered(c), cardOf(c).result);
  let u = await undoCard('turf.sales', p.card);
  ok('  Undo of an add: a red delete card, its name typed', u.card && u.card.kind === 'crm.person.delete' && u.card.danger && u.card.confirm.typed === 'Ada Lin', u.res.body);
  if (u.card) {
    const uc = await confirm('turf.sales', u.card, { confirmText: 'Ada Lin' });
    ok('  …confirmed: gone again', statusOfC(uc) === 'done' && !byName(await recs(K.turf.person), 'Ada Lin'), statusOfC(uc));
  }
  await seedAll();
  p = await propose('turf.admin', 'propose_crm_record_change', { division: 'Turf Management', type: 'person', record: 'Lee Ash', set: { title: 'Owner' } },
    { message: 'change Lee Ash\'s title in the Turf Management CRM to Owner' });
  c = await confirm('turf.admin', p.card);
  await pagePost('turf.admin', K.turf.person, [{ op: 'set', list: '', match: 'tp2', fields: { work_phone: '555-0177' }, expect: { work_phone: '' } }]);
  u = await undo('turf.admin', p.card);
  ok('changed since (a shown field): no Undo card, said so', !(u.statusCode === 200 && u.body.card && u.body.card.id !== p.card.id) && /changed since/.test(flat(u.body)), [u.statusCode, u.body && u.body.error]);
  await seedAll();
  p = await propose('turf.level3', 'propose_crm_record_change', { division: 'Turf Management', type: 'person', record: 'Lee Ash', set: { title: 'Owner' } },
    { message: 'change Lee Ash\'s title in the Turf Management CRM to Owner' });
  c = await confirm('turf.level3', p.card);
  await setRoles('turf.level3', { turf: 'level2' });
  try { u = await undo('turf.level3', p.card); } finally { await setRoles('turf.level3', PEOPLE['turf.level3'].roles); }
  ok('the same login now at level 2: refused at its own tier', !(u.statusCode === 200 && u.body.card && u.body.card.id !== p.card.id) && byId(await recs(K.turf.person), 'tp2').title === 'Owner',
    [u.statusCode, u.body && u.body.error]);
  await age(p.card, 25);
  u = await undo('turf.level3', p.card);
  ok('after 25 hours: refused', !(u.statusCode === 200 && u.body.card && u.body.card.id !== p.card.id), [u.statusCode, u.body && u.body.error]);
  await seedAll();
  p = await propose('turf.admin', 'propose_crm_record_delete', { division: 'Turf Management', type: 'person', record: 'Lee Ash' }, { message: 'delete the contact Lee Ash from the Turf Management CRM' });
  c = await confirm('turf.admin', p.card, { confirmText: 'Lee Ash' });
  await pagePost('turf.admin', K.turf.person, [{ op: 'add', list: '', entry: TURF().person[1] }]);
  u = await undo('turf.admin', p.card);
  ok('a delete whose record is back (the page restored it): nothing to undo', !(u.statusCode === 200 && u.body.card && u.body.card.id !== p.card.id)
    && /Lee Ash is in the Turf Management CRM again, so there is nothing to undo/.test(flat(u.body)),
    [u.statusCode, u.body && u.body.error]);
  await seedAll();
  p = await propose('turf.admin', 'propose_crm_record_delete', { division: 'Turf Management', type: 'person', record: 'Lee Ash' }, { message: 'delete the contact Lee Ash from the Turf Management CRM' });
  c = await confirm('turf.admin', p.card, { confirmText: 'Lee Ash' });
  await age(p.card, 25);
  u = await undo('turf.admin', p.card);
  ok('a delete after 25 hours: no Undo card', !(u.statusCode === 200 && u.body.card && u.body.card.id !== p.card.id), [u.statusCode, u.body && u.body.error]);
}

// ── T2: what each tier's card shows ─────────────────────────────────────────

const CONTENT = /Mill Park|Elm Builders|Lee Ash|Dana|Stone Lot|500,000|\$|555-/;
async function tiers() {
  section('T2: sales, level 3, admin and platform see the record\'s fields (D4: sales an opportunity\'s value and weighted value); level 1 and 2 no card, nothing of the record');
  await seedAll();
  const ALL = CK ? rowKinds.spec('crm.person.add').cardFields : {};
  const cards = [];
  for (const who of ['turf.sales', 'turf.level3', 'turf.admin', 'plat.a']) {
    const r = await propose(who, 'propose_crm_record_change', { division: 'Turf Management', type: 'opportunity', record: 'Mill Park turf', set: { win_pct: 50 } },
      { message: 'set the win % of the Mill Park turf opportunity in the Turf Management CRM to 50' });
    const tier = who === 'plat.a' ? 'platform' : who.split('.')[1];
    const allow = ALL[tier] || { rows: [], sections: [] };
    ok(`${who}: a card with the value and the weighted value, every row in its tier's allow-list`, isCard(r) && blockRow(r.card, 'weighted_value')
      && blockRow(r.card, 'weighted_value').after === '$250,000.00' && blockRow(r.card, 'value') && blockRow(r.card, 'value').after === '$500,000.00' && rowKeys(r.card).every(k => allow.rows.includes(k)), r.error || (r.card && rowKeys(r.card)));
    if (r.card) cards.push([who, r.card]);
  }
  for (const who of ['turf.level1', 'turf.level2', 'turf.no_access']) {
    const r = await propose(who, 'propose_crm_record_change', { division: 'Turf Management', type: 'opportunity', record: 'Mill Park turf', set: { win_pct: 50 } },
      { message: 'set the win % of the Mill Park turf opportunity in the Turf Management CRM to 50' });
    ok(`${who}: no card, and the refusal names nothing of the record`, !isCard(r) && !CONTENT.test(r.error || '') && !CONTENT.test(flat(r.card || {})), r.error);
  }
  ok('every G7 kind: no card fields for level 1, level 2 or none', CK && G7_KINDS.every(k => ['level1', 'level2', 'none'].every(t => {
    const a = rowKinds.spec(k).cardFields[t] || { rows: [], sections: [] };
    return !a.rows.length && !a.sections.length;
  })));
  const refusedLog = await q(`SELECT detail FROM mathis_action_log WHERE company_code = $1 AND username IN ('turf.level1', 'turf.level2', 'turf.no_access')`, [CO]);
  ok('the change log holds nothing of the record for those refusals', refusedLog.every(r => !CONTENT.test(flat(r.detail))), refusedLog.slice(0, 2));

  section('T2: a later reader at another tier');
  const [, ref] = cards.find(([w]) => w === 'turf.level3') || [];
  if (ref) await confirm('turf.level3', ref);
  const log = await act('GET', '/api/ai/mathis-actions?log=division&division=turf', null, 'turf.admin');
  const mine = ref && ((log.body && log.body.actions) || []).find(x => x.id === ref.id);
  ok('the division admin reads the level 3\'s card in the change log, the values shown', mine && blockRow(mine.card, 'win_pct') && blockRow(mine.card, 'weighted_value'), mine ? rowKeys(mine.card) : log.body);
  if (ref) {
    await setRoles('turf.level3', { turf: 'level2' });
    let own;
    try { own = await act('GET', `/api/ai/mathis-actions?id=${ref.id}&thread=${ref.thread}`, null, 'turf.level3'); } finally { await setRoles('turf.level3', PEOPLE['turf.level3'].roles); }
    const oc = own.body && own.body.card;
    ok('its own maker, now level 2: sees nothing of the CRM card', oc && !rowsOf(oc).length && !/500,000|250,000/.test(shown(oc)), oc);
    ok('…readerSees is false for a level 1 or 2 reader, true for sales and the division admin', CK && !rowKinds.readerSees({ kind: 'crm.opportunity.edit', division: 'turf' }, await authzOf('turf.level2'))
      && !rowKinds.readerSees({ kind: 'crm.person.add', division: 'turf' }, await authzOf('turf.level1'))
      && rowKinds.readerSees({ kind: 'crm.opportunity.edit', division: 'turf' }, await authzOf('turf.sales'))
      && rowKinds.readerSees({ kind: 'crm.opportunity.edit', division: 'turf' }, await authzOf('turf.admin')));
  }
  for (const [who, c] of cards) if (c !== ref) await cancel(who, c);
}

// ── T7: which turns are offered these tools ─────────────────────────────────

const CONSOLE = ['query', 'library', 'open', 'action'];
const OLD = ['query', 'library', 'open'];
async function ask(user, body) {
  sent.length = 0; callIndex = 0;
  return quiet(() => call(askHandler, 'POST', '/api/ai/mathis', Object.assign({ division: 'all' }, body), user));
}
const offered = () => (sent[0] && sent[0].tools || []).map(t => t.name).filter(n => /^propose_/.test(n));
const G7_TOOL = /^propose_crm_/;
async function chat() {
  section('T7: the chat turn offers these tools to their phrases, and stays shut on questions and the collisions');
  await seedAll();
  script = () => ({ text: 'Noted.', stop: 'end_turn' });
  const cases = [
    // [message, user, renders, wanted (all offered), unwanted (none may be); null: no G7 tool at all]
    ['add Dana Price to the CRM as a contact at Mill Park High', 'turf.sales', CONSOLE, ['propose_crm_record', 'propose_crm_record_change'], ['propose_crm_record_delete', 'propose_supplier_contact']],
    ['mark the Mill Park turf opportunity as Won', 'turf.admin', CONSOLE, ['propose_crm_record_change'], ['propose_crm_record_delete']],
    ['close the Elm practice field deal as lost in the CRM', 'turf.level3', CONSOLE, ['propose_crm_record_change'], ['propose_crm_record_delete']],
    ['change Lee Ash\'s phone in the CRM to 555-0100', 'turf.admin', CONSOLE, ['propose_crm_record_change'], ['propose_crm_record_delete']],
    ['blank the win % on the Mill Park turf opportunity', 'turf.admin', CONSOLE, ['propose_crm_record_change'], ['propose_crm_record_delete']],
    ['delete the Mill Park turf opportunity', 'turf.admin', CONSOLE, ['propose_crm_record_delete'], []],
    ['delete Lee Ash from the CRM', 'paving.sales', CONSOLE, ['propose_crm_record_delete'], []],
    ['delete the Stadium field in the CRM', 'turf.admin', CONSOLE, ['propose_crm_record_delete'], []],
    ['add Website to the CRM sources', 'turf.sales', CONSOLE, ['propose_crm_list_value'], ['propose_crm_list_value_delete']],
    ['remove Hybrid from the CRM field types', 'turf.admin', CONSOLE, ['propose_crm_list_value_delete'], []],
    ['delete the Hybrid field type from the CRM', 'turf.admin', CONSOLE, ['propose_crm_list_value_delete'], []],
    ['put Oak Ridge Academy in the CRM as a school', 'turf.sales', CONSOLE, ['propose_crm_record'], []],
    ['add a new prospect, Birch Hollow Club', 'paving.level3', CONSOLE, ['propose_crm_record'], []],
    // A field taken off a record: the change, never the delete.
    ['remove the phone from Lee Ash in the CRM', 'turf.admin', CONSOLE, ['propose_crm_record_change'], ['propose_crm_record_delete']],
    ['remove the field type from Mill Park High in the CRM', 'turf.admin', CONSOLE, ['propose_crm_record_change'], ['propose_crm_record_delete', 'propose_crm_list_value_delete']],
    ['remove the lead contact from the Mill Park turf opportunity', 'turf.admin', CONSOLE, ['propose_crm_record_change'], ['propose_crm_record_delete', 'propose_crm_list_value_delete',
      'propose_supplier_contact_delete', 'propose_report_contact_delete']],
    ['remove the contact from the Mill Park turf opportunity', 'turf.admin', CONSOLE, ['propose_crm_record_change'], ['propose_crm_record_delete',
      'propose_supplier_contact_delete', 'propose_report_contact_delete']],
    // An admin holds the other contact families' tools: with the CRM named,
    // or a word only the CRM keeps, none of them is offered.
    ['add Dana Price to the CRM as a contact', 'turf.admin', CONSOLE, ['propose_crm_record'], ['propose_supplier_contact', 'propose_supplier_contact_change']],
    ['delete the contact Lee Ash from the Turf Management CRM', 'turf.admin', CONSOLE, ['propose_crm_record_delete'], ['propose_supplier_contact_delete', 'propose_report_contact_delete']],
    ['change Lee Ash\'s phone number in the CRM to 555-0100', 'turf.admin', CONSOLE, ['propose_crm_record_change'], ['propose_person_contact_change', 'propose_scheduler_crew_change']],
    ['add Pat Doe as a lead contact on the Elm practice field opportunity', 'turf.admin', CONSOLE, ['propose_crm_record_change'], ['propose_supplier_contact',
      'propose_supplier_contact_change']],
    // Below the CRM's levels, and where there is no CRM: none of these tools.
    ['add Dana Price to the CRM as a contact', 'turf.level2', CONSOLE, [], null],
    ['mark the Mill Park turf opportunity as Won', 'turf.level1', CONSOLE, [], null],
    ['add Dana Price to the CRM as a contact', 'kiewit.admin', CONSOLE, [], null],
    ['add Website to the CRM sources', 'paving.admin', CONSOLE, [], ['propose_crm_list_value']],
    // Questions: none of these tools.
    ['what opportunities are open in the CRM?', 'turf.admin', CONSOLE, [], null],
    ['how do I add a school to the CRM?', 'turf.admin', CONSOLE, [], null],
    ['which contacts in the CRM work at Elm Builders?', 'turf.admin', CONSOLE, [], null],
    // The collisions: none of these open the CRM.
    ['add Dana Price as a contact for the Acme Sand supplier', 'turf.admin', CONSOLE, [], null],
    ['delete the Dana Lee contact for Copperline Supply', 'turf.admin', CONSOLE, [], null],
    ['add Pat Doe as a contact for the Elm Park job', 'turf.admin', CONSOLE, [], null],
    ['change the field type on today\'s daily row to Synthetic', 'turf.admin', CONSOLE, [], null],
    ['add Hybrid to the field types', 'turf.admin', CONSOLE, [], null],
    ['change the lead time on the Rebar row to 3 weeks', 'turf.admin', CONSOLE, [], null],
    ['change the deadline on the Elm Park school job to Friday', 'turf.admin', CONSOLE, [], null],
    ['set the lead foreman on the Elm job to Sam', 'turf.admin', CONSOLE, [], null],
    // A lead foreman or a lead time with no job or row named is still not the CRM's.
    ['set the lead foreman to Sam', 'turf.admin', CONSOLE, [], null],
    ['change the lead time to 3 weeks', 'turf.admin', CONSOLE, [], null],
    ['change Dana\'s phone number in the team directory to 555-0100', 'turf.admin', CONSOLE, [], null],
    ['add the Lucius field scan of Mill Park to the CRM', 'turf.admin', CONSOLE, [], null],
    ['delete the school PO 4410', 'turf.admin', CONSOLE, [], null],
    // An older widget: none.
    ['add Dana Price to the CRM as a contact', 'turf.admin', OLD, [], null],
  ];
  // The reader alone: a sale named in the CRM, or the sales pipeline, is the CRM's, never Quarry Sales'.
  for (const str of ['add a sale to the CRM for Elm Builders', 'change the sale in the CRM to Won', 'add the Elm deal to the sales pipeline']) {
    const r = intent.readIntent(str);
    ok(`"${str}": the crm family alone, not quarry-sales`, same(r.families, ['crm']), r.families);
  }
  for (const [message, user, renders, want, unwanted] of cases) {
    await ask(user, { message, renders, turnId: turnId() });
    const got = offered();
    const mine = got.filter(n => G7_TOOL.test(n));
    const label = `${user} "${message}"${renders === OLD ? ' (an older widget)' : ''}`;
    if (unwanted === null) ok(`${label}: none of these tools`, mine.length === 0, got);
    else ok(`${label}: ${want.length ? want.join(', ') : 'not ' + unwanted.join(', ')}`, want.every(n => got.includes(n)) && unwanted.every(n => !got.includes(n)), got);
  }
  await ask('turf.admin', { message: 'add Dana Price to the CRM as a contact', renders: CONSOLE, listens: ['po', 'lists'], turnId: turnId() });
  ok('a panel whose page does not read the CRM again: none of these tools', !offered().some(n => G7_TOOL.test(n)), offered());
  await ask('turf.admin', { message: 'add Dana Price to the CRM as a contact', renders: CONSOLE, listens: ['po', 'crm'], turnId: turnId() });
  ok('…one whose page does: offered', offered().includes('propose_crm_record'), offered());
  await ask('turf.admin', { message: 'mark the Mill Park turf and Elm practice field opportunities as Lost', renders: CONSOLE.concat(['files', 'multi']), turnId: turnId() });
  const m18 = (sent[0] && sent[0].tools || []).find(t => t.name === 'propose_crm_record_change');
  ok('m18 (renders "multi"): the change tool takes records (at most 25)', m18 && m18.input_schema.properties.records && m18.input_schema.properties.records.maxItems === 25,
    m18 && Object.keys(m18.input_schema.properties));
  await ask('turf.admin', { message: 'mark the Mill Park turf and Elm practice field opportunities as Lost', renders: CONSOLE.concat(['files']), turnId: turnId() });
  const m17 = (sent[0] && sent[0].tools || []).find(t => t.name === 'propose_crm_record_change');
  ok('an older console (no "multi"): the one-record form only', m17 && !m17.input_schema.properties.records, m17 && Object.keys(m17.input_schema.properties));

  section('T7: a card through the model');
  script = (body, i) => i === 0 ? { tools: [{ name: 'propose_crm_record', input: { division: 'Turf Management', type: 'person', name: 'Ada Lin', fields: { title: 'Coach' } } }], stop: 'tool_use' }
    : { text: 'The card is ready.', stop: 'end_turn' };
  const before = flat(await recs(K.turf.person));
  const r1 = await ask('turf.sales', { message: 'add Ada Lin to the Turf Management CRM as a contact, title Coach', renders: CONSOLE, turnId: turnId(), today: TODAY });
  ok('the card comes back with the answer, nothing written', r1.statusCode === 200 && r1.body.proposals && r1.body.proposals[0] && r1.body.proposals[0].kind === 'crm.person.add'
    && r1.body.proposals[0].status === 'proposed' && flat(await recs(K.turf.person)) === before, r1.body);
  if (r1.body.proposals && r1.body.proposals[0]) await act('POST', '/api/ai/mathis-actions', { op: 'cancel', id: r1.body.proposals[0].id, thread: r1.body.threadId }, 'turf.sales');
  script = null;
}

// ── T9: the CRM's readers after Mathis's writes ─────────────────────────────

async function readers() {
  section('T9: the CRM datasets Mathis answers from read what Mathis wrote');
  await seedAll();
  const steps = [
    ['propose_crm_record', { division: 'Turf Management', type: 'opportunity', name: 'Cedar Glen turf', fields: { company: 'Cedar Glen Prep', status: 'Open', value: 300000, win_pct: 30 } },
      'add an opportunity Cedar Glen turf for Cedar Glen Prep to the Turf Management CRM, status Open, value 300000, win 30%'],
    ['propose_crm_record', { division: 'Turf Management', type: 'school', name: 'Cedar Glen Prep', fields: { city: 'Cedar Glen' } },
      'add the school Cedar Glen Prep to the Turf Management CRM, city Cedar Glen'],
    ['propose_crm_record', { division: 'Turf Management', type: 'person', name: 'Ada Lin', fields: { company: 'Cedar Glen Prep', work_email: 'ada@cedarglen.test' } },
      'add Ada Lin to the Turf Management CRM as a contact at Cedar Glen Prep, email ada@cedarglen.test'],
    ['propose_crm_record_change', { division: 'Turf Management', type: 'opportunity', record: 'Mill Park turf', set: { status: 'Lost' } },
      'mark the Mill Park turf opportunity as Lost in the Turf Management CRM'],
  ];
  for (const [tool, input, message] of steps) {
    const p = await propose('turf.admin', tool, input, { message });
    const c = isCard(p) ? await confirm('turf.admin', p.card) : null;
    ok(`(setup) ${message}: done`, c && statusOfC(c) === 'done', p.error || (c && c.body));
  }
  const authz = await authzOf('turf.sales');
  const run = input => quiet(() => mdata.runQuery({ sql: pool_sql, companyCode: CO, authz }, input));
  const rows = r => (r && r.digest ? r.digest.rows : []);
  const opps = rows(await run({ dataset: 'crm_opportunities', columns: ['name', 'status', 'value', 'win_pct', 'weighted_value', 'open'], limit: 100 }));
  const cg = opps.find(o => o.name === 'Cedar Glen turf');
  const mp = opps.find(o => o.name === 'Mill Park turf');
  ok('crm_opportunities: the new one with its value, win % and weighted value, open; the one marked Lost, not open', cg && Number(cg.value) === 300000 && Number(cg.weighted_value) === 90000
    && cg.open === true && mp && mp.status === 'Lost' && mp.open === false, [cg, mp]);
  const cos = rows(await run({ dataset: 'crm_companies', columns: ['company', 'is_school', 'city'], limit: 100 }));
  const sc = cos.find(o => o.company === 'Cedar Glen Prep');
  ok('crm_companies: the new school, read as a school', sc && sc.is_school === true && sc.city === 'Cedar Glen', [sc, cos.length]);
  const ppl = rows(await run({ dataset: 'crm_people', columns: ['name', 'work_email'], limit: 100 }));
  ok('crm_people: the new contact and their email', ppl.some(p => p.name === 'Ada Lin' && p.work_email === 'ada@cedarglen.test'), ppl.map(p => p.name));
  const authz2 = await authzOf('turf.level2');
  const l2 = await quiet(() => mdata.runQuery({ sql: pool_sql, companyCode: CO, authz: authz2 }, { dataset: 'crm_opportunities' }));
  ok('…and a level 2 still reads none of it', !rows(l2).length, l2.error || rows(l2).length);
}

// ── T8 (server half) ────────────────────────────────────────────────────────

async function pages() {
  section('T8 (server half): a page\'s change to one record and Mathis\'s to another both stand; a page\'s set on a record Mathis deleted is Deleted');
  await seedAll();
  const p = await propose('turf.admin', 'propose_crm_record_change', { division: 'Turf Management', type: 'person', record: 'Lee Ash', set: { title: 'Owner' } },
    { message: 'change Lee Ash\'s title in the Turf Management CRM to Owner' });
  const c = await confirm('turf.admin', p.card);
  const pg = await pagePost('turf.sales', K.turf.person, [{ op: 'set', list: '', match: 'tp1', fields: { title: 'Head Coach' }, expect: { title: 'Coach' } }]);
  const v = await recs(K.turf.person);
  ok('record A (the page\'s) and record B (Mathis\'s): both stored', statusOfC(c) === 'done' && R0(pg).status === 'ok' && byId(v, 'tp1').title === 'Head Coach' && byId(v, 'tp2').title === 'Owner', v);
  const d = await propose('paving.admin', 'propose_crm_record_delete', { division: 'Paving', type: 'person', record: 'Uma Vance' }, { message: 'delete the contact Uma Vance from the Paving CRM' });
  await confirm('paving.admin', d.card, { confirmText: 'Uma Vance' });
  const late = await pagePost('paving.sales', K.paving.person, [{ op: 'set', list: '', match: 'pp2', fields: { title: 'Owner' }, expect: { title: 'Estimator' } }]);
  ok('Paving: the page\'s set on the contact Mathis removed: Deleted, and it stays removed', R0(late).status === 'Deleted' && !byId(await recs(K.paving.person), 'pp2'), [late.statusCode, late.body]);
  section('T8 (server half): Mathis edits a record while a page\'s remove of it is on its way: the remove answers Conflict; one made after lands');
  await seedAll();
  const was = byId(await recs(K.paving.person), 'pp1');
  const m = await propose('paving.admin', 'propose_crm_record_change', { division: 'Paving', type: 'person', record: 'Ray Cole', set: { title: 'President' } },
    { message: 'change Ray Cole\'s title in the Paving CRM to President' });
  await confirm('paving.admin', m.card);
  const rm = await pagePost('paving.sales', K.paving.person, [{ op: 'remove', list: '', match: 'pp1', expect: was }], { atomic: true });
  ok('the page\'s remove (made before Mathis\'s edit): Conflict, the contact stays with Mathis\'s edit', rm.statusCode === 409 && byId(await recs(K.paving.person), 'pp1').title === 'President',
    [rm.statusCode, rm.body]);
  const now = byId(await recs(K.paving.person), 'pp1');
  const rm2 = await pagePost('paving.sales', K.paving.person, [{ op: 'remove', list: '', match: 'pp1', expect: now }], { atomic: true });
  ok('a remove made after Mathis\'s edit lands', R0(rm2).status === 'ok' && !byId(await recs(K.paving.person), 'pp1'), [rm2.statusCode, rm2.body]);
}

// ── The review's cases (G7 review) ──────────────────────────────────────────

async function review() {
  await fresh();
  section('A Turf pick-list value set from chat is stored as the list holds it, every space as it is there, so the tab shows it on the list');
  await seedAll();
  const L = LISTS();
  L.crm_contact_types = ['Coach', 'Athletic\u00a0Director', 'Owner', 'Grounds  Keeper'];
  await seedKey(LISTS_KEY, L);
  let p = await propose('turf.admin', 'propose_crm_record_change', { division: 'Turf Management', type: 'person', record: 'Lee Ash', set: { contact_type: 'Grounds Keeper' } },
    { message: 'set Lee Ash\'s contact type in the Turf Management CRM to Grounds Keeper' });
  let c = isCard(p) ? await confirm('turf.admin', p.card) : null;
  ok('two spaces on the list, one typed: stored with the list\'s two', statusOfC(c) === 'done' && byId(await recs(K.turf.person), 'tp2').contact_type === 'Grounds  Keeper',
    [p.error, statusOfC(c), byId(await recs(K.turf.person), 'tp2')]);
  p = await propose('turf.admin', 'propose_crm_record', { division: 'Turf Management', type: 'person', name: 'Ada Lin', fields: { contact_type: 'Athletic Director' } },
    { message: 'add Ada Lin to the Turf Management CRM as a contact, contact type Athletic Director' });
  c = isCard(p) ? await confirm('turf.admin', p.card) : null;
  ok('a no-break space on the list: the new contact stored with it', statusOfC(c) === 'done' && (byName(await recs(K.turf.person), 'Ada Lin') || {}).contact_type === 'Athletic\u00a0Director',
    [p.error, statusOfC(c), byName(await recs(K.turf.person), 'Ada Lin')]);

  await fresh();
  section('A landed move not read back (the read after the write failed): logged from the card all the same, and no Undo offered');
  await seedAll();
  p = await propose('turf.admin', 'propose_crm_record_change', { division: 'Turf Management', type: 'opportunity', record: 'Oak Ridge track', set: { stage: 'Proposal' } },
    { message: 'move the Oak Ridge track opportunity in the Turf Management CRM to stage Proposal' });
  let wrote = false, fired = false;
  stand = (text, values) => {
    if (/WITH w AS/.test(text) && values.includes(S(K.turf.opportunity))) { wrote = true; return null; }
    if (wrote && /SELECT value, to_char\(updated_at/.test(text) && values.includes(S(K.turf.opportunity))) { wrote = false; fired = true; throw new Error('injected read fault'); }
    return null;
  };
  try { c = await confirm('turf.admin', p.card); } finally { stand = null; }
  const lg = await recs(LOG);
  ok('(setup) the read after the write failed', fired);
  ok('done, the stage stored, and the move in the Status Changes log under the card\'s log rid', statusOfC(c) === 'done' && byId(await recs(K.turf.opportunity), 'to3').stage === 'Proposal'
    && lg.length === 1 && lg[0].opp_id === 'to3' && lg[0].opp_name === 'Oak Ridge track' && lg[0].field === 'Stage' && lg[0].from === 'Qualification' && lg[0].to === 'Proposal'
    && Boolean(await receiptOf(`mathis.${p.card.id}.log.1`)) && !(cardOf(c).result.lines || []).length, [statusOfC(c), cardOf(c).result, lg]);
  ok('  no Undo offered, and the card says why', !undoOffered(c) && /could not be read back/.test(flat(cardOf(c).result && cardOf(c).result.undo)), cardOf(c).result && cardOf(c).result.undo);
  let u = await undo('turf.admin', p.card);
  ok('  Undo asked for anyway: no card, nothing changed', !(u.statusCode === 200 && u.body.card && u.body.card.id !== p.card.id)
    && byId(await recs(K.turf.opportunity), 'to3').stage === 'Proposal', [u.statusCode, u.body && u.body.error]);

  await fresh();
  section('A card of several moves whose log cannot be written: the done card says so for each record');
  await seedAll();
  const m = await propose('turf.admin', 'propose_crm_record_change', { division: 'Turf Management', type: 'opportunity', record: 'Mill Park turf', records: ['Mill Park turf', 'Elm practice field'],
    set: { status: 'Won' } }, { message: 'mark the Mill Park turf and Elm practice field opportunities as Won in the Turf Management CRM' });
  stand = (text, values) => { if (/WITH w AS/.test(text) && values.includes(S(LOG))) throw new Error('injected log fault'); return null; };
  try { c = isCard(m) ? await confirm('turf.admin', m.card) : null; } finally { stand = null; }
  const ls = ((cardOf(c).result || {}).lines || []).filter(l => /Not in the Status Changes report: the Status move was saved on the opportunity, but not logged/.test(l));
  const ov = await recs(K.turf.opportunity);
  ok('done, both Won, nothing logged, and the line under each record', statusOfC(c) === 'done' && byId(ov, 'to1').status === 'Won' && byId(ov, 'to2').status === 'Won'
    && !(await recs(LOG)).length && ls.length === 2 && ls.some(l => /Mill Park turf/.test(l)) && ls.some(l => /Elm practice field/.test(l)), [statusOfC(c), cardOf(c).result]);

  await fresh();
  section('Undo of a delete puts back only Mathis\'s own delete: once a colleague added it back and deleted it again, none (D5)');
  await seedAll();
  p = await propose('turf.admin', 'propose_crm_record_delete', { division: 'Turf Management', type: 'person', record: 'Lee Ash' }, { message: 'delete the contact Lee Ash from the Turf Management CRM' });
  c = await confirm('turf.admin', p.card, { confirmText: 'Lee Ash' });
  const again = Object.assign({}, TURF().person[1], { title: 'Re-added by a colleague' });
  await pagePost('turf.sales', K.turf.person, [{ op: 'add', list: '', entry: again }]);
  await pagePost('turf.sales', K.turf.person, [{ op: 'remove', list: '', match: 'tp2', expect: again }]);
  ok('(setup) deleted through Mathis, then added back and deleted again on the page', statusOfC(c) === 'done' && !byId(await recs(K.turf.person), 'tp2')
    && (await tombOf(`${K.turf.person}/`, 'tp2') || {}).deleted_by === 'turf.sales');
  u = await undo('turf.admin', p.card);
  ok('  Undo: no put-back card, nothing put back', !(u.statusCode === 200 && u.body.card && u.body.card.id !== p.card.id) && !byId(await recs(K.turf.person), 'tp2')
    && /changed since/.test(flat(u.body)), [u.statusCode, u.body && u.body.error]);
  await seedAll();
  p = await propose('turf.admin', 'propose_crm_list_value_delete', { list: 'crm_sources', value: 'Trade show' }, { message: 'delete Trade show from the CRM sources' });
  c = await confirm('turf.admin', p.card, { confirmText: 'Trade show' });
  await pagePost('turf.sales', LISTS_KEY, [{ op: 'add', list: 'crm_sources', entry: 'Trade show' }]);
  await pagePost('turf.sales', LISTS_KEY, [{ op: 'remove', list: 'crm_sources', match: 'Trade show', expect: 'Trade show' }]);
  u = await undo('turf.admin', p.card);
  ok('a pick-list value the same way: no put-back card, nothing put back', statusOfC(c) === 'done' && !(u.statusCode === 200 && u.body.card && u.body.card.id !== p.card.id)
    && same(await listOf('crm_sources'), ['Referral']), [statusOfC(c), u.statusCode, u.body && u.body.error, await listOf('crm_sources')]);

  await fresh();
  section('An Undo\'s put-back card confirmed after a colleague added the record back and deleted it again: stale, their delete stands (D5)');
  await seedAll();
  p = await propose('turf.sales', 'propose_crm_record_delete', { division: 'Turf Management', type: 'person', record: 'Lee Ash' }, { message: 'delete the contact Lee Ash from the Turf Management CRM' });
  c = await confirm('turf.sales', p.card, { confirmText: 'Lee Ash' });
  let uc = await undoCard('turf.sales', p.card);
  ok('(setup) deleted, and its put-back card made', statusOfC(c) === 'done' && uc.card && uc.card.kind === 'crm.person.restore', uc.res.body);
  const later = Object.assign({}, TURF().person[1], { title: 'Former client', personal_interest: 'Do not contact' });
  await pagePost('turf.admin', K.turf.person, [{ op: 'add', list: '', entry: later }]);
  await pagePost('turf.admin', K.turf.person, [{ op: 'remove', list: '', match: 'tp2', expect: later }]);
  let rc = uc.card ? await confirm('turf.sales', uc.card) : null;
  ok('  the put-back confirmed: stale, nothing put back, the colleague\'s delete stands', statusOfC(rc) === 'stale' && !byId(await recs(K.turf.person), 'tp2')
    && /added back and deleted again/.test(flat(cardOf(rc).result)), [statusOfC(rc), cardOf(rc).result, byId(await recs(K.turf.person), 'tp2')]);
  await seedAll();
  p = await propose('turf.admin', 'propose_crm_list_value_delete', { list: 'crm_sources', value: 'Trade show' }, { message: 'delete Trade show from the CRM sources' });
  c = await confirm('turf.admin', p.card, { confirmText: 'Trade show' });
  uc = await undoCard('turf.admin', p.card);
  await pagePost('turf.sales', LISTS_KEY, [{ op: 'add', list: 'crm_sources', entry: 'TRADE SHOW' }]);
  await pagePost('turf.sales', LISTS_KEY, [{ op: 'remove', list: 'crm_sources', match: 'TRADE SHOW', expect: 'TRADE SHOW' }]);
  rc = uc.card ? await confirm('turf.admin', uc.card) : null;
  ok('a pick-list value the same way (added back in capitals): stale, nothing put back', statusOfC(c) === 'done' && uc.card && statusOfC(rc) === 'stale'
    && same(await listOf('crm_sources'), ['Referral']), [statusOfC(c), uc.res.body && uc.res.body.error, statusOfC(rc), await listOf('crm_sources')]);
  await seedAll();
  p = await propose('turf.admin', 'propose_crm_record_delete', { division: 'Turf Management', type: 'person', record: 'Lee Ash' }, { message: 'delete the contact Lee Ash from the Turf Management CRM' });
  c = await confirm('turf.admin', p.card, { confirmText: 'Lee Ash' });
  uc = await undoCard('turf.admin', p.card);
  rc = uc.card ? await confirm('turf.admin', uc.card) : null;
  ok('…and with nothing in between, the put-back lands as it was', statusOfC(rc) === 'done' && same(byId(await recs(K.turf.person), 'tp2'), TURF().person[1]),
    [statusOfC(rc), cardOf(rc).result]);

  await fresh();
  section('T5: an interrupted card whose rid holds a receipt not its own (another login\'s, or of other operations) is never settled done from it');
  const ofCard = it => LE.opsPrint(it.request.call.body.ops);
  for (const [label, by, opsOf] of [['another login\'s receipt of the same operations', 'turf.sales', ofCard], ['its own login\'s receipt of other operations', 'turf.admin', () => 'other operations']]) {
    await seedAll();
    const a = await propose('turf.admin', 'propose_crm_record', { division: 'Turf Management', type: 'person', name: 'Gil Moe' }, { message: 'add Gil Moe to the Turf Management CRM as a contact' });
    stand = (text, values) => { if (/WITH w AS/.test(text) && values.includes(S(K.turf.person))) throw new Error('injected write fault'); return null; };
    let c1;
    try { c1 = await confirm('turf.admin', a.card); } finally { stand = null; }
    const it = await cardItem(a.card);
    await q(`INSERT INTO record_tombstones (company_code, kind, scope, record_id, deleted_by, snapshot, division, via)
             VALUES ($1, 'list_req', $2, $3, $4, $5::jsonb, 'turf', 'mathis')`, [CO, K.turf.person, `mathis.${a.card.id}`, by, JSON.stringify({ results: [{ status: 'ok' }], ops: opsOf(it) })]);
    const c2 = await confirm('turf.admin', a.card);
    ok(`${label}: (setup) the first attempt interrupted, nothing written`, statusOfC(c1) === 'interrupted' && !byName(await recs(K.turf.person), 'Gil Moe'), [statusOfC(c1)]);
    ok('  Confirm again: not settled done from it, and nothing added', statusOfC(c2) !== 'done' && !byName(await recs(K.turf.person), 'Gil Moe'), [statusOfC(c2), cardOf(c2).result]);
  }

  await fresh();
  section('The policy itself: Kiewit and Mansio have no CRM for anyone; the Fields list and the pick lists are Turf\'s, at every tier');
  const plat = await authzOf('plat.a');
  const adm = await authzOf('all.admin');
  for (const [who, az] of [['platform', plat], ['an admin of all four', adm]]) {
    for (const d of ['kiewit', 'mansio']) {
      for (const [name, pol] of [['records', CK && CK.recordPolicy], ['fields', CK && CK.fieldPolicy], ['lists', CK && CK.listPolicy]]) {
        const r = pol ? pol(az, d) : null;
        ok(`${who}, ${DLABEL[d]}, ${name}: refused, "no CRM"`, r && r.ok === false && r.reason === LE.NO_CRM, r);
      }
    }
    const f = CK && CK.fieldPolicy(az, 'paving'), l = CK && CK.listPolicy(az, 'paving');
    ok(`${who}, Paving: the Fields list and the pick lists refused`, f && !f.ok && /Fields list is kept in Turf Management/.test(f.reason) && l && !l.ok && /pick lists are Turf Management/.test(l.reason), [f, l]);
    const r = CK && CK.recordPolicy(az, 'paving');
    ok(`${who}, Paving: records allowed`, r && r.ok === true, r);
  }
}

// ── Guard: the kinds, tools and families before G7 are as they were ────────

/**
 * The code before G7: the parent of the commit that added kinds/crm.js
 * (HEAD while G7 is not yet committed), found from the history, so the
 * guard holds wherever G7 lands. Null, with why, where it cannot be read:
 * the guard then says so and is skipped rather than failed.
 */
function baseRev() {
  const git = args => execFileSync('git', ['-C', ROOT].concat(args), { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  let rev;
  try {
    const added = git(['log', '--diff-filter=A', '--format=%H', '--', 'api/lib/mathis-actions/kinds/crm.js']).split('\n').filter(Boolean).pop();
    rev = added ? `${added}^` : 'HEAD';
  } catch (err) { return { rev: null, why: 'git could not be run here' }; }
  try { git(['cat-file', '-e', `${rev}:api/lib/mathis-actions/registry.js`]); } catch (err) {
    return { rev: null, why: `the commit before G7 (${rev}) is not in this clone (a shallow clone?)` };
  }
  return { rev, why: '' };
}
function baseTree(rev) {
  const dir = fs.mkdtempSync(path.join(ROOT, '.g7-base-'));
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
    const X = kinds.KINDS[k];
    return [k, flat({ family: X.family, records: X.records, verb: X.verb, danger: X.danger, tool: X.tool, multi: X.multi || null,
      cardFields: X.cardFields, confirm: typeof X.confirmText })];
  })),
  tools: Object.fromEntries(reg.ROW_TOOLS.map(t => [t.name, flat({ kind: t.kind, family: t.family, verb: t.verb, danger: t.danger, homes: t.homes || t.home,
    description: t.description, oneDescription: t.oneDescription || null, schema: t.schema(['turf', 'paving', 'kiewit', 'mansio']) })])),
  families: kinds.FAMILIES.slice(),
  poTools: reg.TOOLS ? reg.TOOLS.map(t => t.name) : null,
});
async function guard() {
  const { rev, why } = baseRev();
  section(`Guard: every kind, tool and family before G7 is as it was (${rev || 'not readable'})`);
  if (!rev) { console.log(`  - skipped: ${why}; nothing to compare`); return; }
  let dir = null;
  try {
    dir = baseTree(rev);
    const reqBase = p => require(path.join(dir, p));
    const base = summaryOf(reqBase('api/lib/mathis-actions/registry.js'), reqBase('api/lib/mathis-actions/kinds'));
    const now = summaryOf(registry, rowKinds);
    // F0 gave the three Manage Lists tools Manage Lists' Scope of Work (their
    // list's enum entry, and its words after the list's own sentence): as
    // before G7 aside from exactly those.
    const F0 = require(path.join(ROOT, 'api/lib/mathis-actions/kinds/lists.js'));
    for (const n of ['propose_list_entry', 'propose_list_entry_change', 'propose_list_entry_delete']) {
      if (F0.SOW_WORDS && now.tools[n]) now.tools[n] = now.tools[n].split(JSON.stringify(' ' + F0.SOW_WORDS).slice(1, -1)).join('').split(',"scope_of_work"').join('');
    }
    const changedK = Object.keys(base.kinds).filter(k => base.kinds[k] !== now.kinds[k]);
    const addedK = Object.keys(now.kinds).filter(k => !(k in base.kinds));
    ok('every kind before G7 unchanged (family, records, verb, red, tool, multi, card fields)', !changedK.length, changedK);
    ok('…and G7\'s kinds are added (none of them there before)', G7_KINDS.every(k => addedK.includes(k)), addedK);
    const changedT = Object.keys(base.tools).filter(t => base.tools[t] !== now.tools[t]);
    const addedT = Object.keys(now.tools).filter(t => !(t in base.tools));
    ok('every row tool before G7 unchanged (kind, family, homes, description, schema)', !changedT.length, changedT);
    ok('…and G7\'s tools are added', Object.keys(G7_TOOLS).every(t => addedT.includes(t)), addedT);
    ok('the families: those before, then crm', now.families.includes('crm') && !base.families.includes('crm')
      && same(now.families.filter(f => base.families.includes(f)), base.families), now.families);
    ok('the purchase-order tools unchanged', same(now.poTools, base.poTools));

    // The intent reader: every phrase the Mathis suites type reads as before,
    // the families added since aside.
    const baseIntent = reqBase('api/lib/mathis-actions/intent.js');
    const corpus = new Set();
    // G8's template and Scale of Economy suites type phrases its intent reads
    // as G8's on purpose (an SOE entry named by its cost code offers the
    // entry's delete, not the Manage Lists cost-code delete; their own guard
    // holds them): the phrases before them are the ones held here.
    for (const f of fs.readdirSync(path.join(ROOT, 'scripts')).filter(f => /^test-mathis/.test(f) && f.endsWith('.js') && !/crm-kinds/.test(f)
      && !/^test-mathis-templates-kinds-/.test(f))) {
      const t = fs.readFileSync(path.join(ROOT, 'scripts', f), 'utf8');
      if (/^test-mathis-card-lists-/.test(f)) continue;   // F0's: they type its phrases on purpose (its own guard holds them)
      if (/^test-mathis-jobs-kinds-/.test(f)) continue;   // G2's: they type F0's and the CRM's phrases on purpose (G2's guard holds them)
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
    ok('…and the delete kinds before G7 are all still there, G7\'s five added', baseIntent.DELETE_KINDS.every(k => intent.DELETE_KINDS.includes(k))
      && G7_DELETES.every(k => !baseIntent.DELETE_KINDS.includes(k) && intent.DELETE_KINDS.includes(k)));
  } catch (err) {
    ok('the code before G7 could be read for the guard', false, err.message);
  } finally {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
}

const STEPS = [wiring, whoMay, adds, edits, deletes, listValues, stale, idempotent, undoRules, tiers, chat, readers, pages, review, guard];
(async () => {
  try {
    await setUp();
    await seedAll();
    // Each step on its own: one that throws is counted and the next still runs.
    for (const f of (process.env.G7C_ONLY ? process.env.G7C_ONLY.split(',') : STEPS.map(s => s.name))) {
      try { await STEPS.find(s => s.name === f)(); }
      catch (err) { ok(`${f} ran to the end`, false, (err && err.stack || String(err)).split('\n').slice(0, 4).join(' | ')); }
      LE.hooks._beforeWrite = null; stand = null; script = null;
    }
    if (process.env.G7C_TIERS) fs.writeFileSync(process.env.G7C_TIERS, JSON.stringify(TIER_SEEN, null, 1));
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
