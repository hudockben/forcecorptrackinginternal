#!/usr/bin/env node
'use strict';
/**
 * Mathis change cards, G6: several records on one card (PLAN-actions 1.12
 * rule 2), against real Postgres and the pages' own handlers.
 *
 *   PG_TEST_URL=postgres://user:pass@localhost/fct_test node scripts/test-mathis-actions-g6-sql.js
 *
 * The same change to several rows of one job's Procurement sheet, several
 * fuel entries in Fuel Admin, or several Safety Center documents is one card:
 * every record is read again before anything is written, they are written in
 * the card's order, and on the first failure the ones already changed are put
 * back (each only while it is as the card left it). A put-back that fails
 * ends the card "partly done", listing exactly which records are still
 * changed, with Retry undo. A person's card goes onto each of their logins
 * the same way. A year's vacation copy gets an Undo (red, the year typed)
 * that clears only the figures the copy made, while they are unchanged.
 * Never on one card: deletes (each with its own typed name), and kinds a
 * level could not put back (a level 2 adding supplier contacts).
 *
 * Handlers are stubbed (require.cache) only to make one record's write, or
 * one put-back, refuse.
 */

const path   = require('path');
const Module = require('module');
const { Pool } = require('pg');

const ROOT = path.resolve(__dirname, '..');
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'mathis-actions-g6-secret';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://stub/neondb';
process.env.ANTHROPIC_API_KEY = 'sk-ant-test-stub';

const pool = new Pool({ connectionString: URL_, max: 8 });
// Every statement the handlers and Mathis send (the round trips a confirm costs).
const QUERIES = { n: 0 };
const makeSql = c => async (strings, ...values) => {
  QUERIES.n++;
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
const preview  = require(path.join(ROOT, 'api/lib/mathis-actions/preview.js'));
const registry = require(path.join(ROOT, 'api/lib/mathis-actions/registry.js'));
const rowKinds = require(path.join(ROOT, 'api/lib/mathis-actions/kinds'));
const intent   = require(path.join(ROOT, 'api/lib/mathis-actions/intent.js'));
const procHandler  = require(path.join(ROOT, 'api/procurement.js'));
const scHandler    = require(path.join(ROOT, 'api/supplier-contacts.js'));
const fuelHandler  = require(path.join(ROOT, 'api/fuel-submissions.js'));
const sdHandler    = require(path.join(ROOT, 'api/safety-documents.js'));
const empHandler   = require(path.join(ROOT, 'api/employees.js'));
const vacHandler   = require(path.join(ROOT, 'api/vacation.js'));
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

const CO = 'MATHGSIXTEST';
const TOKENS = {};
const IDS = {};
// A Friday. Monday is 12/14.
const TODAY = '2026-12-18';
const NF1 = 'Northfield Park – Field 1';
const RV = 'Riverside Complex';

async function cleanUp() {
  for (const t of ['document_links', 'project_documents', 'fuel_audit_log', 'fuel_submissions', 'safety_documents', 'vacation_allowances', 'employees', 'po_deliveries', 'purchase_orders',
    'daily_tracking', 'record_tombstones', 'record_tombstone_rejects', 'procurement_items', 'supplier_contacts']) {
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

// alex.r is the company admin (Turf admin) and a Safety admin; turf.a a
// second company admin; sam.t Turf level 3; jordan.m Turf level 2; lee.k
// Turf level 1; fadmin Fuel Admin's admin; fuel.e a field login on Fuel
// Submissions; dana.w a Timesheet login whose roster row folds into Dana Whitt.
const PEOPLE = {
  'alex.r':   { roles: { turf: 'admin', paving: 'admin', kiewit: 'admin', safety: 'admin', scheduler: 'admin', timesheet: 'level1' } },
  'sam.t':    { roles: { turf: 'level3', paving: 'level3', safety: 'level3', timesheet: 'level1' } },
  'jordan.m': { roles: { turf: 'level2', paving: 'level2', safety: 'level2', timesheet: 'level1' } },
  'lee.k':    { roles: { turf: 'level1', timesheet: 'level1' } },
  'turf.a':   { roles: { turf: 'admin', safety: 'level1' } },
  'fadmin':   { roles: { fuel_admin: 'admin' } },
  'fuel.e':   { roles: { fuel: 'level1' } },
  'dana.w':   { roles: { timesheet: 'level1' } },
};

const BID = [
  { id: 'b-stone', cost_code: '02-200', sub_code: '10', description: 'Stone Base', quantity: 900, unit: 'TON', unit_cost: 31.25, bid_unit_cost: 31.25, budget: 28125 },
];

async function setUp() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Several Records Co', '{turf,paving,kiewit,safety,scheduler,timesheet,fuel,fuel_admin}')", [CO]);
  for (const [username, p] of Object.entries(PEOPLE)) {
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
                         VALUES ($1, $2, 'x', 'level1', $3, FALSE) RETURNING id`, [username, CO, JSON.stringify(p.roles)]))[0].id;
    IDS[username] = id;
    TOKENS[username] = jwt.sign({ userId: id, username, name: username, companyCode: CO, role: 'level1', divisionRoles: p.roles, isPlatformAdmin: false },
      process.env.JWT_SECRET);
  }
  const blob = (k, v) => q('INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb)', [`${CO}:${k}`, JSON.stringify(v)]);
  await blob('fct_projects_index', ['nf1', 'rv']);
  await blob('fct_project_nf1', { id: 'nf1', 'project-name': NF1, 'job-number': '24-101', bidItems: BID });
  await blob('fct_project_rv', { id: 'rv', 'project-name': RV, 'job-number': '24-118', bidItems: BID });
  await blob('fct_lists', { suppliers: [{ name: 'Northwind Rebar' }, { name: 'Copperline Supply' }, { name: 'Valley Sand Co' }], employees: [] });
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
    headers: { authorization: 'Bearer ' + TOKENS[as || 'alex.r'], 'x-fct-page-rev': '99' } };
  await h(req, res);
  return res;
}
const act = (method, url, body, as) => call(actHandler, method, url, body, as);
const proc = (method, url, body, as) => call(procHandler, method, url, body, as);
const contactsApi = (method, url, body, as) => call(scHandler, method, url, body, as);
const fuelApi = (method, url, body, as) => call(fuelHandler, method, url, body, as);
const sd = (method, url, body, as) => call(sdHandler, method, url, body, as);
const emp = (method, url, body, as) => call(empHandler, method, url, body, as);
const vac = (method, url, body, as) => call(vacHandler, method, url, body, as);
const pool_sql = makeSql(pool);

async function authzOf(user) {
  const payload = await auth.requireAuth({ headers: { authorization: 'Bearer ' + TOKENS[user] } }, fakeRes());
  return mctx.authzFrom(payload);
}
async function newThread(user) {
  return Number((await q("INSERT INTO mathis_threads (company_code, user_id, division) VALUES ($1, $2, 'all') RETURNING id", [CO, IDS[user]]))[0].id);
}
let turnSeq = 0;
const turnId = () => `g6-${Date.now().toString(36)}-${++turnSeq}`;
/** A card proposed from the m18 console (it draws a card of several records) unless o.multi is false. */
async function propose(user, tool, input, o = {}) {
  const authz = await authzOf(user);
  const thread = o.thread || await newThread(user);
  const openNeeds = await actions.store.openNeeds(pool_sql, { companyCode: CO, userId: IDS[user], threadId: thread });
  const out = await actions.propose({
    sql: pool_sql, authz, authorization: 'Bearer ' + TOKENS[user], threadId: thread, turnId: o.turnId || turnId(),
    message: o.message, today: TODAY, attachments: [], openNeeds, multi: o.multi !== false,
  }, tool, input);
  return Object.assign(out, { thread });
}
// The m18 console sends caps ['files', 'multi'] with every POST; an older tab ['files']
// (m13 to m17: the pushed file preview's m16 and site plan's m17 among them).
const M18 = ['files', 'multi'];
const confirm = (user, card, extra, caps) => act('POST', '/api/ai/mathis-actions', Object.assign({ op: 'confirm', id: card.id, thread: card.thread, caps: caps || M18 }, extra || {}), user);
const undo = (user, card, caps) => act('POST', '/api/ai/mathis-actions', { op: 'undo', id: card.id, thread: card.thread, caps: caps || M18 }, user);
const cancel = (user, card, caps) => card ? act('POST', '/api/ai/mathis-actions', { op: 'cancel', id: card.id, thread: card.thread, caps: caps || M18 }, user) : null;
async function logOf(id) { return q('SELECT event, seq, user_id, username, division, detail FROM mathis_action_log WHERE action_id = $1 ORDER BY id', [id]); }
const eventsOf = async id => (await logOf(id)).map(e => e.event);
const countOf = (events, name) => events.filter(e => e === name).length;
async function itemsOf(cardId) { return q('SELECT * FROM mathis_action_items WHERE action_id = $1 ORDER BY seq', [cardId]); }
async function setRoles(user, roles) { await q('UPDATE users SET division_roles = $1 WHERE id = $2', [JSON.stringify(roles), IDS[user]]); }
const blockRow = (card, key) => (card.blocks || []).flatMap(b => b.rows || []).find(r => r.key === key) || null;
const sectionText = (card, key) => flat(((card.sections || []).find(s => s.key === key) || {}).items || []);
const linesOf = card => flat((card && card.result && card.result.lines) || []);
const MONEY = /\$|unit_cost|budget|pay rate|wage/i;
// The card limits (60 an hour) count a login's own proposals.
async function fresh() {
  await q(`UPDATE mathis_action_log SET created_at = created_at - INTERVAL '2 hours'
           WHERE company_code = $1 AND event IN ('proposed', 'confirmed', 'refused', 'stale')`, [CO]);
}

/** The clock moved on: every time a card and its records keep (made, confirmed, finished, each record's save) set back. */
async function ageCard(id, interval) {
  await q(`UPDATE mathis_actions SET created_at = created_at - $2::interval, confirmed_at = confirmed_at - $2::interval,
             finished_at = finished_at - $2::interval, expires_at = expires_at - $2::interval WHERE id = $1`, [id, interval]);
  await q(`UPDATE mathis_action_items SET result = jsonb_set(result, '{at}', to_jsonb(((result->>'at')::timestamptz - $2::interval)::text))
             WHERE action_id = $1 AND result ? 'at'`, [id, interval]);
}
/** The three Riverside rows' SCA status set straight on the sheet (alex.r), whatever it is now. */
async function rvScaTo(v) {
  for (const r of (await rowsOf('rv')).filter(x => RV3.includes(x.description) && x.sca_status !== v)) {
    await proc('PATCH', `/api/procurement?division=turf&id=${r.id}`, { fields: { sca_status: v }, expect: { sca_status: r.sca_status } }, 'alex.r');
  }
}

/** Two one-record builder answers as one card of two records (as a builder that tried to would). */
function asOneCard(a, z) {
  if (!a || !a.card) return a;
  if (!z || !z.card) return z;
  return Object.assign({}, a, { items: a.items.concat(z.items) });
}

/** Swap a page's handler for one that refuses some calls (`refuse(req)` true), the rest passed through. */
function stub(rel, refuse, answer) {
  const p = require.resolve(path.join(ROOT, rel));
  const real = require.cache[p].exports;
  const fake = async (req, res) => {
    if (refuse(req)) return res.status((answer && answer.status) || 403).json((answer && answer.body) || { error: 'Stubbed: this record is locked.' });
    return real(req, res);
  };
  Object.assign(fake, real);
  require.cache[p].exports = fake;
  return () => { require.cache[p].exports = real; };
}

// ── The pages' own reads ────────────────────────────────────────────────────
async function rowsOf(project) {
  const r = await proc('GET', `/api/procurement?division=turf&project_id=${project}&include_deleted=1`);
  return (r.body && r.body.items) || [];
}
async function rowNamed(project, description) { return (await rowsOf(project)).find(r => r.description === description) || null; }
async function addRow(project, item, as) {
  const r = await proc('POST', '/api/procurement?division=turf', { item: Object.assign({ project_id: project }, item) }, as);
  return r.body && r.body.item;
}
const RV3 = ['Turf Nails', 'Seam Tape', 'Infill Sand'];
async function rvCells(key) {
  const rows = await rowsOf('rv');
  return RV3.map(n => { const r = rows.find(x => x.description === n); return r ? r[key] : undefined; });
}
async function contactsNow() { return ((await contactsApi('GET', '/api/supplier-contacts?division=turf')).body || {}).contacts || []; }
const FUEL_OPTS = require(path.join(ROOT, 'api/lib/fuel-options.js'));
const BULK = FUEL_OPTS.FUEL_CARDS.find(c => /bulk/i.test(c));
const FULL = (date, truck, gallons) => ({ work_date: date, employee_username: 'fuel.e', fuel_card: BULK, fuel_type: 'Diesel',
  mileage: 120500, truck_number: truck, beginning_meter: 0, ending_meter: 0, gallons, fueling_site: 'Shop yard', city_fueled: 'Millbrook', state: 'PA', tank_number: 2 });
async function fuelEntry(body, o = {}) {
  const r = await fuelApi('POST', '/api/fuel-submissions', body, 'fuel.e');
  if (!(r.statusCode === 200 && r.body.entry)) throw new Error(`could not save a fuel entry: ${r.statusCode} ${flat(r.body)}`);
  const id = Number(r.body.entry.id);
  const s = await fuelApi('POST', `/api/fuel-submissions?action=submit&id=${id}`, {}, 'fuel.e');
  if (s.statusCode !== 200) throw new Error(`could not submit ${id}: ${flat(s.body)}`);
  if (o.approve) {
    const a = await fuelApi('POST', `/api/fuel-submissions?action=approve&id=${id}`, {}, 'fadmin');
    if (a.statusCode !== 200) throw new Error(`could not approve ${id}: ${flat(a.body)}`);
  }
  return id;
}
async function fuelRow(id) { return (await q('SELECT * FROM fuel_submissions WHERE id = $1', [id]))[0] || null; }
async function fuelAudit(id) { return q('SELECT action, user_id FROM fuel_audit_log WHERE company_code = $1 AND entry_id = $2 ORDER BY id', [CO, id]); }
async function docNow(id) { return (await q('SELECT * FROM safety_documents WHERE id = $1', [id]))[0] || null; }
async function empRows(names) {
  return q('SELECT name, phone, email, supervisor_name, is_driver FROM employees WHERE company_code = $1 AND name = ANY($2::text[]) ORDER BY name', [CO, names]);
}
async function vacTab(year) { return ((await vac('GET', `/api/vacation?year=${year}`)).body || {}).people || []; }
async function hoursIn(year) {
  const t = await vacTab(year);
  return Object.fromEntries(t.filter(x => x.hours != null).map(x => [x.username, x.hours]));
}

const FUEL = {};

async function seed() {
  const rows = [
    ['nf1', { id: 'pi-rebar', description: 'Rebar #4', quantity: 200, unit: 'EA', vendor: 'Northwind Rebar', cost_code: '02-200', sub_code: '10' }],
    ['nf1', { id: 'pi-mesh', description: 'Wire Mesh', quantity: 60, unit: 'EA', vendor: 'Northwind Rebar', cost_code: '02-200', sub_code: '10' }],
    ['rv', { id: 'pi-nails', description: 'Turf Nails', quantity: 3000, unit: 'EA', vendor: 'Copperline Supply', cost_code: '05-100', sub_code: '10', quote_number: 'CQ-77' }],
    ['rv', { id: 'pi-tape', description: 'Seam Tape', quantity: 40, unit: 'ROLL', vendor: 'Copperline Supply', cost_code: '05-100', sub_code: '10', quote_number: 'CQ-77' }],
    ['rv', { id: 'pi-sand', description: 'Infill Sand', quantity: 90, unit: 'TON', vendor: 'Valley Sand Co', cost_code: '05-100', sub_code: '20', quote_number: 'VS-12' }],
  ];
  for (const [project, item] of rows) {
    const made = await addRow(project, item, 'alex.r');
    if (!made) ok(`(setup) row ${item.description}`, false);
  }
  ok('(setup) the rows: two on Northfield, three on Riverside, every SCA Pending', (await rowsOf('nf1')).length === 2
    && flat(await rvCells('sca_status')) === '["Pending","Pending","Pending"]', await rvCells('sca_status'));

  // Fuel: three submitted fill-ups to approve, two approved to balance.
  FUEL.a = await fuelEntry(FULL('2026-12-14', 412, 41));
  FUEL.b = await fuelEntry(FULL('2026-12-15', 415, 38));
  FUEL.c = await fuelEntry(FULL('2026-12-16', 418, 52));
  FUEL.d = await fuelEntry(FULL('2026-12-10', 420, 33), { approve: true });
  FUEL.e = await fuelEntry(FULL('2026-12-11', 421, 29), { approve: true });
  ok('(setup) three submitted fill-ups, two approved', (await fuelRow(FUEL.a)).status === 'submitted' && (await fuelRow(FUEL.d)).status === 'approved');

  // Safety Center documents.
  const doc = (id, title, week) => q(`INSERT INTO safety_documents (id, company_code, title, week_of, filename, storage_key, uploaded_by)
    VALUES ($1, $2, $3, $4, $5, $6, 'alex.r')`, [id, CO, title, week, `${id}.pdf`, `${CO}/${id}`]);
  await doc('sd-ladder', 'Ladder Safety', '2026-12-14');
  await doc('sd-heat', 'Heat Stress Talk', '2026-12-07');
  await doc('sd-trench', 'Trench Safety', '2026-11-30');

  // The roster: Dana Whitt, and the login dana.w's own row that folds into her.
  const person = (name, o) => q(`INSERT INTO employees (company_code, name, phone, email, supervisor_name, is_supervisor, is_driver, active, sort_order)
                                 VALUES ($1, $2, $3, $4, $5, FALSE, $6, TRUE, $7)`, [CO, name, o.phone || null, o.email || null, o.sup || null, Boolean(o.driver), o.order || 0]);
  await person('Sam Ortiz', { phone: '555-0101', order: 1 });
  await person('Dana Whitt', { email: 'dana@crew.example', order: 2 });
  await person('dana.w', { phone: '555-0199', driver: true, order: 3 });

  // Vacation: 2026 figures for alex.r, sam.t and jordan.m; lee.k has 2027 already.
  for (const [u, y, h] of [['alex.r', 2026, 16], ['sam.t', 2026, 40], ['jordan.m', 2026, 80], ['lee.k', 2026, 40], ['lee.k', 2027, 24]]) {
    const r = await vac('PUT', `/api/vacation?user_id=${IDS[u]}&year=${y}`, { hours: h });
    if (r.statusCode !== 200) ok(`(setup) ${u} ${y}`, false, r.body);
  }
}

// ── Procurement: several rows of one job ────────────────────────────────────

const SCA_MSG = `set the SCA status on the Turf Nails, Seam Tape and Infill Sand rows on ${RV} to Executed`;
const SCA_IN = { job: RV, rows: RV3, set: { sca_status: 'Executed' } };

async function rowsDone() {
  section('Procurement: one card for three rows, confirmed (level 2, as the sheet)');
  await fresh();
  const p = await propose('jordan.m', 'propose_procurement_row_change', SCA_IN, { message: SCA_MSG });
  ok('one card of three rows: the job said once, each row its own block', p.card && p.card.kind === 'procurement.row.edit' && p.card.status === 'proposed'
    && /Edit 3 Procurement rows/.test(p.card.title) && /Riverside/.test(p.card.summary || '') && (p.card.blocks || []).length === 3, p.error || p.card);
  if (!p.card) return;
  ok('  it says all or nothing, and shows no bid money', /All or nothing/i.test(sectionText(p.card, 'afterwards')) && !MONEY.test(flat(p.card)), p.card.sections);
  const its = await itemsOf(p.card.id);
  ok('  three items in the card\'s order, each its own PATCH with its own expect', its.length === 3
    && flat(its.map(i => i.record_id)) === '["pi-nails","pi-tape","pi-sand"]'
    && its.every(i => i.request.call.method === 'PATCH' && i.request.call.query.id === i.record_id && i.request.call.body.expect.sca_status === 'Pending'
      && i.request.call.body.fields.sca_status === 'Executed'), its.map(i => i.request.call));
  const [c1, c2] = await Promise.all([confirm('jordan.m', p.card), confirm('jordan.m', p.card)]);
  const ev = await eventsOf(p.card.id);
  ok('two confirms at once: both answer done, each row written once', c1.body.card && c1.body.card.status === 'done' && c2.body.card && c2.body.card.status === 'done'
    && countOf(ev, 'executed') === 3 && countOf(ev, 'confirmed') === 1 && countOf(ev, 'done') === 1, [ev, c1.statusCode, c2.statusCode, c2.body]);
  ok('  read back through the sheet: all three Executed', flat(await rvCells('sca_status')) === '["Executed","Executed","Executed"]', await rvCells('sca_status'));
  const res = c1.body.card.result || {};
  ok('  the result says all three changed, one line each, and offers one Undo', /all 3 rows changed/.test(res.message || '') && (res.lines || []).length === 3
    && res.undo && res.undo.offered, res);
  const log = await logOf(p.card.id);
  const ex = log.filter(e => e.event === 'executed');
  ok('  the log: one executed row per record, its seq, the handler, jordan.m confirming, under Turf',
    flat(ex.map(e => e.seq)) === '[1,2,3]' && ex.every(e => e.detail.handler === 'procurement' && e.detail.method === 'PATCH' && e.detail.confirmer === 'jordan.m'
      && e.division === 'turf'), ex);
  const u = await undo('jordan.m', p.card);
  ok('Undo: one card putting the three back', u.statusCode === 200 && u.body.card && u.body.card.kind === 'procurement.row.edit' && /^Undo:/.test(u.body.card.title)
    && (await itemsOf(u.body.card.id)).length === 3, u.body);
  const uc = u.body.card ? await confirm('jordan.m', u.body.card) : null;
  ok('  and its confirm puts all three back to Pending', uc && uc.body.card.status === 'done' && flat(await rvCells('sca_status')) === '["Pending","Pending","Pending"]',
    [uc && uc.body, await rvCells('sca_status')]);
  const old = await propose('jordan.m', 'propose_procurement_row_change', { job: RV, rows: ['Turf Nails', 'Seam Tape'], set: { sca_status: 'Executed' } },
    { message: SCA_MSG, multi: false });
  ok('an older console (no "multi"): no card of several rows, told to reload or ask one per card', !old.card && /cannot show a card of several records/.test(old.error || ''),
    old.error || old.card);
  const one = await propose('jordan.m', 'propose_procurement_row_change', { job: RV, rows: ['Turf Nails'], set: { sca_status: 'Executed' } }, { message: SCA_MSG });
  ok('one row in the list: the one-row card as before', one.card && (await itemsOf(one.card.id)).length === 1 && /Edit a Procurement row/.test(one.card.title), one.error || one.card);
  if (one.card) await cancel('jordan.m', one.card);
  const dup = await propose('jordan.m', 'propose_procurement_row_change', { job: RV, rows: ['Turf Nails', 'Turf Nails'], set: { sca_status: 'Executed' } }, { message: SCA_MSG });
  ok('the same row twice: no card', !dup.card && /named twice/.test(dup.error || ''), dup.error || dup.card);
  const lv1 = await propose('lee.k', 'propose_procurement_row_change', SCA_IN, { message: SCA_MSG });
  ok('level 1: no card', !lv1.card && lv1.error, lv1.error || lv1.card);
}

async function rowsStale() {
  section('Procurement: the 2nd row changed between propose and confirm');
  await fresh();
  const p = await propose('jordan.m', 'propose_procurement_row_change', { job: RV, rows: RV3, set: { quote_number: 'Q-900' } },
    { message: `set the quote # on the Turf Nails, Seam Tape and Infill Sand rows on ${RV} to Q-900` });
  ok('(setup) a card of three rows', p.card && (await itemsOf(p.card.id)).length === 3, p.error || p.card);
  if (!p.card) return;
  const pg = await proc('PATCH', '/api/procurement?division=turf&id=pi-tape', { fields: { unit: 'BOX' }, expect: { unit: 'ROLL' } }, 'sam.t');
  ok('(setup) Seam Tape\'s unit changed on the sheet meanwhile', pg.statusCode === 200, pg.body);
  const c = await confirm('jordan.m', p.card);
  ok('the confirm: stale at the read before writing, Seam Tape named', c.statusCode === 409 && c.body.card.status === 'stale'
    && /Seam Tape/.test(c.body.card.result.message || ''), c.body);
  ok('  nothing written: no row has the new quote, none was executed', flat(await rvCells('quote_number')) === '["CQ-77","CQ-77","VS-12"]'
    && countOf(await eventsOf(p.card.id), 'executed') === 0, [await rvCells('quote_number'), await eventsOf(p.card.id)]);
  const next = c.body.next;
  ok('  the card made again: three rows, Seam Tape as it is now', next && next.status === 'proposed' && (await itemsOf(next.id)).length === 3
    && (await itemsOf(next.id))[1].before.unit === 'BOX', next);
  const nc = next ? await confirm('jordan.m', next) : null;
  ok('  and it confirms', nc && nc.body.card.status === 'done' && flat(await rvCells('quote_number')) === '["Q-900","Q-900","Q-900"]', nc && nc.body);
}

const lockSand = req => req.method === 'PATCH' && req.query && req.query.id === 'pi-sand';
const SAND_LOCKED = { status: 403, body: { error: 'Stubbed: Infill Sand is locked by the office.' } };

async function rowsRefused() {
  section('Procurement: the 3rd row refused at the confirm (stubbed): rows 1 and 2 put back, the card refused');
  await fresh();
  const p = await propose('jordan.m', 'propose_procurement_row_change', SCA_IN, { message: SCA_MSG });
  ok('(setup) a card of three rows', p.card && (await itemsOf(p.card.id)).length === 3, p.error || p.card);
  if (!p.card) return;
  const lift = stub('api/procurement.js', lockSand, SAND_LOCKED);
  let c;
  try { c = await confirm('jordan.m', p.card); } finally { lift(); }
  const card = c.body.card || {};
  ok('refused, with the handler\'s reason', c.statusCode === 403 && card.status === 'refused' && /Infill Sand could not be changed: Stubbed: Infill Sand is locked/.test(card.result.message || ''),
    c.body);
  ok('  the card says rows 1 and 2 were changed and put back, and nothing is changed now', /Turf Nails and Seam Tape were changed and then put back/.test(card.result.message || '')
    && /Nothing of this card is changed now/.test(card.result.message || ''), card.result);
  ok('  its lines: changed then put back, not changed', /Changed, then put back: Turf Nails and Seam Tape/.test(linesOf(card)) && /Not changed: Infill Sand/.test(linesOf(card)),
    card.result && card.result.lines);
  ok('  read back: all three Pending again', flat(await rvCells('sca_status')) === '["Pending","Pending","Pending"]', await rvCells('sca_status'));
  ok('  the two rows written twice are named as touched, so open pages read them again', card.result.touched
    && flat((card.result.touched.ids || []).slice().sort()) === '["pi-nails","pi-tape"]', card.result.touched);
  const log = await logOf(p.card.id);
  ok('  the log: two executed, the 3rd refused, two put back (newest first), the card refused', countOf(log.map(e => e.event), 'executed') === 2
    && log.some(e => e.event === 'item_refused' && e.seq === 3) && flat(log.filter(e => e.event === 'put_back').map(e => e.seq)) === '[2,1]'
    && countOf(log.map(e => e.event), 'refused') === 1, log.map(e => [e.event, e.seq]));
  const its = await itemsOf(p.card.id);
  ok('  the items: undone, undone, refused', flat(its.map(i => i.status)) === '["undone","undone","refused"]', its.map(i => i.status));
  const nu = await undo('jordan.m', p.card);
  ok('  no Undo on a refused card', nu.statusCode === 409, nu.body);
  ok('  and it is not offered a Retry', !(card.result.undo && card.result.undo.retry), card.result.undo);
}

async function rowsPartial() {
  section('Procurement: the 3rd row refused and row 2\'s put-back refused too (stubbed): partly done, Retry undo');
  await fresh();
  const p = await propose('jordan.m', 'propose_procurement_row_change', SCA_IN, { message: SCA_MSG });
  ok('(setup) a card of three rows', p.card && (await itemsOf(p.card.id)).length === 3, p.error || p.card);
  if (!p.card) return;
  // Infill Sand refuses; Seam Tape takes the change but refuses being set back to Pending.
  const tapeBack = req => req.method === 'PATCH' && req.query && req.query.id === 'pi-tape' && req.body && req.body.fields && req.body.fields.sca_status === 'Pending';
  let lift = stub('api/procurement.js', req => lockSand(req) || tapeBack(req), SAND_LOCKED);
  let c;
  try { c = await confirm('jordan.m', p.card); } finally { lift(); }
  const card = c.body.card || {};
  ok('partly done (409), saying which is still changed', c.statusCode === 409 && card.status === 'partial'
    && /Seam Tape could not be put back and is still changed; Turf Nails was put back/.test(card.result.message || ''), c.body);
  ok('  exact lists: still changed (why), changed then put back, not changed', /Still changed: Seam Tape \(not put back: /.test(linesOf(card))
    && /Changed, then put back: Turf Nails"/.test(linesOf(card)) && /Not changed: Infill Sand/.test(linesOf(card)), card.result && card.result.lines);
  ok('  Retry undo offered for Seam Tape', card.result.undo && card.result.undo.offered && card.result.undo.retry === true
    && /Retry undo puts back Seam Tape/.test(card.result.undo.note || ''), card.result.undo);
  ok('  read back: Seam Tape Executed, the other two Pending', flat(await rvCells('sca_status')) === '["Pending","Executed","Pending"]', await rvCells('sca_status'));
  ok('  touched the Procurement sheet, so open pages read it again', card.result.touched && card.result.touched.kind, card.result);
  const its = await itemsOf(p.card.id);
  ok('  the items: undone, still done, refused', flat(its.map(i => i.status)) === '["undone","done","refused"]', its.map(i => i.status));
  const statusLine = actions.execute.statusLines(await actions.store.threadRows(pool_sql, { companyCode: CO, userId: IDS['jordan.m'], threadId: p.thread }));
  ok('  the model is told the card is partly done', statusLine.some(l => /partly done/.test(l)), statusLine);

  const oldTab = await undo('jordan.m', p.card, ['files']);
  ok('Retry undo from an older tab: refused, reload', oldTab.statusCode === 409 && /out of date: reload the page/.test(oldTab.body.error || '')
    && flat(await rvCells('sca_status')) === '["Pending","Executed","Pending"]', oldTab.body);
  lift = stub('api/procurement.js', tapeBack);
  let still;
  try { still = await undo('jordan.m', p.card); } finally { lift(); }
  ok('Retry undo while the put-back is still refused: still partly done, Retry offered again', still.statusCode === 409 && still.body.card.status === 'partial'
    && still.body.card.result.undo.retry === true && flat(await rvCells('sca_status')) === '["Pending","Executed","Pending"]', still.body);
  const r = await undo('jordan.m', p.card);
  ok('the stub lifted, Retry undo: Seam Tape put back, the card refused with nothing changed now', r.statusCode === 200 && r.body.card.status === 'refused'
    && /Nothing of this card is changed now/.test(r.body.card.result.message || '') && flat(await rvCells('sca_status')) === '["Pending","Pending","Pending"]', r.body);
  const ev = await eventsOf(p.card.id);
  ok('  the log: two retries, Seam Tape put back once', countOf(ev, 'retry_undo') === 2 && (await logOf(p.card.id)).filter(e => e.event === 'put_back' && e.seq === 2).length === 1, ev);
  const again = await undo('jordan.m', p.card);
  ok('  Retry again: nothing to undo', again.statusCode === 409, again.body);
}

async function rowsChangedSince() {
  section('Procurement: Undo of a card of three rows, one changed since');
  await fresh();
  const p = await propose('jordan.m', 'propose_procurement_row_change', { job: RV, rows: RV3, set: { lead_time_days: 14 } },
    { message: `set the lead time on the Turf Nails, Seam Tape and Infill Sand rows on ${RV} to 14 days` });
  const c = p.card ? await confirm('jordan.m', p.card) : null;
  ok('(setup) three lead times set', c && c.body.card.status === 'done' && flat(await rvCells('lead_time_days')) === '[14,14,14]', [p.error, c && c.body, await rvCells('lead_time_days')]);
  if (!c) return;
  await proc('PATCH', '/api/procurement?division=turf&id=pi-nails', { fields: { lead_time_days: 21 }, expect: { lead_time_days: 14 } }, 'sam.t');
  const u = await undo('jordan.m', p.card);
  ok('Undo refused as a whole: Turf Nails changed since', u.statusCode === 409 && /Turf Nails changed since, so Undo is no longer offered/.test(u.body.error || ''), u.body);
  ok('  nothing put back', flat(await rvCells('lead_time_days')) === '[21,14,14]', await rvCells('lead_time_days'));
  const oldTab = await undo('jordan.m', p.card, ['files']);
  ok('  Undo from an older tab: refused, reload', oldTab.statusCode === 409 && /out of date/.test(oldTab.body.error || ''), oldTab.body);
}

async function rowsOldConsole() {
  section('Procurement: a card of several rows confirmed from an older tab');
  await fresh();
  const p = await propose('jordan.m', 'propose_procurement_row_change', { job: RV, rows: ['Turf Nails', 'Seam Tape'], set: { sca_status: 'Executed' } }, { message: SCA_MSG });
  ok('(setup) a card of two rows', p.card && (await itemsOf(p.card.id)).length === 2, p.error || p.card);
  if (!p.card) return;
  const c = await confirm('jordan.m', p.card, null, ['files']);
  ok('refused (409), reload; nothing written, the card still open', c.statusCode === 409 && /out of date: reload the page/.test(c.body.error || '')
    && c.body.card.status === 'proposed' && flat(await rvCells('sca_status')) === '["Pending","Pending","Pending"]', c.body);
  const n = await confirm('jordan.m', p.card);
  ok('  confirmed from the m18 console: done', n.body.card && n.body.card.status === 'done' && flat(await rvCells('sca_status')) === '["Executed","Executed","Pending"]', n.body);
  const u = await undo('jordan.m', p.card);
  const uc = u.body.card ? await confirm('jordan.m', u.body.card) : null;
  ok('  (Undo puts them back)', uc && uc.body.card.status === 'done' && flat(await rvCells('sca_status')) === '["Pending","Pending","Pending"]', uc && uc.body);
}

async function rowsInterrupted() {
  section('Procurement: a server error on row 2 after row 1 landed');
  await fresh();
  const p = await propose('jordan.m', 'propose_procurement_row_change', { job: RV, rows: RV3, set: { sca_status: 'Executed' } }, { message: SCA_MSG });
  if (!p.card) { ok('(setup) a card', false, p.error); return; }
  // Seam Tape's PATCH throws a server error the first time; nothing of it lands.
  const lift = stub('api/procurement.js', req => req.method === 'PATCH' && req.query.id === 'pi-tape', { status: 500, body: { error: 'Database error' } });
  let c;
  try { c = await confirm('jordan.m', p.card); } finally { lift(); }
  ok('a server error on row 2 with row 1 landed: row 1 put back, the card refused, nothing changed now', c.body.card && c.body.card.status === 'refused'
    && /Turf Nails was changed and then put back/.test(c.body.card.result.message || '') && flat(await rvCells('sca_status')) === '["Pending","Pending","Pending"]', c.body);
}

/** A confirm whose request died after row 1 landed: the card left executing, Turf Nails saved by the page. */
async function stuckAfterRow1(card) {
  const pg = await proc('PATCH', '/api/procurement?division=turf&id=pi-nails', { fields: { sca_status: 'Executed' }, expect: { sca_status: 'Pending' } }, 'jordan.m');
  await q(`UPDATE mathis_actions SET status = 'executing', attempts = 1, confirmed_at = NOW() - INTERVAL '10 minutes' WHERE id = $1`, [card.id]);
  return pg.statusCode === 200;
}

async function rowsStuck() {
  section('Procurement: a confirm cut short after row 1, read back by the sweep; Confirm again finishes the rest');
  await fresh();
  const own = { companyCode: CO, userId: IDS['jordan.m'] };
  const p = await propose('jordan.m', 'propose_procurement_row_change', SCA_IN, { message: SCA_MSG });
  ok('(setup) a card of three rows, cut short after Turf Nails', p.card && await stuckAfterRow1(p.card), p.error || p.card);
  if (!p.card) return;
  await actions.execute.settleStuck(pool_sql, Object.assign({ threadId: p.thread }, own), await authzOf('jordan.m'));
  let row = (await q('SELECT status, card FROM mathis_actions WHERE id = $1', [p.card.id]))[0];
  ok('the card reads back interrupted: 1 of the 3 rows saved, Confirm again or Cancel', row.status === 'interrupted'
    && /1 of the 3 rows was saved before the attempt stopped/.test(row.card.result.message || '') && /Still changed: Turf Nails/.test(flat(row.card.result.lines)), row);
  const c = await confirm('jordan.m', p.card);
  ok('  Confirm again: the other two saved, Turf Nails not sent twice; done', c.body.card && c.body.card.status === 'done'
    && flat(await rvCells('sca_status')) === '["Executed","Executed","Executed"]' && countOf(await eventsOf(p.card.id), 'executed') === 2, [c.body, await eventsOf(p.card.id)]);
  const u = await undo('jordan.m', p.card);
  const uc = u.body.card ? await confirm('jordan.m', u.body.card) : null;
  ok('  Undo puts all three back, Turf Nails included', uc && uc.body.card.status === 'done' && flat(await rvCells('sca_status')) === '["Pending","Pending","Pending"]',
    [u.body, uc && uc.body]);

  section('Procurement: a confirm cut short after row 1; Cancel puts Turf Nails back');
  await fresh();
  const p2 = await propose('jordan.m', 'propose_procurement_row_change', SCA_IN, { message: SCA_MSG });
  ok('(setup) cut short after Turf Nails, read back interrupted', p2.card && await stuckAfterRow1(p2.card), p2.error || p2.card);
  if (!p2.card) return;
  await actions.execute.settleStuck(pool_sql, Object.assign({ threadId: p2.thread }, own), await authzOf('jordan.m'));
  const oldTab = await cancel('jordan.m', p2.card, ['files']);
  ok('Cancel from an older tab: refused, reload; Turf Nails still saved', oldTab.statusCode === 409 && /out of date/.test(oldTab.body.error || '')
    && flat(await rvCells('sca_status')) === '["Executed","Pending","Pending"]', oldTab.body);
  const x = await cancel('jordan.m', p2.card);
  ok('Cancel: Turf Nails put back, the card cancelled, saying so', x.statusCode === 200 && x.body.card.status === 'cancelled'
    && /Cancelled: Turf Nails had been saved and was put back/.test(x.body.card.result.message || '')
    && flat(await rvCells('sca_status')) === '["Pending","Pending","Pending"]', x.body);
  const again = await confirm('jordan.m', p2.card);
  ok('  a confirm after it: nothing written, the rows stay Pending', (again.body.card && again.body.card.status === 'cancelled')
    && flat(await rvCells('sca_status')) === '["Pending","Pending","Pending"]', [again.statusCode, again.body && again.body.card && again.body.card.status]);
}

async function rowsLate() {
  section('Procurement: an interrupted card cancelled three days later never puts back what it saved then');
  await fresh();
  const own = { companyCode: CO, userId: IDS['jordan.m'] };
  const p = await propose('jordan.m', 'propose_procurement_row_change', SCA_IN, { message: SCA_MSG });
  ok('(setup) cut short after Turf Nails, read back interrupted', p.card && await stuckAfterRow1(p.card), p.error || p.card);
  if (!p.card) return;
  await actions.execute.settleStuck(pool_sql, Object.assign({ threadId: p.thread }, own), await authzOf('jordan.m'));
  await ageCard(p.card.id, '3 days');
  const x = await cancel('jordan.m', p.card);
  const xr = (x.body.card && x.body.card.result) || {};
  ok('Cancel three days on: Turf Nails left as saved, the card partly done, saying why, no Retry undo', flat(await rvCells('sca_status')) === '["Executed","Pending","Pending"]'
    && x.body.card.status === 'partial' && /Still changed: Turf Nails \(not put back: it was saved more than 24 hours ago/.test(linesOf(x.body.card))
    && !(xr.undo && xr.undo.offered) && /cannot be put back from chat/.test((xr.undo && xr.undo.note) || ''), [x.statusCode, xr, await rvCells('sca_status')]);
  await rvScaTo('Pending');

  section('Procurement: the same, Confirm again three days later after Seam Tape changed');
  await fresh();
  const p2 = await propose('jordan.m', 'propose_procurement_row_change', SCA_IN, { message: SCA_MSG });
  ok('(setup) cut short after Turf Nails, read back interrupted', p2.card && await stuckAfterRow1(p2.card), p2.error || p2.card);
  if (!p2.card) return;
  await actions.execute.settleStuck(pool_sql, Object.assign({ threadId: p2.thread }, own), await authzOf('jordan.m'));
  await ageCard(p2.card.id, '3 days');
  await proc('PATCH', '/api/procurement?division=turf&id=pi-tape', { fields: { unit: 'BOX' }, expect: { unit: 'ROLL' } }, 'sam.t');
  const c2 = await confirm('jordan.m', p2.card);
  ok('Seam Tape stale: nothing more saved, Turf Nails (saved 3 days ago) left as it is, said so', flat(await rvCells('sca_status')) === '["Executed","Pending","Pending"]'
    && c2.body.card.status === 'partial' && /Still changed: Turf Nails \(not put back: it was saved more than 24 hours ago/.test(linesOf(c2.body.card))
    && !c2.body.card.result.undo.offered, [c2.statusCode, c2.body.card && c2.body.card.result, await rvCells('sca_status')]);
  await proc('PATCH', '/api/procurement?division=turf&id=pi-tape', { fields: { unit: 'ROLL' }, expect: { unit: 'BOX' } }, 'sam.t');
  await rvScaTo('Pending');

  section('Procurement: Confirm again three days later finishes the rest; no Undo of what was saved three days ago');
  await fresh();
  const p3 = await propose('jordan.m', 'propose_procurement_row_change', SCA_IN, { message: SCA_MSG });
  ok('(setup) cut short after Turf Nails, read back interrupted', p3.card && await stuckAfterRow1(p3.card), p3.error || p3.card);
  if (!p3.card) return;
  await actions.execute.settleStuck(pool_sql, Object.assign({ threadId: p3.thread }, own), await authzOf('jordan.m'));
  await ageCard(p3.card.id, '3 days');
  const c3 = await confirm('jordan.m', p3.card);
  ok('done: the other two saved now', c3.body.card && c3.body.card.status === 'done' && flat(await rvCells('sca_status')) === '["Executed","Executed","Executed"]', c3.body);
  ok('  its Undo is not offered: Turf Nails was saved more than 24 hours ago', c3.body.card && !c3.body.card.result.undo.offered
    && /24 hours from when the records were saved/.test(c3.body.card.result.undo.note || ''), c3.body.card && c3.body.card.result.undo);
  const u3 = await undo('jordan.m', p3.card);
  ok('  and Undo pressed anyway is refused, nothing put back', u3.statusCode === 409 && /time is up for Turf Nails/.test(u3.body.error || '')
    && flat(await rvCells('sca_status')) === '["Executed","Executed","Executed"]', u3.body);
  await rvScaTo('Pending');

  section('Procurement: Retry undo 25 hours after the record was saved leaves it, saying why');
  await fresh();
  const p4 = await propose('jordan.m', 'propose_procurement_row_change', SCA_IN, { message: SCA_MSG });
  if (!p4.card) { ok('(setup) a card', false, p4.error); return; }
  const tapeBack = req => req.method === 'PATCH' && req.query && req.query.id === 'pi-tape' && req.body && req.body.fields && req.body.fields.sca_status === 'Pending';
  const lift = stub('api/procurement.js', req => lockSand(req) || tapeBack(req), SAND_LOCKED);
  let c4;
  try { c4 = await confirm('jordan.m', p4.card); } finally { lift(); }
  ok('(setup) partly done: Seam Tape still changed, Retry undo offered', c4.body.card && c4.body.card.status === 'partial' && c4.body.card.result.undo.retry
    && Date.parse(c4.body.card.result.undo.until) <= Date.now() + 24 * 3600e3 + 60e3, c4.body);
  await ageCard(p4.card.id, '25 hours');
  const r4 = await undo('jordan.m', p4.card);
  ok('Retry undo: Seam Tape not put back (saved more than 24 hours ago), the card still partly done, no Retry now', flat(await rvCells('sca_status')) === '["Pending","Executed","Pending"]'
    && r4.body.card && r4.body.card.status === 'partial' && !r4.body.card.result.undo.offered
    && /Still changed: Seam Tape \(not put back: it was saved more than 24 hours ago/.test(linesOf(r4.body.card)), [r4.statusCode, r4.body]);
  await rvScaTo('Pending');
}

async function undoOfUndo() {
  section('Procurement: an Undo card that fails part way and puts its rows back leaves the change\'s own Undo offered');
  await fresh();
  const p = await propose('jordan.m', 'propose_procurement_row_change', SCA_IN, { message: SCA_MSG });
  const c = p.card ? await confirm('jordan.m', p.card) : null;
  ok('(setup) three rows Executed, Undo offered', c && c.body.card.status === 'done' && c.body.card.result.undo.offered, c && c.body);
  if (!c) return;
  const u = await undo('jordan.m', p.card);
  ok('(setup) its Undo card of three', u.body.card && (await itemsOf(u.body.card.id)).length === 3, u.body);
  if (!u.body.card) return;
  const sandBack = req => req.method === 'PATCH' && req.query && req.query.id === 'pi-sand' && req.body && req.body.fields && req.body.fields.sca_status === 'Pending';
  const lift = stub('api/procurement.js', sandBack, { status: 403, body: { error: 'Stubbed: Infill Sand is being edited by the office.' } });
  let uc;
  try { uc = await confirm('jordan.m', u.body.card); } finally { lift(); }
  ok('(setup) the Undo card refused, Turf Nails and Seam Tape changed and put back: all three Executed', uc.body.card && uc.body.card.status === 'refused'
    && flat(await rvCells('sca_status')) === '["Executed","Executed","Executed"]', uc.body);
  const again = await undo('jordan.m', p.card);
  ok('the change\'s Undo pressed again: a new Undo card (only Mathis touched the rows)', again.statusCode === 200 && again.body.card
    && (await itemsOf(again.body.card.id)).length === 3, [again.statusCode, again.body.error]);
  const ac = again.body.card ? await confirm('jordan.m', again.body.card) : null;
  ok('  and it puts all three back to Pending', ac && ac.body.card.status === 'done' && flat(await rvCells('sca_status')) === '["Pending","Pending","Pending"]', ac && ac.body);
  await rvScaTo('Pending');
}

// ── Never on one card ───────────────────────────────────────────────────────

async function deletesOnePerCard() {
  section('Procurement: deleting several rows at once is one red card per row, each with its own typed name');
  await fresh();
  const gate = intent.gate({ message: `delete the Rebar #4 and Wire Mesh rows from the ${NF1} procurement sheet`, renders: ['query', 'library', 'open', 'action', 'multi'],
    threadOwned: true, shared: false, needs: null, fileCount: 0, records: null });
  ok('the words open the Procurement delete', gate.offer && (gate.delFamilies || []).includes('procurement'), gate);
  const del = registry.toolsFor(await authzOf('alex.r'), { del: true, families: ['procurement'], delFamilies: ['procurement'], multi: true })
    .find(t => t.name === 'propose_procurement_row_delete');
  ok('  the delete tool takes one row, never a list', del && del.input_schema.properties.row && !Object.values(del.input_schema.properties).some(p => p && p.type === 'array'),
    del && del.input_schema);
  const list = await propose('alex.r', 'propose_procurement_row_delete', { job: NF1, rows: ['Rebar #4', 'Wire Mesh'] },
    { message: `delete the Rebar #4 and Wire Mesh rows from the ${NF1} procurement sheet` });
  ok('  a list of rows sent anyway: no card', !list.card && /rows/.test(list.error || ''), list.error || list.card);
  // A builder that made one card of two deletes is refused at propose.
  const realB = preview.BUILDERS.propose_procurement_row_delete;
  preview.BUILDERS.propose_procurement_row_delete = async (b, input) => {
    const a = await realB(b, Object.assign({}, input, { row: 'Rebar #4' }));
    const z = await realB(b, Object.assign({}, input, { row: 'Wire Mesh' }));
    return asOneCard(a, z);
  };
  let two;
  try {
    two = await propose('alex.r', 'propose_procurement_row_delete', { job: NF1, row: 'Rebar #4' }, { message: `delete the Rebar #4 and Wire Mesh rows from the ${NF1} procurement sheet` });
  } finally { preview.BUILDERS.propose_procurement_row_delete = realB; }
  ok('  one card of two deletes: refused, one card per record', !two.card && /A delete is one card per record, each with its own typed name/.test(two.error || ''), two.error || two.card);
  ok('  …and the model is told the user asks for the next one by name (a bare "next" opens no change tool)', /ask for the next one by name/.test(two.error || '')
    && !/the next once the user has confirmed it/.test(two.error || '')
    && !intent.gate({ message: 'Done. Next one.', renders: ['query', 'library', 'open', 'action', 'multi'], threadOwned: true, shared: false, needs: null, fileCount: 0, records: null }).offer,
  two.error);
  const t1 = await propose('alex.r', 'propose_procurement_row_delete', { job: NF1, row: 'Rebar #4' }, { message: `delete the Rebar #4 row from the ${NF1} procurement sheet` });
  const t2 = await propose('alex.r', 'propose_procurement_row_delete', { job: NF1, row: 'Wire Mesh' }, { message: `delete the Wire Mesh row from the ${NF1} procurement sheet` });
  ok('one red card per row, each asking for its own name', t1.card && t2.card && t1.card.danger && t2.card.danger
    && t1.card.confirm.typed === 'Rebar #4' && t2.card.confirm.typed === 'Wire Mesh'
    && (await itemsOf(t1.card.id)).length === 1 && (await itemsOf(t2.card.id)).length === 1, [t1.error || t1.card, t2.error || t2.card]);
  if (!t1.card || !t2.card) return;
  const wrong = await confirm('alex.r', t1.card, { confirmText: 'Wire Mesh' });
  ok('  the other row\'s name typed: refused by the server, nothing deleted', wrong.statusCode === 400 && !(await rowNamed('nf1', 'Rebar #4')).deleted_at, wrong.body);
  const r1 = await confirm('alex.r', t1.card, { confirmText: 'Rebar #4' });
  const r2 = await confirm('alex.r', t2.card, { confirmText: 'Wire Mesh' });
  ok('  each typed: each row deleted', r1.body.card && r1.body.card.status === 'done' && r2.body.card && r2.body.card.status === 'done'
    && (await rowNamed('nf1', 'Rebar #4')).deleted_at && (await rowNamed('nf1', 'Wire Mesh')).deleted_at, [r1.body, r2.body]);
}

async function contactsOnePerCard() {
  section('Supplier contacts: a level 2 adding several gets one card per contact (no Undo at level 2 for an add)');
  await fresh();
  const j = await authzOf('jordan.m');
  const tools = registry.toolsFor(j, { families: ['supplier-contact'], multi: true });
  ok('level 2 is offered the add, one contact per call, and not the change', tools.some(t => t.name === 'propose_supplier_contact')
    && !tools.some(t => t.name === 'propose_supplier_contact_change')
    && tools.filter(t => /supplier_contact/.test(t.name)).every(t => !Object.values(t.input_schema.properties).some(p => p && p.type === 'array' && p.maxItems === 25)), tools.map(t => t.name));
  const listed = registry.checkInput('propose_supplier_contact', { supplier: 'Copperline Supply', contacts: [{ name: 'Rae Fox' }, { name: 'Lou Hart' }] }, j);
  ok('  a list of contacts: refused before any card', /unknown field "contacts"/.test(listed || ''), listed);
  // A builder that made one card of two adds: refused for level 2, whose level cannot delete them again.
  const realB = preview.BUILDERS.propose_supplier_contact;
  const realMulti = rowKinds.KINDS['supplier-contacts.create'].multi;
  const both = async (b, input) => {
    const a = await realB(b, Object.assign({}, input, { name: 'Rae Fox', phone: '555-0131' }));
    const z = await realB(b, Object.assign({}, input, { name: 'Lou Hart', phone: '555-0132' }));
    return asOneCard(a, z);
  };
  const msg = 'add Rae Fox 555-0131 and Lou Hart 555-0132 as contacts for Copperline Supply';
  preview.BUILDERS.propose_supplier_contact = both;
  let r, made;
  try {
    r = await propose('jordan.m', 'propose_supplier_contact', { supplier: 'Copperline Supply', name: 'Rae Fox' }, { message: msg });
    // Even were adds allowed on one card, Undo rights up front: level 2 cannot delete a contact.
    rowKinds.KINDS['supplier-contacts.create'].multi = { max: 25, noun: 'contacts', one: 'contact' };
    made = await propose('jordan.m', 'propose_supplier_contact', { supplier: 'Copperline Supply', name: 'Rae Fox' }, { message: msg });
  } finally {
    preview.BUILDERS.propose_supplier_contact = realB;
    rowKinds.KINDS['supplier-contacts.create'].multi = realMulti;
  }
  ok('  one card of two adds: refused, one card per record', !r.card && /This change is made one record per card/.test(r.error || ''), r.error || r.card);
  ok('  and with adds allowed on one card, still refused for level 2: it could not put them back', !made.card
    && /Your level could not put every one of these back if one of them failed, so each is its own card/.test(made.error || ''), made.error || made.card);
  const a1 = await propose('jordan.m', 'propose_supplier_contact', { supplier: 'Copperline Supply', name: 'Rae Fox', phone: '555-0131' }, { message: msg });
  const a2 = await propose('jordan.m', 'propose_supplier_contact', { supplier: 'Copperline Supply', name: 'Lou Hart', phone: '555-0132' }, { message: msg });
  ok('one card per contact', a1.card && a2.card && (await itemsOf(a1.card.id)).length === 1 && (await itemsOf(a2.card.id)).length === 1, [a1.error, a2.error]);
  if (!a1.card || !a2.card) return;
  const c1 = await confirm('jordan.m', a1.card);
  const c2 = await confirm('jordan.m', a2.card);
  const names = (await contactsNow()).map(c => c.name);
  ok('  each confirmed: both saved; no Undo at level 2', c1.body.card.status === 'done' && c2.body.card.status === 'done' && names.includes('Rae Fox') && names.includes('Lou Hart')
    && !c1.body.card.result.undo.offered, [c1.body.card.result, names]);
}

async function undoRightsAtConfirm() {
  section('Undo rights up front, again at the confirm: a level lowered after the card was made');
  await fresh();
  // sam.t (level 3) may add contacts and delete them; with adds allowed on
  // one card, his card of two is made; lowered to level 2 before the
  // confirm, he could not put them back, so nothing is written.
  const realB = preview.BUILDERS.propose_supplier_contact;
  const realMulti = rowKinds.KINDS['supplier-contacts.create'].multi;
  preview.BUILDERS.propose_supplier_contact = async (b, input) => {
    const a = await realB(b, Object.assign({}, input, { name: 'Kit Moss', phone: '555-0141' }));
    const z = await realB(b, Object.assign({}, input, { name: 'Ash Lowe', phone: '555-0142' }));
    return asOneCard(a, z);
  };
  rowKinds.KINDS['supplier-contacts.create'].multi = { max: 25, noun: 'contacts', one: 'contact' };
  try {
    const p = await propose('sam.t', 'propose_supplier_contact', { supplier: 'Valley Sand Co', name: 'Kit Moss' },
      { message: 'add Kit Moss 555-0141 and Ash Lowe 555-0142 as contacts for Valley Sand Co' });
    ok('(setup) level 3: one card of two adds', p.card && (await itemsOf(p.card.id)).length === 2, p.error || p.card);
    if (!p.card) return;
    await setRoles('sam.t', Object.assign({}, PEOPLE['sam.t'].roles, { turf: 'level2' }));
    let c;
    try { c = await confirm('sam.t', p.card); } finally { await setRoles('sam.t', PEOPLE['sam.t'].roles); }
    const names = (await contactsNow()).map(x => x.name);
    ok('lowered to level 2: refused at the confirm, nothing written', c.statusCode === 403 && c.body.card.status === 'refused'
      && /could not put every one of these back/.test(c.body.card.result.message || '') && !names.includes('Kit Moss') && !names.includes('Ash Lowe'), [c.body, names]);
  } finally {
    preview.BUILDERS.propose_supplier_contact = realB;
    rowKinds.KINDS['supplier-contacts.create'].multi = realMulti;
  }
}

// ── Fuel Admin: several entries ─────────────────────────────────────────────

async function fuelMany() {
  section('Fuel Admin: three fill-ups approved on one card, Undo un-approves the three');
  await fresh();
  const msg = 'approve the 12/14, 12/15 and 12/16 fill-ups for trucks 412, 415 and 418';
  const input = { approve: true, entries: [{ date: '12/14', truck: 412 }, { date: '12/15', truck: 415 }, { date: '12/16', truck: 418 }] };
  const p = await propose('fadmin', 'propose_fuel_approval', input, { message: msg });
  ok('one card of three entries', p.card && p.card.kind === 'fueladmin.approve-unapprove' && (await itemsOf(p.card.id)).length === 3 && /3/.test(p.card.title), p.error || p.card);
  if (!p.card) return;
  // P3: each entry named (its day and truck as the heading, who submitted it,
  // for whom where that is someone else, its gallons) with what changes; the
  // rest of the entry is not repeated three times, and the lines all three
  // carry are said of them all. fuel.e submitted its own fill-ups, so no
  // "Employee fuel.e" line repeats its "Submitted by fuel.e".
  const keysOf = card => (card.blocks || []).map(bl => bl.rows.map(r => r.key));
  const afterOf = card => ((card.sections || []).find(x => x.key === 'afterwards') || { items: [] }).items;
  ok('  each entry: its name and what changes, nothing else of it', keysOf(p.card).length === 3
    && keysOf(p.card).every(k => JSON.stringify(k) === JSON.stringify(['owner', 'gallons', 'status']))
    && p.card.blocks.map(bl => bl.heading).join() === '12/14 truck 412,12/15 truck 415,12/16 truck 418'
    && p.card.blocks.every(bl => bl.rows.find(r => r.key === 'status').before === 'Submitted'), keysOf(p.card));
  ok('  what happens afterwards, said of them all', afterOf(p.card).includes('Approved in Fuel Admin, under your name: they can be balanced against the month\'s statements')
    && afterOf(p.card).includes('Undo (for 24 hours, while the entries are unchanged) un-approves them') && !afterOf(p.card).some(t => /\bit\b|\bits\b|the entry is/.test(t)), afterOf(p.card));
  const c = await confirm('fadmin', p.card);
  const st = await Promise.all([FUEL.a, FUEL.b, FUEL.c].map(async id => (await fuelRow(id)).status));
  ok('  confirmed: all three approved', c.body.card.status === 'done' && flat(st) === '["approved","approved","approved"]', [c.body, st]);
  const audits = await Promise.all([FUEL.a, FUEL.b, FUEL.c].map(fuelAudit));
  ok('  each entry has the handler\'s APPROVE audit row in fadmin\'s name', audits.every(a => a.some(x => /APPROVE/i.test(x.action) && Number(x.user_id) === IDS.fadmin)), audits);
  const u = await undo('fadmin', p.card);
  const uc = u.body.card ? await confirm('fadmin', u.body.card) : null;
  const st2 = await Promise.all([FUEL.a, FUEL.b, FUEL.c].map(async id => (await fuelRow(id)).status));
  ok('  Undo: one card, confirmed, all three submitted again', u.body.card && (await itemsOf(u.body.card.id)).length === 3 && uc && uc.body.card.status === 'done'
    && flat(st2) === '["submitted","submitted","submitted"]', [u.body, uc && uc.body, st2]);
  ok('  the Undo card names each entry and its change, and speaks of them all', u.body.card && keysOf(u.body.card).every(k => JSON.stringify(k) === JSON.stringify(['owner', 'gallons', 'status']))
    && afterOf(u.body.card).includes('Back to submitted in Fuel Admin: they leave the approved entries and their approvals are cleared')
    && afterOf(u.body.card).includes('Undo (for 24 hours, while the entries are unchanged) approves them again'), u.body.card && [keysOf(u.body.card), afterOf(u.body.card)]);
  const mixed = await propose('fadmin', 'propose_fuel_approval', Object.assign({ truck: 412 }, input), { message: msg });
  ok('a list and a single entry at once: no card', !mixed.card && mixed.error, mixed.error || mixed.card);
  const field = await propose('fuel.e', 'propose_fuel_approval', input, { message: msg });
  ok('a field login: no card', !field.card && /Only Fuel Admin/.test(field.error || ''), field.error || field.card);

  section('Fuel Admin: two approved fill-ups marked balanced on one card; the 2nd refused (stubbed) puts the 1st back');
  await fresh();
  const bmsg = 'mark the 12/10 and 12/11 fill-ups for trucks 420 and 421 balanced';
  const binput = { mark: 'balanced', entries: [{ date: '12/10', truck: 420 }, { date: '12/11', truck: 421 }] };
  const b = await propose('fadmin', 'propose_fuel_balance', binput, { message: bmsg });
  ok('one card of two entries', b.card && b.card.kind === 'fueladmin.balance' && (await itemsOf(b.card.id)).length === 2, b.error || b.card);
  if (!b.card) return;
  {
    const keys = (b.card.blocks || []).map(bl => bl.rows.map(r => r.key));
    const after = ((b.card.sections || []).find(x => x.key === 'afterwards') || { items: [] }).items;
    ok('  each entry its name and its balance mark; Undo said of both', keys.length === 2 && keys.every(k => JSON.stringify(k) === JSON.stringify(['owner', 'gallons', 'balance']))
      && after.includes('Undo (for 24 hours, while the entries are unchanged) puts their balance marks back as they were'), [keys, after]);
  }
  const its = await itemsOf(b.card.id);
  const second = Number(String(its[1].record_id).replace(/^fuel:/, ''));
  const lift = stub('api/fuel-submissions.js', req => req.method === 'POST' && req.query && req.query.action === 'balance'
    && Array.isArray(req.body && req.body.ids) && req.body.ids.map(Number).includes(second) && req.body.balance_status === 'balanced',
  { status: 400, body: { error: 'Stubbed: that entry is on a closed statement.' } });
  let bc;
  try { bc = await confirm('fadmin', b.card); } finally { lift(); }
  const marks = [(await fuelRow(FUEL.d)).balance_status, (await fuelRow(FUEL.e)).balance_status];
  ok('  refused with the reason; the 1st put back; neither balanced now', bc.body.card && bc.body.card.status === 'refused'
    && /closed statement/.test(bc.body.card.result.message || '') && /changed and then put back/.test(bc.body.card.result.message || '')
    && flat(marks) === '["pending","pending"]', [bc.body, marks]);
  const b2 = await propose('fadmin', 'propose_fuel_balance', binput, { message: bmsg });
  const b2c = b2.card ? await confirm('fadmin', b2.card) : null;
  ok('  asked again and confirmed: both balanced', b2c && b2c.body.card.status === 'done' && (await fuelRow(FUEL.d)).balance_status === 'balanced'
    && (await fuelRow(FUEL.e)).balance_status === 'balanced', b2c && b2c.body);
}

async function fuelBalancedUnapprove() {
  section('Fuel Admin: un-approving balanced fill-ups is one card per entry (its put-back is two saves)');
  await fresh();
  const g = await fuelEntry(FULL('2026-12-08', 430, 31), { approve: true });
  const h = await fuelEntry(FULL('2026-12-09', 431, 27), { approve: true });
  const bal = await fuelApi('POST', '/api/fuel-submissions?action=balance', { ids: [g, h], balance_status: 'balanced', balance_note: null }, 'fadmin');
  ok('(setup) two approved fill-ups, both balanced', bal.statusCode === 200 && (await fuelRow(g)).balance_status === 'balanced' && (await fuelRow(h)).balance_status === 'balanced', bal.body);
  const msg = 'un-approve the 12/08 and 12/09 fill-ups for trucks 430 and 431';
  const input = { approve: false, entries: [{ date: '12/08', truck: 430 }, { date: '12/09', truck: 431 }] };
  const p = await propose('fadmin', 'propose_fuel_approval', input, { message: msg });
  ok('one card of two un-approvals of balanced entries: refused, each its own card', !p.card && /balanced: un-approving it clears that mark/.test(p.error || '')
    && /its own card/.test(p.error || ''), p.error || p.card);
  // A card of the two forged into the store (a builder that let it through): refused at the confirm, nothing changed.
  const one = await propose('fadmin', 'propose_fuel_approval', { approve: false, date: '12/08', truck: 430 }, { message: msg });
  const two = await propose('fadmin', 'propose_fuel_approval', { approve: false, date: '12/09', truck: 431 }, { message: msg, thread: one.thread });
  ok('(setup) one card per entry', one.card && two.card, [one.error, two.error]);
  if (!one.card || !two.card) return;
  await q('UPDATE mathis_action_items SET action_id = $1, seq = 2 WHERE action_id = $2', [one.card.id, two.card.id]);
  await q("UPDATE mathis_actions SET status = 'superseded' WHERE id = $1", [two.card.id]);
  // The 2nd entry's un-approve fails, and the 1st one's balance mark would not go back on.
  const lift = stub('api/fuel-submissions.js', req => req.method === 'POST' && req.query && (
    (req.query.action === 'unapprove' && Number(req.query.id) === h)
    || (req.query.action === 'balance' && Array.isArray(req.body && req.body.ids) && req.body.ids.map(Number).includes(g))),
  { status: 503, body: { error: 'Stubbed: try again.' } });
  let c;
  try { c = await confirm('fadmin', one.card); } finally { lift(); }
  const rg = await fuelRow(g), rh = await fuelRow(h);
  ok('  confirmed: refused before anything is saved; both still approved and balanced', c.body.card && c.body.card.status === 'refused'
    && /Nothing was changed/.test(c.body.card.result.message || '') && rg.status === 'approved' && rg.balance_status === 'balanced'
    && rh.status === 'approved' && rh.balance_status === 'balanced', [c.statusCode, c.body.card && c.body.card.result, rg.status, rg.balance_status]);

  section('Fuel Admin: an Undo that approves an entry again but cannot set its balance mark says so');
  await fresh();
  const s1 = await propose('fadmin', 'propose_fuel_approval', { approve: false, date: '12/08', truck: 430 }, { message: 'un-approve the 12/08 fill-up for truck 430' });
  const s1c = s1.card ? await confirm('fadmin', s1.card) : null;
  ok('(setup) un-approved on its own card: submitted, mark cleared', s1c && s1c.body.card.status === 'done' && (await fuelRow(g)).status === 'submitted', s1c && s1c.body);
  if (!s1c) return;
  const su = await undo('fadmin', s1.card);
  ok('(setup) its Undo approves it again and sets Balanced again', su.body.card && /balance mark is put back/i.test(flat(su.body.card)), su.body);
  if (!su.body.card) return;
  const lift2 = stub('api/fuel-submissions.js', req => req.method === 'POST' && req.query && req.query.action === 'balance', { status: 503, body: { error: 'Stubbed: try again.' } });
  let suc;
  try { suc = await confirm('fadmin', su.body.card); } finally { lift2(); }
  const rg2 = await fuelRow(g);
  ok('  the balance save fails: approved, and the card says its mark could not be set again (not just "Approved")', suc.body.card
    && rg2.status === 'approved' && rg2.balance_status === 'pending'
    && /balance mark \(Balanced\) could not be set again/.test(suc.body.card.result.message || ''), [suc.body.card && suc.body.card.result, rg2.status, rg2.balance_status]);
}

// ── Safety Center: several documents ────────────────────────────────────────

async function safetyMany() {
  section('Safety Center: two documents left out of the sign rate on one card, Undo counts them again');
  await fresh();
  const msg = 'leave the Ladder Safety and Heat Stress Talk documents out of the sign rate';
  const p = await propose('alex.r', 'propose_safety_document_rate', { documents: ['Ladder Safety', 'Heat Stress Talk'], exclude: true }, { message: msg });
  ok('one card of two documents', p.card && p.card.kind === 'safety.document.exclude-rate' && (await itemsOf(p.card.id)).length === 2
    && /2 documents/.test(p.card.title), p.error || p.card);
  if (!p.card) return;
  {
    const keys = (p.card.blocks || []).map(bl => bl.rows.map(r => r.key).filter(k => k !== 'week'));
    const after = ((p.card.sections || []).find(x => x.key === 'afterwards') || { items: [] }).items;
    ok('  each document by its title, with its sign rate change; the lines both carry said of them both', keys.length === 2
      && keys.every(k => JSON.stringify(k) === JSON.stringify(['title', 'rate']))
      && after.includes('The Employee Sign Rate stops counting them; the forms stay as they are') && !after.some(t => /signature/.test(t))
      && after.includes('Undo (safety supervisors, for 24 hours while no one changes them) switches them back') && !after.some(t => /\bit\b/.test(t)), [keys, after]);
  }
  const c = await confirm('alex.r', p.card);
  ok('  confirmed: both left out, by alex.r; the third as it was', c.body.card.status === 'done' && (await docNow('sd-ladder')).rate_excluded_at
    && (await docNow('sd-heat')).rate_excluded_by === 'alex.r' && !(await docNow('sd-trench')).rate_excluded_at, c.body);
  ok('  touched safety-doc', c.body.card.result.touched && c.body.card.result.touched.kind === 'safety-doc', c.body.card.result);
  const u = await undo('alex.r', p.card);
  const uc = u.body.card ? await confirm('alex.r', u.body.card) : null;
  ok('  Undo: both counted again', uc && uc.body.card.status === 'done' && !(await docNow('sd-ladder')).rate_excluded_at && !(await docNow('sd-heat')).rate_excluded_at,
    [u.body, uc && uc.body]);
  const lv2 = await propose('jordan.m', 'propose_safety_document_rate', { documents: ['Ladder Safety', 'Heat Stress Talk'], exclude: true }, { message: msg });
  ok('Safety level 2: no card', !lv2.card && lv2.error, lv2.error || lv2.card);
  const both = await propose('alex.r', 'propose_safety_document_rate', { document: 'Trench Safety', documents: ['Ladder Safety'], exclude: true }, { message: msg });
  ok('document and documents at once: no card', !both.card && both.error, both.error || both.card);
  // Signed by one person each: the line both carry says so of each form.
  for (const id of ['sd-ladder', 'sd-heat']) {
    await q(`INSERT INTO safety_signatures (company_code, document_id, user_id, username, full_name, statement)
             VALUES ($1, $2, $3, 'jordan.m', 'Jordan M', 'I read and understood this document.')`, [CO, id, IDS['jordan.m']]).catch(e => ok(`(setup) a signature on ${id}`, false, e.message));
  }
  const sg = await propose('alex.r', 'propose_safety_document_rate', { documents: ['Ladder Safety', 'Heat Stress Talk'], exclude: true }, { message: msg });
  const sgAfter = sg.card ? ((sg.card.sections || []).find(x => x.key === 'afterwards') || { items: [] }).items : [];
  ok('  one signature on each: said once, "the forms and the signature on each stay as they are"',
    sgAfter.includes('The Employee Sign Rate stops counting them; the forms and the signature on each stay as they are') && !sgAfter.some(t => /\bit\b/.test(t)), sg.error || sgAfter);
  if (sg.card) await cancel('alex.r', sg.card);
}

// ── The Team Directory: a person and their login ────────────────────────────

async function personAndLogin() {
  section('Team Directory: a person and their login, each its own record, all or nothing');
  await fresh();
  const msg = 'change Dana Whitt\'s phone to 555-0198';
  const p = await propose('alex.r', 'propose_person_contact_change', { person: 'Dana Whitt', phone: '555-0198' }, { message: msg });
  ok('from the m18 console: one card, two records (Dana Whitt, then the login dana.w)', p.card && p.card.kind === 'employees.patch.person'
    && flat((await itemsOf(p.card.id)).map(i => [i.record_id, i.request.part])) === '[["Dana Whitt","person"],["dana.w","login"]]'
    && /All or nothing/.test(sectionText(p.card, 'afterwards')), p.error || p.card);
  if (!p.card) return;
  const blk = h => (p.card.blocks || []).find(b => b.heading === h) || { rows: [] };
  const rowIn = (h, key) => blk(h).rows.find(r => r.key === key) || null;
  ok('  a block for each row it saves, each field as that row holds it now: Dana Whitt\'s phone None, dana.w\'s 555-0199 and no email',
    (p.card.blocks || []).length === 3 && rowIn('Dana Whitt\'s own row', 'phone') && rowIn('Dana Whitt\'s own row', 'phone').before === 'None'
    && rowIn('Dana Whitt\'s own row', 'phone').after === '555-0198' && !rowIn('Dana Whitt\'s own row', 'email')
    && rowIn('Login dana.w', 'phone') && rowIn('Login dana.w', 'phone').before === '555-0199'
    && rowIn('Login dana.w', 'email') && rowIn('Login dana.w', 'email').before === 'None' && rowIn('Login dana.w', 'email').after === 'dana@crew.example',
  p.card.blocks);
  const legacy = await propose('alex.r', 'propose_person_contact_change', { person: 'Dana Whitt', phone: '555-0198' }, { message: msg, multi: false });
  ok('  from an older console: the one record whose login follows it (as before)', legacy.card && (await itemsOf(legacy.card.id)).length === 1
    && flat((await itemsOf(legacy.card.id))[0].request.logins) === '["dana.w"]', legacy.error || legacy.card);
  if (legacy.card) await cancel('alex.r', legacy.card);
  const p2 = await propose('alex.r', 'propose_person_contact_change', { person: 'Dana Whitt', phone: '555-0198' }, { message: msg });
  const before = await empRows(['Dana Whitt', 'dana.w']);
  const lift = stub('api/employees.js', req => req.method === 'PATCH' && req.query && req.query.name === 'dana.w', { status: 403, body: { error: 'Stubbed: that login is locked.' } });
  let c;
  try { c = await confirm('alex.r', p2.card); } finally { lift(); }
  const after = await empRows(['Dana Whitt', 'dana.w']);
  ok('the login refused (stubbed): Dana Whitt\'s card put back, the card refused, saying so', c.body.card && c.body.card.status === 'refused'
    && /the login dana\.w could not be changed: Stubbed: that login is locked/.test(c.body.card.result.message || '')
    && /Dana Whitt's card was changed and then put back/.test(c.body.card.result.message || ''), c.body);
  ok('  both rows as they were, the Driver flag untouched', flat(after) === flat(before), [before, after]);
  const p3 = await propose('alex.r', 'propose_person_contact_change', { person: 'Dana Whitt', phone: '555-0198' }, { message: msg });
  const c3 = p3.card ? await confirm('alex.r', p3.card) : null;
  const done = await empRows(['Dana Whitt', 'dana.w']);
  ok('asked again, confirmed: both rows carry the number, the login still a Driver', c3 && c3.body.card.status === 'done'
    && done.every(r => r.phone === '555-0198') && done.find(r => r.name === 'dana.w').is_driver === true, [c3 && c3.body, done]);
  const u = c3 ? await undo('alex.r', p3.card) : null;
  const uc = u && u.body.card ? await confirm('alex.r', u.body.card) : null;
  const back = await empRows(['Dana Whitt', 'dana.w']);
  ok('  Undo: one card of the two records; confirmed, each row as it was', uc && uc.body.card.status === 'done' && (await itemsOf(u.body.card.id)).length === 2
    && back.find(r => r.name === 'dana.w').phone === '555-0199' && !back.find(r => r.name === 'Dana Whitt').phone, [u && u.body, uc && uc.body, back]);
  const solo = await propose('alex.r', 'propose_person_contact_change', { person: 'Sam Ortiz', phone: '555-0142' }, { message: 'change Sam Ortiz\'s phone to 555-0142' });
  ok('a person with no login: the one record as before', solo.card && (await itemsOf(solo.card.id)).length === 1, solo.error || solo.card);
  if (solo.card) await cancel('alex.r', solo.card);
}

// ── Vacation: a year's copy, and its Undo ───────────────────────────────────

async function copyAndBack() {
  section('Vacation: a year copied, then its Undo (red, the year typed) clears the figures the copy made');
  await fresh();
  const msg = 'copy the 2026 vacation hours into 2027';
  const cp = await propose('alex.r', 'propose_vacation_copy_year', { from: '2026', to: '2027' }, { message: msg });
  ok('the card says Undo (company admins, 24 hours) clears the 2027 figures this copy made', cp.card
    && /Undo \(company admins, for 24 hours while no one changes the copied figures\) clears the 2027 figures this copy made/.test(sectionText(cp.card, 'afterwards')),
  cp.error || cp.card);
  if (!cp.card) return;
  const c = await confirm('alex.r', cp.card);
  const h1 = await hoursIn(2027);
  ok('  confirmed: three figures copied, lee.k\'s 2027 kept; Undo offered', c.body.card.status === 'done' && h1['alex.r'] === 16 && h1['sam.t'] === 40
    && h1['jordan.m'] === 80 && h1['lee.k'] === 24 && c.body.card.result.undo.offered, [c.body.card.result, h1]);
  const its = await itemsOf(cp.card.id);
  ok('  the copy keeps which rows it made, by whom', its[0].after && Array.isArray(its[0].after.rows) && its[0].after.rows.length === 3
    && its[0].after.rows.every(r => r.set_by === IDS['alex.r']), its[0].after);
  const oldTab = await undo('alex.r', cp.card, ['files']);
  ok('Undo from an older tab: refused, reload', oldTab.statusCode === 409 && /out of date/.test(oldTab.body.error || ''), oldTab.body);
  const lv = await undo('turf.a', cp.card);
  ok('another login\'s Undo: not theirs', lv.statusCode === 404 || lv.statusCode === 403, lv.body);
  const u = await undo('alex.r', cp.card);
  const uc = u.body.card;
  ok('Undo: a red card of three figures, the year to type', u.statusCode === 200 && uc && uc.kind === 'vacation.copy-year.undo' && uc.danger
    && uc.confirm && uc.confirm.typed === '2027' && (await itemsOf(uc.id)).length === 3 && /alex\.r/.test(sectionText(uc, 'logins')), u.body);
  if (!uc) return;
  const none = await confirm('alex.r', uc);
  const wrong = await confirm('alex.r', uc, { confirmText: '2026' });
  ok('  without the year typed, or another: refused by the server, nothing cleared', none.statusCode === 400 && wrong.statusCode === 400
    && Object.keys(await hoursIn(2027)).length === 4, [none.body, wrong.body]);
  const right = await confirm('alex.r', uc, { confirmText: '2027' });
  const h2 = await hoursIn(2027);
  ok('  typed: the three copied figures cleared, lee.k\'s own 2027 kept, 2026 untouched', right.body.card && right.body.card.status === 'done'
    && flat(h2) === '{"lee.k":24}' && (await hoursIn(2026))['jordan.m'] === 80, [right.body, h2]);
  ok('  each clear is the tab\'s own PUT, logged with its seq', (await logOf(uc.id)).filter(e => e.event === 'executed' && e.detail.handler === 'vacation'
    && e.detail.method === 'PUT').length === 3, await eventsOf(uc.id));

  section('Vacation: the copy\'s Undo refused as a whole once one figure changed');
  await fresh();
  const cp2 = await propose('alex.r', 'propose_vacation_copy_year', { from: '2026', to: '2027' }, { message: msg });
  const c2 = cp2.card ? await confirm('alex.r', cp2.card) : null;
  ok('(setup) copied again', c2 && c2.body.card.status === 'done', c2 && c2.body);
  if (!c2) return;
  await vac('PUT', `/api/vacation?user_id=${IDS['jordan.m']}&year=2027`, { hours: 88 });
  const r = await undo('alex.r', cp2.card);
  ok('Undo refused: jordan.m\'s 2027 hours changed since the copy; nothing cleared', r.statusCode === 409
    && /jordan\.m's 2027 vacation hours changed since the copy, so Undo is no longer offered/.test(r.body.error || '') && Object.keys(await hoursIn(2027)).length === 4, r.body);
  await vac('PUT', `/api/vacation?user_id=${IDS['jordan.m']}&year=2027`, { hours: null });
  for (const u2 of ['alex.r', 'sam.t']) await vac('PUT', `/api/vacation?user_id=${IDS[u2]}&year=2027`, { hours: null });

  section('Vacation: the same hours set again by another admin between the Undo card and its confirm');
  await fresh();
  const cp3 = await propose('alex.r', 'propose_vacation_copy_year', { from: '2026', to: '2027' }, { message: msg });
  const c3 = cp3.card ? await confirm('alex.r', cp3.card) : null;
  const u3 = c3 ? await undo('alex.r', cp3.card) : null;
  ok('(setup) copied, and its Undo card', u3 && u3.body.card && u3.body.card.kind === 'vacation.copy-year.undo', u3 && u3.body);
  if (!u3 || !u3.body.card) return;
  await vac('PUT', `/api/vacation?user_id=${IDS['sam.t']}&year=2027`, { hours: 40 }, 'turf.a');
  const s3 = await confirm('alex.r', u3.body.card, { confirmText: '2027' });
  const h3 = await hoursIn(2027);
  ok('the confirm: stale (sam.t\'s figure is now turf.a\'s), nothing cleared', s3.statusCode === 409 && s3.body.card.status === 'stale'
    && h3['alex.r'] === 16 && h3['sam.t'] === 40 && h3['jordan.m'] === 80, [s3.body, h3]);
  for (const u2 of ['alex.r', 'sam.t', 'jordan.m']) await vac('PUT', `/api/vacation?user_id=${IDS[u2]}&year=2027`, { hours: null });

  section('Vacation: the copy\'s Undo, its 2nd figure refused (stubbed): the 1st set back, nothing cleared');
  await fresh();
  const cp4 = await propose('alex.r', 'propose_vacation_copy_year', { from: '2026', to: '2027' }, { message: msg });
  const c4 = cp4.card ? await confirm('alex.r', cp4.card) : null;
  const u4 = c4 ? await undo('alex.r', cp4.card) : null;
  ok('(setup) copied, and its Undo card', u4 && u4.body.card && (await itemsOf(u4.body.card.id)).length === 3, u4 && u4.body);
  if (!u4 || !u4.body.card) return;
  const items4 = await itemsOf(u4.body.card.id);
  const secondUser = String(items4[1].before.user_id);
  const firstName = items4[0].before.username;
  const lift = stub('api/vacation.js', req => req.method === 'PUT' && req.query && String(req.query.user_id) === secondUser && req.body && req.body.hours === null,
    { status: 403, body: { error: 'Stubbed: that figure is locked for payroll.' } });
  let f4;
  try { f4 = await confirm('alex.r', u4.body.card, { confirmText: '2027' }); } finally { lift(); }
  const h4 = await hoursIn(2027);
  ok('refused with the reason; the 1st figure cleared and set back; every copied figure there', f4.body.card && f4.body.card.status === 'refused'
    && /locked for payroll/.test(f4.body.card.result.message || '') && new RegExp(`${firstName.replace('.', '\\.')}`).test(f4.body.card.result.message || '')
    && /changed and then put back/.test(f4.body.card.result.message || '') && h4['alex.r'] === 16 && h4['sam.t'] === 40 && h4['jordan.m'] === 80 && h4['lee.k'] === 24,
  [f4.body, h4]);
  ok('  the items: undone, refused, not reached', flat((await itemsOf(u4.body.card.id)).map(i => i.status)) === '["undone","refused","proposed"]',
    (await itemsOf(u4.body.card.id)).map(i => i.status));
  ok('  its lines say which', /Changed, then put back: /.test(linesOf(f4.body.card)) && /Not changed: /.test(linesOf(f4.body.card)) && /Not reached: /.test(linesOf(f4.body.card)),
    f4.body.card && f4.body.card.result.lines);
  const again4 = await undo('alex.r', cp4.card);
  ok('the copy\'s Undo pressed again: offered (the figure was set back as the copy left it)', again4.statusCode === 200 && again4.body.card
    && again4.body.card.kind === 'vacation.copy-year.undo', [again4.statusCode, again4.body.error]);
  const a4 = again4.body.card ? await confirm('alex.r', again4.body.card, { confirmText: '2027' }) : null;
  ok('  typed and confirmed: the three copied figures cleared', a4 && a4.body.card.status === 'done' && flat(await hoursIn(2027)) === '{"lee.k":24}', a4 && a4.body);
  for (const u2 of ['alex.r', 'sam.t', 'jordan.m']) await vac('PUT', `/api/vacation?user_id=${IDS[u2]}&year=2027`, { hours: null });
}

async function copyBig() {
  section('Vacation: a copy\'s Undo reads the tab once for all its figures');
  await fresh();
  const extra = [];
  for (let i = 1; i <= 26; i++) {
    const u = `crew.${String(i).padStart(2, '0')}`;
    const id = Number((await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
      VALUES ($1, $2, 'x', 'level1', '{"timesheet":"level1"}', FALSE) RETURNING id`, [u, CO]))[0].id);
    extra.push(id);
  }
  // 19 of them get 2026 hours: 22 logins to copy with the three already there.
  for (const id of extra.slice(0, 19)) await vac('PUT', `/api/vacation?user_id=${id}&year=2026`, { hours: 24 });
  const msg = 'copy the 2026 vacation hours into 2027';
  const cp = await propose('alex.r', 'propose_vacation_copy_year', { from: '2026', to: '2027' }, { message: msg });
  const c = cp.card ? await confirm('alex.r', cp.card) : null;
  ok('(setup) 22 figures copied, Undo offered', c && c.body.card.status === 'done' && /22 logins/.test(c.body.card.result.message || '') && c.body.card.result.undo.offered, c && c.body);
  const u = c ? await undo('alex.r', cp.card) : null;
  const uc = u && u.body.card;
  ok('its Undo: one red card naming every one of the 22 figures', uc && (await itemsOf(uc.id)).length === 22
    && ((uc.sections || []).find(x => x.key === 'logins') || { items: [] }).items.length === 22 && !/more"?\]?$/.test(sectionText(uc, 'logins')), u && u.body);
  if (!uc) return;
  QUERIES.n = 0;
  const t0 = Date.now();
  const k = await confirm('alex.r', uc, { confirmText: '2027' });
  const per = QUERIES.n / 22;
  ok(`  confirmed: all 22 cleared, about ${per.toFixed(1)} statements a figure (each figure read on its own was over 20)`, k.body.card && k.body.card.status === 'done'
    && Object.keys(await hoursIn(2027)).length === 1 && per < 16, [k.body.card && k.body.card.result && k.body.card.result.message, QUERIES.n, Date.now() - t0]);

  section('Vacation: a copy into more than 25 logins has no Undo from chat (one card takes back at most 25)');
  await fresh();
  for (const id of extra.slice(19)) await vac('PUT', `/api/vacation?user_id=${id}&year=2026`, { hours: 32 });
  const big = await propose('alex.r', 'propose_vacation_copy_year', { from: '2026', to: '2027' }, { message: msg });
  ok('the card of 29 says there is no Undo from chat for it', big.card && /No Undo from chat for a copy into more than 25 logins/.test(sectionText(big.card, 'afterwards'))
    && !/Undo \(company admins/.test(sectionText(big.card, 'afterwards')), big.error || big.card);
  const bc = big.card ? await confirm('alex.r', big.card) : null;
  ok('  confirmed: 29 copied, no Undo offered, saying why', bc && bc.body.card.status === 'done' && /29 logins/.test(bc.body.card.result.message || '')
    && !bc.body.card.result.undo.offered && /more than 25 logins/.test(bc.body.card.result.undo.note || ''), bc && bc.body.card.result);
  const bu = bc ? await undo('alex.r', big.card) : null;
  ok('  Undo pressed anyway: refused, nothing cleared', bu && bu.statusCode === 409 && Object.keys(await hoursIn(2027)).length === 30, bu && bu.body);
  // A take-back of more figures than a card holds is never drawn (no "and N more" on a red card).
  const b = new preview.Build({ sql: pool_sql, authz: await authzOf('alex.r'), authorization: 'Bearer ' + TOKENS['alex.r'], threadId: 1, turnId: null, actionId: 'x',
    message: 'Undo', chain: [], today: TODAY, attachments: [] });
  const logins = Array.from({ length: 30 }, (_, i) => ({ user_id: 9000 + i, username: `crew.x${i}`, hours: 8, set_by: IDS['alex.r'] }));
  const drawn = await rowKinds.KINDS['vacation.copy-year'].buildUndo(b, {}, {}, { ok: true, current: { from: 2026, to: 2027, logins } });
  ok('  a take-back of 30 figures is refused, never a card naming 25 of them', !drawn.card && /at most 25/.test(drawn.error || ''), drawn.error || drawn.card && drawn.card.sections);
  await q('DELETE FROM vacation_allowances WHERE company_code = $1 AND (year = 2027 OR user_id = ANY($2::int[]))', [CO, extra]);
  await vac('PUT', `/api/vacation?user_id=${IDS['lee.k']}&year=2027`, { hours: 24 });
  await q('DELETE FROM users WHERE id = ANY($1::int[])', [extra]);
}

// ── The chat turn ───────────────────────────────────────────────────────────

const CONSOLE = ['query', 'library', 'open', 'action'];
async function ask(user, body) {
  sent.length = 0; callIndex = 0;
  return call(askHandler, 'POST', '/api/ai/mathis', Object.assign({ division: 'all' }, body), user);
}
const toolNamed = name => ((sent[0] && sent[0].tools) || []).find(t => t.name === name) || null;

async function chat() {
  section('The chat turn: the list form only to a console that draws it');
  await fresh();
  script = () => ({ text: 'Noted.', stop: 'end_turn' });
  await ask('jordan.m', { message: SCA_MSG, renders: CONSOLE.concat(['files', 'multi']), turnId: turnId(), today: TODAY });
  const m18 = toolNamed('propose_procurement_row_change');
  ok('m18 (renders "multi"): the change tool takes rows', m18 && m18.input_schema.properties.rows && m18.input_schema.properties.rows.maxItems === 25, m18);
  ok('  and the delete tool is not offered to an edit', !toolNamed('propose_procurement_row_delete'));
  await ask('jordan.m', { message: SCA_MSG, renders: CONSOLE.concat(['files']), turnId: turnId(), today: TODAY });
  const m15 = toolNamed('propose_procurement_row_change');
  ok('an older console: the one-row form only (row required, no rows)', m15 && !m15.input_schema.properties.rows && m15.input_schema.required.includes('row'), m15);
  const sys = (sent[0] && (typeof sent[0].system === 'string' ? sent[0].system : flat(sent[0].system))) || '';
  ok('  the model is told a delete is one card per record', /A delete is always one card per record/.test(sys));
  ok('  …and to tell the user to ask for the next one by name, never that it comes on its own', /tell the user to ask for the next one by name/.test(sys)
    && !/say the next comes once the user confirms it/.test(sys));
  // The widgets already pushed before this one, the file preview's m16 and
  // the site plan's m17, claim 'preview' and 'files' but never 'multi': they
  // are older consoles too, and get the one-row form only.
  await ask('jordan.m', { message: SCA_MSG, renders: CONSOLE.concat(['preview', 'files']), turnId: turnId(), today: TODAY });
  const m17 = toolNamed('propose_procurement_row_change');
  ok('m16 and m17 (renders "preview" and "files", no "multi"): the one-row form only', m17 && !m17.input_schema.properties.rows
    && m17.input_schema.required.includes('row'), m17);

  section('The chat turn: a card of three rows through the model');
  const tid = turnId();
  script = (body, i) => i === 0
    ? { tools: [{ name: 'propose_procurement_row_change', input: { job: RV, rows: RV3, set: { sca_status: 'Executed' } } }], stop: 'tool_use' }
    : { text: 'The card is ready to confirm.', stop: 'end_turn' };
  const r = await ask('jordan.m', { message: SCA_MSG, renders: CONSOLE.concat(['files', 'multi']), turnId: tid, today: TODAY });
  const card = r.body.proposals && r.body.proposals[0];
  ok('the card comes back with the answer: three rows, nothing written', r.statusCode === 200 && card && card.kind === 'procurement.row.edit'
    && (await itemsOf(card.id)).length === 3 && flat(await rvCells('sca_status')) === '["Pending","Pending","Pending"]', r.body);
  if (card) await act('POST', '/api/ai/mathis-actions', { op: 'cancel', id: card.id, thread: r.body.threadId, caps: M18 }, 'jordan.m');
  script = (body, i) => i === 0
    ? { tools: [{ name: 'propose_procurement_row_change', input: { job: RV, rows: RV3, set: { sca_status: 'Executed' } } }], stop: 'tool_use' }
    : { text: 'Noted.', stop: 'end_turn' };
  const o = await ask('jordan.m', { message: SCA_MSG, renders: CONSOLE.concat(['files']), turnId: turnId(), today: TODAY });
  const told = JSON.stringify(sent[1] && sent[1].messages && sent[1].messages[sent[1].messages.length - 1]);
  ok('an older console sent a list anyway: no card, the model told to reload or ask one per card', !(o.body.proposals || []).length
    && /cannot show a card of several records|unknown field "rows"/.test(told), [o.body.proposals, told.slice(0, 400)]);
  script = null;
}

// ── A list's questions, and what records carry with them ────────────────────

async function listQuestions() {
  section('Procurement: a list of seven names, each asking which row: every answer adds up to one card');
  await fresh();
  const names = ['Bolt', 'Nut', 'Washer', 'Stake', 'Pin', 'Clip', 'Cap'];
  for (const n of names) for (const z of ['A', 'B']) await addRow('rv', { id: `pi-${n.toLowerCase()}-${z.toLowerCase()}`, description: `${n} ${z}`, quantity: 1, unit: 'EA' }, 'alex.r');
  const msg = `set the quote # on the ${names.join(', ')} rows on ${RV} to QX-55`;
  const refs = names.slice();
  let r = await propose('jordan.m', 'propose_procurement_row_change', { job: RV, rows: refs, set: { quote_number: 'QX-55' } }, { message: msg });
  let asked = 0;
  const qs = [];
  while (r.card && r.card.status === 'needs' && asked < 10) {
    const which = (r.card.needs.question.match(/fits "([^"]+)"/) || [])[1];
    qs.push(r.card.needs.question);
    const at = refs.indexOf(which);
    if (at < 0) break;
    const v = r.card.needs.choices[0].value;
    refs[at] = v.split(' \u00b7 ')[0];
    r = await propose('jordan.m', 'propose_procurement_row_change', { job: RV, rows: refs, set: { quote_number: 'QX-55' } }, { message: v, thread: r.thread });
    asked++;
  }
  ok('seven questions, one per name, then one card of seven rows with the quote the user typed first', asked === 7 && r.card && r.card.status === 'proposed'
    && (await itemsOf(r.card.id)).length === 7 && (await itemsOf(r.card.id)).every(i => i.request.call.body.fields.quote_number === 'QX-55'),
  [asked, qs.slice(-2), r.error || (r.card && r.card.status)]);
  if (r.card && r.card.status === 'proposed') await cancel('jordan.m', r.card);
  await q("DELETE FROM procurement_items WHERE company_code = $1 AND id LIKE 'pi-%-a' OR company_code = $1 AND id LIKE 'pi-%-b'", [CO]);
}

async function filesEachRow() {
  section('Procurement: two rows whose cost code moves, each with a file: the card names each row\'s file');
  await fresh();
  const bid = BID.concat([{ id: 'b-edge', cost_code: '06-600', sub_code: '10', description: 'Edging', quantity: 100, unit: 'LF', unit_cost: 9, bid_unit_cost: 9, budget: 900 }]);
  await q('UPDATE app_data SET value = $2::jsonb WHERE key = $1', [`${CO}:fct_project_rv`, JSON.stringify({ id: 'rv', 'project-name': RV, 'job-number': '24-118', bidItems: bid })]);
  for (const [doc, row] of [['doc-nails', 'pi-nails'], ['doc-tape', 'pi-tape']]) {
    await q(`INSERT INTO project_documents (id, company_code, division, project_id, filename, storage_key) VALUES ($1, $2, 'turf', 'rv', $3, $4)`, [doc, CO, `${doc}.pdf`, `${CO}/${doc}`]);
    await q(`INSERT INTO document_links (document_id, company_code, link_type, target_id) VALUES ($1, $2, 'procurement', $3)`, [doc, CO, row]);
  }
  const p = await propose('alex.r', 'propose_procurement_row_change', { job: RV, rows: ['Turf Nails', 'Seam Tape'], set: { cost_code: '06-600', sub_code: '10' } },
    { message: `move the Turf Nails and Seam Tape rows on ${RV} to cost code 06-600 sub 10` });
  const also = ((p.card && p.card.sections) || []).find(x => x.key === 'also') || { items: [] };
  ok('the Also section names each row\'s file, one line each', p.card && also.items.length === 2 && /^Turf Nails: The file attached to this row is filed in the 06-600 folder/.test(also.items[0])
    && /^Seam Tape: The file attached to this row is filed in the 06-600 folder/.test(also.items[1]), p.error || (p.card && p.card.sections));
  ok('  the shared note is said once, for the rows', p.card && p.card.notes.filter(n => /changes (this|one of these) rows? before you confirm/.test(n)).length === 1
    && p.card.notes.some(n => /If someone changes one of these rows before you confirm, nothing is saved and a new card shows the rows as they are then/.test(n)), p.card && p.card.notes);
  const afterLines = ((p.card && p.card.sections) || []).filter(x => x.key === 'afterwards').flatMap(x => x.items);
  ok('  and what Undo does, once, for the rows', afterLines.filter(t => /^Undo/.test(t)).length === 1
    && afterLines.filter(t => /^Undo/.test(t))[0] === 'Undo (level 2 and up, for 24 hours while no one changes these rows) opens one change card that puts these cells back as they were', p.card && p.card.sections);
  const mixed = await propose('alex.r', 'propose_procurement_row_change', { job: RV, rows: ['Turf Nails', 'Infill Sand'], set: { cost_code: '06-600', sub_code: '10' } },
    { message: `move the Turf Nails and Infill Sand rows on ${RV} to cost code 06-600 sub 10` });
  ok('  a row with a file and one without: what only one carries is said under its name', mixed.card
    && mixed.card.sections.find(x => x.key === 'also').items.length === 1 && /^Turf Nails: /.test(mixed.card.sections.find(x => x.key === 'also').items[0])
    && mixed.card.notes.some(n => /^Infill Sand: Only these cells change/.test(n)), mixed.error || (mixed.card && [mixed.card.sections, mixed.card.notes]));
  for (const c of [p.card, mixed.card]) if (c) await cancel('alex.r', c);
}

// ── T1: a card of several records, its level taken away before the confirm ──
// G6 adds no tool of its own (each group's suite runs every tool at every tier
// it may not use). What it adds is the confirm of several records: a login
// moved below the tool's level between the card and the confirm is refused at
// the first record, so nothing is written and nothing needs putting back.
async function t1Pass() {
  section('T1 (cards of several records): a level taken away before the confirm: refused, nothing written, nothing put back');
  await fresh();
  await fuelEntry(FULL('2026-12-02', 702, 30));
  await fuelEntry(FULL('2026-12-03', 703, 31));
  const sdoc = (id, title) => q(`INSERT INTO safety_documents (id, company_code, title, week_of, filename, storage_key, uploaded_by)
    VALUES ($1, $2, $3, '2026-11-23', $4, $5, 'alex.r')`, [id, CO, title, `${id}.pdf`, `${CO}/${id}`]);
  await sdoc('sd-t1-lock', 'Lockout Tagout Talk');
  await sdoc('sd-t1-silica', 'Silica Dust Talk');
  const writes = async () => {
    const out = [];
    for (const t of ['procurement_items', 'fuel_submissions', 'safety_documents']) {
      out.push((await q(`SELECT row_to_json(x)::text AS j FROM ${t} x WHERE company_code = $1 ORDER BY 1`, [CO])).map(r => r.j));
    }
    return flat(out);
  };
  const T1 = [
    ['propose_procurement_row_change', { job: RV, rows: RV3, set: { quote_number: 'Q-T1' } },
      `set the quote number on the Turf Nails, Seam Tape and Infill Sand rows on ${RV} to Q-T1`, 'jordan.m', { turf: 'level1' }],
    ['propose_fuel_approval', { approve: true, entries: [{ date: '12/02', truck: 702 }, { date: '12/03', truck: 703 }] },
      'approve the 12/02 and 12/03 fill-ups for trucks 702 and 703', 'fadmin', { fuel_admin: 'no_access' }],
    ['propose_safety_document_rate', { documents: ['Lockout Tagout Talk', 'Silica Dust Talk'], exclude: true },
      'leave the Lockout Tagout Talk and Silica Dust Talk documents out of the sign rate', 'alex.r', { safety: 'level2' }],
  ];
  for (const [tool, input, message, by, demote] of T1) {
    const p = await propose(by, tool, input, { message });
    const n = p.card ? (await itemsOf(p.card.id)).length : 0;
    if (!(p.card && p.card.status === 'proposed' && n > 1)) { ok(`${tool}: (setup) a card of several records for ${by}`, false, p.error || (p.card && [p.card.status, n])); continue; }
    const before = await writes();
    await setRoles(by, Object.assign({}, PEOPLE[by].roles, demote));
    let c;
    try { c = await confirm(by, p.card); } finally { await setRoles(by, PEOPLE[by].roles); }
    const log = (await logOf(p.card.id)).map(e => e.event);
    ok(`${tool}: ${n} records, ${by} moved down before the confirm: refused, nothing written, nothing put back`, c.statusCode === 403 && c.body.card
      && c.body.card.status === 'refused' && (await writes()) === before && !log.includes('executed') && !log.includes('put_back'),
    [c.statusCode, c.body && (c.body.error || (c.body.card && c.body.card.status)), log]);
    await fresh();
  }
}

(async () => {
  try {
    await setUp();
    await seed();
    await rowsDone();
    await rowsStale();
    await rowsRefused();
    await rowsPartial();
    await rowsChangedSince();
    await rowsOldConsole();
    await rowsInterrupted();
    await rowsStuck();
    await rowsLate();
    await undoOfUndo();
    await deletesOnePerCard();
    await contactsOnePerCard();
    await undoRightsAtConfirm();
    await fuelMany();
    await fuelBalancedUnapprove();
    await safetyMany();
    await personAndLogin();
    await copyAndBack();
    await copyBig();
    await chat();
    await listQuestions();
    await filesEachRow();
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
