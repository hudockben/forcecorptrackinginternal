#!/usr/bin/env node
'use strict';
/**
 * Mathis change cards on a job's invoices, Turf's combined invoices and
 * Turf's contract by year (PR 4 G3: api/lib/mathis-actions/kinds/
 * invoices.js), against a real Postgres, with the server half they write
 * through: the knobs a Mathis merge into a job record may name
 * (api/lib/mathis-knobs.js: keepYears, remove, undoAction), the tier check
 * over every key a merge changes (api/lib/job-field-tiers.js changeRefusal)
 * and the key removal in the data handler's versioned merge.
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-mathis-invoices-kinds-sql.js
 *      (schema applied: auth-schema.sql then neon-schema.sql)
 *
 * Driven through the real handlers, in-process (api/ai/mathis-actions.js
 * and PATCH /api/data/<key>), with the neon driver swapped for this pool.
 * The model is never called. Every name and figure is invented.
 *
 * Covers: a Turf level 2's split through Mathis with the server's bids while
 * the same body over HTTP stays 403; the split taken off at Turf level 3 and
 * 2 and refused at Paving level 2 and Turf level 1; remove and undoAction
 * held to the tier table over every key they name; an undoAction putting an
 * absent key back absent only while the record holds what its card left;
 * invoices added, changed (two on one card, a colleague's write between
 * them) and deleted (typed by number, else INVOICE <n>) with their Undo, a
 * legacy job's first line put back exactly; combined invoices made, changed
 * and deleted (no Undo; a 25-job one's record whole), all or nothing (a
 * Conflict on the third job puts the first two back), archived coverage
 * refused; a contract split started from the years named, changed and ended,
 * its Undo putting the stored bids back; what each tier reads (R20, the
 * hidden card for sales); and the phrases that open these tools.
 */

const path   = require('path');
const Module = require('module');
const { Pool } = require('pg');

const ROOT = path.resolve(__dirname, '..');
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'mathis-invoices-kinds-secret';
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
// The modules G3 adds: missing on the code before it, so each check that
// needs one fails there rather than the whole run.
const opt = p => { try { return require(path.join(ROOT, p)); } catch (err) { if (err.code === 'MODULE_NOT_FOUND') return null; throw err; } };
const actions  = require(path.join(ROOT, 'api/lib/mathis-actions'));
const registry = require(path.join(ROOT, 'api/lib/mathis-actions/registry.js'));
const rowKinds = require(path.join(ROOT, 'api/lib/mathis-actions/kinds'));
const intent   = require(path.join(ROOT, 'api/lib/mathis-actions/intent.js'));
const invokeM  = require(path.join(ROOT, 'api/lib/mathis-actions/invoke.js'));
const IK       = opt('api/lib/mathis-actions/kinds/invoices.js');
const TIERS_T  = opt('api/lib/job-field-tiers.js');
const MK       = opt('api/lib/mathis-knobs.js');
const JV       = require(path.join(ROOT, 'api/lib/job-version.js'));
const dataH    = require(path.join(ROOT, 'api/data/[key].js'));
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

const CO = 'MATHINVTEST';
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

const isoOf = t => new Date(t).toISOString().slice(0, 10);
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
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Fieldline Invoices Co', '{turf,paving,kiewit,mansio}')", [CO]);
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
// Invented, round figures. Maple Run Fields: a contract value of 100,000, two
// invoice lines (one numbered, one not), a bid budget of 40,000. Cedar Lane
// Park: 50,000, no invoices. Birch Hollow Courts: a revised amount of 30,000.
// Aspen Yard: keyed in before invoice lines (one Invoiced to Date figure).
// Pine Point Lot: archived.
const MAPLE = () => ({ id: 'g3j1', 'project-name': 'Maple Run Fields', 'job-number': 'MR-101', status: 'In Progress', 'contract-value': '100000', retention: '5',
  bidItems: [{ id: 'b1', cost_code: '2100', sub_code: '05', description: 'Sod install', quantity: '1000', unit: 'SF', unit_cost: '40' }],
  invoices: [{ id: 'a1', number: 'MR-1', date: '2026-05-01', amount: '20000', note: '' }, { id: 'a2', number: '', date: '', amount: '5000', note: '' }], invoiced: '25000' });
const CEDAR = () => ({ id: 'g3j2', 'project-name': 'Cedar Lane Park', 'job-number': 'CL-202', status: 'In Progress', 'contract-value': '50000', bidItems: [] });
const BIRCH = () => ({ id: 'g3j3', 'project-name': 'Birch Hollow Courts', 'job-number': 'BH-303', status: 'Awarded', 'revised-amount': '30000', bidItems: [] });
const ASPEN = () => ({ id: 'g3j4', 'project-name': 'Aspen Yard', 'job-number': 'AY-404', status: 'In Progress', 'contract-value': '20000', invoiced: '5000.50', bidItems: [] });
const PINE = () => ({ id: 'g3jA', 'project-name': 'Pine Point Lot', 'job-number': 'PP-909', status: 'Complete', 'contract-value': '10000', archived: true, archivedAt: '2026-11-01T00:00:00Z', bidItems: [] });
const IDS4 = ['g3j1', 'g3j2', 'g3j3', 'g3j4'];
async function seedAll(extra) {
  for (const d of DIVS) {
    await seedKey(idxKey(d), { ids: IDS4.concat(d === 'turf' && extra ? extra.map(x => x.id) : []), archived: ['g3jA'], _ts: 1000 });
    for (const v of [MAPLE(), CEDAR(), BIRCH(), ASPEN(), PINE()]) await seedKey(jobKey(d, v.id), v);
  }
  for (const v of extra || []) await seedKey(jobKey('turf', v.id), v);
}
const job = (d, id = 'g3j1') => blob(jobKey(d, id));
// Money and dates a card's identity (title, record, summary, typed text) never carries (R20).
const FIGURES = /\$|\d{1,3}(?:,\d{3})+|\b\d{4,}(?:\.\d+)?\b(?<!\b(?:19|20)\d{2}\b)|\d{1,2}\/\d{1,2}|\d{4}-\d\d-\d\d/;
const identityOf = card => [card.title, card.record, card.summary, card.confirm && card.confirm.typed].filter(Boolean).join(' | ');
const pv = require(path.join(ROOT, 'api/lib/mathis-actions/preview.js'));
const itemOf = async card => (await itemsOfCard(card.id))[0] || null;

// ── Wiring ──────────────────────────────────────────────────────────────────

const G3_KINDS = ['job.invoice', 'job.invoice.add', 'job.invoice.delete', 'job.combo', 'job.combo.delete', 'job.contractYears'];
const G3_TOOLS = { propose_job_invoice_change: 'job.invoice', propose_job_invoice: 'job.invoice.add', propose_job_invoice_delete: 'job.invoice.delete',
  propose_combined_invoice: 'job.combo', propose_combined_invoice_delete: 'job.combo.delete', propose_contract_split: 'job.contractYears' };
async function wiring() {
  section('Wiring: the six kinds, their tools, families and knobs');
  ok('kinds/invoices.js is in MODULES: the six kinds, of families invoice and contract-split, records job', Boolean(IK)
    && G3_KINDS.every(k => rowKinds.isRowKind(k) && rowKinds.spec(k).records === 'job')
    && G3_KINDS.every(k => rowKinds.spec(k).family === (k === 'job.contractYears' ? 'contract-split' : 'invoice')), G3_KINDS.filter(k => !rowKinds.isRowKind(k)));
  ok('…its tools, each ledger only:owner, red exactly for the two deletes', Object.entries(G3_TOOLS).every(([n, k]) => {
    const t = registry.ROW_TOOLS.find(x => x.name === n);
    return t && t.kind === k && t.ledger === 'only:owner' && Boolean(t.danger) === /_delete$/.test(n);
  }));
  ok('…the invoice deletes are the family\'s delete kinds; the split has none', same(intent.DELETE_KINDS.filter(k => G3_KINDS.includes(k)).sort(), ['job.combo.delete', 'job.invoice.delete']));
  // (Another lane's own knobs, PR 4 G4's bidLine and markComplete among them, are its suite's to check.)
  ok('mathis-knobs.js: the three knobs, one name each', Boolean(MK) && ['keepYears', 'remove', 'undoAction'].every(n => MK.KNOBS.filter(k => k === n).length === 1)
    && Object.isFrozen(MK.KNOBS), MK && MK.KNOBS);
  ok('job-field-tiers.js: changeRefusal, REMOVE_KEYS only the contract by year, UNDO_KEYS a card\'s keys', Boolean(TIERS_T) && typeof TIERS_T.changeRefusal === 'function'
    && same(TIERS_T.REMOVE_KEYS, ['contract-years']) && same(TIERS_T.UNDO_KEYS, ['invoices', 'invoiced', 'invoiceCombosGone', 'contract-years']));
  ok('only job.invoice is several records on one card; no delete is', rowKinds.spec('job.invoice') && rowKinds.spec('job.invoice').multi
    && G3_KINDS.filter(k => k !== 'job.invoice').every(k => !rowKinds.spec(k) || !rowKinds.spec(k).multi));
  ok('a combined invoice\'s delete has no Undo, and says so', rowKinds.spec('job.combo.delete') && rowKinds.spec('job.combo.delete').inverse({}) === null
    && /No Undo/.test(rowKinds.spec('job.combo.delete').noUndoNote({})));
}

// ── The handler: G3's knobs ─────────────────────────────────────────────────

async function mathisPatch(user, key, fields, o = {}) {
  const baseVersion = o.base === undefined ? await versionOf(key) : o.base;
  return quiet(() => invokeM.invoke('data/[key]', { method: 'PATCH', query: { key, versions: '1' }, body: { fields, baseVersion },
    authorization: 'Bearer ' + TOKENS[user], mathis: o.mathis }));
}
async function handler() {
  section('H: a Turf level 2\'s split through Mathis (keepYears) lands with the server\'s bids; the same body over HTTP stays 403');
  await seedAll();
  const K = jobKey('turf', 'g3j1');
  const split = { rest: '2026', years: [{ year: '2025', amount: '40000' }] };
  let r = await mathisPatch('turf.level2', K, { 'contract-years': split }, { mathis: { keepYears: true } });
  const cy = (await job('turf'))['contract-years'];
  ok('marked, its own mathis { keepYears }: 200, 2025\'s bid the share of the 40,000 bid budget (16,000)', r.status === 200
    && same(cy, { rest: '2026', years: [{ year: '2025', amount: '40000', bid: '16000' }] }), [r.status, r.body, cy]);
  await seedAll();
  r = await mathisPatch('turf.level2', K, { 'contract-years': split });
  ok('…marked with no mathis object of its own: 403 (the contract by year below level 3), nothing written', r.status === 403 && (await job('turf'))['contract-years'] === undefined, [r.status, r.body]);
  const vK = await versionOf(K);
  const h = await quiet(() => call(dataH, 'PATCH', `/api/data/${K}?key=${K}&versions=1`, { fields: { 'contract-years': split }, baseVersion: vK, mathis: { keepYears: true } }, 'turf.level2'));
  ok('…an HTTP PATCH whose body carries mathis: { keepYears: true }: 403, nothing written', h.statusCode === 403 && (await job('turf'))['contract-years'] === undefined, [h.statusCode, h.body]);
  const h2 = await quiet(() => call(dataH, 'PATCH', `/api/data/${K}?key=${K}&versions=1`, { fields: { 'contract-years': split }, baseVersion: vK }, 'turf.level3'));
  ok('…a Turf level 3\'s own page merge: as before (200, as sent)', h2.statusCode === 200 && same((await job('turf'))['contract-years'], split), [h2.statusCode, h2.body]);
  await seedAll();
  r = await mathisPatch('turf.level2', K, { 'contract-years': { rest: '2026', years: [{ year: '2025', amount: '40000', bid: '1' }] } }, { mathis: { keepYears: true } });
  ok('…a bid sent with keepYears is the server\'s all the same (16,000, not 1)', r.status === 200 && (await job('turf'))['contract-years'].years[0].bid === '16000', (await job('turf'))['contract-years']);
  r = await mathisPatch('turf.level2', K, { 'contract-years': split }, { mathis: { keepYears: true }, base: '2020-01-01T00:00:00.000000Z' });
  ok('…on an old version: 409 Conflict (the merge\'s), not the level\'s 403', r.status === 409 && r.body.error === 'Conflict', [r.status, r.body]);

  section('H: the split taken off (remove), at Turf level 3 and 2; refused at Paving level 2 and Turf level 1');
  const rm = {};
  for (const [who, d] of [['turf.level3', 'turf'], ['turf.level2', 'turf'], ['paving.level2', 'paving'], ['turf.level1', 'turf']]) {
    await seedAll();
    await seedKey(jobKey(d, 'g3j1'), Object.assign(MAPLE(), { 'contract-years': split }));
    r = await mathisPatch(who, jobKey(d, 'g3j1'), {}, { mathis: { remove: ['contract-years'] } });
    rm[who] = [r.status, (await job(d))['contract-years'] === undefined];
  }
  ok('Turf level 3 and 2: 200, the key gone; Paving level 2 and Turf level 1: 403, the split as it was', same(rm,
    { 'turf.level3': [200, true], 'turf.level2': [200, true], 'paving.level2': [403, false], 'turf.level1': [403, false] }), rm);
  await seedAll();
  r = await mathisPatch('turf.level3', K, {}, { mathis: { remove: ['contract-value'] } });
  const r2 = await mathisPatch('turf.level3', K, {}, { mathis: { remove: ['invoices'] } });
  const r3 = await mathisPatch('turf.admin', K, {}, { mathis: { undoAction: { remove: ['contract-value'], after: { 'contract-value': '100000' } } } });
  const r4 = await mathisPatch('turf.admin', K, {}, { mathis: { undoAction: { remove: ['invoices'], after: { invoices: MAPLE().invoices } } } });
  const r5 = await mathisPatch('turf.admin', K, {}, { mathis: { remove: [] } });
  ok('remove or undoAction naming contract-value or invoices with fields {}: 403 by the tier check (invoices alone: "changed together"), nothing taken off',
    [r, r2, r3, r4, r5].every(x => x.status === 403 && x.body.error === 'Refused') && /together/.test(r4.body.detail) && /Nothing to change/.test(r5.body.detail)
      && (await job('turf'))['contract-value'] === '100000' && (await job('turf')).invoices.length === 2, [r, r2, r3, r4, r5].map(x => [x.status, x.body && x.body.detail]));

  section('H: undoAction: a key absent before put back absent, only while the record holds what the card left');
  await seedAll();
  const A = jobKey('turf', 'g3j4');
  const before = await job('turf', 'g3j4');
  const added = { invoices: [{ id: 'invoiced-to-date', date: '', amount: '5000.50', number: '', note: '' }, { id: 'n1', date: '', amount: '1000', number: 'AY-9', note: '' }], invoiced: '6000.5' };
  r = await mathisPatch('turf.level2', A, added);
  ok('(setup) a legacy job\'s first line merged in (both keys, as _invOwn and _invSync make them)', r.status === 200, [r.status, r.body]);
  r = await mathisPatch('turf.level2', A, { invoiced: '5000.50' }, { mathis: { undoAction: { remove: ['invoices'], after: { invoices: added.invoices, invoiced: '6000.5' } } } });
  ok('undoAction putting back the absent invoices key and the figure: 200, the record exactly as before', r.status === 200 && same(await job('turf', 'g3j4'), before), [r.status, r.body, await job('turf', 'g3j4')]);
  await mathisPatch('turf.level2', A, added);
  await pagePatch('turf.admin', A, { invoiced: '7000' });
  r = await mathisPatch('turf.level2', A, { invoiced: '5000.50' }, { mathis: { undoAction: { remove: ['invoices'], after: { invoices: added.invoices, invoiced: '6000.5' } } } });
  ok('…the record moved since (Invoiced to Date changed on the page): 409 Conflict, nothing put back', r.status === 409 && (await job('turf', 'g3j4')).invoiced === '7000'
    && Array.isArray((await job('turf', 'g3j4')).invoices), [r.status, r.body]);
  r = await mathisPatch('turf.level2', A, { invoiced: '5000.50', status: 'Complete' }, { mathis: { undoAction: { remove: ['invoices'], after: { invoices: added.invoices, invoiced: '7000' } } } });
  const r6 = await mathisPatch('turf.level2', A, { 'contract-value': '1' }, { mathis: { undoAction: { remove: [], after: { 'contract-value': '20000' } } } });
  ok('…one setting a key its card did not change (status), or naming contract-value: 403, nothing written', r.status === 403 && r6.status === 403
    && (await job('turf', 'g3j4')).status === 'In Progress' && (await job('turf', 'g3j4'))['contract-value'] === '20000', [[r.status, r.body], [r6.status, r6.body]]);
  const vA = await versionOf(A);
  const h3 = await quiet(() => call(dataH, 'PATCH', `/api/data/${A}?key=${A}&versions=1`, { fields: { invoiced: '1' }, baseVersion: vA, mathis: { undoAction: { remove: ['invoices'], after: {} } } }, 'turf.admin'));
  ok('…an HTTP PATCH carrying undoAction: the page\'s merge alone (the invoices key not taken off)', h3.statusCode === 200 && Array.isArray((await job('turf', 'g3j4')).invoices), [h3.statusCode, h3.body]);
  ok('patchKnobs(): null off a Mathis call, off a job record, or with no knob', Boolean(MK) && typeof MK.patchKnobs === 'function'
    && (await MK.patchKnobs(pool_sql, { method: 'PATCH', body: {}, query: {}, mathis: { keepYears: true } }, K, S(K), {}, null)) === null
    && (await MK.patchKnobs(pool_sql, { method: 'PATCH', body: {}, query: {}, [Symbol.for('fct.mathis-call')]: true }, K, S(K), {}, null)) === null);
}

// ── Invoice lines ───────────────────────────────────────────────────────────

const INV_ASK = d => [{ division: DLABEL[d], job: 'Maple Run Fields', amount: '3000', number: 'MR-7', date: '2026-06-30' },
  { message: `add invoice MR-7 for 3000 dated 2026-06-30 to the Maple Run Fields job in ${DLABEL[d]}` }];
const L2UP = ['level2', 'level3', 'admin'];
async function invoices() {
  section('T1: an invoice added, at each tier in each division (level 2 and up)');
  await seedAll();
  const seen = {};
  for (const d of DIVS) for (const t of ['sales', 'level1', 'level2', 'level3', 'admin', 'no_access']) {
    const p = await propose(`${d}.${t}`, 'propose_job_invoice', ...INV_ASK(d));
    seen[`${d}.${t}`] = isCard(p);
    if (isCard(p)) await cancel(`${d}.${t}`, p.card);
  }
  const want = {};
  for (const d of DIVS) for (const t of ['sales', 'level1', 'level2', 'level3', 'admin', 'no_access']) want[`${d}.${t}`] = L2UP.includes(t);
  ok('a card for level 2, 3 and admin in all four divisions; none for sales, level 1 or no access', same(seen, want), seen);

  section('An invoice added: lands at the foot, Invoiced to Date follows; Undo is the typed delete');
  await seedAll();
  let p = await propose('kiewit.level2', 'propose_job_invoice', ...INV_ASK('kiewit'));
  ok('(setup) the card', isCard(p), p.error || p.refused);
  if (isCard(p)) {
    ok('its identity names no figure and no date (R20)', !FIGURES.test(identityOf(p.card)) && /Maple Run Fields/.test(p.card.title), identityOf(p.card));
    const w0 = jobWrites();
    const c = await confirm('kiewit.level2', p.card);
    const v = await job('kiewit');
    ok('confirmed: one write, the line third, Invoiced to Date 28000, the job named to open pages', done(c) && jobWrites() - w0 === 1 && v.invoices.length === 3
      && same(v.invoices[2], Object.assign({}, v.invoices[2], { number: 'MR-7', amount: '3000', date: '2026-06-30' })) && v.invoiced === '28000'
      && same(cardOf(c).result && cardOf(c).result.touched && cardOf(c).result.touched.ids, ['g3j1']), [statusOfC(c), v.invoices, v.invoiced]);
    const u = done(c) ? await undo('kiewit.level2', p.card) : null;
    const uc = u && u.body && u.body.card;
    ok('Undo: the delete card, red, typed MR-7', isNewCard(u, p.card) && uc.kind === 'job.invoice.delete' && uc.danger === true && uc.confirm.typed === 'MR-7', u && u.body);
    if (isNewCard(u, p.card)) {
      const c2 = await confirm('kiewit.level2', Object.assign(uc, { thread: p.card.thread }), { confirmText: 'mr-7' });
      ok('…typed and confirmed: the record as before', done(c2) && same(await job('kiewit'), MAPLE()), [statusOfC(c2), (await job('kiewit')).invoices]);
    }
  }

  section('A legacy job (one Invoiced to Date figure): its first line, then Undo restores the exact record');
  await seedAll();
  p = await propose('turf.level2', 'propose_job_invoice', { job: 'Aspen Yard', amount: '1000', number: 'AY-9' }, { message: 'add invoice AY-9 for 1000 to the Aspen Yard job' });
  ok('(setup) the card says the figure becomes a line', isCard(p) && /becomes an invoice line/.test(sectionText(p.card, 'afterwards')), p.error || (p.card && sectionText(p.card, 'afterwards')));
  if (isCard(p)) {
    const c = await confirm('turf.level2', p.card);
    const v = await job('turf', 'g3j4');
    ok('confirmed: the figure is the first line (invoiced-to-date), the new one second, the sum 6000.5', done(c) && v.invoices.length === 2
      && v.invoices[0].id === 'invoiced-to-date' && v.invoices[0].amount === '5000.50' && v.invoiced === '6000.5', [statusOfC(c), v]);
    const u = done(c) ? await undo('turf.level2', p.card) : null;
    const uc = u && u.body && u.body.card;
    ok('Undo: a typed delete card', isNewCard(u, p.card) && uc.kind === 'job.invoice.delete' && uc.confirm.typed === 'AY-9', u && u.body);
    if (isNewCard(u, p.card)) {
      const c2 = await confirm('turf.level2', Object.assign(uc, { thread: p.card.thread }), { confirmText: 'AY-9' });
      ok('…confirmed: the record exactly as it was (no invoices key, Invoiced to Date 5000.50)', done(c2) && same(await job('turf', 'g3j4'), ASPEN()), [statusOfC(c2), await job('turf', 'g3j4')]);
    }
  }

  section('Two invoices of one job given the same change: one card, both land; Undo sets both back');
  await seedAll();
  p = await propose('paving.level2', 'propose_job_invoice_change', { job: 'Maple Run Fields', invoices: ['MR-1', '2'], note: 'Paid in full' },
    { message: 'set the note on invoices MR-1 and 2 of the Maple Run Fields job to Paid in full' });
  ok('(setup) one card of two invoices', isCard(p) && (await itemsOfCard(p.card.id)).length === 2, p.error || p.refused);
  if (isCard(p)) {
    const w0 = jobWrites();
    const c = await confirm('paving.level2', p.card);
    const v = await job('paving');
    ok('confirmed: two writes, both notes set, nothing else changed', done(c) && jobWrites() - w0 === 2 && v.invoices.every(l => l.note === 'Paid in full')
      && v.invoiced === '25000' && v.invoices[0].amount === '20000', [statusOfC(c), v.invoices]);
    const u = done(c) ? await undoAll('paving.level2', p.card) : {};
    ok('Undo: both notes blank again, the record as before', u.offered && done(u.c) && same(await job('paving'), MAPLE()), [statusOfC(u.c), (await job('paving')).invoices]);
  }
  await seedAll();
  p = await propose('paving.level2', 'propose_job_invoice_change', { job: 'Maple Run Fields', invoices: ['MR-1', '2'], note: 'Paid in full' },
    { message: 'set the note on invoices MR-1 and 2 of the Maple Run Fields job to Paid in full' });
  if (isCard(p)) {
    // A colleague's write lands after the first invoice's write, before the second's.
    const was = invokeM.HANDLERS['data/[key]'];
    let n = 0;
    invokeM.HANDLERS['data/[key]'] = () => async (req, res) => {
      if (req.method === 'PATCH' && ++n === 2) await pagePatch('paving.admin', jobKey('paving', 'g3j1'), { notes: 'colleague' });
      return was()(req, res);
    };
    let c;
    try { c = await confirm('paving.level2', p.card); } finally { invokeM.HANDLERS['data/[key]'] = was; }
    const v = await job('paving');
    ok('a colleague\'s write between the two: the card stale, the first put back, the colleague\'s kept', !done(c) && v.invoices.every(l => l.note === '')
      && v.notes === 'colleague', [statusOfC(c), v.invoices, v.notes]);
  } else ok('(setup) the two-invoice card again', false, p.error);

  section('An invoice deleted: red, typed by its number, else INVOICE <its place>; Undo puts it back at its place');
  await seedAll();
  p = await propose('mansio.level3', 'propose_job_invoice_delete', { job: 'Maple Run Fields', invoice: 'MR-1' }, { message: 'delete invoice MR-1 on the Maple Run Fields job' });
  ok('a numbered invoice: typed MR-1, red, title names no figure or date', isCard(p) && p.card.danger === true && p.card.confirm.typed === 'MR-1' && !FIGURES.test(identityOf(p.card)), p.error || identityOf(p.card || {}));
  if (isCard(p)) {
    const wrong = await confirm('mansio.level3', p.card, { confirmText: '20000' });
    ok('…the amount typed instead: refused, nothing deleted', !done(wrong) && (await job('mansio')).invoices.length === 2, statusOfC(wrong));
    const c = await confirm('mansio.level3', p.card, { confirmText: 'MR-1' });
    ok('…typed: the line gone, Invoiced to Date 5000', done(c) && (await job('mansio')).invoices.length === 1 && (await job('mansio')).invoiced === '5000', statusOfC(c));
    const u = done(c) ? await undoAll('mansio.level3', p.card) : {};
    ok('Undo: back first, with its id, the record as before', u.offered && done(u.c) && same(await job('mansio'), MAPLE()), [statusOfC(u.c), (await job('mansio')).invoices]);
  }
  p = await propose('mansio.level3', 'propose_job_invoice_delete', { job: 'Maple Run Fields', invoice: '2' }, { message: 'delete invoice 2 on the Maple Run Fields job' });
  ok('an invoice with no number: typed INVOICE 2 (its place), never its amount', isCard(p) && p.card.confirm.typed === 'INVOICE 2' && !FIGURES.test(identityOf(p.card)), p.error || identityOf(p.card || {}));
  if (isCard(p)) await cancel('mansio.level3', p.card);

  section('Refused: an archived job, a share of a combined invoice, a date or figure the user did not type');
  p = await propose('turf.admin', 'propose_job_invoice', { job: 'Pine Point Lot', amount: '100' }, { message: 'add an invoice for 100 to the Pine Point Lot job' });
  ok('an archived job: no card, "Restore it first"', !isCard(p) && /Restore it first/.test(p.refused || p.error || ''), p.refused || p.error);
  p = await propose('turf.admin', 'propose_job_invoice', { job: 'Maple Run Fields', amount: '3500' }, { message: 'add an invoice to the Maple Run Fields job' });
  ok('an amount not typed: no card', !isCard(p) && /not in what they typed/.test(p.error || ''), p.error);
}

// ── Combined invoices ───────────────────────────────────────────────────────

const shareOf = (v, cid) => (v.invoices || []).find(l => l && l.combo && String(l.combo.id) === String(cid)) || null;
const COMBO_MSG = 'combine invoice CB-7 for 9000 between Maple Run Fields, Cedar Lane Park and Birch Hollow Courts by contract';
const COMBO_IN = { jobs: ['Maple Run Fields', 'Cedar Lane Park', 'Birch Hollow Courts'], total: '9000', by: 'contract', number: 'CB-7' };
async function combos() {
  section('Combined invoices: Turf level 2 and up; three jobs by contract, all or nothing');
  await seedAll();
  const who = {};
  for (const t of ['sales', 'level1', 'level2', 'level3', 'admin']) {
    const p = await propose(`turf.${t}`, 'propose_combined_invoice', COMBO_IN, { message: COMBO_MSG });
    who[t] = isCard(p);
    if (isCard(p)) await cancel(`turf.${t}`, p.card);
  }
  const pv2 = await propose('paving.admin', 'propose_combined_invoice', Object.assign({ division: 'Paving' }, COMBO_IN), { message: COMBO_MSG + ' in Paving' });
  ok('a card for Turf level 2, 3 and admin; none for sales or level 1, none in Paving', same(who, { sales: false, level1: false, level2: true, level3: true, admin: true }) && !isCard(pv2), [who, pv2.refused || pv2.error]);
  let p = await propose('turf.level2', 'propose_combined_invoice', COMBO_IN, { message: COMBO_MSG });
  let cid = null;
  if (isCard(p)) {
    ok('its identity names no figure or date', !FIGURES.test(identityOf(p.card)) && /CB-7/.test(p.card.title), identityOf(p.card));
    const w0 = jobWrites();
    const c = await confirm('turf.level2', p.card);
    const [a, b, d] = await Promise.all(['g3j1', 'g3j2', 'g3j3'].map(id => job('turf', id)));
    cid = (await itemOf(p.card)).request.cid;
    // 9000 by 100,000 / 50,000 / 30,000: 5000, 2500, 1500.
    ok('confirmed: three writes, shares 5000 / 2500 / 1500, each Invoiced to Date up by its share', done(c) && jobWrites() - w0 === 3
      && shareOf(a, cid).amount === '5000' && shareOf(b, cid).amount === '2500' && shareOf(d, cid).amount === '1500'
      && a.invoiced === '30000' && b.invoiced === '2500' && d.invoiced === '1500', [statusOfC(c), a.invoiced, b.invoiced, d.invoiced]);
    ok('…the open pages told every job it wrote', same((cardOf(c).result.touched.ids || []).slice().sort(), ['g3j1', 'g3j2', 'g3j3']), cardOf(c).result && cardOf(c).result.touched);
    ok('…each share as the page\'s planner makes one (one combo, rev 1, every job\'s line named)', [a, b, d].every(v => shareOf(v, cid).combo.rev === 1 && shareOf(v, cid).number === 'CB-7'
      && shareOf(v, cid).combo.jobs.length === 3));
    // An invoice share is the combined invoice's, not the line's to change.
    const sh = await propose('turf.level2', 'propose_job_invoice_change', { job: 'Cedar Lane Park', invoice: 'CB-7', note: 'x' }, { message: 'set the note on invoice CB-7 on the Cedar Lane Park job to x' });
    ok('a share changed as an invoice line: refused (the Combined invoice dialog, or the combined card)', !isCard(sh) && /share of a combined invoice/.test(sh.refused || sh.error || ''), sh.refused || sh.error);
    const u = await undo('turf.level2', p.card);
    const uc = u && u.body && u.body.card;
    ok('Undo of a new one: its delete card, red, typed CB-7', isNewCard(u, p.card) && uc.kind === 'job.combo.delete' && uc.danger && uc.confirm.typed === 'CB-7', u && u.body);
    if (isNewCard(u, p.card)) await cancel('turf.level2', Object.assign(uc, { thread: p.card.thread }));
  } else ok('(setup) the combined card', false, p.error || p.refused);

  section('A combined invoice changed (its total), and its Undo (the copy before set again)');
  if (cid) {
    p = await propose('turf.level3', 'propose_combined_invoice', { job: 'Maple Run Fields', invoice: 'CB-7', total: '12000' }, { message: 'change the combined invoice CB-7 on Maple Run Fields to 12000' });
    if (isCard(p)) {
      const c = await confirm('turf.level3', p.card);
      const [a, b, d] = await Promise.all(['g3j1', 'g3j2', 'g3j3'].map(id => job('turf', id)));
      ok('confirmed: shares 6666.67 / 3333.33 / 2000 (cents to the largest), rev 2', done(c) && shareOf(a, cid).amount === '6666.67' && shareOf(b, cid).amount === '3333.33'
        && shareOf(d, cid).amount === '2000' && shareOf(a, cid).combo.rev === 2, [statusOfC(c), a.invoices]);
      const u = done(c) ? await undoAll('turf.level3', p.card) : {};
      const [a2, b2] = await Promise.all(['g3j1', 'g3j2'].map(id => job('turf', id)));
      ok('Undo: 5000 / 2500 again, a newer revision (3)', u.offered && done(u.c) && shareOf(a2, cid).amount === '5000' && shareOf(b2, cid).amount === '2500'
        && shareOf(a2, cid).combo.rev === 3, [statusOfC(u.c), u.u && u.u.body && u.u.body.error]);
    } else ok('(setup) the change card', false, p.error || p.refused);
  }

  section('A Conflict on the third job puts the first two back; archived coverage refused');
  await seedAll();
  p = await propose('turf.admin', 'propose_combined_invoice', COMBO_IN, { message: COMBO_MSG });
  if (isCard(p)) {
    const was = invokeM.HANDLERS['data/[key]'];
    let n = 0;
    invokeM.HANDLERS['data/[key]'] = () => async (req, res) => {
      if (req.method === 'PATCH' && ++n === 3) await pagePatch('turf.level3', jobKey('turf', 'g3j3'), { notes: 'colleague' });
      return was()(req, res);
    };
    let c;
    try { c = await confirm('turf.admin', p.card); } finally { invokeM.HANDLERS['data/[key]'] = was; }
    const vs = await Promise.all(['g3j1', 'g3j2', 'g3j3'].map(id => job('turf', id)));
    ok('the third job\'s write meets a Conflict: none carries a share, the first two exactly as before, the colleague\'s note kept', !done(c)
      && same(vs[0], MAPLE()) && same(vs[1], CEDAR()) && same(vs[2], Object.assign(BIRCH(), { notes: 'colleague' })), [statusOfC(c), vs.map(v => v.invoices)]);
  } else ok('(setup) the combined card', false, p.error);
  p = await propose('turf.admin', 'propose_combined_invoice', { jobs: ['Maple Run Fields', 'Pine Point Lot'], total: '100', by: 'contract' },
    { message: 'combine an invoice for 100 between Maple Run Fields and Pine Point Lot' });
  ok('a job it would cover archived: no card, said so', !isCard(p) && /archived/.test(p.refused || p.error || ''), p.refused || p.error);
  await seedAll();
  p = await propose('turf.admin', 'propose_combined_invoice', COMBO_IN, { message: COMBO_MSG });
  if (isCard(p)) {
    await confirm('turf.admin', p.card);
    const id = (await itemOf(p.card)).request.cid;
    await seedKey(jobKey('turf', 'g3j3'), Object.assign(await job('turf', 'g3j3'), { archived: true, archivedAt: '2026-12-01T00:00:00Z' }), '0 seconds');
    const e = await propose('turf.admin', 'propose_combined_invoice', { job: 'Maple Run Fields', invoice: 'CB-7', total: '100' }, { message: 'change the combined invoice CB-7 on Maple Run Fields to 100' });
    const dl = await propose('turf.admin', 'propose_combined_invoice_delete', { job: 'Maple Run Fields', invoice: 'CB-7' }, { message: 'delete the combined invoice CB-7 on Maple Run Fields' });
    ok('one it covers archived since: neither a change nor a delete card (its dialog on the Projects tab)', !isCard(e) && !isCard(dl)
      && /archived job/.test(e.refused || e.error || '') && /archived job/.test(dl.refused || dl.error || ''), [e.refused || e.error, dl.refused || dl.error]);
    void id;
  }

  section('A combined invoice deleted: red, typed, no Undo; a 25-job one\'s record of every share, whole');
  const many = Array.from({ length: 25 }, (_, i) => ({ id: `g3m${i + 1}`, 'project-name': `Test Field ${String(i + 1).padStart(2, '0')}`, 'job-number': `TF-${501 + i}`,
    status: 'In Progress', 'contract-value': '1000', bidItems: [] }));
  await seedAll(many);
  const names = many.map(m => m['project-name']);
  p = await propose('turf.admin', 'propose_combined_invoice', { jobs: names, total: '25000', by: 'contract' },
    { message: `combine an invoice for 25000 between ${names.join(', ')}` });
  ok('(setup) a 25-job combined invoice made', isCard(p), p.error || p.refused);
  if (isCard(p)) {
    const c0 = await confirm('turf.admin', p.card);
    ok('  confirmed: 25 jobs carry 1000 each', done(c0) && (await Promise.all(many.map(m => job('turf', m.id)))).every(v => (v.invoices || []).some(l => l.combo && l.amount === '1000')), statusOfC(c0));
    const dp = await propose('turf.admin', 'propose_combined_invoice_delete', { job: 'Test Field 01' }, { message: 'delete the combined invoice on Test Field 01' });
    ok('the delete card: red, typed INVOICE (no number), says No Undo, names no figure', isCard(dp) && dp.card.danger && dp.card.confirm.typed === 'INVOICE'
      && /No Undo/.test(sectionText(dp.card, 'afterwards')) && !FIGURES.test(identityOf(dp.card)), dp.error || dp.refused || (dp.card && identityOf(dp.card)));
    if (isCard(dp)) {
      const it = await itemOf(dp.card);
      ok('…its item holds every one of the 25 shares', it && it.before && it.before.shares.length === 25 && it.before.shares.every(s => s.line.amount === '1000'), it && it.before && it.before.shares && it.before.shares.length);
      const c = await confirm('turf.admin', dp.card, { confirmText: 'invoice' });
      const vs = await Promise.all(many.map(m => job('turf', m.id)));
      ok('…typed: off every job, each marked deleted, Invoiced to Date 0', done(c) && vs.every(v => !(v.invoices || []).some(l => l.combo) && v.invoiceCombosGone && Object.keys(v.invoiceCombosGone).length === 1
        && String(v.invoiced) === ''), statusOfC(c));
      const log = await q(`SELECT detail FROM mathis_action_log WHERE action_id = $1 AND event = 'executed'`, [dp.card.id]);
      ok('…the change log\'s record of it whole (25 shares, not cut short)', log.length === 1 && !log[0].detail.before.truncated && log[0].detail.before.shares.length === 25, log[0] && Object.keys(log[0].detail.before || {}));
      const u = await undo('turf.admin', dp.card);
      ok('…no Undo', !isNewCard(u, dp.card), u && u.body);
    }
  }
}

// ── Contract by year ────────────────────────────────────────────────────────

const SPLIT_MSG = 'split the contract on job MR-101 between 2025 and 2026, 40,000 in 2025';
const SPLIT_IN = { job: 'MR-101', action: 'start', years: [{ year: '2025', amount: '40000' }, { year: '2026' }] };
async function splits() {
  section('Contract by year: Turf level 2 and up, from the years the user names');
  await seedAll();
  const who = {};
  for (const t of ['sales', 'level1', 'level2', 'level3', 'admin']) {
    const p = await propose(`turf.${t}`, 'propose_contract_split', SPLIT_IN, { message: SPLIT_MSG });
    who[t] = isCard(p);
    if (isCard(p)) await cancel(`turf.${t}`, p.card);
  }
  const pp = await propose('paving.admin', 'propose_contract_split', Object.assign({ division: 'Paving' }, SPLIT_IN), { message: SPLIT_MSG + ' in Paving' });
  ok('a card for Turf level 2, 3 and admin; none for sales or level 1; none in Paving', same(who, { sales: false, level1: false, level2: true, level3: true, admin: true }) && !isCard(pp), [who, pp.refused || pp.error]);
  const one = await propose('turf.level2', 'propose_contract_split', { job: 'MR-101', action: 'start', years: [{ year: '2025' }] }, { message: 'split the contract on job MR-101 for 2025' });
  ok('one year named: no card (a split names two or more)', !isCard(one) && /two years or more/.test(one.error || ''), one.error);
  const untyped = await propose('turf.level2', 'propose_contract_split', { job: 'MR-101', action: 'start', years: [{ year: '2024' }, { year: '2026' }] }, { message: SPLIT_MSG });
  ok('a year the user did not name: no card', !isCard(untyped), untyped.error);
  const pa = await propose('turf.admin', 'propose_contract_split', SPLIT_IN, { message: SPLIT_MSG });
  if (isCard(pa)) {
    const asL2 = pv.filterCard(pa.card, await authzOf('turf.level2'));
    const asL3 = pv.filterCard(pa.card, await authzOf('turf.level3'));
    const asS = pv.filterCard(pa.card, await authzOf('turf.sales'));
    ok('an admin\'s card: a level 2 reads Year parts and the rest year, no bid budget; level 3 the bid budget per year too; sales the hidden card', asL2 && !rowKeys(asL2).includes('bid')
      && rowKeys(asL2).includes('part') && rowKeys(asL3).includes('bid') && pv.cardHidden(pa.card, await authzOf('turf.sales')) && !rowKeys(asS).length,
      [asL2 && rowKeys(asL2), asL3 && rowKeys(asL3), asS && rowKeys(asS)]);
    await cancel('turf.admin', pa.card);
  } else ok('(setup) an admin\'s split card', false, pa.error || pa.refused);
  let p = await propose('turf.level2', 'propose_contract_split', SPLIT_IN, { message: SPLIT_MSG });
  if (isCard(p)) {
    ok('…its maker, a level 2, is shown no bid budget', !rowKeys(p.card).includes('bid'), rowKeys(p.card));
    ok('…the request sends no bid', !/"bid"/.test(JSON.stringify((await itemOf(p.card)).request.fields)), (await itemOf(p.card)).request.fields);
    const c = await confirm('turf.level2', p.card);
    ok('confirmed by a Turf level 2: stored with the server\'s bid (16000), 2026 takes the rest', done(c)
      && same((await job('turf'))['contract-years'], { rest: '2026', years: [{ year: '2025', amount: '40000', bid: '16000' }] }), [statusOfC(c), (await job('turf'))['contract-years']]);
    const u = done(c) ? await undoAll('turf.level2', p.card) : {};
    ok('Undo: no split again (the key taken off)', u.offered && done(u.c) && same(await job('turf'), MAPLE()), [statusOfC(u.c), (await job('turf'))['contract-years']]);
  } else ok('(setup) the split card', false, p.error || p.refused);

  section('A level 3\'s year changed, the bid budget changed after, then Undo: the stored bids put back');
  await seedAll();
  await seedKey(jobKey('turf', 'g3j1'), Object.assign(MAPLE(), { 'contract-years': { rest: '2026', years: [{ year: '2025', amount: '40000', bid: '15000' }] } }));
  p = await propose('turf.level3', 'propose_contract_split', { job: 'MR-101', action: 'set', year: '2025', amount: '50000' }, { message: 'set 2025\'s part of the contract on job MR-101 to 50,000' });
  if (isCard(p)) {
    const c = await confirm('turf.level3', p.card);
    ok('confirmed: 2025 50000, its bid the share of the budget (20000)', done(c) && same((await job('turf'))['contract-years'].years, [{ year: '2025', amount: '50000', bid: '20000' }]), (await job('turf'))['contract-years']);
    await q(`UPDATE app_data SET value = jsonb_set(value, '{bidItems,0,unit_cost}', '"60"') WHERE key = $1`, [S(jobKey('turf', 'g3j1'))]);
    const u = done(c) ? await undoAll('turf.level3', p.card) : {};
    ok('Undo after the bid budget changed: the split exactly as stored before (2025 40000, bid 15000)', u.offered && done(u.c)
      && same((await job('turf'))['contract-years'], { rest: '2026', years: [{ year: '2025', amount: '40000', bid: '15000' }] }), [statusOfC(u.c), (await job('turf'))['contract-years']]);
  } else ok('(setup) the level 3 card', false, p.error || p.refused);

  section('The split ended (all in one year), at Turf level 2; dropping the last year ends it too');
  await seedAll();
  await seedKey(jobKey('turf', 'g3j1'), Object.assign(MAPLE(), { 'contract-years': { rest: '2026', years: [{ year: '2025', amount: '40000', bid: '16000' }] } }));
  p = await propose('turf.level2', 'propose_contract_split', { job: 'MR-101', action: 'clear' }, { message: 'put all of the contract on job MR-101 in one year' });
  if (isCard(p)) {
    const c = await confirm('turf.level2', p.card);
    ok('confirmed: the key taken off', done(c) && (await job('turf'))['contract-years'] === undefined, statusOfC(c));
    const u = done(c) ? await undoAll('turf.level2', p.card) : {};
    ok('Undo: the split back exactly, its bid as stored', u.offered && done(u.c) && same((await job('turf'))['contract-years'].years, [{ year: '2025', amount: '40000', bid: '16000' }]), statusOfC(u.c));
  } else ok('(setup) the clear card', false, p.error || p.refused);
  p = await propose('turf.level2', 'propose_contract_split', { job: 'MR-101', action: 'drop', year: '2025' }, { message: 'drop 2025 from the contract split on job MR-101' });
  if (isCard(p)) {
    const c = await confirm('turf.level2', p.card);
    ok('the only year besides the rest dropped: the split ends, the key off', done(c) && (await job('turf'))['contract-years'] === undefined && /split ends/.test(sectionText(p.card, 'afterwards')), statusOfC(c));
  } else ok('(setup) the drop card', false, p.error || p.refused);
}

// ── R20 and the readers ─────────────────────────────────────────────────────

async function readers() {
  section('R20: what each tier reads of each card; a maker moved to sales reads the hidden card');
  await seedAll();
  const cards = [
    await propose('turf.admin', 'propose_job_invoice', ...INV_ASK('turf')),
    await propose('turf.admin', 'propose_job_invoice_delete', { job: 'Maple Run Fields', invoice: 'MR-1' }, { message: 'delete invoice MR-1 on the Maple Run Fields job' }),
    await propose('turf.admin', 'propose_combined_invoice', COMBO_IN, { message: COMBO_MSG }),
    await propose('turf.admin', 'propose_contract_split', SPLIT_IN, { message: SPLIT_MSG }),
  ];
  ok('(setup) four cards', cards.every(isCard), cards.map(x => x.error || x.refused));
  for (const p of cards.filter(isCard)) {
    const k = p.card.kind;
    const l1 = pv.filterCard(p.card, await authzOf('turf.level1'));
    const l2 = pv.filterCard(p.card, await authzOf('turf.level2'));
    ok(`${k}: a level 1 and a level 2 read its rows (figures included); a sales reader the hidden card; no identity carries a figure or a date`,
      l1 && rowKeys(l1).length > 2 && l2 && rowKeys(l2).length > 2 && pv.cardHidden(p.card, await authzOf('turf.sales'))
      && !FIGURES.test(identityOf(p.card)), [l1 && rowKeys(l1), identityOf(p.card)]);
  }
  const del = cards[1];
  if (isCard(del)) {
    await setRoles('turf.admin', { turf: 'sales' });
    let own;
    try { own = await act('GET', `/api/ai/mathis-actions?id=${del.card.id}&thread=${del.thread}`, null, 'turf.admin'); } finally { await setRoles('turf.admin', PEOPLE['turf.admin'].roles); }
    const oc = own.body && own.body.card;
    ok('the delete card\'s maker, moved to sales, re-reads it: the hidden card (no rows, no number, no figure)', oc && !rowsOf(oc).length && !/MR-1|20,000|\$/.test(JSON.stringify(oc)), oc);
  }
  for (const p of cards.filter(isCard)) await cancel('turf.admin', p.card);
  ok('readerSees: false for a sales or no-access reader, true for level 1', rowKinds.readerSees({ kind: 'job.invoice', division: 'turf' }, await authzOf('turf.level1'))
    && !rowKinds.readerSees({ kind: 'job.invoice', division: 'turf' }, await authzOf('turf.sales'))
    && !rowKinds.readerSees({ kind: 'job.combo', division: 'turf' }, await authzOf('paving.admin')));
}

// ── Which turns open these tools ────────────────────────────────────────────

async function phrases() {
  section('Intent: the phrases that open the invoice and contract-split families, and those that stay shut');
  const fam = t => intent.readIntent(t).families;
  const cases = [
    ['date invoice 1001 on job MR-101 12/31', ['invoice']],
    ['add an invoice for 3000 to the Maple Run Fields job', ['invoice']],
    ['delete invoice 2 on job MR-101', ['invoice']],
    ['combine invoice CB-7 for 9000 between MR-101 and CL-202', ['invoice']],
    ['split the contract on job MR-101 between 2025 and 2026', ['contract-split']],
    ['put all of the contract on job MR-101 in one year', ['contract-split']],
    ['attach the invoice to PO-0043', []],
    ['split this PO', []],
    ['how do I add an invoice', []],
    ['change the supplier invoice on job MR-101', []],
    ['put the invoices for job MR-101 in a table', []],
    // The word job or project right after "invoice" is the job, not the
    // invoice's own number.
    ['add invoice job 1001 for 5000', ['invoice']],
    ['add invoice project 1001 for 5000', ['invoice']],
    ['add invoice 1001 for 5000 to job MR-101', ['invoice']],
  ];
  for (const [t, want] of cases) {
    const got = fam(t).filter(f => ['invoice', 'contract-split'].includes(f));
    ok(`"${t}": ${want.length ? want.join(', ') : 'neither'}`, same(got, want), got);
  }
  ok('"delete invoice 2 on job MR-101": the invoice family\'s delete tools', intent.readIntent('delete invoice 2 on job MR-101').delFamilies.includes('invoice'));
  ok('"attach the invoice to PO-0043": the purchase-order family as before', intent.readIntent('attach the invoice to PO-0043').families.every(f => !['invoice', 'contract-split'].includes(f)));
}

// ── What the review of G3 found (B1) ───────────────────────────────────────

const EX = require(path.join(ROOT, 'api/lib/mathis-actions/execute.js'));
const msgOf = c => (cardOf(c).result && cardOf(c).result.message) || '';
const three = () => Promise.all(['g3j1', 'g3j2', 'g3j3'].map(id => job('turf', id)));
const sharesOf = (v, cid) => (v.invoices || []).filter(l => l && l.combo && String(l.combo.id) === String(cid));
const cardsMade = async () => Number((await q('SELECT count(*)::int AS n FROM mathis_actions WHERE company_code = $1', [CO]))[0].n);
/** Each PATCH Mathis sends a job while `body` runs passes `fn` first (n counts them): it may throw, or hold the write. */
async function withPatches(fn, body) {
  const was = invokeM.HANDLERS['data/[key]'];
  let n = 0;
  invokeM.HANDLERS['data/[key]'] = () => async (req, res) => {
    if (req.method !== 'PATCH') return was()(req, res);
    const real = () => was()(req, res);
    if (await fn(++n, req, real) === 'answered') return undefined;
    return real();
  };
  try { return await body(); } finally { invokeM.HANDLERS['data/[key]'] = was; }
}
const COLLEAGUE_LINE = { id: 'col1', number: 'MR-9', date: '2026-06-01', amount: '100', note: '' };
/** A colleague adds an invoice to Maple Run Fields (after Mathis wrote it) and a note to `noteOn`: that job's write meets a Conflict. */
async function colleague(noteOn) {
  const v1 = await job('turf', 'g3j1');
  await pagePatch('turf.level3', jobKey('turf', 'g3j1'), { invoices: (v1.invoices || []).concat([COLLEAGUE_LINE]), invoiced: String(Number(v1.invoiced || 0) + 100) });
  await pagePatch('turf.level3', jobKey('turf', noteOn), { notes: 'colleague' });
}
const comboCard = async () => {
  await seedAll();
  const p = await propose('turf.admin', 'propose_combined_invoice', COMBO_IN, { message: COMBO_MSG });
  return isCard(p) ? { p, cid: (await itemOf(p.card)).request.cid } : { p };
};
const finished = (vs, cid) => vs.every(v => sharesOf(v, cid).length === 1) && sharesOf(vs[0], cid)[0].amount === '5000'
  && sharesOf(vs[1], cid)[0].amount === '2500' && sharesOf(vs[2], cid)[0].amount === '1500';

async function reviewed() {
  section('B1: a combined invoice whose write fails part way: put back exactly, or the card says which jobs carry it; never a second card beside them');
  let x = await comboCard();
  if (x.cid) {
    const c = await withPatches(async n => { if (n === 3) throw new Error('no answer'); }, () => confirm('turf.admin', x.p.card));
    const vs = await three();
    ok('the third job\'s write throws: the card interrupted, the first two put back exactly, the third untouched, and it says so',
      statusOfC(c) === 'interrupted' && same(vs[0], MAPLE()) && same(vs[1], CEDAR()) && same(vs[2], BIRCH())
      && /did not finish on Birch Hollow Courts \(BH-303\)\. The jobs already written were put back\. Nothing was changed\./.test(msgOf(c)), [statusOfC(c), msgOf(c), vs.map(v => v.invoices)]);
    const c2 = await confirm('turf.admin', x.p.card);
    ok('…Confirm again: done, one share on each job, 5000 / 2500 / 1500', done(c2) && finished(await three(), x.cid), [statusOfC(c2), msgOf(c2)]);
  } else ok('(setup) the combined card', false, x.p.error || x.p.refused);

  x = await comboCard();
  if (x.cid) {
    const c = await withPatches(async (n, req, real) => { if (n === 3) { await real(); throw new Error('answer lost'); } },
      () => confirm('turf.admin', x.p.card));
    const vs = await three();
    ok('the third job\'s write lands but its answer is lost: all three put back exactly, the card interrupted, nothing changed',
      statusOfC(c) === 'interrupted' && same(vs[0], MAPLE()) && same(vs[1], CEDAR()) && same(vs[2], BIRCH()) && /Nothing was changed/.test(msgOf(c)),
      [statusOfC(c), msgOf(c), vs.map(v => v.invoices)]);
  } else ok('(setup) the combined card', false, x.p.error || x.p.refused);

  x = await comboCard();
  if (x.cid) {
    const n0 = await cardsMade();
    const c = await withPatches(async n => { if (n === 3) await colleague('g3j3'); }, () => confirm('turf.admin', x.p.card));
    const vs = await three();
    ok('a colleague changes Maple Run Fields\' invoices after Mathis wrote it, and Birch Hollow Courts meets a Conflict: the card interrupted (no new card), names the job carrying its share, never "Nothing was changed"',
      statusOfC(c) === 'interrupted' && !(c.body && c.body.next) && (await cardsMade()) === n0
      && /Birch Hollow Courts \(BH-303\) changed since this card was made, so it was not saved there\. Maple Run Fields \(MR-101\) already carries its share of combined invoice CB-7\. Confirm again/.test(msgOf(c))
      && !/Nothing was changed/.test(msgOf(c)), [statusOfC(c), msgOf(c), c.body && c.body.next && c.body.next.id]);
    ok('…Cedar Lane Park put back exactly; Maple Run Fields carries the share and the colleague\'s invoice', same(vs[1], CEDAR())
      && sharesOf(vs[0], x.cid).length === 1 && vs[0].invoices.some(l => l.id === 'col1'), vs.map(v => v.invoices));
    const c2 = await confirm('turf.admin', x.p.card);
    const ws = await three();
    ok('…Confirm again finishes it: one share on each job (not two on Maple Run Fields), the colleague\'s invoice and note kept', done(c2) && finished(ws, x.cid)
      && ws[0].invoices.some(l => l.id === 'col1') && ws[2].notes === 'colleague', [statusOfC(c2), msgOf(c2), ws.map(v => (v.invoices || []).map(l => l.amount))]);
  } else ok('(setup) the combined card', false, x.p.error || x.p.refused);

  x = await comboCard();
  if (x.cid) {
    await withPatches(async n => { if (n === 3) await colleague('g3j3'); }, () => confirm('turf.admin', x.p.card));
    const k = await cancel('turf.admin', x.p.card);
    ok('…a Cancel then: cancelled, says Maple Run Fields carries its share and where to put it right, not "Nothing was saved"', statusOfC(k) === 'cancelled'
      && /^Cancelled\. Maple Run Fields \(MR-101\) already carries its share of combined invoice CB-7\. Put it right in the Combined invoice dialog/.test(msgOf(k))
      && !/Nothing was saved/.test(msgOf(k)), [statusOfC(k), msgOf(k)]);
  } else ok('(setup) the combined card', false, x.p.error || x.p.refused);

  x = await comboCard();
  if (x.cid) {
    await withPatches(async n => { if (n === 3) await colleague('g3j3'); }, () => confirm('turf.admin', x.p.card));
    await pagePatch('turf.level3', jobKey('turf', 'g3j3'), { invoiced: '700' });
    const c2 = await confirm('turf.admin', x.p.card);
    const vs = await three();
    ok('…a job it did not reach changed before Confirm again: refused, says where it stands, nothing more written', statusOfC(c2) === 'refused'
      && /^Birch Hollow Courts \(BH-303\) changed since this card was made\. Maple Run Fields \(MR-101\) already carries its share of combined invoice CB-7\. Nothing more was changed\. Put it right/.test(msgOf(c2))
      && same(vs[1], CEDAR()) && !sharesOf(vs[2], x.cid).length && vs[2].invoiced === '700', [statusOfC(c2), msgOf(c2)]);
  } else ok('(setup) the combined card', false, x.p.error || x.p.refused);

  section('B1: a confirm cut off part way (the time limit): Confirm again finishes it, Cancel says which jobs carry it');
  for (const then of ['again', 'cancel']) {
    x = await comboCard();
    if (!x.cid) { ok('(setup) the combined card', false, x.p.error || x.p.refused); continue; }
    const was = invokeM.HANDLERS['data/[key]'];
    let n = 0, held = false;
    invokeM.HANDLERS['data/[key]'] = () => async (req, res) => {
      // The second job's write: the run cut off here, it never answers.
      if (req.method === 'PATCH' && ++n === 2) { held = true; await new Promise(() => {}); }
      return was()(req, res);
    };
    let reached = false;
    try {
      void confirm('turf.admin', x.p.card);
      for (let i = 0; i < 100 && !held; i++) await new Promise(r => setTimeout(r, 50));
    } finally { invokeM.HANDLERS['data/[key]'] = was; }
    reached = held && sharesOf(await job('turf', 'g3j1'), x.cid).length === 1 && !sharesOf(await job('turf', 'g3j2'), x.cid).length;
    await q(`UPDATE mathis_actions SET confirmed_at = NOW() - INTERVAL '10 minutes' WHERE id = $1`, [x.p.card.id]);
    await EX.settleStuck(pool_sql, { companyCode: CO });
    const st = (await q('SELECT status FROM mathis_actions WHERE id = $1', [x.p.card.id]))[0].status;
    if (then === 'again') {
      const n0 = await cardsMade();
      const c = await confirm('turf.admin', x.p.card);
      ok('cut off after Maple Run Fields was written: interrupted; Confirm again finishes it, one share on each job, no second card', reached && st === 'interrupted'
        && done(c) && finished(await three(), x.cid) && (await cardsMade()) === n0, [reached, st, statusOfC(c), msgOf(c)]);
    } else {
      const k = await cancel('turf.admin', x.p.card);
      ok('…or Cancel: cancelled, says Maple Run Fields carries its share, not "Nothing was saved"', reached && statusOfC(k) === 'cancelled'
        && /^Cancelled\. Maple Run Fields \(MR-101\) already carries its share of combined invoice CB-7\./.test(msgOf(k)) && !/Nothing was saved/.test(msgOf(k)), [reached, statusOfC(k), msgOf(k)]);
    }
  }

  section('B1: a combined invoice\'s delete that fails part way: the card says where it is deleted; Confirm again takes it off the rest');
  x = await comboCard();
  if (x.cid) {
    const c0 = await confirm('turf.admin', x.p.card);
    const dp = await propose('turf.admin', 'propose_combined_invoice_delete', { job: 'Maple Run Fields', invoice: 'CB-7' }, { message: 'delete the combined invoice CB-7 on Maple Run Fields' });
    if (done(c0) && isCard(dp)) {
      const c = await withPatches(async n => { if (n === 2) await colleague('g3j2'); }, () => confirm('turf.admin', dp.card, { confirmText: 'CB-7' }));
      ok('the second job meets a Conflict after the first was written and changed by a colleague: interrupted, says it is deleted on Maple Run Fields, never "Nothing was changed"',
        statusOfC(c) === 'interrupted' && !(c.body && c.body.next)
        && /Cedar Lane Park \(CL-202\) changed since this card was made, so it was not deleted there\. Combined invoice CB-7 is already deleted on Maple Run Fields \(MR-101\)\. Confirm again/.test(msgOf(c))
        && !/Nothing was changed/.test(msgOf(c)), [statusOfC(c), msgOf(c)]);
      const c2 = await confirm('turf.admin', dp.card, { confirmText: 'CB-7' });
      const vs = await three();
      ok('…Confirm again: done, off every job and each marked deleted, the colleague\'s invoice kept', done(c2) && vs.every(v => !sharesOf(v, x.cid).length && v.invoiceCombosGone && v.invoiceCombosGone[x.cid])
        && vs[0].invoices.some(l => l.id === 'col1'), [statusOfC(c2), msgOf(c2)]);
    } else ok('(setup) the combined invoice and its delete card', false, [statusOfC(c0), dp.error || dp.refused]);
  } else ok('(setup) the combined card', false, x.p.error || x.p.refused);

  section('B1: an invoice changed on a page after its card; a combined invoice\'s share deleted as a plain invoice');
  await seedAll();
  let p = await propose('turf.level2', 'propose_job_invoice_change', { job: 'Maple Run Fields', invoice: 'MR-1', amount: '21000' },
    { message: 'change invoice MR-1 on the Maple Run Fields job to 21000' });
  if (isCard(p)) {
    const v = await job('turf');
    const inv = v.invoices.map(l => (l.id === 'a1' ? Object.assign({}, l, { amount: '22000' }) : l));
    const pr = await pagePatch('turf.admin', jobKey('turf', 'g3j1'), { invoices: inv, invoiced: '27000' });
    const c = await confirm('turf.level2', p.card);
    const after = await job('turf');
    ok('the invoice changed on a page after its card: the card stale, the page\'s 22000 kept', pr.statusCode === 200 && !done(c)
      && after.invoices.find(l => l.id === 'a1').amount === '22000' && after.invoiced === '27000', [pr.statusCode, statusOfC(c), after.invoices, after.invoiced]);
  } else ok('(setup) the invoice change card', false, p.error || p.refused);
  x = await comboCard();
  if (x.cid) {
    const c = await confirm('turf.admin', x.p.card);
    const d = await propose('turf.level2', 'propose_job_invoice_delete', { job: 'Cedar Lane Park', invoice: 'CB-7' }, { message: 'delete invoice CB-7 on the Cedar Lane Park job' });
    ok('a share of a combined invoice deleted as a plain invoice: refused, the share stays', done(c) && !isCard(d)
      && /share of a combined invoice/.test(d.refused || d.error || '') && sharesOf(await job('turf', 'g3j2'), x.cid).length === 1, [statusOfC(c), d.refused || d.error || (d.card && d.card.title)]);
    if (isCard(d)) await cancel('turf.level2', d.card);
  } else ok('(setup) the combined card', false, x.p.error || x.p.refused);
}

// ── Found in review: a legacy job's Undo held to what its card left; the division asked at the asker's level ──

const invRow = card => (rowsOf(card).find(r => r.key === 'invoiced') || null);
async function undoHeld() {
  section('A legacy job\'s Undo puts back its invoice keys only while they are as the card left them: a colleague\'s later invoice is never wiped');
  // R1: Mathis adds AY-9 (the figure becomes the first line); a colleague's page adds AY-10; the card's Undo.
  await seedAll();
  let p = await propose('turf.level2', 'propose_job_invoice', { job: 'Aspen Yard', amount: '1000', number: 'AY-9' }, { message: 'add invoice AY-9 for 1000 to the Aspen Yard job' });
  let c = isCard(p) ? await confirm('turf.level2', p.card) : null;
  let v = await job('turf', 'g3j4');
  ok('(setup) AY-9 added to the legacy job', done(c) && Array.isArray(v.invoices) && v.invoices.length === 2, [statusOfC(c), v]);
  let pr = await pagePatch('turf.admin', jobKey('turf', 'g3j4'), { invoices: v.invoices.concat([{ id: 'colleague1', number: 'AY-10', date: '2026-12-20', amount: '200', note: '' }]), invoiced: '6200.5' });
  ok('(setup) a colleague\'s page adds AY-10 for 200', pr.statusCode === 200, [pr.statusCode, pr.body]);
  let u = isCard(p) ? await undo('turf.level2', p.card) : null;
  if (isNewCard(u, p.card)) await confirm('turf.level2', Object.assign(u.body.card, { thread: p.card.thread }), { confirmText: 'AY-9' });
  v = await job('turf', 'g3j4');
  ok('…Undo of the add: not offered ("changed since"), AY-10 and AY-9 kept, Invoiced to Date 6200.5', !isNewCard(u, p.card) && u.statusCode === 409
    && /changed since/.test((u.body && u.body.error) || '') && Array.isArray(v.invoices) && v.invoices.some(l => l.id === 'colleague1') && v.invoiced === '6200.5',
  [u && u.statusCode, u && u.body && (u.body.error || (u.body.card && u.body.card.title)), v]);
  // R2: Mathis deletes the legacy figure's line; a colleague adds AY-11; Undo.
  await seedAll();
  p = await propose('turf.level2', 'propose_job_invoice_delete', { job: 'Aspen Yard', invoice: '1' }, { message: 'delete invoice 1 on the Aspen Yard job' });
  c = isCard(p) ? await confirm('turf.level2', p.card, { confirmText: p.card.confirm.typed }) : null;
  v = await job('turf', 'g3j4');
  ok('(setup) the legacy figure\'s line deleted', done(c), [statusOfC(c), v]);
  pr = await pagePatch('turf.admin', jobKey('turf', 'g3j4'), { invoices: (v.invoices || []).concat([{ id: 'colleague2', number: 'AY-11', date: '2026-12-21', amount: '300', note: '' }]), invoiced: '300' });
  ok('(setup) a colleague\'s page adds AY-11 for 300', pr.statusCode === 200, [pr.statusCode, pr.body]);
  const r = isCard(p) ? await undoAll('turf.level2', p.card) : { offered: false };
  v = await job('turf', 'g3j4');
  ok('…Undo of the delete: not offered, AY-11 kept, Invoiced to Date 300', !r.offered && Array.isArray(v.invoices) && v.invoices.some(l => l.id === 'colleague2') && v.invoiced === '300',
    [r.offered, r.u && r.u.body && r.u.body.error, v]);

  section('…the Undo card shows the figure it puts back, and a colleague\'s invoice made after it is offered stops its confirm (Conflict, nothing written)');
  await seedAll();
  p = await propose('turf.level2', 'propose_job_invoice', { job: 'Aspen Yard', amount: '1000', number: 'AY-9' }, { message: 'add invoice AY-9 for 1000 to the Aspen Yard job' });
  c = isCard(p) ? await confirm('turf.level2', p.card) : null;
  u = done(c) ? await undo('turf.level2', p.card) : null;
  const uc = u && u.body && u.body.card;
  const row = uc ? invRow(uc) : null;
  ok('the Undo card: Invoiced to Date $6,000.50 before, $5,000.50 after (the figure as it was)', isNewCard(u, p.card) && Boolean(row) && row.after === '$5,000.50' && row.before === '$6,000.50',
    row || (u && u.body));
  if (isNewCard(u, p.card)) {
    v = await job('turf', 'g3j4');
    pr = await pagePatch('turf.admin', jobKey('turf', 'g3j4'), { invoices: v.invoices.concat([{ id: 'colleague3', number: 'AY-12', date: '2026-12-22', amount: '400', note: '' }]), invoiced: '6400.5' });
    const c2 = await confirm('turf.level2', Object.assign(uc, { thread: p.card.thread }), { confirmText: 'AY-9' });
    v = await job('turf', 'g3j4');
    ok('…a colleague adds AY-12 before it is confirmed: the Undo card not done, AY-12 and AY-9 kept', pr.statusCode === 200 && !done(c2)
      && Array.isArray(v.invoices) && v.invoices.some(l => l.id === 'colleague3') && v.invoices.some(l => l.number === 'AY-9') && v.invoiced === '6400.5', [pr.statusCode, statusOfC(c2), v]);
  }

  section('The division asked of a login that may make the change in more than one division: the question and its choices, never the hidden card');
  await seedAll();
  const FOUR = ['Turf Management', 'Paving', 'Kiewit Pinetree', 'Kiewit Mansio'];
  for (const [tool, input, message] of [
    ['propose_job_invoice', { job: 'Maple Run Fields', amount: '3000', number: 'MR-7', date: '2026-06-30' }, 'add invoice MR-7 for 3000 dated 2026-06-30 to the Maple Run Fields job'],
    ['propose_job_invoice_change', { job: 'Maple Run Fields', invoice: 'MR-1', note: 'Paid in full' }, 'set the note on invoice MR-1 of the Maple Run Fields job to Paid in full'],
    ['propose_job_invoice_delete', { job: 'Maple Run Fields', invoice: 'MR-1' }, 'delete invoice MR-1 on the Maple Run Fields job'],
  ]) {
    const q1 = await propose('all.admin', tool, input, { message });
    const n = q1.card && q1.card.needs;
    ok(`${tool}, an admin of all four, no division named, the job in each: asked "Which division is the job in?", the four to pick from`,
      Boolean(q1.card) && q1.card.status === 'needs' && Boolean(n) && n.question === 'Which division is the job in?' && same((n.choices || []).map(x => x.label), FOUR),
      q1.card ? { status: q1.card.status, title: q1.card.title, needs: n } : (q1.error || q1.refused));
    ok('…the model told to ask that question, not "not available at your level"', /Which division is the job in\?/.test(q1.modelText || '') && !/not available at your level/.test(q1.modelText || ''), q1.modelText);
    const asL1 = q1.card ? pv.filterCard(q1.card, await authzOf('turf.level1')) : null;
    ok('…read by a login this kind lets nowhere (Turf level 1): the hidden card, no choices',
      Boolean(asL1) && /^A change card you made in/.test(asL1.title || '') && !((asL1.needs && asL1.needs.choices) || []).length, asL1 && { title: asL1.title, needs: asL1.needs });
    if (q1.card && q1.card.status === 'needs') await cancel('all.admin', q1.card);
  }
  const K = rowKinds.spec('job.invoice');
  ok('…a Turf level 2 reads such a question at its own level; a card with its division as before', K.cardTier(await authzOf('turf.level2'), '') === 'level2'
    && K.cardTier(await authzOf('turf.level2'), 'turf') === 'level2' && K.cardTier(await authzOf('turf.level1'), '') === 'none' && K.cardTier(await authzOf('turf.admin'), 'paving') === 'none');
}

const STEPS = [wiring, handler, invoices, combos, splits, readers, phrases, undoHeld, reviewed];
(async () => {
  try {
    await setUp();
    await seedAll();
    for (const f of (process.env.G3T_ONLY ? process.env.G3T_ONLY.split(',') : STEPS.map(s => s.name))) {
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
