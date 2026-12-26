#!/usr/bin/env node
'use strict';
/**
 * docs8 D: saving a file Mathis made (a draft) into its maker's library
 * (library.save), its Undo (library.trash), and the library rule for saved
 * made files (made_keys), against a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-mathis-save-sql.js
 *      (schema applied: auth-schema.sql then neon-schema.sql)
 *
 * Driven through the real handlers, in-process: api/ai/mathis-actions.js
 * (confirm, cancel, undo), api/ai/mathis-library.js (the Library drawer),
 * api/ai/mathis.js and api/ai/mathis-module.js with a stand-in model,
 * api/purchase-orders.js and api/documents.js (filing a saved file). The
 * real database driver runs over a bridge to this Postgres, so a transaction
 * is a real one; object storage is an in-memory S3 behind global.fetch.
 * Nothing reaches the network or a model.
 *
 * Covers T1-T9 for library.save and library.trash, T(D)1-T(D)16 (T(D)11's
 * statement count is pinned in scripts/test-mathis-library.js) and the
 * intent probes. The deliberate breaks each guard names were run by hand:
 *   T(D)4  meets with owner: true for the stand-in readers: "Turf, everyone"
 *          passes;
 *   T(D)5  files.audienceFor without madeAudience: the crew list is filed to
 *          Paving Documents;
 *   T(D)10 doc: keys met for a stand-in: the first case offers Turf from
 *          level 1;
 *   T(D)12 the read tool's used without the made keys: the answer is shown.
 *
 * Every name, figure and file here is made up (company SAVETEST, logins sv.*).
 */

const path   = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');

const ROOT = path.resolve(__dirname, '..');
const root = p => path.join(ROOT, p);
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'mathis-save-secret';
process.env.DATABASE_URL = 'postgresql://stub:stub@stub.invalid/neondb';
process.env.ANTHROPIC_API_KEY = 'sk-ant-test-stub';
process.env.CRON_SECRET = 'sweep-secret';
process.env.S3_ENDPOINT = 'https://acct.r2.cloudflarestorage.com';
process.env.S3_BUCKET = 'fct-test';
process.env.S3_ACCESS_KEY_ID = 'test';
process.env.S3_SECRET_ACCESS_KEY = 'test';
delete process.env.S3_MAX_UPLOAD_BYTES;
delete process.env.VERCEL_ENV;

const pool = new Pool({ connectionString: URL_, max: 12 });
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);

// The real driver over a bridge to Postgres (scripts/test-mathis-make-sql.js's).
const realNeon = require('@neondatabase/serverless');
realNeon.neonConfig.fetchFunction = async (url, init) => {
  const batch = JSON.parse(init.body);
  const shape = r => ({ command: r.command, rowCount: r.rowCount, rowAsArray: true,
    fields: (r.fields || []).map(f => ({ name: f.name, dataTypeID: f.dataTypeID })), rows: r.rows || [] });
  const raw = { rowMode: 'array', types: { getTypeParser: () => v => v } };
  if (Array.isArray(batch.queries)) {
    const tx = await pool.connect();
    let out, st = 200;
    try {
      await tx.query('BEGIN');
      const results = [];
      for (const x of batch.queries) results.push(shape(await tx.query(Object.assign({ text: x.query, values: x.params }, raw))));
      await tx.query('COMMIT');
      out = JSON.stringify({ results });
    } catch (e) {
      await tx.query('ROLLBACK').catch(() => {});
      st = 400; out = JSON.stringify({ message: e.message, code: e.code });
    } finally { tx.release(); }
    return new Response(out, { status: st, headers: { 'Content-Type': 'application/json' } });
  }
  let body, status = 200;
  try { body = JSON.stringify(shape(await pool.query(Object.assign({ text: batch.query, values: batch.params }, raw)))); }
  catch (e) { status = 400; body = JSON.stringify({ message: e.message, code: e.code }); }
  return new Response(body, { status, headers: { 'Content-Type': 'application/json' } });
};
const sql = realNeon.neon(process.env.DATABASE_URL);

// ── The in-memory object store ──────────────────────────────────────────────
const S3 = new Map();
function s3Res(status, headers, body) {
  const h = Object.assign({}, headers || {});
  return { ok: status >= 200 && status < 300, status,
    headers: { get: k => (h[String(k).toLowerCase()] == null ? null : String(h[String(k).toLowerCase()])) },
    text: async () => (body == null ? '' : String(body)),
    arrayBuffer: async () => (Buffer.isBuffer(body) ? body : Buffer.from(String(body || ''))) };
}
global.fetch = async (url, init = {}) => {
  const u = new URL(String(url));
  const method = String(init.method || 'GET').toUpperCase();
  const key = u.pathname.split('/').slice(2).map(s => decodeURIComponent(s)).join('/');
  if (method === 'PUT') {
    S3.set(key, { body: Buffer.isBuffer(init.body) ? Buffer.from(init.body) : Buffer.from(init.body || ''), type: (init.headers || {})['Content-Type'] || null });
    return s3Res(200);
  }
  if (method === 'HEAD') { const o = S3.get(key); return o ? s3Res(200, { 'content-length': o.body.length, 'content-type': o.type }) : s3Res(404); }
  if (method === 'GET') { const o = S3.get(key); return o ? s3Res(200, { 'content-length': o.body.length }, o.body) : s3Res(404, {}, 'NoSuchKey'); }
  if (method === 'DELETE') { S3.delete(key); return s3Res(204); }
  return s3Res(400);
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

const jwt        = require('jsonwebtoken');
const auth       = require(root('api/lib/auth.js'));
const mctx       = require(root('api/lib/mathis-context.js'));
const actions    = require(root('api/lib/mathis-actions'));
const execute    = require(root('api/lib/mathis-actions/execute.js'));
const intent     = require(root('api/lib/mathis-actions/intent.js'));
const lib        = require(root('api/lib/mathis-library.js'));
const share      = require(root('api/lib/mathis-share.js'));
const tools      = require(root('api/lib/mathis-tools.js'));
const files      = require(root('api/lib/mathis-actions/files.js'));
const actHandler = require(root('api/ai/mathis-actions.js'));
const askHandler = require(root('api/ai/mathis.js'));
const modHandler = require(root('api/ai/mathis-module.js'));
const libHandler = require(root('api/ai/mathis-library.js'));
const poHandler  = require(root('api/purchase-orders.js'));
let made = null, saveKind = null, loadError = null;
try {
  made = require(root('api/lib/mathis-made-audience.js'));
  saveKind = require(root('api/lib/mathis-actions/kinds/library-save.js'));
} catch (e) { loadError = e; }

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  \u2713 ' + l); }
  else   { failed++; console.log('  \u2717 ' + l + (d !== undefined && d !== '' ? '  \u2014 ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 900) : '')); }
};
const section = t => console.log('\n' + t);
const flat = o => JSON.stringify(o);
const quiet = async fn => {
  const saved = [console.error, console.info, console.warn];
  console.error = console.info = console.warn = () => {};
  try { return await fn(); } finally { [console.error, console.info, console.warn] = saved; }
};

const CO = 'SAVETEST';
const TOKENS = {};
const IDS = {};
const ROLES = {};
const TODAY = '2026-12-23';
const MAKE_CAPS = ['files', 'multi', 'places', 'make'];
const OLD_CAPS = ['files', 'multi', 'places'];
const CONSOLE = ['query', 'library', 'open', 'action', 'files', 'multi', 'places'];
const MAKE_CONSOLE = CONSOLE.concat(['make']);

// Made-up logins, one per rule.
const PEOPLE = {
  'sv.admin': { roles: { turf: 'admin', paving: 'admin', purchase_orders: 'admin' } },   // seeds the orders
  // A company admin (T(D)2). The account's role follows its Turf role (api/lib/auth.js), so a
  // company admin who holds Turf holds it at admin: level 3 and above.
  'sv.boss':  { role: 'admin', roles: { turf: 'admin' } },
  'sv.turf3': { roles: { turf: 'level3', paving: 'level1' } },                          // labor dollars (T(D)3)
  'sv.turf2': { roles: { turf: 'level2' } },
  'sv.turf1': { roles: { turf: 'level1' } },                                            // a second Turf level 1 (T(D)10)
  'sv.maker': { roles: { turf: 'level1' } },                                            // a Turf level 1 who makes from their own upload (T(D)10)
  'sv.sales': { roles: { turf: 'sales', paving: 'level2' } },                           // a crew list (T(D)4, T(D)5)
  'sv.col':   { roles: { turf: 'level3' } },                                            // a colleague who owns a file
  'sv.pay':   { roles: { turf: 'level3' } },                                            // demoted later (T(D)9, T(D)12)
  'sv.lab':   { roles: { turf: 'level3' } },                                            // demoted later (T(D)12)
};

function token(username) {
  const p = PEOPLE[username];
  return jwt.sign({ userId: IDS[username], username, name: username, companyCode: CO, role: p.role || 'level1',
    divisionRoles: ROLES[username], isPlatformAdmin: false }, process.env.JWT_SECRET);
}
/** A login moved to other roles (the account and its sign-in). */
async function setRoles(username, roles) {
  ROLES[username] = roles;
  await q('UPDATE users SET division_roles = $1 WHERE id = $2', [JSON.stringify(roles), IDS[username]]);
  TOKENS[username] = token(username);
}

async function cleanUp() {
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM document_links WHERE document_id IN (SELECT id FROM project_documents WHERE company_code = $1)', [CO]);
  await q('DELETE FROM document_audit_log WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM project_documents WHERE company_code = $1', [CO]);
  await q('DELETE FROM project_folders WHERE company_code = $1', [CO]);
  await q('DELETE FROM record_tombstones WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM mathis_action_items WHERE action_id IN (SELECT id FROM mathis_actions WHERE company_code = $1)', [CO]);
  await q('DELETE FROM mathis_action_log WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_actions WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_made_drafts WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM mathis_turn_sources WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM mathis_messages WHERE thread_id IN (SELECT id FROM mathis_threads WHERE company_code = $1)', [CO]);
  await q('DELETE FROM mathis_threads WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_usage WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM mathis_gaps WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM mathis_library_docs WHERE company_code = $1', [CO]);
  await q('UPDATE mathis_library_folders SET parent_id = NULL WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_library_folders WHERE company_code = $1', [CO]);
  await q('DELETE FROM users WHERE company_code = $1', [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}

async function setUp() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Save Test Co', '{turf,paving,kiewit,purchase_orders}')", [CO]);
  for (const [username, p] of Object.entries(PEOPLE)) {
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
                         VALUES ($1, $2, 'x', $3, $4, false) RETURNING id`, [username, CO, p.role || 'level1', JSON.stringify(p.roles)]))[0].id;
    IDS[username] = id;
    ROLES[username] = p.roles;
    TOKENS[username] = token(username);
  }
  const blob = (k, v) => q('INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb)', [`${CO}:${k}`, JSON.stringify(v)]);
  await blob('fct_projects_index', ['rv']);
  await blob('fct_project_rv', { id: 'rv', 'project-name': 'Riverside Complex', 'job-number': '24-118',
    bidItems: [{ cost_code: '02-200', sub_code: '', description: 'Stone Base' }] });
  await blob('fct_lists', { suppliers: [{ name: 'Acme Aggregates' }], employees: [] });
  await blob('fct_paving_projects_index', ['hc']);
  await blob('fct_paving_project_hc', { id: 'hc', 'project-name': 'Hillcrest Lot', 'job-number': '25-201',
    bidItems: [{ cost_code: '04-100', sub_code: '', description: 'Asphalt' }] });
  await blob('fct_paving_lists', { suppliers: [{ name: 'Acme Aggregates' }], employees: [] });
}

function fakeRes() {
  return { statusCode: 200, body: null, headers: {}, chunks: [],
    setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; }, redirect(c, u) { this.statusCode = c; this.location = u; return this; },
    writeHead(c) { this.statusCode = c; return this; }, write(s) { this.chunks.push(String(s)); return true; } };
}
async function call(h, method, url, body, as, extra) {
  const u = new URL(url, 'http://x');
  const res = fakeRes();
  const req = { method, query: Object.fromEntries(u.searchParams), body: body == null ? {} : body,
    headers: Object.assign(as ? { authorization: 'Bearer ' + TOKENS[as] } : {}, { 'x-fct-page-rev': '99' }, extra || {}) };
  await h(req, res);
  return res;
}
const act = (body, as, caps) => call(actHandler, 'POST', '/api/ai/mathis-actions', Object.assign({ caps: caps || MAKE_CAPS }, body), as);
const drawer = (method, url, body, as) => call(libHandler, method, url, body, as);
async function authzOf(user) {
  const payload = await auth.requireAuth({ headers: { authorization: 'Bearer ' + TOKENS[user] } }, fakeRes());
  return mctx.authzFrom(payload);
}
async function newThread(user) {
  return Number((await q("INSERT INTO mathis_threads (company_code, user_id, division) VALUES ($1, $2, 'all') RETURNING id", [CO, IDS[user]]))[0].id);
}
let turnSeq = 0;
const turnId = () => `turn-sv-${Date.now().toString(36)}-${++turnSeq}`;
async function propose(user, tool, input, o = {}) {
  const authz = await authzOf(user);
  const thread = o.thread || await newThread(user);
  const openNeeds = o.openNeeds === undefined
    ? await actions.store.openNeeds(sql, { companyCode: CO, userId: IDS[user], threadId: thread }) : o.openNeeds;
  const out = await actions.propose({
    sql, authz, authorization: 'Bearer ' + TOKENS[user], threadId: thread, turnId: o.turnId || turnId(),
    message: o.message, today: TODAY, attachments: o.attachments || [], openNeeds, seenLibraryIds: o.seen || [],
    multi: true, places: true, caps: o.caps || ['files', 'multi', 'po-file'], saveDraft: o.saveDraft || null,
  }, tool, input);
  return Object.assign(out, { thread });
}
const save = (user, d, input, o = {}) => propose(user, 'propose_save_document', input || {}, Object.assign({ thread: d.thread, message: 'save the file you made' }, o));
// With no card (the code before this change has no such tool), each answers nothing, so its checks fail and the run goes on.
const NONE = { statusCode: 0, body: {} };
const confirm = (user, p, extra, caps) => (p && p.card ? act(Object.assign({ op: 'confirm', id: p.card.id, thread: p.thread }, extra || {}), user, caps) : Promise.resolve(NONE));
const cancel = (user, p, caps) => (p && p.card ? act({ op: 'cancel', id: p.card.id, thread: p.thread }, user, caps) : Promise.resolve(NONE));
const undo = (user, p, extra, caps) => (p && p.card ? act(Object.assign({ op: 'undo', id: p.card.id, thread: p.thread, today: TODAY }, extra || {}), user, caps) : Promise.resolve(NONE));
async function actionRow(id) { return (await q('SELECT * FROM mathis_actions WHERE id = $1', [id]))[0]; }
async function itemRows(id) { return q('SELECT * FROM mathis_action_items WHERE action_id = $1 ORDER BY seq', [id]); }
async function logOf(id) { return q('SELECT event, seq, detail FROM mathis_action_log WHERE action_id = $1 ORDER BY id', [id]); }
async function docRow(id) { return (await q('SELECT * FROM mathis_library_docs WHERE id = $1', [id]))[0]; }
async function draftRow(id) { return (await q('SELECT * FROM mathis_made_drafts WHERE id = $1', [id]))[0]; }
const savedId = r => Number(r && r.body && r.body.card && r.body.card.result && r.body.card.result.touched && (r.body.card.result.touched.ids || [])[0]);
// The column this change adds; before it (the base), rows are written without it, so the checks fail rather than stop.
let HAS_MADE_KEYS = true;
async function madeDocs(user) {
  return q(`SELECT * FROM mathis_library_docs WHERE company_code = $1 AND owner_id = $2 AND ${HAS_MADE_KEYS ? 'made_keys IS NOT NULL' : 'FALSE'} ORDER BY id`, [CO, IDS[user]]);
}
const rowKeys = card => (card.blocks || []).flatMap(b => b.rows || []);
const rowOf = (card, key) => rowKeys(card).find(r => r.key === key) || {};
const sectionOf = (card, key) => ((card.sections || []).find(s => s.key === key) || { items: [] }).items;

// ── Drafts and library files (invented, round data) ─────────────────────────
const LABOR_KEYS = [{ key: 'q:daily_entries:turf:full', detail: { fields: ['employee', 'rate'] } }, { key: 'n:turf' }];
const CREW_KEYS = [{ key: 'f:turf:sales', detail: { parts: ['crew.names'] } }];
const WORD_KEYS = [{ key: 'n:turf' }];
const RFQ_KEYS = [{ key: 'q:employees:turf:basic', detail: { fields: ['employee'] } }];
let draftSeq = 0;
/** A draft as C's make_document writes it (api/lib/doc-make.js insertDraft): its row, its one part and its text. */
async function plantDraft(user, o = {}) {
  const thread = o.thread || await newThread(user);
  const n = ++draftSeq;
  const text = o.text || `Week,Crew,Hours\n1,Sample Crew ${n},40\n2,Sample Crew ${n},40\n`;
  const bytes = o.bytes || Buffer.from(text);
  const sha = crypto.createHash('sha256').update(bytes).digest('hex');
  const filename = o.filename || `Sample Report ${n}.csv`;
  const title = o.title || `Sample Report ${n}`;
  const r = await q(`INSERT INTO mathis_made_drafts (company_code, owner_id, thread_id, turn_id, format, title, filename, content_type,
      size_bytes, sha256, part_count, text_chars, made_from_tier, made_keys, keys_tracked, access_mark, card_notes, expires_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 1, $11, $12, $13::jsonb, $14, $15, $16::jsonb, $17) RETURNING id`,
  [CO, IDS[user], thread, o.turnId || `made-${n}-${crypto.randomBytes(4).toString('hex')}`, o.format || 'csv', title, filename,
    o.contentType || 'text/csv', bytes.length, sha, text.length, o.tier || 'basic', JSON.stringify(o.keys || WORD_KEYS),
    o.tracked !== false, o.mark || null, JSON.stringify(o.notes || { madeFrom: `Sample figures ${n}` }),
    o.expires || new Date(Date.now() + 3600e3)]);
  const id = Number(r[0].id);
  await q('INSERT INTO mathis_made_draft_parts (draft_id, company_code, part_no, bytes) VALUES ($1, $2, 0, $3)', [id, CO, bytes]);
  await q('INSERT INTO mathis_made_draft_text (draft_id, company_code, chunk_no, text) VALUES ($1, $2, 0, $3)', [id, CO, text]);
  return { id, thread, sha, bytes, title, filename, text };
}
const PDF = text => Buffer.from(`%PDF-1.4\n% ${text}\n${'0'.repeat(300)}\n%%EOF\n`);
/** A library row as an upload, or a saved made file (madeKeys with madeFromTier) leaves it. */
async function libDoc(owner, o) {
  const bytes = o.bytes || PDF(o.filename);
  const ext = (/\.([a-z]+)$/i.exec(o.filename) || [])[1] || 'pdf';
  const r = await q(`INSERT INTO mathis_library_docs (company_code, owner_id, owner_name, visibility, division, min_level, title, filename,
                       content_type, kind, size_bytes, sha256, part_count, status, made_from_tier, text_chars, folder_id${HAS_MADE_KEYS ? ', made_keys' : ''})
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 1, $13, $14, $15, $16${HAS_MADE_KEYS ? ', $17::jsonb' : ''}) RETURNING id`,
  [CO, IDS[owner], owner, o.visibility || 'private', o.division || null, o.minLevel || 'basic', o.title || o.filename, o.filename,
    ext === 'csv' ? 'text/csv' : 'application/pdf', ext === 'csv' ? 'csv' : 'pdf', bytes.length,
    crypto.createHash('sha256').update(bytes).digest('hex'), o.status || 'ready', o.madeFromTier || null,
    o.text ? o.text.length : 0, o.folderId || null].concat(HAS_MADE_KEYS ? [o.madeKeys ? JSON.stringify(o.madeKeys) : null] : []));
  const id = Number(r[0].id);
  await q('INSERT INTO mathis_library_parts (doc_id, company_code, part_no, bytes) VALUES ($1, $2, 0, $3)', [id, CO, bytes]);
  if (o.text) await q('INSERT INTO mathis_library_chunks (doc_id, company_code, chunk_no, page, body) VALUES ($1, $2, 0, 1, $3)', [id, CO, o.text]);
  return { id, bytes, title: o.title || o.filename };
}
async function libFolder(owner, name, o = {}) {
  const r = await q(`INSERT INTO mathis_library_folders (company_code, parent_id, owner_id, owner_name, name, visibility, division, min_level)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
  [CO, o.parentId || null, IDS[owner], owner, name, o.visibility || 'private', o.division || null, o.minLevel || 'basic']);
  return Number(r[0].id);
}
const att = (d, title) => ({ id: d.id, title: title || d.title || 'file', text: '' });

// ── Orders ──────────────────────────────────────────────────────────────────
function order(o) {
  return Object.assign({ id: 'o' + crypto.randomBytes(4).toString('hex'), po_number: '', title: '', supplier: 'Acme Aggregates', status: 'pending',
    date_created: '2026-12-01', project_id: '', cost_code: '', sub_code: '', notes: '', lines: [] }, o);
}
async function seedOrders() {
  const a = order({ id: 'po120', po_number: 'PO-0120', title: 'Stone for the lot', project_id: 'rv', cost_code: '02-200', sub_code: '',
    lines: [{ id: 'ln1', date: '2026-12-03', qty: 20, unit: 'tons', unit_cost: 10, invoice_num: 'T-1000' }] });
  const r = await call(poHandler, 'POST', '/api/purchase-orders?division=turf', { purchaseOrder: a }, 'sv.admin');
  if (r.statusCode !== 200) throw new Error('seed order failed: ' + flat(r.body));
}

// ── The suites ──────────────────────────────────────────────────────────────

async function guards() {
  section('T(D)15, T(D)13: the tool, its claim, and the stand-in readers');
  const registry = actions.registry;
  const tool = registry.BY_NAME.get('propose_save_document');
  ok('the registry has propose_save_document (T1-T9 can run)', Boolean(tool), 'no such tool');
  ok('RENDER_FOR_TOOL.propose_save_document is \'make\'', tools.RENDER_FOR_TOOL.propose_save_document === 'make', tools.RENDER_FOR_TOOL.propose_save_document);
  const az = await authzOf('sv.turf3');
  const names = list => (list || []).map(t => t.name);
  const families = [...new Set(require(root('api/lib/mathis-actions/kinds')).TOOLS.map(t => t.family).filter(Boolean))].concat(['make']);
  const everyFamily = { del: true, families, delFamilies: families, want: new Set(['propose_save_document']), multi: true };
  const everyKind = { del: true, families, delFamilies: families, kinds: ['library.save', 'library.trash'], multi: true };
  ok('rowToolsFor never lists it (every family, and asked for by name)', typeof registry.rowToolsFor === 'function'
    && !names(registry.rowToolsFor(az, everyFamily)).includes('propose_save_document'), names(registry.rowToolsFor && registry.rowToolsFor(az, everyFamily)));
  ok('  nor toolsFor (the change words\' tools), even asked for by kind', !names(registry.toolsFor(az, everyKind)).includes('propose_save_document'), names(registry.toolsFor(az, everyKind)).length);
  ok('  nor the places path (an m24 console)', !names(registry.placeToolsFor(az, {})).includes('propose_save_document'), names(registry.placeToolsFor(az, {})));
  ok('  makeToolsFor does, for a library login', typeof registry.makeToolsFor === 'function' && flat(names(registry.makeToolsFor(az))) === flat(['propose_save_document']),
    registry.makeToolsFor && names(registry.makeToolsFor(az)));
  ok('library.save is a save, library.trash a delete (red)', registry.VERB && registry.VERB['library.save'] === 'save' && registry.DANGER && registry.DANGER.has('library.trash')
    && !registry.DANGER.has('library.save'), [registry.VERB && registry.VERB['library.save']]);
  ok('NEEDS_CAP: both kinds need \'make\'', execute.NEEDS_CAP && execute.NEEDS_CAP['library.save'] === 'make' && execute.NEEDS_CAP['library.trash'] === 'make', execute.NEEDS_CAP);
  if (!made) { ok('api/lib/mathis-made-audience.js loads', false, loadError && loadError.message); return; }
  const company = made.standIn(CO, {});
  ok('T(D)13: the company stand-in has divisionRoles {}', flat(company.divisionRoles) === '{}', company.divisionRoles);
  const meets = (k, R) => share.meets(Object.assign({ detail: {} }, k), R, { owner: false });
  ok('  and fails n:turf, a Turf q: key at basic and a Paving q: key at sales',
    !meets({ key: 'n:turf' }, company) && !meets({ key: 'q:daily_entries:turf:basic' }, company) && !meets({ key: 'q:daily_entries:paving:sales' }, company));
  const kp = made.readersFor(CO, { visibility: 'division', division: 'kiewit', minLevel: 'sales' });
  ok('  a Kiewit Pinetree "everyone" reader is level 1 (a sales setting outside Turf and Paving is no access)',
    kp.length === 1 && flat(kp[0].divisionRoles) === flat({ kiewit: 'level1' }), kp.map(r => r.divisionRoles));
  const ts = made.readersFor(CO, { visibility: 'division', division: 'turf', minLevel: 'sales' });
  ok('  a Turf "everyone" reader is a Turf sales login', ts.length === 1 && flat(ts[0].divisionRoles) === flat({ turf: 'sales' }), ts.map(r => r.divisionRoles));
  const po = made.readersFor(CO, { place: 'po', division: 'turf' });
  ok('  a Turf order\'s files: a Turf sales login and central purchasing at level 1', Array.isArray(po) && po.length === 2
    && po.some(r => flat(r.divisionRoles) === flat({ turf: 'sales' })) && po.some(r => flat(r.divisionRoles) === flat({ purchase_orders: 'level1' })), po && po.map(r => r.divisionRoles));
}

async function saveBasics(ctx) {
  section('T(D)1, T3, T5: a save, as the card said, once');
  const d = await plantDraft('sv.turf2', { keys: [{ key: 'n:turf' }, { key: 'q:employees:turf:basic', detail: { fields: ['employee'] } }], title: 'Crew Roster',
    filename: 'Crew Roster.csv', notes: { madeFrom: 'Turf employees (names only)' } });
  const p = await save('sv.turf2', d, {});
  ok('"save the file you made": a card, Only me, at the top of the library', p.card && p.card.status === 'proposed' && p.card.kind === 'library.save'
    && /Only me/.test(rowOf(p.card, 'who').after || '') && /Your library/.test(rowOf(p.card, 'where').after || '') && !p.card.ack, p.error || p.refused || p.card);
  ok('  its rows: the file, where, who and what it was made from', p.card && flat(rowKeys(p.card).map(r => r.key)) === flat(['file', 'where', 'who', 'made'])
    && /Crew Roster \(Crew Roster\.csv\)/.test(rowOf(p.card, 'file').after) && /Turf employees/.test(rowOf(p.card, 'made').after), p.card && rowKeys(p.card));
  ok('  no money on the card', p.card && !/\$\s?\d/.test(flat(p.card)), p.card);
  ok('  nothing saved yet, the draft still there', (await madeDocs('sv.turf2')).length === 0 && Boolean(await draftRow(d.id)));
  const no = await confirm('sv.turf2', p, {}, OLD_CAPS);
  ok('T8/T(D)16: a tab without \'make\': the out-of-date sentence, no card, nothing saved', no.statusCode === 409 && no.body.error === execute.OLD_MAKE
    && !no.body.card && (await madeDocs('sv.turf2')).length === 0, [no.statusCode, no.body]);
  const c = await confirm('sv.turf2', p);
  const docs = await madeDocs('sv.turf2');
  const row = docs[0] || {};
  ok('a new console\'s Confirm: done, one library document', c.statusCode === 200 && c.body.card && c.body.card.status === 'done' && docs.length === 1, [c.statusCode, c.body]);
  ok('T3: it is what the card said: the title, Only me, the top, its bytes the draft\'s', row.title === 'Crew Roster' && row.filename === 'Crew Roster.csv'
    && row.visibility === 'private' && row.folder_id == null && row.sha256 === d.sha && row.kind === 'csv' && row.content_type === 'text/csv' && row.status === 'ready', row);
  const parts = await q('SELECT bytes FROM mathis_library_parts WHERE doc_id = $1 ORDER BY part_no', [row.id]);
  ok('  its bytes, byte for byte', parts.length === 1 && Buffer.compare(parts[0].bytes, d.bytes) === 0);
  const chunks = await q('SELECT body FROM mathis_library_chunks WHERE doc_id = $1 ORDER BY chunk_no', [row.id]);
  ok('  its text, from the draft\'s own words', chunks.length >= 1 && chunks.map(x => x.body).join('').includes('Sample Crew'), chunks);
  ok('T(D)1: made_from_tier and made_keys (with detail) set', row.made_from_tier === 'basic' && Array.isArray(row.made_keys)
    && row.made_keys.some(k => k.key === 'q:employees:turf:basic' && k.detail && flat(k.detail.fields) === flat(['employee'])), [row.made_from_tier, row.made_keys]);
  ok('  the draft is gone', !(await draftRow(d.id)));
  ok('  the done card names the saved file ({ kind: lib })', c.body.card && c.body.card.result && c.body.card.result.touched && c.body.card.result.touched.kind === 'lib'
    && savedId(c) === Number(row.id), c.body.card && c.body.card.result);
  ok('  and says it in words', c.body.card && c.body.card.result && c.body.card.result.message === 'Saved "Crew Roster" in your library: Only me.', c.body.card && c.body.card.result);
  const again = await confirm('sv.turf2', p);
  const execs = p.card ? (await logOf(p.card.id)).filter(e => e.event === 'executed').length : 0;
  ok('T5: Confirm sent again answers the done card, writes nothing more', again.statusCode === 200 && again.body.card.status === 'done' && execs === 1
    && (await madeDocs('sv.turf2')).length === 1, [again.statusCode, execs]);
  ctx.basic = { d, p, docId: Number(row.id) };
}

async function idempotency() {
  section('T(D)6, T5: two Confirms, a retry, two cards and a lost answer make one document');
  const d = await plantDraft('sv.turf2', { title: 'Two Confirms' });
  const p = await save('sv.turf2', d, {});
  const p2 = await save('sv.turf2', d, {}, { message: 'save the file you made' });
  ok('two cards for one draft (two turns)', p.card && p2.card && p.card.id !== p2.card.id, [p.error, p2.error]);
  const [a, b] = await Promise.all([confirm('sv.turf2', p), confirm('sv.turf2', p)]);
  const rows = (await madeDocs('sv.turf2')).filter(r => r.title === 'Two Confirms');
  ok('two Confirms at once: one document', rows.length === 1 && [a, b].some(x => x.body.card && x.body.card.status === 'done'), [a.statusCode, b.statusCode, rows.length]);
  ok('  the draft is gone after the first', !(await draftRow(d.id)));
  const c2 = await confirm('sv.turf2', p2);
  ok('the second card: "Already saved as "Two Confirms"." and nothing more', c2.body && c2.body.error === 'Already saved as "Two Confirms".'
    && (await madeDocs('sv.turf2')).filter(r => r.title === 'Two Confirms').length === 1, [c2.statusCode, c2.body]);
  // A retried request with the same document id (its answer lost): the document it made, never a second.
  if (typeof lib.saveMade === 'function') {
    const az = await authzOf('sv.turf2');
    const r1 = await lib.saveMade(sql, az, d.id, { visibility: 'private' }, rows[0] && rows[0].id, { sha256: d.sha }).catch(e => ({ err: e }));
    ok('saveMade sent again with the same id: that document (landed), never a second', r1 && r1.landed === true && r1.document && r1.document.id === Number(rows[0].id), r1 && (r1.err ? r1.err.message : r1));
  } else ok('saveMade sent again with the same id', false, 'lib.saveMade is not a function');

  // A request that times out after the commit: the row is left interrupted; the next Confirm finds it landed.
  const e = await plantDraft('sv.turf2', { title: 'Lost Answer' });
  const pe = await save('sv.turf2', e, {});
  if (pe.card && saveKind) {
    const row = await actionRow(pe.card.id);
    const item = (await itemRows(pe.card.id))[0];
    const docId = await saveKind._test.takeDocId(sql, row, item);
    await lib.saveMade(sql, await authzOf('sv.turf2'), e.id, { visibility: 'private' }, docId, { sha256: e.sha });
    await q("UPDATE mathis_actions SET status = 'interrupted', attempts = 1 WHERE id = $1", [pe.card.id]);
    const ce = await confirm('sv.turf2', pe);
    const got = (await madeDocs('sv.turf2')).filter(r => r.title === 'Lost Answer');
    const ex = (await logOf(pe.card.id)).filter(x => x.event === 'executed').length;
    ok('a save that landed with its answer lost is settled as done by landed() on the next Confirm, one document', ce.statusCode === 200 && ce.body.card.status === 'done'
      && got.length === 1 && Number(got[0].id) === docId, [ce.statusCode, ce.body && ce.body.card && ce.body.card.status, got.length, ex]);
  } else ok('a save that landed with its answer lost', false, pe.error || pe.refused || 'no card');

  // The draft vanishes between the read and the transaction: words, not an error.
  const v = await plantDraft('sv.turf2', { title: 'Vanished' });
  const sqlX = (...args) => sql(...args);
  sqlX.transaction = async (steps, o) => { await q('DELETE FROM mathis_made_drafts WHERE id = $1', [v.id]); return sql.transaction(steps, o); };
  sqlX.query = (...args) => sql.query(...args);
  let err = null;
  try { await lib.saveMade(sqlX, await authzOf('sv.turf2'), v.id, { visibility: 'private' }, 990000001, { sha256: v.sha }); } catch (x) { err = x; }
  ok('a draft gone between the read and the transaction: a 409 in words ("This draft has expired ..."), nothing written', err && err.status === 409
    && err.message === lib.MADE_EXPIRED && !(await docRow(990000001)), err && [err.status, err.message]);
  const w = await plantDraft('sv.turf2', { title: 'Gone Before' });
  const pw = await save('sv.turf2', w, {});
  await q('DELETE FROM mathis_made_drafts WHERE id = $1', [w.id]);
  const cw = await confirm('sv.turf2', pw);
  ok('  through a card: refused in words, not an error, nothing written', cw.body && cw.body.card && ['refused', 'gone', 'stale'].includes(cw.body.card.status)
    && /expired|no longer there/.test(flat(cw.body)) && (await madeDocs('sv.turf2')).every(r => r.title !== 'Gone Before'), [cw.statusCode, cw.body]);
}

async function undoTrash(ctx) {
  section('T(D)7, T6: Undo is library.trash, red, its title typed, for 24 hours, while unchanged');
  const d = await plantDraft('sv.turf2', { title: 'Undo Me' });
  const p = await save('sv.turf2', d, {});
  const c = await confirm('sv.turf2', p);
  const id = savedId(c);
  const u = await undo('sv.turf2', p);
  ok('Undo opens a library.trash card: red, the title typed', u.statusCode === 200 && u.body.card && u.body.card.kind === 'library.trash' && u.body.card.danger
    && u.body.card.undoOf === p.card.id && u.body.card.confirm && u.body.card.confirm.typed === 'Undo Me', [u.statusCode, u.body]);
  const ub = u.body.card ? { card: u.body.card, thread: p.thread } : null;
  const wrong = ub ? await act({ op: 'confirm', id: ub.card.id, thread: p.thread, confirmText: 'Undo' }, 'sv.turf2') : NONE;
  ok('  the wrong words typed: refused, nothing moved', wrong.statusCode === 400 && (await docRow(id)).deleted_at == null, [wrong.statusCode, wrong.body]);
  const uc = ub ? await act({ op: 'confirm', id: ub.card.id, thread: p.thread, confirmText: 'Undo Me' }, 'sv.turf2') : NONE;
  const after = id ? await docRow(id) : null;
  ok('  confirmed: to the library\'s trash (a tombstone, restorable)', uc.statusCode === 200 && uc.body.card.status === 'done' && after && after.deleted_at != null, [uc.statusCode, uc.body]);
  const u2 = await undo('sv.turf2', p);
  ok('  Undo again: no longer offered', u2.statusCode === 409, [u2.statusCode, u2.body]);

  const d2 = await plantDraft('sv.turf2', { title: 'Old Save' });
  const p2 = await save('sv.turf2', d2, {});
  await confirm('sv.turf2', p2);
  if (p2.card) await q("UPDATE mathis_actions SET finished_at = NOW() - INTERVAL '25 hours' WHERE id = $1", [p2.card.id]);
  const u3 = await undo('sv.turf2', p2);
  ok('not after 24 hours', p2.card && u3.statusCode === 409 && !(u3.body.card && u3.body.card.kind === 'library.trash'), [u3.statusCode, u3.body]);

  const d3 = await plantDraft('sv.turf2', { title: 'Renamed Later' });
  const p3 = await save('sv.turf2', d3, {});
  const c3 = await confirm('sv.turf2', p3);
  const id3 = savedId(c3);
  const ren = id3 ? await drawer('PATCH', `/api/ai/mathis-library?id=${id3}`, { title: 'Renamed Since' }, 'sv.turf2') : NONE;
  const u4 = await undo('sv.turf2', p3);
  ok('refused after the document is renamed', ren.statusCode === 200 && u4.statusCode === 409 && /changed since/.test(u4.body.error || ''), [ren.statusCode, u4.statusCode, u4.body]);
  // An Undo card made, then the file renamed before its Confirm: stale, nothing moved.
  const d4 = await plantDraft('sv.turf2', { title: 'Stale Undo' });
  const p4 = await save('sv.turf2', d4, {});
  const c4 = await confirm('sv.turf2', p4);
  const id4 = savedId(c4);
  const u5 = await undo('sv.turf2', p4);
  if (id4) await q("UPDATE mathis_library_docs SET title = 'Stale Undo 2', updated_at = NOW() WHERE id = $1", [id4]);
  const u6 = u5.body.card ? await act({ op: 'confirm', id: u5.body.card.id, thread: p4.thread, confirmText: 'Stale Undo' }, 'sv.turf2') : NONE;
  ok('T4: an Undo card whose file changed since: stale, nothing moved', u6.statusCode === 409 && id4 && (await docRow(id4)).deleted_at == null, [u6.statusCode, u6.body]);
  ctx.undo = { p3 };
}

async function oldTab() {
  section('T(D)16, T8: a tab without \'make\' at Confirm, Cancel and Undo');
  const d = await plantDraft('sv.turf2', { title: 'Old Tab' });
  const p = await save('sv.turf2', d, {});
  const c0 = await confirm('sv.turf2', p, {}, OLD_CAPS);
  ok('Confirm from it: OLD_MAKE and no card, nothing saved', c0.statusCode === 409 && c0.body.error === execute.OLD_MAKE && !c0.body.card
    && Boolean(await draftRow(d.id)), [c0.statusCode, c0.body]);
  if (p.card) await q("UPDATE mathis_actions SET status = 'interrupted', attempts = 1 WHERE id = $1", [p.card.id]);
  const x0 = await cancel('sv.turf2', p, OLD_CAPS);
  ok('Cancel of an interrupted save card from it: refused the same way', x0.statusCode === 409 && x0.body.error === execute.OLD_MAKE
    && p.card && (await actionRow(p.card.id)).status === 'interrupted', [x0.statusCode, x0.body]);
  const c1 = await confirm('sv.turf2', p);
  ok('a new console\'s Confirm succeeds', c1.statusCode === 200 && c1.body.card && c1.body.card.status === 'done', [c1.statusCode, c1.body]);
  const u0 = await undo('sv.turf2', p, {}, OLD_CAPS);
  ok('Undo from it: refused the same way', u0.statusCode === 409 && u0.body.error === execute.OLD_MAKE, [u0.statusCode, u0.body]);
  const d2 = await plantDraft('sv.turf2', { title: 'Old Tab Cancel' });
  const p2 = await save('sv.turf2', d2, {});
  const x1 = await cancel('sv.turf2', p2, OLD_CAPS);
  ok('Cancel of a proposed card from it succeeds and saves nothing', x1.statusCode === 200 && p2.card && (await actionRow(p2.card.id)).status === 'cancelled'
    && Boolean(await draftRow(d2.id)), [x1.statusCode, x1.body]);
}

async function whichFile() {
  section('Which file: the Save button, a pick, several drafts, and a file attached earlier (D-9, D-17)');
  const thread = await newThread('sv.turf2');
  const d1 = await plantDraft('sv.turf2', { thread, title: 'First Draft' });
  const d2 = await plantDraft('sv.turf2', { thread, title: 'Second Draft' });
  const ask = await save('sv.turf2', d1, {});
  ok('two drafts here, "save the file you made": asked which, with a button for each', ask.card && ask.card.status === 'needs' && ask.card.needs.field === 'draft'
    && flat(ask.card.needs.choices.map(c => c.value).sort()) === flat([`draft #${d1.id}`, `draft #${d2.id}`].sort()), ask.error || ask.card);
  if (ask.card) await cancel('sv.turf2', ask);
  const pressed = await save('sv.turf2', d1, {}, { message: 'Save the file you made', saveDraft: d1.id });
  ok('the Save button (saveDraft): that draft\'s card, no question', pressed.card && pressed.card.status === 'proposed' && /First Draft/.test(rowOf(pressed.card, 'file').after), pressed.error || pressed.card);
  if (pressed.card) await cancel('sv.turf2', pressed);
  const picked = await save('sv.turf2', d2, { draft: `draft #${d2.id}` }, { message: `draft #${d2.id}` });
  ok('a picked "draft #<id>": that draft\'s card', picked.card && picked.card.status === 'proposed' && /Second Draft/.test(rowOf(picked.card, 'file').after), picked.error || picked.card);
  if (picked.card) await cancel('sv.turf2', picked);
  const forged = await save('sv.turf2', d2, { draft: `draft #${d2.id}` }, { message: 'save the file you made' });
  ok('  a "draft #<id>" the user never typed or pressed: not taken', !(forged.card && forged.card.status === 'proposed'), forged.card);
  if (forged.card) await cancel('sv.turf2', forged);
  const other = await plantDraft('sv.turf1', { title: 'Someone Else' });
  const theirs = await save('sv.turf2', d1, { draft: `draft #${other.id}` }, { message: `draft #${other.id}`, saveDraft: other.id });
  ok('  another login\'s draft, by id or by button: no card', !(theirs.card && theirs.card.status === 'proposed' && /Someone Else/.test(flat(theirs.card))), theirs.error || theirs.card);
  if (theirs.card) await cancel('sv.turf2', theirs);

  const t2 = await newThread('sv.turf2');
  const up = await libDoc('sv.turf2', { filename: 'Earlier Upload.pdf', title: 'Earlier Upload' });
  await q("INSERT INTO mathis_messages (thread_id, role, content, attachment_ids) VALUES ($1, 'user', 'here is a file', $2::jsonb)", [t2, JSON.stringify([up.id])]);
  const e = await plantDraft('sv.turf2', { thread: t2, title: 'Made Here' });
  const q1 = await save('sv.turf2', e, {}, { message: 'save it' });
  ok('a draft and a file attached earlier could both be "it": asked, with "The file you attached earlier"', q1.card && q1.card.status === 'needs' && q1.card.needs.field === 'draft'
    && q1.card.needs.choices.some(c => c.label === 'The file you attached earlier') && q1.card.needs.choices.some(c => c.value === `draft #${e.id}`), q1.error || q1.card);
  const q2 = await save('sv.turf2', e, {}, { message: saveKind ? saveKind.EARLIER : 'the file I attached earlier', thread: t2 });
  ok('  picking the earlier file: it is already in the library, and how to file it', !q2.card && saveKind && (q2.error || '').startsWith(saveKind.EARLIER_SAID), q2.error || q2.card);
  const q3 = await save('sv.turf2', e, {}, { message: 'save the file you made' });
  ok('  "the file you made": the draft, no question', q3.card && q3.card.status === 'proposed' && /Made Here/.test(rowOf(q3.card, 'file').after), q3.error || q3.card);
  if (q3.card) await cancel('sv.turf2', q3);
  const t3 = await newThread('sv.turf2');
  const none = await save('sv.turf2', { thread: t3 }, {}, { message: 'save it' });
  ok('no draft in this conversation: says so in words', !none.card && saveKind && (none.error || '').startsWith(saveKind.NO_DRAFT), none.error || none.card);
  const ex = await plantDraft('sv.turf2', { title: 'Expired', expires: new Date(Date.now() - 60e3) });
  const exp = await save('sv.turf2', ex, {}, { message: 'save it' });
  ok('an expired draft: not offered (no draft here)', !exp.card && saveKind && (exp.error || '').startsWith(saveKind.NO_DRAFT), exp.error || exp.card);
  const doc = await save('sv.turf2', e, {}, { message: 'save the file you made to Turf documents' });
  ok('words that ask for Documents: the card still saves to the library, with its one line', doc.card && doc.card.status === 'proposed'
    && saveKind && (doc.card.notes || []).includes(saveKind.ELSEWHERE) && /Your library/.test(rowOf(doc.card, 'where').after), doc.error || doc.card);
  if (doc.card) await cancel('sv.turf2', doc);

  section('Folders and levels: asked with buttons, never chosen');
  const specs = await libFolder('sv.turf2', 'Specs');
  const turfF = await libFolder('sv.turf2', 'Crew Files', { visibility: 'division', division: 'turf', minLevel: 'basic' });
  const f0 = await plantDraft('sv.turf2', { title: 'Folder Draft' });
  const f1 = await save('sv.turf2', f0, { folder: 'Specs' }, { message: 'save the file you made in my Specs folder' });
  ok('"in my Specs folder": the card names it', f1.card && f1.card.status === 'proposed' && /Specs/.test(rowOf(f1.card, 'where').after), f1.error || f1.card);
  if (f1.card) await cancel('sv.turf2', f1);
  const f2 = await save('sv.turf2', f0, { folder: 'folder' }, { message: 'save the file you made in a folder' });
  ok('"in a folder": asked which, one button per folder', f2.card && f2.card.status === 'needs' && f2.card.needs.field === 'folder'
    && f2.card.needs.choices.some(c => c.value === `folder #${specs}`) && f2.card.needs.choices.some(c => c.value === `folder #${turfF}`), f2.error || f2.card);
  const f3 = await save('sv.turf2', f0, { folder: `folder #${specs}` }, { message: 'Specs', thread: f0.thread });
  ok('  a folder the model names that the user never pressed: not taken', !(f3.card && f3.card.status === 'proposed'), f3.card);
  if (f3.card) await cancel('sv.turf2', f3);
  const f4 = await save('sv.turf2', f0, { folder: `folder #${turfF}` }, { message: `folder #${turfF}` });
  ok('  the button\'s answer: the card, in that folder', f4.card && f4.card.status === 'proposed' && /Crew Files/.test(rowOf(f4.card, 'where').after), f4.error || f4.card);
  if (f4.card) await cancel('sv.turf2', f4);
  const f5 = await save('sv.turf2', f0, { folder: 'Specs', who: 'division', division: 'Turf', from_level: 'level 1 and up' },
    { message: 'save the file you made in my Specs folder for Turf, level 1 and up' });
  ok('a Turf filing in a private folder: refused (never wider than its folder)', !(f5.card && f5.card.status === 'proposed') && /folder/i.test(f5.error || ''), f5.error || f5.card);
  const l1 = await save('sv.turf2', f0, { who: 'division', division: 'Turf', from_level: 'level 2' }, { message: 'save the file you made for Turf level 2' });
  ok('"Turf level 2" (not one of the levels): asked, with the levels its keys leave', l1.card && l1.card.status === 'needs' && l1.card.needs.field === 'level'
    && l1.card.needs.choices.length === 2, l1.error || l1.card);
  const l2 = await save('sv.turf2', f0, { who: 'division', division: 'Turf', from_level: 'level 1 and up' }, { message: 'level 1 and up', thread: f0.thread });
  ok('  the button\'s answer: Turf, level 1 and up', l2.card && l2.card.status === 'proposed' && /level 1 and up/.test(rowOf(l2.card, 'who').after), l2.error || l2.card);
  if (l2.card) await cancel('sv.turf2', l2);
}

async function whoMayRead() {
  section('T(D)3: labor dollars at Turf level 3');
  const d = await plantDraft('sv.turf3', { keys: LABOR_KEYS, tier: 'full', title: 'Labor by Crew', notes: { madeFrom: 'Turf daily entries' } });
  const p0 = await save('sv.turf3', d, {});
  const off = p0.card ? sectionOf(p0.card, 'left_off') : [];
  ok('Only me by default; "Not offered" names Turf below level 3 and Paving', p0.card && /Only me/.test(rowOf(p0.card, 'who').after)
    && off.some(x => /Shared with Turf Management from level 3 only/.test(x)) && off.some(x => /^Paving: It holds Turf Management records\./.test(x)), p0.error || p0.refused || off);
  const p1 = await save('sv.turf3', d, { who: 'division', division: 'Turf', from_level: 'level 1 and up' }, { message: 'save the file you made for Turf, level 1 and up' });
  ok('"Turf, level 1 and up": refused with the reason', !p1.card && /^Mathis made this file from records that some of those readers are not shown, so it cannot be filed for them: it holds figures levels 1 and 2 are not shown\./.test(p1.error || ''), p1.error || p1.card);
  const p2 = await save('sv.turf3', d, { who: 'division', division: 'Turf' }, { message: 'save the file you made for Turf' });
  ok('"for Turf" with no level: Turf, level 3 and admins only (never wider)', p2.card && /level 3 and admins only/.test(rowOf(p2.card, 'who').after)
    && p2.card.ack && p2.card.ack.key === 'audience', p2.error || p2.card);
  const p3 = await save('sv.turf3', d, { who: 'division', division: 'Paving' }, { message: 'save the file you made for Paving' });
  ok('Paving: refused, "it holds Turf Management records."', !p3.card && /cannot be filed for them: it holds Turf Management records\./.test(p3.error || ''), p3.error || p3.card);
  const p4 = await save('sv.turf3', d, { who: 'company' }, { message: 'save the file you made for the whole company' });
  ok('the company: refused, "no file Mathis made can be shared with the whole company yet."', !p4.card
    && /no file Mathis made can be shared with the whole company yet\./.test(p4.error || ''), p4.error || p4.card);
  const n = await confirm('sv.turf3', p2);
  ok('T(B)-ack: a division card without the tick is refused at Confirm, nothing saved', n.statusCode === 400 && /Tick the box/.test(n.body.error || '')
    && Boolean(await draftRow(d.id)), [n.statusCode, n.body]);
  const y = await confirm('sv.turf3', p2, { acks: ['audience'] });
  const row = savedId(y) ? await docRow(savedId(y)) : {};
  ok('ticked: saved for Turf, level 3 and admins only', y.statusCode === 200 && row.visibility === 'division' && row.division === 'turf' && row.min_level === 'full', [y.statusCode, y.body, row]);
  await cancel('sv.turf3', p0);

  // The stale check at Confirm: who may read it is judged again then.
  const sd = await plantDraft('sv.col', { keys: LABOR_KEYS, tier: 'full', title: 'Stale Labor' });
  const sp = await save('sv.col', sd, { who: 'division', division: 'Turf' }, { message: 'save the file you made for Turf' });
  await setRoles('sv.col', { turf: 'level1' });
  const sc = sp.card ? await confirm('sv.col', sp, { acks: ['audience'] }) : NONE;
  ok('a card for Turf level 3, its maker moved to level 1 before Confirm: not saved, the draft kept', sp.card && sp.card.status === 'proposed'
    && !(sc.body && sc.body.card && sc.body.card.status === 'done') && (await madeDocs('sv.col')).length === 0 && Boolean(await draftRow(sd.id)), [sp.error, sc.statusCode, sc.body]);
  await setRoles('sv.col', { turf: 'level3' });

  section('T(D)4: the share floor (a Turf sales login\'s crew list)');
  const s = await plantDraft('sv.sales', { keys: CREW_KEYS, tier: 'sales', title: 'Crew List' });
  const s1 = await save('sv.sales', s, { who: 'division', division: 'Turf', from_level: 'everyone' }, { message: 'save the file you made for Turf, everyone' });
  ok('"Turf, everyone": refused (sales logins are not shown crew names)', !s1.card && /it holds figures sales logins are not shown\./.test(s1.error || ''), s1.error || s1.card);
  const s2 = await save('sv.sales', s, {});
  ok('Only me: offered', s2.card && s2.card.status === 'proposed' && /Only me/.test(rowOf(s2.card, 'who').after), s2.error || s2.refused);
  await cancel('sv.sales', s2);

  section('T(D)14: a draft made from a job file read (v:)');
  const v = await plantDraft('sv.turf3', { keys: [{ key: 'v:turf:12' }], tier: 'full', title: 'From a Job File' });
  const v1 = await save('sv.turf3', v, {});
  ok('Only me is offered', v1.card && /Only me/.test(rowOf(v1.card, 'who').after) && sectionOf(v1.card, 'left_off').some(x => /made from a job file/.test(x)), v1.error || v1.card);
  const v2 = await save('sv.turf3', v, { who: 'division', division: 'Turf', from_level: 'level 3' }, { message: 'save the file you made for Turf level 3' });
  ok('  Turf at any level: refused', !v2.card && /it was made from a job file, which only you were shown\./.test(v2.error || ''), v2.error || v2.card);
  await cancel('sv.turf3', v1);
}

async function docKeys() {
  section('T(D)10: doc: keys');
  const up = await libDoc('sv.maker', { filename: 'Site Notes.pdf', title: 'Site Notes', text: 'Sample site notes.' });
  const d = await plantDraft('sv.maker', { keys: [{ key: `doc:${up.id}` }], tier: 'basic', title: 'Notes Summary' });
  const p0 = await save('sv.maker', d, {});
  ok('made from the asker\'s own private upload: Only me is offered', p0.card && /Only me/.test(rowOf(p0.card, 'who').after), p0.error || p0.refused);
  ok('  and Turf is left off: "It was made from "Site Notes", which only you can open. Share that file with Turf Management first."',
    p0.card && sectionOf(p0.card, 'left_off').some(x => /It was made from "Site Notes", which only you can open\. Share that file with Turf Management first\./.test(x)), p0.card && sectionOf(p0.card, 'left_off'));
  const p1 = await save('sv.maker', d, { who: 'division', division: 'Turf', from_level: 'level 1 and up' }, { message: 'save the file you made for Turf, level 1 and up' });
  ok('  "Turf from level 1": refused with that sentence', !p1.card && /which only you can open\. Share that file with Turf Management first\./.test(p1.error || ''), p1.error || p1.card);
  await cancel('sv.maker', p0);
  await q("UPDATE mathis_library_docs SET visibility = 'division', division = 'turf', min_level = 'basic', updated_at = NOW() WHERE id = $1", [up.id]);
  const p2 = await save('sv.maker', d, { who: 'division', division: 'Turf', from_level: 'level 1 and up' }, { message: 'save the file you made for Turf, level 1 and up' });
  ok('after the upload is shared "Turf, level 1 and up": the same draft can be saved there', p2.card && /level 1 and up/.test(rowOf(p2.card, 'who').after), p2.error || p2.card);
  const c2 = await confirm('sv.maker', p2, { acks: ['audience'] });
  const id = savedId(c2);
  const seen = id ? await drawer('GET', `/api/ai/mathis-library?id=${id}`, null, 'sv.turf1') : NONE;
  ok('  a second Turf level 1 login opens it', c2.statusCode === 200 && seen.statusCode === 200 && seen.body.document && seen.body.document.id === id, [c2.statusCode, seen.statusCode, seen.body]);
  await q('UPDATE mathis_library_docs SET deleted_at = NOW() WHERE id = $1', [up.id]);
  const gone = id ? await drawer('GET', `/api/ai/mathis-library?id=${id}`, null, 'sv.turf1') : NONE;
  const list = await drawer('GET', '/api/ai/mathis-library', null, 'sv.turf1');
  ok('after the upload goes to the trash: the second login gets 404 and does not see the title', gone.statusCode === 404 && list.statusCode === 200
    && !flat(list.body).includes('Notes Summary'), [gone.statusCode, list.statusCode]);
  const mine = id ? await drawer('GET', `/api/ai/mathis-library?id=${id}`, null, 'sv.maker') : NONE;
  ok('  the maker still opens it', mine.statusCode === 200, [mine.statusCode, mine.body]);

  const colDoc = await libDoc('sv.col', { filename: 'Bid Tab.pdf', title: 'Bid Tab', visibility: 'division', division: 'turf', minLevel: 'full' });
  const e = await plantDraft('sv.turf3', { keys: [{ key: `doc:${colDoc.id}` }], tier: 'full', title: 'Bid Summary' });
  const p3 = await save('sv.turf3', e, { who: 'division', division: 'Turf', from_level: 'level 1 and up' }, { message: 'save the file you made for Turf, level 1 and up' });
  ok('made from someone else\'s file shared "Turf, level 3 and admins": refused for Turf from level 1', !p3.card
    && /it was made from a library file that not everyone there can open\./.test(p3.error || ''), p3.error || p3.card);
}

async function libraryRule(ctx) {
  section('T(D)2: the library rule for a saved made file (the drawer, not Mathis)');
  const row = await libDoc('sv.boss', { filename: 'Pay Rates.csv', title: 'Pay Rates', visibility: 'division', division: 'turf', minLevel: 'full',
    madeFromTier: 'full', madeKeys: LABOR_KEYS });
  const a = await drawer('PATCH', `/api/ai/mathis-library?id=${row.id}`, { visibility: 'division', division: 'turf', minLevel: 'basic' }, 'sv.boss');
  ok('a company admin asking for "Turf from level 1": 403, code filing, with the reason', a.statusCode === 403 && a.body.code === 'filing'
    && /^Mathis made this file from records that some of those readers are not shown, so it cannot be filed for them: /.test(a.body.error || ''), [a.statusCode, a.body]);
  const b = await drawer('PATCH', `/api/ai/mathis-library?id=${row.id}`, { visibility: 'company', minLevel: 'basic' }, 'sv.boss');
  ok('  asking for the company: the same', b.statusCode === 403 && b.body.code === 'filing'
    && /^Mathis made this file from records .*: no file Mathis made can be shared with the whole company yet\./.test(b.body.error || ''), [b.statusCode, b.body]);
  ok('  nothing changed', (await docRow(row.id)).min_level === 'full' && (await docRow(row.id)).visibility === 'division');
  const t3 = await libFolder('sv.boss', 'Turf Level 3', { visibility: 'division', division: 'turf', minLevel: 'full' });
  const inF = await libDoc('sv.boss', { filename: 'Rates In Folder.csv', title: 'Rates In Folder', visibility: 'division', division: 'turf', minLevel: 'basic',
    madeFromTier: 'full', madeKeys: LABOR_KEYS, folderId: t3 });
  const m = await drawer('PATCH', `/api/ai/mathis-library?id=${inF.id}`, { folderId: null }, 'sv.boss');
  ok('moving it out of a "Turf level 3" folder to the top: refused the same way', m.statusCode === 403 && m.body.code === 'filing'
    && Number((await docRow(inF.id)).folder_id) === t3, [m.statusCode, m.body]);
  const ok3 = await drawer('PATCH', `/api/ai/mathis-library?id=${row.id}`, { title: 'Pay Rates (rev)' }, 'sv.boss');
  ok('  a rename is not a re-filing: allowed', ok3.statusCode === 200 && ok3.body.document && ok3.body.document.title === 'Pay Rates (rev)', [ok3.statusCode, ok3.body]);
  // Filed wider than its keys allow by a build without D, then moved to the trash: put back, its keys are checked.
  // (A Turf admin: who puts back a Turf file, Q7.)
  const r = await libDoc('sv.admin', { filename: 'Restore Me.csv', title: 'Restore Me', visibility: 'division', division: 'turf', minLevel: 'basic',
    madeFromTier: 'full', madeKeys: LABOR_KEYS });
  const del = await drawer('DELETE', `/api/ai/mathis-library?id=${r.id}`, null, 'sv.admin');
  ok('  (moved to the trash in the drawer)', del.statusCode === 200 && (await docRow(r.id)).deleted_at != null, [del.statusCode, del.body]);
  const rs = await drawer('POST', '/api/ai/mathis-library', { action: 'restore', id: r.id }, 'sv.admin');
  ok('  put back from the trash where its keys refuse the filing: refused with the reason', rs.statusCode === 403 && /cannot be filed for them/.test(rs.body.error || '')
    && (await docRow(r.id)).deleted_at != null, [rs.statusCode, rs.body]);

  section('T(D)8 (T9): an ordinary library type, and the drawer\'s PATCH of an upload as before');
  const id = ctx.basic && ctx.basic.docId;
  const meta = id ? await drawer('GET', `/api/ai/mathis-library?id=${id}`, null, 'sv.turf2') : NONE;
  const part = id ? await drawer('GET', `/api/ai/mathis-library?id=${id}&part=0`, null, 'sv.turf2') : NONE;
  ok('a saved made file opens and downloads in the drawer (no claim needed): a csv, its bytes', meta.statusCode === 200 && meta.body.document.kind === 'csv'
    && meta.body.document.downloadable === true && part.statusCode === 200 && Buffer.from(part.body.data || '', 'base64').equals(ctx.basic.d.bytes), [meta.statusCode, part.statusCode]);
  const META_KEYS = ['id', 'title', 'filename', 'kind', 'contentType', 'sizeBytes', 'sha256', 'partCount', 'partBytes', 'pages', 'status', 'ocr', 'textChars',
    'visibility', 'division', 'divisionName', 'minLevel', 'folderId', 'ownerName', 'mine', 'canManage', 'downloadable', 'drawing', 'plan', 'note', 'error',
    'errorCode', 'canReread', 'createdAt', 'updatedAt'];
  ok('  its answer has exactly an upload\'s fields (nothing of what it was made from)', meta.body && meta.body.document && flat(Object.keys(meta.body.document)) === flat(META_KEYS),
    meta.body && meta.body.document && Object.keys(meta.body.document));
  const upl = await libDoc('sv.turf2', { filename: 'Plain Upload.pdf', title: 'Plain Upload' });
  const pa = await drawer('PATCH', `/api/ai/mathis-library?id=${upl.id}`, { visibility: 'division', division: 'turf', minLevel: 'sales' }, 'sv.turf2');
  ok('the drawer\'s PATCH of an uploaded file: 200, the same fields as before', pa.statusCode === 200 && pa.body.document && pa.body.document.visibility === 'division'
    && pa.body.document.minLevel === 'sales' && flat(Object.keys(pa.body.document)) === flat(META_KEYS), [pa.statusCode, pa.body]);
  const pb = await drawer('PATCH', `/api/ai/mathis-library?id=${upl.id}`, { visibility: 'company' }, 'sv.turf2');
  ok('  and its refusal in today\'s words (not a company admin)', pb.statusCode === 403 && !/Mathis made/.test(pb.body.error || ''), [pb.statusCode, pb.body]);
  const count = HAS_MADE_KEYS ? await q(`SELECT count(*)::int AS n FROM mathis_library_docs WHERE company_code = $1
    AND ((made_keys IS NULL) <> (made_from_tier IS NULL))`, [CO]) : [{ n: 'no made_keys column' }];
  ok('T(D)1: every library row with made_keys has made_from_tier, and the other way round', count[0].n === 0, count[0]);
}

async function demoted() {
  section('T(D)9: a private made file whose keys need Turf level 3, its owner moved to level 1');
  const d = await plantDraft('sv.pay', { keys: LABOR_KEYS, tier: 'full', title: 'Rate Sheet' });
  const p = await save('sv.pay', d, {});
  const c = await confirm('sv.pay', p);
  const id = savedId(c);
  ok('saved, Only me', c.statusCode === 200 && id > 0, [c.statusCode, c.body]);
  const see = async () => {
    const r = {};
    r.meta = (await drawer('GET', `/api/ai/mathis-library?id=${id}`, null, 'sv.pay')).statusCode;
    r.part = (await drawer('GET', `/api/ai/mathis-library?id=${id}&part=0`, null, 'sv.pay')).statusCode;
    r.text = (await drawer('GET', `/api/ai/mathis-library?id=${id}&text=1`, null, 'sv.pay')).statusCode;
    r.head = (await drawer('GET', `/api/ai/mathis-library?id=${id}&head=1`, null, 'sv.pay')).statusCode;
    const list = await drawer('GET', '/api/ai/mathis-library', null, 'sv.pay');
    r.listed = (list.body.documents || []).some(x => x.id === id);
    const top = await drawer('GET', '/api/ai/mathis-library?folder=top', null, 'sv.pay');
    r.top = (top.body.documents || []).some(x => x.id === id);
    const find = await drawer('GET', '/api/ai/mathis-library?q=Rate', null, 'sv.pay');
    r.named = flat([find.body.documents, find.body.inside]).includes('Rate Sheet');
    const az = await authzOf('sv.pay');
    const c0 = { sql, companyCode: CO, authz: az, division: null, previews: true, browses: true };
    const read = await quiet(() => tools.runTool(c0, 'read_library_document', { id }));
    r.read = !read.error;
    const br = await quiet(() => tools.runTool(c0, 'browse_files', { where: 'library' }));
    const fi = await quiet(() => tools.runTool(c0, 'find_files', { where: 'library', name: 'Rate' }));
    r.browse = flat(br).includes('Rate Sheet');
    r.find = flat(fi).includes('Rate Sheet');
    let attach = true;
    try { await tools.loadAttachments({ sql }, az, [id]); } catch (e) { attach = e.status === 404 ? false : `error ${e.status}`; }
    r.attach = attach;
    const s = await lib.searchLibrary({ sql }, az, 'Rate', { names: true }).catch(() => null);
    r.search = Boolean(s) && flat(Object.assign({}, s, { query: null })).includes('Rate Sheet');
    return r;
  };
  const before = id ? await see() : {};
  ok('before: it opens, downloads, reads, lists and is found everywhere', before.meta === 200 && before.part === 200 && before.text === 200 && before.head === 200
    && before.listed && before.top && before.named && before.read && before.browse && before.find && before.attach === true, before);
  await setRoles('sv.pay', { turf: 'level1' });
  const after = id ? await see() : {};
  ok('demoted to level 1: its bytes, text and head answer 404; Mathis cannot read or attach it', after.meta === 404 && after.part === 404 && after.text === 404
    && after.head === 404 && !after.read && after.attach === false, after);
  ok('  its title is gone from the listing, the folder listing, a name search, Mathis\'s search and the browse and find tools', !after.listed && !after.top && !after.named
    && !after.search && !after.browse && !after.find, after);
  await setRoles('sv.pay', { turf: 'level3' });
  const back = id ? await see() : {};
  ok('promoted back: it opens and lists again', back.meta === 200 && back.listed && back.top && back.read, back);

  section('T(D)9b: a draft whose sources were not recorded, and a preview');
  const markAz = await authzOf('sv.turf2');
  const u = await plantDraft('sv.turf2', { keys: [{ key: `only:${IDS['sv.turf2']}` }], tracked: false, mark: share.accessMark(markAz), title: 'Untracked' });
  const pu = await save('sv.turf2', u, {});
  ok('keys_tracked false: the save is refused with D-5\'s sentence', !pu.card && (pu.error || '').startsWith(lib.MADE_UNTRACKED), pu.error || pu.card);
  await setRoles('sv.turf2', { turf: 'level1' });
  const dr = await drawer('GET', `/api/ai/mathis-library?draft=${u.id}`, null, 'sv.turf2');
  ok('  its owner, demoted, cannot open it as a draft either (C\'s rule)', dr.statusCode === 404, [dr.statusCode, dr.body]);
  await setRoles('sv.turf2', { turf: 'level2' });
  const pv = await plantDraft('sv.turf2', { title: 'On A Preview' });
  const n0 = (await madeDocs('sv.turf2')).length;
  process.env.VERCEL_ENV = 'preview';
  let pp, perr = null;
  try {
    pp = await save('sv.turf2', pv, {});
    try { await lib.saveMade(sql, await authzOf('sv.turf2'), pv.id, { visibility: 'private' }, 990000002, { sha256: pv.sha }); } catch (e) { perr = e; }
  } finally { delete process.env.VERCEL_ENV; }
  ok('on a preview: the save is refused with D-16\'s sentence', pp && !pp.card && (pp.error || '').startsWith(lib.MADE_PREVIEW), pp && (pp.error || pp.card));
  ok('  saveMade itself: 409 preview, no library row written', perr && perr.status === 409 && perr.code === 'preview' && (await madeDocs('sv.turf2')).length === n0
    && Boolean(await draftRow(pv.id)), perr && [perr.status, perr.code]);
}

async function filingCards(ctx) {
  section('T(D)5: saved made files through the filing cards');
  await seedOrders();
  // Filed: words only on a Turf job page (n:turf), saved Only me.
  const d = await plantDraft('sv.turf2', { keys: WORD_KEYS, tier: 'sales', title: 'Site Words', filename: 'Site Words.csv' });
  const p = await save('sv.turf2', d, {});
  const c = await confirm('sv.turf2', p);
  const id = savedId(c);
  const lib0 = id ? await docRow(id) : null;
  const doc = { id, title: 'Site Words' };
  const f = await propose('sv.turf2', 'propose_file_to_documents', { division: 'turf', job: 'Riverside Complex', folder: 'Photos', files: [{ attached: 1 }] },
    { message: 'file Site Words to Turf documents, Riverside Complex Photos', attachments: [att(doc)] });
  ok('Filed: a Turf level 2\'s words-only file, saved Only me, then "file it to Turf documents": the docs.file card', f.card && f.card.kind === 'docs.file'
    && f.card.status === 'proposed', f.error || f.card);
  const fc = f.card ? await act({ op: 'confirm', id: f.card.id, thread: f.thread, acks: f.card.ack ? [f.card.ack.key] : [] }, 'sv.turf2') : NONE;
  const filed = await q("SELECT * FROM project_documents WHERE company_code = $1 AND division = 'turf' AND deleted_at IS NULL", [CO]);
  ok('  it files it', fc.statusCode === 200 && fc.body.card.status === 'done' && filed.some(x => /Site Words/.test(x.filename || x.name || x.title || '')), [fc.statusCode, fc.body && fc.body.card && fc.body.card.status, filed.length]);
  const lib1 = id ? await docRow(id) : null;
  ok('  its library copy stays as it was', lib0 && lib1 && lib1.visibility === lib0.visibility && String(lib1.updated_at) === String(lib0.updated_at) && lib1.deleted_at == null);

  // Refused by rule A: q: keys at basic, and labor at full.
  const rfq = await libDoc('sv.turf2', { filename: 'Roster Table.csv', title: 'Roster Table', madeFromTier: 'basic', madeKeys: RFQ_KEYS });
  const ra = await propose('sv.turf2', 'propose_file_to_documents', { division: 'turf', job: 'Riverside Complex', folder: 'Photos', files: [{ attached: 1 }] },
    { message: 'file Roster Table to Turf documents, Riverside Complex Photos', attachments: [att(rfq)] });
  ok('Refused by rule A: a Turf level 2\'s table (q: keys at basic), in rule A\'s words', !ra.card && /made from figures that .* are not shown/.test(ra.error || ''), ra.error || ra.card);
  const lab = await libDoc('sv.turf3', { filename: 'Labor Table.csv', title: 'Labor Table', madeFromTier: 'full', madeKeys: LABOR_KEYS });
  const rb = await propose('sv.turf3', 'propose_file_to_documents', { division: 'turf', job: 'Riverside Complex', folder: 'Photos', files: [{ attached: 1 }] },
    { message: 'file Labor Table to Turf documents, Riverside Complex Photos', attachments: [att(lab)] });
  ok('  and a Turf level 3\'s labor table', !rb.card && /made from figures that .* are not shown/.test(rb.error || ''), rb.error || rb.card);

  // Refused by the key check (C-F01): rule A and rule B pass.
  const crew = await libDoc('sv.sales', { filename: 'Turf Crew List.csv', title: 'Turf Crew List', madeFromTier: 'sales', madeKeys: CREW_KEYS });
  const rc = await propose('sv.sales', 'propose_file_to_documents', { division: 'paving', job: 'Hillcrest Lot', folder: 'Photos', files: [{ attached: 1 }] },
    { message: 'file my Turf crew list to Paving documents, Hillcrest Lot Photos', attachments: [att(crew)] });
  ok('Refused by the key check (C-F01): a Turf crew list to Paving Documents', !rc.card
    && /made from records that some people who can open Paving Documents are not shown/.test(rc.error || ''), rc.error || rc.card);
  // A doc: key that is someone else's file, filed "Turf, level 1 and up".
  const colDoc = await libDoc('sv.col', { filename: 'Shared Spec.pdf', title: 'Shared Spec', visibility: 'division', division: 'turf', minLevel: 'basic' });
  const fromCol = await libDoc('sv.turf2', { filename: 'Spec Notes.csv', title: 'Spec Notes', madeFromTier: 'sales', madeKeys: [{ key: `doc:${colDoc.id}` }] });
  const rd = await propose('sv.turf2', 'propose_file_to_documents', { division: 'turf', job: 'Riverside Complex', folder: 'Photos', files: [{ attached: 1 }] },
    { message: 'file Spec Notes to Turf documents, Riverside Complex Photos', attachments: [att(fromCol)] });
  ok('  a made file whose doc: key is someone else\'s file filed "Turf, level 1 and up": refused for Turf Documents', !rd.card
    && /made from records that some people who can open Turf Management Documents are not shown/.test(rd.error || ''), rd.error || rd.card);

  // Purchase orders.
  const po = await propose('sv.turf2', 'propose_attach_to_purchase_order', { po: 'PO-0120', files: [{ attached: 1 }] },
    { message: 'attach Site Words to PO-0120', attachments: [att(doc)] });
  ok('Purchase orders: the words-only file on a Turf order is refused with the purchasing sentence', !po.card
    && /made from records that some people who can open Turf Management purchase orders are not shown/.test(po.error || '')
    && /Central purchasing reads an order's files without holding Turf Management\./.test(po.error || ''), po.error || po.card);
  const g = await propose('sv.turf2', 'propose_purchase_order', {
    division: 'turf', job: '24-118', cost_code: '02-200', supplier: 'Acme Aggregates',
    deliveries: [{ date: '12/01/2026', qty: 10, unit_cost: 10, invoice_num: '1000' }],
    document: { attached: 1 },
  }, { message: 'make a PO for this from Acme Aggregates on Turf Job 24-118, code 02-200: 10 at 10 on 12/01/2026, invoice 1000', attachments: [att(doc)] });
  ok('  G\'s order-with-file card for the same file makes the order without it, with its line', g.card && g.card.kind === 'po.create'
    && /Site Words.*left off: .*purchase orders are not shown/.test(flat(g.card.notes || [])), g.error || g.card);
  if (g.card) await act({ op: 'cancel', id: g.card.id, thread: g.thread }, 'sv.turf2');

  // Sales: fileAllowed comes first.
  const sales = await libDoc('sv.sales', { filename: 'Sales Crew.csv', title: 'Sales Crew', madeFromTier: 'sales', madeKeys: CREW_KEYS });
  const rs = await propose('sv.sales', 'propose_file_to_documents', { division: 'turf', job: 'Riverside Complex', folder: 'Photos', files: [{ attached: 1 }] },
    { message: 'file my crew list to Turf documents, Riverside Complex Photos', attachments: [att(sales)] });
  ok('Sales: a Turf sales login\'s crew list is refused for Turf Documents by fileAllowed\'s own sentence', !rs.card
    && /Adding files to Documents takes level 2 or above in Turf/.test(rs.error || ''), rs.error || rs.card);
}

async function intentProbes() {
  section('The intent probes (T7)');
  const R = MAKE_CONSOLE.concat([]);
  const g = (message, o = {}) => intent.gate(Object.assign({ message, renders: R, threadOwned: true, shared: false, needs: null, fileCount: 0, records: [], hadFiles: false }, o));
  for (const m of ['save it', 'save the file you made', 'save the file you made to Turf documents', 'put it on PO-0118']) {
    const x = g(m, { drafts: 1 });
    ok(`with a live draft and the make claim, "${m}": the save tool only`, x.save === true && !x.files && !x.places && !x.offer && !x.po && !x.filesHelp && !x.filesAsked, x);
  }
  for (const m of ['save it', 'save the file you made', 'save the file you made to Turf documents', 'put it on PO-0118']) {
    const a = g(m, { drafts: 0 });
    const b = g(m);
    ok(`with no live draft, "${m}": read as before (no save)`, !a.save && flat(a) === flat(b), [a, b]);
  }
  ok('  "save it" with no draft gives no files help', !g('save it').filesHelp && !g('save it').files);
  ok('  "save the file you made to Turf documents" with no draft opens the filing tools', g('save the file you made to Turf documents').files === true);
  const mk = g('make a pdf of last week and save it to my library', { drafts: 1 });
  ok('"make a pdf of last week and save it to my library" with an older live draft: make, and no save tool', mk.make === true && !mk.save, mk);
  const needs = { kind: 'library.save', card: { needs: { field: 'folder', question: 'Which folder?', choices: [{ label: 'Specs', value: 'folder #12' }, { label: 'Top of your library', value: 'top' }] } } };
  const ans = g('Specs', { drafts: 1, needs });
  ok('a folder button\'s answer to an open library.save question reopens the save tool', ans.save === true, ans);
  const ans0 = g('Specs', { drafts: 0, needs });
  ok('  even with no draft counted (the button answers the question)', ans0.save === true, ans0);
  const share1 = g('share this with Paving, level 1 and up', { fileCount: 1, drafts: 1 });
  ok('"share this with Paving, level 1 and up" with a file attached offers the library filing card alone (Q19; was D-13: no tool)', share1.share === true
    && share1.places === true && flat(share1.placeKinds) === flat(['library.file']) && !share1.save && !share1.files && !share1.offer && !share1.make, share1);
  const share0 = g('share it with Paving, level 1 and up', { drafts: 1 });
  ok('  with no file attached and a live draft: no card and no save (the made file keeps its own save card)', !share0.share && !share0.places
    && !share0.save && !share0.files && !share0.offer, share0);
  const old = intent.gate({ message: 'save it', renders: CONSOLE, threadOwned: true, shared: false, needs: null, fileCount: 0, records: [], hadFiles: false, drafts: 1 });
  ok('a console without \'make\': "save it" is not a save', !old.save, old);
  const shared = g('save it', { drafts: 1, shared: true });
  ok('a shared conversation: not a save', !shared.save, shared);

  section('T7 through the chat turn: the tool offered only to a console that claims \'make\'');
  const ask = async (body, user) => { sent.length = 0; callIndex = 0; return call(askHandler, 'POST', '/api/ai/mathis', Object.assign({ division: 'all', turnId: turnId(), today: TODAY }, body), user); };
  const offered = () => (sent[0] && sent[0].tools || []).map(t => t.name).filter(n => /^propose_/.test(n));
  script = () => ({ text: 'Noted.', stop: 'end_turn' });
  const thread = await newThread('sv.turf2');
  await plantDraft('sv.turf2', { thread, title: 'Chat Draft' });
  await ask({ message: 'save it', renders: MAKE_CONSOLE, threadId: thread }, 'sv.turf2');
  ok('with a live draft: propose_save_document, and nothing else', flat(offered()) === flat(['propose_save_document']), offered());
  await ask({ message: 'save it', renders: CONSOLE, threadId: thread }, 'sv.turf2');
  ok('  a console without \'make\': not offered', !offered().includes('propose_save_document'), offered());
  const empty = await newThread('sv.turf2');
  await ask({ message: 'save it', renders: MAKE_CONSOLE, threadId: empty }, 'sv.turf2');
  ok('  no live draft here: not offered', !offered().includes('propose_save_document'), offered());
  script = null;
}

async function replay() {
  section('T(D)12: an answer that read a saved labor file, its owner demoted');
  const d = await plantDraft('sv.lab', { keys: LABOR_KEYS, tier: 'full', title: 'Labor File' });
  const p = await save('sv.lab', d, {});
  const c = await confirm('sv.lab', p);
  const id = savedId(c);
  ok('saved', id > 0, [c.statusCode, c.body]);
  script = (body, i) => (i === 0 ? { tools: [{ name: 'read_library_document', input: { id } }], stop: 'tool_use' } : { text: 'A sample summary of the labor file.', stop: 'end_turn' });
  callIndex = 0;
  const r = await call(askHandler, 'POST', '/api/ai/mathis', { division: 'all', turnId: turnId(), today: TODAY, message: 'summarise my labor file', renders: CONSOLE }, 'sv.lab');
  script = null;
  const thread = r.body && r.body.threadId;
  ok('the answer is given', r.statusCode === 200 && thread > 0, [r.statusCode, r.body && r.body.error]);
  const keys = thread ? await q('SELECT source_key AS key FROM mathis_turn_sources WHERE thread_id = $1', [thread]).catch(() => null) : null;
  ok('  its keys hold what the file was made from (the made keys), beside the file itself', Array.isArray(keys)
    && keys.some(k => k.key === 'q:daily_entries:turf:full') && keys.some(k => k.key === `doc:${id}`), keys && keys.map(k => k.key));
  const before = thread ? await call(modHandler, 'GET', `/api/ai/mathis-module?id=${thread}`, null, 'sv.lab') : NONE;
  ok('  shown to its owner at level 3', before.statusCode === 200 && (before.body.messages || []).some(m => m.role === 'assistant' && !m.withheld
    && /sample summary/.test(m.content)), [before.statusCode, before.body && before.body.messages]);
  await setRoles('sv.lab', { turf: 'level1' });
  const after = thread ? await call(modHandler, 'GET', `/api/ai/mathis-module?id=${thread}`, null, 'sv.lab') : NONE;
  ok('demoted to level 1: that earlier answer is withheld on replay', after.statusCode === 200 && (after.body.messages || []).some(m => m.role === 'assistant' && m.withheld === true)
    && !flat(after.body).includes('sample summary'), [after.statusCode, after.body && after.body.messages, keys && keys.map(k => k.key)]);
  await setRoles('sv.lab', { turf: 'level3' });
}

// ── The SV round (docs10): the save gate, the drawer's other paths, folders ──
// Each check below failed on the code before its fix (or, for a guard that was
// already right, fails under the deliberate break its comment names).

/** A made file saved Only me through the card, as its maker. */
async function saveOnlyMe(user, o) {
  const d = await plantDraft(user, o);
  const p = await save(user, d, {});
  const c = await confirm(user, p);
  return { d, p, id: savedId(c), status: c.statusCode };
}
/** A chat turn through the real handler, the stand-in model scripted. */
async function askAs(user, body, sc) {
  script = sc || (() => ({ text: 'Noted.', stop: 'end_turn' }));
  callIndex = 0;
  sent.length = 0;
  try {
    return await call(askHandler, 'POST', '/api/ai/mathis', Object.assign({ division: 'all', turnId: turnId(), today: TODAY, renders: MAKE_CONSOLE }, body), user);
  } finally { script = null; }
}
const offered = () => [...new Set(sent.flatMap(x => (x.tools || []).map(t => t.name)).filter(n => /^propose_/.test(n)))].sort();

async function svGate() {
  section('SV: the save gate takes only words about saving, never everyday change words or filing words about an earlier upload');
  const g = (m, o = {}) => intent.gate(Object.assign({ message: m, renders: MAKE_CONSOLE, threadOwned: true, shared: false, needs: null, fileCount: 0, records: [], hadFiles: true }, o));
  const strip = x => flat(Object.assign({}, x, { save: undefined }));
  for (const m of ['move that delivery to Friday', 'add this to the fuel log: 20 gallons', 'please add that supplier', 'keep it short', 'move this order to Paving',
    'put that crew on the Hillcrest job tomorrow', 'drop it', 'move it to next Monday', 'save this as a draft',
    'file the document I attached earlier to Turf documents', 'put the file I attached earlier on PO-0120']) {
    const a = g(m, { drafts: 1 }), b = g(m, { drafts: 0 });
    ok(`with a live draft, "${m}": not a save, read exactly as with none`, !a.save && strip(a) === strip(b), [a, b]);
  }
  for (const m of ['save it to my library', 'keep it', 'file it for Turf, level 1 and up', 'save it as Weekly Hours', 'attach it to PO-0120', 'move it to my Specs folder']) {
    ok(`  still a save with a live draft: "${m}"`, g(m, { drafts: 1 }).save === true, g(m, { drafts: 1 }));
  }
  // D-11 (the make words win): a deliberate break that drops !out.make from readSave turns these into a save too.
  for (const m of ['make a pdf of last week, then save it to my library', 'make a pdf of last week. save it']) {
    const x = g(m, { drafts: 1, hadFiles: false });
    ok(`"${m}" with an older live draft: make, and no save tool (D-11)`, x.make === true && !x.save, x);
  }
  // The loop: the words Mathis suggests for the earlier file must reach the filing, not the save card again.
  const said = saveKind ? saveKind.EARLIER_SAID : '';
  const example = (/"([^"]+)"\)\.?$/.exec(said) || [])[1] || '';
  const ex = g(example, { drafts: 1 });
  ok('the words "the file you attached earlier" suggests name that file, and with a live draft reach the library filing, not the save card',
    Boolean(example) && /attached earlier/.test(example) && !ex.save && ex.places === true && flat(ex.placeKinds) === flat(['library.file']), [example, ex]);
  ok('  a pressed Save… is a save even with no live draft left (the card then says it is no longer waiting)',
    g('Save the file you made', { drafts: 0, saveDraft: 12345 }).save === true);
  // A button of another card's open question, pressed with a live draft in
  // the thread: the order-and-file card's "Just attach the file to PO-0120"
  // answers that card (its tools stay open), never a save of the made file.
  const poFileChoices = [{ label: 'Add it as a delivery, with the file', value: 'Enter it as a delivery on PO-0120, with the file' },
    { label: 'Just attach the file', value: 'Just attach the file to PO-0120' }];
  for (const kind of ['po.delivery', 'po.delivery.files']) {
    const needs = { kind, card: { needs: { field: 'po_file', choices: poFileChoices } } };
    for (const m of ['Just attach the file to PO-0120', 'Just attach the file']) {
      const a = g(m, { drafts: 1, needs }), b = g(m, { drafts: 0, needs });
      ok(`the order-and-file question (${kind}) answered "${m}" with a live draft: not a save, read exactly as with none`,
        !a.save && strip(a) === strip(b) && (kind === 'po.delivery' ? a.po === true && flat(a.kinds) === flat(['po.delivery']) : a.files === true && flat(a.fileKinds) === flat([kind])), [a, b]);
    }
  }
  ok('  the same words typed with no question open are still a save ("attach it to PO-0120" reads as before)',
    g('attach it to PO-0120', { drafts: 1, needs: null }).save === true && g('Just attach the file to PO-0120', { drafts: 1, needs: null }).save === true);
  ok('  a pressed Save… with that question open is still a save',
    g('Save the file you made', { drafts: 1, saveDraft: 12345, needs: { kind: 'po.delivery', card: { needs: { field: 'po_file', choices: poFileChoices } } } }).save === true);

  section('SV: the same through the chat turn (a conversation with an earlier upload and a live draft)');
  const thread = await newThread('sv.turf2');
  const up = await libDoc('sv.turf2', { filename: 'Stand-in Invoice.pdf', title: 'Stand-in Invoice' });
  await q("INSERT INTO mathis_messages (thread_id, role, content, attachment_ids) VALUES ($1, 'user', 'here is the invoice', $2::jsonb)", [thread, JSON.stringify([up.id])]);
  await q("INSERT INTO mathis_messages (thread_id, role, content) VALUES ($1, 'assistant', 'Got it.')", [thread]);
  const WORDS = 'file the document I attached earlier to Turf documents';
  await askAs('sv.turf2', { message: WORDS, threadId: thread });
  const before = offered();
  const live = await plantDraft('sv.turf2', { thread, title: 'Stand-in Made Memo' });
  await askAs('sv.turf2', { message: WORDS, threadId: thread });
  const withDraft = offered();
  ok('"file the document I attached earlier to Turf documents": the same filing tools with a live draft as without', before.includes('propose_file_to_documents')
    && flat(withDraft) === flat(before), { before, withDraft });
  await askAs('sv.turf2', { message: example || 'x', threadId: thread });
  ok('  the suggested words for the earlier file: the library filing tool, not the save tool', offered().includes('propose_library_filing')
    && !offered().includes('propose_save_document'), offered());
  const t0 = await newThread('sv.turf2');
  await askAs('sv.turf2', { message: 'move that delivery to Friday', threadId: t0 });
  const noDraftTools = offered();
  const t1 = await newThread('sv.turf2');
  await plantDraft('sv.turf2', { thread: t1, title: 'Stand-in Sheet' });
  await askAs('sv.turf2', { message: 'move that delivery to Friday', threadId: t1 });
  ok('"move that delivery to Friday" with a live draft: the purchase-order tools, as with none', noDraftTools.includes('propose_purchase_order_change')
    && flat(offered()) === flat(noDraftTools), { noDraftTools, withDraft: offered() });
  await askAs('sv.turf2', { message: 'save it', threadId: t1 });
  ok('  and "save it" there is still the save tool alone', flat(offered()) === flat(['propose_save_document']), offered());
  void live;
}

async function svStalePress() {
  section('SV: Save… pressed on a file already saved never brings a card for another file');
  const thread = await newThread('sv.turf2');
  const A = await plantDraft('sv.turf2', { thread, title: 'Stand-in Alpha' });
  await plantDraft('sv.turf2', { thread, title: 'Stand-in Beta' });
  const p = await save('sv.turf2', A, {}, { saveDraft: A.id });
  const c = await confirm('sv.turf2', p);
  ok('(setup) Alpha saved', savedId(c) > 0, [c.statusCode, c.body && c.body.error]);
  const cardsIn = async () => (await q("SELECT id, card FROM mathis_actions WHERE thread_id = $1 AND kind = 'library.save' ORDER BY id", [thread])).length;
  const n0 = await cardsIn();
  const press = (body, i) => (i === 0 ? { tools: [{ name: 'propose_save_document', input: {} }], stop: 'tool_use' } : { text: 'ok', stop: 'end_turn' });
  await askAs('sv.turf2', { message: 'Save the file you made', saveDraft: A.id, threadId: thread }, press);
  const said = flat(sent.slice(1).map(x => x.messages));
  ok('pressing Save… on the saved Alpha, with Beta still waiting: no new save card', (await cardsIn()) === n0, (await cardsIn()) - n0);
  ok('  and Mathis is told the file is no longer waiting (saved already or past its 24 hours)', Boolean(saveKind) && said.includes('no longer waiting to be saved'), said.slice(-600));
  const t2 = await newThread('sv.turf2');
  const only = await plantDraft('sv.turf2', { thread: t2, title: 'Stand-in Gamma' });
  const p2 = await save('sv.turf2', only, {}, { saveDraft: only.id });
  await confirm('sv.turf2', p2);
  await askAs('sv.turf2', { message: 'Save the file you made', saveDraft: only.id, threadId: t2 }, press);
  ok('  with no other draft left: the save tool is offered and says the same, not the general files answer', flat(offered()) === flat(['propose_save_document'])
    && flat(sent.slice(1).map(x => x.messages)).includes('no longer waiting to be saved'), offered());
}

async function svDrawerGaps() {
  section('SV: a made file someone may no longer open is no document to them on every drawer path');
  const { id, d, p } = await saveOnlyMe('sv.pay', { keys: LABOR_KEYS, tier: 'full', title: 'Gap Rate Sheet' });
  ok('(setup) saved Only me at Turf level 3', id > 0);
  await setRoles('sv.pay', { turf: 'level1' });
  const g = await drawer('GET', `/api/ai/mathis-library?id=${id}`, null, 'sv.pay');
  ok('demoted to level 1: GET 404', g.statusCode === 404, g.statusCode);
  const h = await drawer('POST', '/api/ai/mathis-library', { action: 'have', filing: { visibility: 'private' }, items: [{ sha256: d.sha, name: 'Upload.csv', folderId: null }] }, 'sv.pay');
  ok('  the folder upload\'s "have": not there, and no title', h.statusCode === 200 && h.body.have[0].verdict === 'none' && !h.body.have[0].copy && !h.body.have[0].elsewhere
    && !flat(h.body).includes('Gap Rate Sheet'), [h.statusCode, h.body]);
  const h2 = await drawer('POST', '/api/ai/mathis-library', { action: 'have', filing: { visibility: 'private' }, items: [{ sha256: d.sha, name: 'Upload.csv', folderId: null, fresh: true }] }, 'sv.pay');
  ok('  …nor "elsewhere" for a folder still to be made', h2.statusCode === 200 && !h2.body.have[0].elsewhere && !flat(h2.body).includes('Gap Rate Sheet'), [h2.statusCode, h2.body]);
  let rr = null;
  try { await quiet(async () => lib.rereadDocument({ sql }, await authzOf('sv.pay'), id)); } catch (e) { rr = e; }
  ok('  read again: 404 "No such document."', rr && rr.status === 404 && rr.message === 'No such document.', rr && [rr.status, rr.message]);
  const p0 = await drawer('PATCH', `/api/ai/mathis-library?id=${id}`, {}, 'sv.pay');
  ok('  an empty PATCH: 404, and none of its details come back', p0.statusCode === 404 && !flat(p0.body).includes('Gap Rate Sheet') && !flat(p0.body).includes(d.sha), [p0.statusCode, p0.body]);
  const p1 = await drawer('PATCH', `/api/ai/mathis-library?id=${id}`, { title: 'Gap Rate Sheet B' }, 'sv.pay');
  ok('  a rename: 404, and the title is unchanged', p1.statusCode === 404 && (await docRow(id)).title === 'Gap Rate Sheet', [p1.statusCode, p1.body]);
  const del = await drawer('DELETE', `/api/ai/mathis-library?id=${id}`, null, 'sv.pay');
  ok('  a delete: 404, and it is not in the trash', del.statusCode === 404 && (await docRow(id)).deleted_at == null, [del.statusCode, del.body]);
  const u = await undo('sv.pay', p);
  ok('  the save\'s Undo: refused in words that name no file, and no trash card', u.statusCode === 409 && /no longer one you can open/.test(u.body.error || '')
    && !String(u.body.error).includes('Gap Rate Sheet') && !(await q("SELECT 1 FROM mathis_actions WHERE kind = 'library.trash' AND user_id = $1", [IDS['sv.pay']])).length, [u.statusCode, u.body]);
  await setRoles('sv.pay', { turf: 'level3' });
  ok('  moved back up: GET 200', (await drawer('GET', `/api/ai/mathis-library?id=${id}`, null, 'sv.pay')).statusCode === 200);

  section('SV: the trash, for an owner moved down after trashing a made file');
  const t = await saveOnlyMe('sv.pay', { keys: LABOR_KEYS, tier: 'full', title: 'Gap Trash Sheet' });
  const tdel = await drawer('DELETE', `/api/ai/mathis-library?id=${t.id}`, null, 'sv.pay');
  ok('(setup) moved to the trash at level 3', tdel.statusCode === 200, [tdel.statusCode, tdel.body]);
  await setRoles('sv.pay', { turf: 'level1' });
  const tl = await drawer('GET', '/api/ai/mathis-library?trash=1', null, 'sv.pay');
  ok('demoted: the trash list leaves it out (no title)', tl.statusCode === 200 && !flat(tl.body).includes('Gap Trash Sheet'), tl.body);
  const rs = await drawer('POST', '/api/ai/mathis-library', { action: 'restore', id: t.id }, 'sv.pay');
  ok('  put back: 404 "No such file in the trash.", and it stays there', rs.statusCode === 404 && rs.body.error === lib.NOT_IN_TRASH && (await docRow(t.id)).deleted_at != null, [rs.statusCode, rs.body]);
  await setRoles('sv.pay', { turf: 'level3' });
  const tl2 = await drawer('GET', '/api/ai/mathis-library?trash=1', null, 'sv.pay');
  const rs2 = await drawer('POST', '/api/ai/mathis-library', { action: 'restore', id: t.id }, 'sv.pay');
  ok('  moved back up: listed again, and put back', flat(tl2.body).includes('Gap Trash Sheet') && rs2.statusCode === 200, [rs2.statusCode, rs2.body]);

  section('SV: the trash, for an admin once a trashed made file\'s source is made private');
  const tsrc = await libDoc('sv.col', { filename: 'Trash Source.pdf', title: 'Trash Source', visibility: 'division', division: 'turf', minLevel: 'basic' });
  const tm = await libDoc('sv.turf2', { filename: 'Trash Summary.csv', title: 'Trash Summary', visibility: 'division', division: 'turf', minLevel: 'basic',
    madeFromTier: 'sales', madeKeys: [{ key: `doc:${tsrc.id}` }, { key: 'n:turf' }] });
  const adel = await drawer('DELETE', `/api/ai/mathis-library?id=${tm.id}`, null, 'sv.admin');
  const al0 = await drawer('GET', '/api/ai/mathis-library?trash=1', null, 'sv.admin');
  ok('(setup) the Turf admin moves it to the trash while its source is open to them, and it is listed', adel.statusCode === 200 && flat(al0.body).includes('Trash Summary'), [adel.statusCode, al0.body]);
  const pv = await drawer('PATCH', `/api/ai/mathis-library?id=${tsrc.id}`, { visibility: 'private' }, 'sv.col');
  ok('(setup) its source\'s owner makes the source private', pv.statusCode === 200 && (await docRow(tsrc.id)).visibility === 'private', [pv.statusCode, pv.body]);
  const al1 = await drawer('GET', '/api/ai/mathis-library?trash=1', null, 'sv.admin');
  ok('the admin\'s trash list leaves it out (no title)', al1.statusCode === 200 && !flat(al1.body).includes('Trash Summary'), al1.body);
  const ars = await drawer('POST', '/api/ai/mathis-library', { action: 'restore', id: tm.id }, 'sv.admin');
  ok('  their Put back: 404 "No such file in the trash.", and it stays there', ars.statusCode === 404 && ars.body.error === lib.NOT_IN_TRASH
    && (await docRow(tm.id)).deleted_at != null, [ars.statusCode, ars.body]);
  const pv2 = await drawer('PATCH', `/api/ai/mathis-library?id=${tsrc.id}`, { visibility: 'division', division: 'turf', minLevel: 'basic' }, 'sv.col');
  const al2 = await drawer('GET', '/api/ai/mathis-library?trash=1', null, 'sv.admin');
  const ars2 = await drawer('POST', '/api/ai/mathis-library', { action: 'restore', id: tm.id }, 'sv.admin');
  ok('  its source shared with Turf again: listed again, and put back', pv2.statusCode === 200 && flat(al2.body).includes('Trash Summary') && ars2.statusCode === 200,
    [pv2.statusCode, ars2.statusCode, ars2.body]);

  section('SV: the trash never lists a made file that can never go back (its folder gone, or no longer theirs to open)');
  const pf = await libFolder('sv.admin', 'Stuck Paving', { visibility: 'division', division: 'paving', minLevel: 'basic' });
  const pf2 = await libFolder('sv.admin', 'Stuck Paving Two', { visibility: 'division', division: 'paving', minLevel: 'basic' });
  const sm = await libDoc('sv.turf3', { filename: 'Stuck Made.csv', title: 'Stuck Made', visibility: 'division', division: 'turf', minLevel: 'basic', folderId: pf,
    madeFromTier: 'basic', madeKeys: WORD_KEYS });
  const sm2 = await libDoc('sv.turf3', { filename: 'Stuck Made Two.csv', title: 'Stuck Made Two', visibility: 'division', division: 'turf', minLevel: 'basic', folderId: pf2,
    madeFromTier: 'basic', madeKeys: WORD_KEYS });
  const su = await libDoc('sv.turf3', { filename: 'Stuck Upload.pdf', title: 'Stuck Upload', visibility: 'division', division: 'turf', minLevel: 'basic', folderId: pf });
  const sdel = [];
  for (const d of [sm, sm2, su]) sdel.push((await drawer('DELETE', `/api/ai/mathis-library?id=${d.id}`, null, 'sv.turf3')).statusCode);
  const smRow = await docRow(sm.id);
  ok('(setup) a Turf file in a Paving folder, trashed by its owner: recorded as Only them, its own filing Turf', sdel.every(c => c === 200)
    && smRow.trashed_visibility === 'private' && smRow.trashed_own_visibility === 'division', [sdel, smRow && smRow.trashed_visibility, smRow && smRow.trashed_own_visibility]);
  const sl0 = await drawer('GET', '/api/ai/mathis-library?trash=1', null, 'sv.turf3');
  ok('(setup) while its folders are there, all three are listed', ['Stuck Made', 'Stuck Made Two', 'Stuck Upload'].every(t => (sl0.body.trash || []).some(e => e.title === t)), sl0.body);
  const fdel = await drawer('POST', '/api/ai/mathis-library', { action: 'folder_delete', id: pf }, 'sv.admin');
  const fpv = await drawer('POST', '/api/ai/mathis-library', { action: 'folder_update', id: pf2, visibility: 'private' }, 'sv.admin');
  ok('(setup) the Paving admin deletes one folder and makes the other Only them', fdel.statusCode === 200 && fpv.statusCode === 200, [fdel.statusCode, fdel.body, fpv.statusCode, fpv.body]);
  const sl1 = await drawer('GET', '/api/ai/mathis-library?trash=1', null, 'sv.turf3');
  const titles1 = (sl1.body.trash || []).map(e => e.title);
  ok('the made file whose folder is gone is not listed', sl1.statusCode === 200 && !titles1.includes('Stuck Made'), titles1);
  ok('  nor the one whose folder they can no longer open', !titles1.includes('Stuck Made Two'), titles1);
  ok('  an upload in the same place still is (it goes back to the top, Only them)', titles1.includes('Stuck Upload'), titles1);
  const srs = await drawer('POST', '/api/ai/mathis-library', { action: 'restore', id: sm.id }, 'sv.turf3');
  const srs2 = await drawer('POST', '/api/ai/mathis-library', { action: 'restore', id: sm2.id }, 'sv.turf3');
  const sru = await drawer('POST', '/api/ai/mathis-library', { action: 'restore', id: su.id }, 'sv.turf3');
  ok('  Put back is refused for the made files, as before, and the upload goes back Only them', srs.statusCode === 409 && srs2.statusCode === 409
    && (await docRow(sm.id)).deleted_at != null && sru.statusCode === 200 && (await docRow(su.id)).visibility === 'private',
  [srs.statusCode, srs2.statusCode, sru.statusCode, sru.body]);

  section('SV: another reader the filing lets in but the keys refuse gets 404, not "you can read this"');
  const src = await libDoc('sv.col', { filename: 'Gap Source.pdf', title: 'Gap Source', visibility: 'division', division: 'turf', minLevel: 'basic' });
  const m = await libDoc('sv.turf2', { filename: 'Gap Summary.csv', title: 'Gap Summary', visibility: 'division', division: 'turf', minLevel: 'basic',
    madeFromTier: 'sales', madeKeys: [{ key: `doc:${src.id}` }, { key: 'n:turf' }] });
  ok('(setup) Turf level 1 opens it while its source is open to them', (await drawer('GET', `/api/ai/mathis-library?id=${m.id}`, null, 'sv.turf1')).statusCode === 200);
  await drawer('DELETE', `/api/ai/mathis-library?id=${src.id}`, null, 'sv.col');
  ok('(setup) its source moved to the trash: GET 404 for Turf level 1 and the Turf admin', (await drawer('GET', `/api/ai/mathis-library?id=${m.id}`, null, 'sv.turf1')).statusCode === 404
    && (await drawer('GET', `/api/ai/mathis-library?id=${m.id}`, null, 'sv.admin')).statusCode === 404);
  const mrow = await docRow(m.id);
  const oh = await drawer('POST', '/api/ai/mathis-library', { action: 'have', filing: { visibility: 'private' }, items: [{ sha256: mrow.sha256, name: 'x.csv', folderId: null }] }, 'sv.turf1');
  ok('a Turf level 1\'s folder upload "have" with its bytes\' hash never names it', oh.statusCode === 200 && !oh.body.have[0].copy && !oh.body.have[0].elsewhere
    && !flat(oh.body).includes('Gap Summary'), [oh.statusCode, oh.body]);
  const op = await drawer('PATCH', `/api/ai/mathis-library?id=${m.id}`, { title: 'x' }, 'sv.turf1');
  ok('a Turf level 1\'s rename: 404 "No such document." (not "you can read this document")', op.statusCode === 404 && op.body.error === 'No such document.', [op.statusCode, op.body]);
  const od = await drawer('DELETE', `/api/ai/mathis-library?id=${m.id}`, null, 'sv.turf1');
  ok('  their delete: 404 the same', od.statusCode === 404 && od.body.error === 'No such document.', [od.statusCode, od.body]);
  const ap = await drawer('PATCH', `/api/ai/mathis-library?id=${m.id}`, {}, 'sv.admin');
  ok('  the Turf admin\'s PATCH: 404, no title', ap.statusCode === 404 && !flat(ap.body).includes('Gap Summary'), [ap.statusCode, ap.body]);
  const ad = await drawer('DELETE', `/api/ai/mathis-library?id=${m.id}`, null, 'sv.admin');
  ok('  the Turf admin\'s delete: 404, and it is not trashed', ad.statusCode === 404 && (await docRow(m.id)).deleted_at == null, [ad.statusCode, ad.body]);
  ok('  its maker still opens it (the source counts for them once deleted)', (await drawer('GET', `/api/ai/mathis-library?id=${m.id}`, null, 'sv.turf2')).statusCode === 200);

  section('SV: clearing out a folder counts such a file as hidden from the admin who clears it');
  const box = await libFolder('sv.boss', 'Clear Box', { visibility: 'division', division: 'turf', minLevel: 'basic' });
  const src2 = await libDoc('sv.col', { filename: 'Clear Source.pdf', title: 'Clear Source', visibility: 'division', division: 'turf', minLevel: 'basic' });
  const m2 = await libDoc('sv.turf2', { filename: 'Clear Made.csv', title: 'Clear Made', visibility: 'division', division: 'turf', minLevel: 'basic', folderId: box,
    madeFromTier: 'sales', madeKeys: [{ key: `doc:${src2.id}` }, { key: 'n:turf' }] });
  const before = await drawer('POST', '/api/ai/mathis-library', { action: 'folder_clear_check', id: box }, 'sv.boss');
  ok('(setup) while its source is open: 1 file, 0 hidden', before.statusCode === 200 && before.body.files === 1 && before.body.hidden === 0, [before.statusCode, before.body]);
  await drawer('DELETE', `/api/ai/mathis-library?id=${src2.id}`, null, 'sv.col');
  ok('(setup) source trashed: the company admin gets 404 on it', (await drawer('GET', `/api/ai/mathis-library?id=${m2.id}`, null, 'sv.boss')).statusCode === 404);
  const after = await drawer('POST', '/api/ai/mathis-library', { action: 'folder_clear_check', id: box }, 'sv.boss');
  ok('the clear-out check: 1 file, 1 hidden (never one they can see)', after.statusCode === 200 && after.body.files === 1 && after.body.hidden === 1, [after.statusCode, after.body]);
  const cl = await drawer('POST', '/api/ai/mathis-library', { action: 'folder_clear', id: box, files: 1, folders: 0, hidden: 0, token: after.body.token }, 'sv.boss');
  ok('  a clear sent with 0 hidden is refused (409), and nothing goes', cl.statusCode === 409 && Boolean(await docRow(m2.id)), [cl.statusCode, cl.body]);
}

async function svFolders() {
  section('SV: a folder moved or re-filed never takes a made file inside it past its keys');
  const { id } = await saveOnlyMe('sv.turf3', { keys: LABOR_KEYS, tier: 'full', title: 'Shuffle Labor' });
  ok('(setup) a labor file saved Only me', id > 0);
  const mk = body => drawer('POST', '/api/ai/mathis-library', Object.assign({ action: 'folder_create' }, body), 'sv.turf3');
  const fid = r => r.body && (r.body.folder ? r.body.folder.id : r.body.id);
  const P = fid(await mk({ name: 'Private Box', visibility: 'private' }));
  const Q = fid(await mk({ name: 'Turf Everyone Box', visibility: 'division', division: 'turf', minLevel: 'sales' }));
  const mv = await drawer('POST', '/api/ai/mathis-library', { action: 'folder_update', id: Q, parentId: P }, 'sv.turf3');
  const pt = await drawer('PATCH', `/api/ai/mathis-library?id=${id}`, { visibility: 'division', division: 'turf', minLevel: 'sales', folderId: Q }, 'sv.turf3');
  ok('(setup) inside a private folder it may be filed "Turf, everyone" (Only me in effect)', mv.statusCode === 200 && pt.statusCode === 200, [mv.statusCode, pt.statusCode, pt.body]);
  const out = await drawer('POST', '/api/ai/mathis-library', { action: 'folder_update', id: Q, parentId: null }, 'sv.turf3');
  ok('moving that folder out to the top: 403, code filing, in words that name no file', out.statusCode === 403 && out.body.code === 'filing'
    && /holds a file Mathis made/.test(out.body.error || '') && !/Shuffle Labor/.test(out.body.error || ''), [out.statusCode, out.body]);
  const f = await q('SELECT parent_id FROM mathis_library_folders WHERE id = $1', [Q]);
  ok('  nothing changed: the folder is still inside the private one', f[0] && Number(f[0].parent_id) === Number(P), f);
  const row = await docRow(id);
  const h = await drawer('POST', '/api/ai/mathis-library', { action: 'have', filing: { visibility: 'private' }, items: [{ sha256: row.sha256, name: 'x.csv', folderId: null }] }, 'sv.sales');
  ok('  a Turf sales login\'s "have" with its bytes\' hash never names it', h.statusCode === 200 && !flat(h.body).includes('Shuffle Labor'), h.body);
  const rf = await drawer('POST', '/api/ai/mathis-library', { action: 'folder_update', id: P, visibility: 'division', division: 'turf', minLevel: 'sales' }, 'sv.turf3');
  ok('re-filing the private folder above it for Turf, everyone: refused the same way', rf.statusCode === 403 && rf.body.code === 'filing'
    && (await q('SELECT visibility FROM mathis_library_folders WHERE id = $1', [P]))[0].visibility === 'private', [rf.statusCode, rf.body]);
  const ok3 = await drawer('POST', '/api/ai/mathis-library', { action: 'folder_update', id: P, visibility: 'division', division: 'turf', minLevel: 'full' }, 'sv.turf3');
  ok('  re-filing it for Turf level 3 and admins (which its keys allow): done', ok3.statusCode === 200, [ok3.statusCode, ok3.body]);
  const rn = await drawer('POST', '/api/ai/mathis-library', { action: 'folder_update', id: Q, name: 'Renamed Box' }, 'sv.turf3');
  ok('  a folder rename is no re-filing: done', rn.statusCode === 200, [rn.statusCode, rn.body]);
}

async function svDraftsDemoted() {
  section('SV: drafts a demoted maker may no longer open are not counted, offered or named');
  const thread = await newThread('sv.turf3');
  await plantDraft('sv.turf3', { thread, keys: LABOR_KEYS, tier: 'full', title: 'Sigma Labor Alpha' });
  await plantDraft('sv.turf3', { thread, keys: LABOR_KEYS, tier: 'full', title: 'Sigma Labor Beta' });
  await setRoles('sv.turf3', { turf: 'level1', paving: 'level1' });
  try {
    const p = await propose('sv.turf3', 'propose_save_document', {}, { thread, message: 'save the file you made' });
    ok('the save card: no question listing them, refused as no file to save', !p.card && saveKind && (p.error || '').startsWith(saveKind.NO_DRAFT) && !flat(p).includes('Sigma Labor'), p.error || p.card);
    await askAs('sv.turf3', { message: 'save it', threadId: thread });
    ok('  "save it" in that conversation is no save turn (no draft counted)', !offered().includes('propose_save_document'), offered());
  } finally { await setRoles('sv.turf3', { turf: 'level3', paving: 'level1' }); }
}

async function svPins() {
  section('SV: guards that were right but not pinned');
  // NOT_MADE (D-8): made files are left out of text search for everyone.
  const t = await saveOnlyMe('sv.pay', { keys: LABOR_KEYS, tier: 'full', title: 'Plain Title', text: 'Week,Crew,Rate\n1,Zephyrwood Crew,45\n2,Zephyrwood Crew,45\n' });
  ok('(setup) saved', t.id > 0);
  await setRoles('sv.pay', { turf: 'level1' });
  try {
    const s = await quiet(async () => lib.searchLibrary({ sql }, await authzOf('sv.pay'), 'Zephyrwood', {}));
    ok('a demoted owner\'s Mathis passage search: no passage of the made file', !flat((s && s.results) || []).includes('Zephyrwood'), s && s.results);
    const f = await drawer('GET', '/api/ai/mathis-library?q=Zephyrwood', null, 'sv.pay');
    ok('  the drawer\'s inside search: nothing', !flat((f.body && f.body.inside) || []).includes(`"id":${t.id}`) && !flat((f.body && f.body.documents) || []).includes('Plain Title'), f.body);
  } finally { await setRoles('sv.pay', { turf: 'level3' }); }
  const s3 = await quiet(async () => lib.searchLibrary({ sql }, await authzOf('sv.pay'), 'Zephyrwood', {}));
  ok('  nor at level 3 (made files are found by name only)', !flat((s3 && s3.results) || []).includes('Zephyrwood'), s3 && s3.results);

  // An attached saved labor file: its made keys go into the turn's keys (mathis-tools.js loadAttachments).
  const a = await saveOnlyMe('sv.lab', { keys: LABOR_KEYS, tier: 'full', title: 'Attach Labor' });
  const r = await askAs('sv.lab', { message: 'summarise the attached file', attachments: [a.id], renders: CONSOLE }, () => ({ text: 'Attached summary words.', stop: 'end_turn' }));
  const thread = r.body && r.body.threadId;
  const keys = thread ? await q('SELECT source_key AS key FROM mathis_turn_sources WHERE thread_id = $1', [thread]) : [];
  ok('a turn that attaches a saved labor file carries its made keys', keys.some(k => k.key === 'q:daily_entries:turf:full') && keys.some(k => k.key === 'n:turf'), keys.map(k => k.key));
  await setRoles('sv.lab', { turf: 'level1' });
  try {
    const after = thread ? await call(modHandler, 'GET', `/api/ai/mathis-module?id=${thread}`, null, 'sv.lab') : NONE;
    ok('  demoted: that answer is withheld', after.statusCode === 200 && !flat(after.body).includes('Attached summary words'), after.body && after.body.messages);
  } finally { await setRoles('sv.lab', { turf: 'level3' }); }

  // A file made from an attached saved labor file keeps its keys (doc-make.js sourcesOf).
  const B = await saveOnlyMe('sv.pay', { keys: LABOR_KEYS, tier: 'full', title: 'Labor Source', text: 'Week,Crew,Rate\n1,Sample,45\n' });
  const input = { format: 'docx', title: 'Copy Of Labor', kind: 'report', blocks: [{ type: 'heading', text: 'Sample' }, { type: 'paragraph', text: 'A short note about the sample crew.' }] };
  const mr = await askAs('sv.pay', { message: 'make a word file from the attached file', attachments: [B.id] },
    (body, i) => (i === 0 ? { tools: [{ name: 'make_document', input }], stop: 'tool_use' } : { text: 'Here it is.', stop: 'end_turn' }));
  const mthread = mr.body && mr.body.threadId;
  const dr = mthread ? await q('SELECT id, made_keys, made_from_tier FROM mathis_made_drafts WHERE thread_id = $1', [mthread]) : [];
  ok('a draft made from an attached saved labor file carries its made keys and tier', dr.length === 1 && flat(dr[0].made_keys).includes('q:daily_entries:turf:full')
    && dr[0].made_from_tier === 'full', dr);
  if (dr.length) {
    const sp = await propose('sv.pay', 'propose_save_document', {}, { thread: mthread, message: 'save the file you made' });
    const A = savedId(await confirm('sv.pay', sp));
    await setRoles('sv.pay', { turf: 'level1' });
    try {
      const mm = await drawer('GET', `/api/ai/mathis-library?id=${A}`, null, 'sv.pay');
      ok('  saved, then its maker demoted: 404', A > 0 && mm.statusCode === 404, [A, mm.statusCode]);
    } finally { await setRoles('sv.pay', { turf: 'level3' }); }
  }

  // Confirm-time checks: a draft whose maker was demoted (draftForSave's draftOpen), and one past its 24 hours.
  const d1 = await plantDraft('sv.pay', { keys: LABOR_KEYS, tier: 'full', title: 'Demote Before Confirm' });
  const p1 = await save('sv.pay', d1, {});
  ok('(setup) an Only me card at level 3', p1.card && p1.card.status === 'proposed', p1.error || p1.card);
  await setRoles('sv.pay', { turf: 'level1' });
  let c1;
  try { c1 = await confirm('sv.pay', p1); } finally { await setRoles('sv.pay', { turf: 'level3' }); }
  ok('  Confirmed after its maker was moved to level 1, Only me: nothing saved', !(await q('SELECT 1 FROM mathis_library_docs WHERE company_code = $1 AND title = $2', [CO, 'Demote Before Confirm'])).length
    && !(c1.body.card && c1.body.card.status === 'done'), [c1.statusCode, c1.body.card && c1.body.card.status]);
  const d2 = await plantDraft('sv.turf2', { title: 'Expire Before Confirm' });
  const p2 = await save('sv.turf2', d2, {});
  await q("UPDATE mathis_made_drafts SET expires_at = NOW() - interval '1 second' WHERE id = $1", [d2.id]);
  const c2 = await confirm('sv.turf2', p2);
  const msg2 = flat(c2.body);
  ok('  past its 24 hours before Confirm: nothing saved, in the draft\'s own words (not "the folder changed")', /has expired/.test(msg2) && !/folder changed/.test(msg2)
    && !(await q('SELECT 1 FROM mathis_library_docs WHERE company_code = $1 AND title = $2', [CO, 'Expire Before Confirm'])).length, msg2.slice(0, 600));

  // No level said: level 1 and up, never wider (whoFrom).
  const d3 = await plantDraft('sv.turf2', { keys: WORD_KEYS, tier: 'sales', title: 'Default Level Words' });
  const p3 = await save('sv.turf2', d3, { who: 'division', division: 'Turf' }, { message: 'save it for Turf' });
  const it3 = p3.card ? (await itemRows(p3.card.id))[0] : null;
  ok('"save it for Turf" with no level, for a file everyone there may read: level 1 and up, not everyone', it3 && it3.request.filing.minLevel === 'basic', p3.error || (it3 && it3.request.filing));

  // B's library filing card for a saved labor file: refused at proposal, not only at Confirm.
  const lb = await saveOnlyMe('sv.turf3', { keys: LABOR_KEYS, tier: 'full', title: 'Library Card Labor' });
  const fb = await propose('sv.turf3', 'propose_library_filing', { file: { attached: 1 }, who: 'division', division: 'Turf', level: 'level 1 and up' },
    { message: 'share Library Card Labor with Turf, level 1 and up', seen: [lb.id], attachments: [att({ id: lb.id, title: 'Library Card Labor' })], caps: ['files', 'multi', 'places', 'make'] });
  ok('B\'s library filing card, "Turf, level 1 and up", for a saved labor file: no card, the made-file reason', !fb.card && /cannot be filed for them/.test(fb.error || ''), fb.error || (fb.card && fb.card.title));

  // Confirm-time made checks of the Documents card and of G's order-with-file card.
  await seedOrders().catch(() => {});
  const open = await libDoc('sv.col', { filename: 'Open Spec.pdf', title: 'Open Spec', visibility: 'division', division: 'turf', minLevel: 'sales' });
  const md = await libDoc('sv.turf2', { filename: 'Spec Words.csv', title: 'Spec Words', madeFromTier: 'sales', madeKeys: [{ key: `doc:${open.id}` }, { key: 'n:turf' }] });
  const dc = await propose('sv.turf2', 'propose_file_to_documents', { division: 'turf', job: 'Riverside Complex', folder: 'Photos', files: [{ attached: 1 }] },
    { message: 'file Spec Words to Turf documents, Riverside Complex Photos', attachments: [att(md)] });
  ok('(setup) a made file whose source everyone in Turf may open: the Documents card', dc.card && dc.card.kind === 'docs.file', dc.error || dc.card);
  await drawer('DELETE', `/api/ai/mathis-library?id=${open.id}`, null, 'sv.col');
  const dcc = dc.card ? await act({ op: 'confirm', id: dc.card.id, thread: dc.thread, acks: dc.card.ack ? [dc.card.ack.key] : [] }, 'sv.turf2') : NONE;
  const named = async t => (await q('SELECT * FROM project_documents WHERE company_code = $1 AND deleted_at IS NULL', [CO]))
    .filter(x => String(x.filename || x.name || x.title || '').startsWith(t));
  const filedNow = await named('Spec Words');
  ok('  its source trashed before Confirm: refused with the made-file sentence, nothing filed', dcc.statusCode === 403
    && /This file was made from records that some people who can open Turf Management Documents are not shown/.test(flat(dcc.body)) && Array.isArray(filedNow) && !filedNow.length, [dcc.statusCode, dcc.body, filedNow]);
  const open2 = await libDoc('sv.col', { filename: 'Open Price List.pdf', title: 'Open Price List', visibility: 'company', minLevel: 'sales' });
  const md2 = await libDoc('sv.turf2', { filename: 'Price Words.csv', title: 'Price Words', madeFromTier: 'sales', madeKeys: [{ key: `doc:${open2.id}` }] });
  const gc = await propose('sv.turf2', 'propose_purchase_order', {
    division: 'turf', job: '24-118', cost_code: '02-200', supplier: 'Acme Aggregates',
    deliveries: [{ date: '12/02/2026', qty: 10, unit_cost: 10, invoice_num: '2000' }], document: { attached: 1 },
  }, { message: 'make a PO for this from Acme Aggregates on Turf Job 24-118, code 02-200: 10 at 10 on 12/02/2026, invoice 2000', attachments: [att(md2)] });
  const withFile = gc.card && gc.card.kind === 'po.create.files' && /Price Words/.test(flat(gc.card.files || []));
  ok('(setup) G\'s order-with-file card takes a made file whose source the whole company may open', withFile, gc.error || gc.card);
  await drawer('DELETE', `/api/ai/mathis-library?id=${open2.id}`, null, 'sv.col');
  const gcc = gc.card ? await act({ op: 'confirm', id: gc.card.id, thread: gc.thread, acks: gc.card.ack ? [gc.card.ack.key] : [] }, 'sv.turf2', MAKE_CAPS.concat(['po-file'])) : NONE;
  const onOrder = await named('Price Words');
  ok('  its source trashed before Confirm: refused with the made-file sentence, and the file is not on any order', withFile && gcc.statusCode === 403
    && /This file was made from records that some people who can open Turf Management purchase orders are not shown/.test(flat(gcc.body))
    && Array.isArray(onOrder) && !onOrder.length, [gcc.statusCode, gcc.body, onOrder]);
}

async function schemaPins() {
  section('T(D)11: the schema');
  const text = require('fs').readFileSync(root('neon-schema.sql'), 'utf8');
  ok('one additive column: made_keys JSONB, ADD COLUMN IF NOT EXISTS', /ALTER TABLE mathis_library_docs\s+ADD COLUMN IF NOT EXISTS made_keys JSONB;/.test(text));
  const cols = await q("SELECT data_type FROM information_schema.columns WHERE table_name = 'mathis_library_docs' AND column_name = 'made_keys'");
  ok('  applied: mathis_library_docs.made_keys is jsonb', cols.length === 1 && cols[0].data_type === 'jsonb', cols);
  const draftCols = await q("SELECT column_name FROM information_schema.columns WHERE table_name = 'mathis_made_drafts' ORDER BY ordinal_position");
  ok('  C\'s draft table has no new column', !draftCols.some(c => /saved|doc_id|library/.test(c.column_name)), draftCols.map(c => c.column_name));
}

(async () => {
  try {
    await setUp();
    HAS_MADE_KEYS = (await q("SELECT 1 FROM information_schema.columns WHERE table_name = 'mathis_library_docs' AND column_name = 'made_keys'")).length === 1;
    const ctx = {};
    const steps = [guards, saveBasics, idempotency, undoTrash, oldTab, whichFile, whoMayRead, docKeys, libraryRule, demoted, filingCards, intentProbes, replay,
      svGate, svStalePress, svDrawerGaps, svFolders, svDraftsDemoted, svPins, schemaPins];
    for (const step of steps) {
      try { await step(ctx); } catch (e) { ok(`${step.name} ran to its end`, false, e && (e.stack || e.message)); }
    }
  } finally {
    await cleanUp().catch(e => console.error('cleanup failed:', e.message));
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
