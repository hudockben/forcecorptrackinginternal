#!/usr/bin/env node
'use strict';
/**
 * Mathis files what it is given (PR 1F), against a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-mathis-files-sql.js
 *      (schema applied: auth-schema.sql then neon-schema.sql)
 *
 * Driven through the real handlers, in-process: api/ai/mathis-actions.js
 * (confirm, cancel, undo, reads, the division log), api/documents.js and
 * api/document-upload-url.js (the vault's three upload steps, signed in as
 * the user), api/purchase-orders.js and api/po-catalog.js (the order list and
 * jobs), api/document-download.js, the sweep, and api/ai/mathis.js with a
 * stand-in model. The neon driver is swapped for this pool; object storage is
 * an in-memory S3 behind global.fetch (the presigned URLs are real, so the
 * real storage module signs, PUTs and HEADs them). Nothing reaches the
 * network: the model key below is a placeholder the stub ignores.
 *
 * Covers: a library file copied byte for byte onto an order, a delivery, a
 * job's Photos and General > Office (the standard folders seeded first), the
 * audit tag, central purchasing's carve-out and its download link, a double
 * confirm, a card stuck executing settled at each entry point, the state an
 * interrupted attempt leaves and Confirm again, a stale target after part of
 * a card was filed, the division log's redaction, the register's replay
 * (S2b), Cancel racing a confirm and Cancel after a killed register, the
 * purchasing Cancel, a refusal after part of a card was filed (trash, or
 * partial), several files per card by level, the take-backs and their
 * fingerprint, refusals at confirm (demotion, the source made private, the
 * tick box), the time budget, the sweep, library folders and files of one
 * name (a question by each folder's place, "folder #<id>" sent back, a typed
 * place, choice labels that read apart), and the chat turn (the 'files'
 * claim, file-only stubs, the D11 ids).
 */

const path   = require('path');
const crypto = require('crypto');
const Module = require('module');
const { Pool } = require('pg');

const ROOT = path.resolve(__dirname, '..');
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'mathis-files-secret';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://stub/neondb';
process.env.ANTHROPIC_API_KEY = 'sk-ant-test-stub';
process.env.CRON_SECRET = 'sweep-secret';
process.env.S3_ENDPOINT = 'https://acct.r2.cloudflarestorage.com';
process.env.S3_BUCKET = 'fct-test';
process.env.S3_ACCESS_KEY_ID = 'test';
process.env.S3_SECRET_ACCESS_KEY = 'test';
delete process.env.S3_MAX_UPLOAD_BYTES;

const pool = new Pool({ connectionString: URL_, max: 10 });
let sqlHook = null;
const makeSql = c => async (strings, ...values) => {
  if (typeof strings === 'string') {
    if (sqlHook) await sqlHook(strings, values[0] || []);
    return c.query(strings, values[0] || []).then(r => r.rows);
  }
  let text = '';
  strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
  if (sqlHook) await sqlHook(text, values);
  return c.query(text, values).then(r => r.rows);
};
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') return { neon: () => makeSql(pool) };
  return origLoad.apply(this, arguments);
};

// ── The in-memory object store ──────────────────────────────────────────────
const S3 = new Map();          // key -> { body: Buffer, type }
const s3Log = [];              // { method, key }
let s3Hook = null;             // (method, key, init) => response | undefined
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
  const segs = u.pathname.split('/').slice(2).map(s => decodeURIComponent(s));
  const key = segs.join('/');
  s3Log.push({ method, key });
  if (s3Hook) { const r = await s3Hook(method, key, init); if (r) return r; }
  if (init.signal && init.signal.aborted) { const e = new Error('The operation was aborted'); e.name = 'AbortError'; throw e; }
  if (method === 'PUT') {
    const body = Buffer.isBuffer(init.body) ? Buffer.from(init.body) : Buffer.from(init.body || '');
    S3.set(key, { body, type: (init.headers || {})['Content-Type'] || null });
    return s3Res(200);
  }
  if (method === 'HEAD') {
    const o = S3.get(key);
    return o ? s3Res(200, { 'content-length': o.body.length, 'content-type': o.type }) : s3Res(404);
  }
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
  yield { type: 'content_block_start', index, content_block: { type: 'thinking' } };
  yield { type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: 'considering' } };
  yield { type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: 'sig-abc' } };
  yield { type: 'content_block_stop', index };
  index++;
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

// ── Spies on the two vault handlers invoke() runs ───────────────────────────
// invoke.js requires them lazily by path; the cache entries below wrap the
// real modules so a test can count calls and answer for one.
const calls = [];              // { name, method, query, body }
let handlerHook = null;        // (name, req) => { status, body } | undefined
function spy(rel) {
  const p = path.join(ROOT, rel);
  const real = require(p);
  const name = path.basename(rel, '.js');
  const wrapped = async (req, res) => {
    calls.push({ name, method: req.method, query: Object.assign({}, req.query), body: req.body && typeof req.body === 'object' ? Object.assign({}, req.body) : req.body, mathis: req.mathis || null });
    if (handlerHook) {
      const r = await handlerHook(name, req);
      if (r) return res.status(r.status).json(r.body);
    }
    return real(req, res);
  };
  Object.assign(wrapped, real);
  require.cache[p].exports = wrapped;
  return wrapped;
}
spy('api/documents.js');
spy('api/document-upload-url.js');

const jwt       = require('jsonwebtoken');
const auth      = require(path.join(ROOT, 'api/lib/auth.js'));
const mctx      = require(path.join(ROOT, 'api/lib/mathis-context.js'));
const actions   = require(path.join(ROOT, 'api/lib/mathis-actions'));
const files     = require(path.join(ROOT, 'api/lib/mathis-actions/files.js'));
const preview   = require(path.join(ROOT, 'api/lib/mathis-actions/preview.js'));
const poHandler = require(path.join(ROOT, 'api/purchase-orders.js'));
const docHandler = require(path.join(ROOT, 'api/documents.js'));
const dlHandler = require(path.join(ROOT, 'api/document-download.js'));
const actHandler = require(path.join(ROOT, 'api/ai/mathis-actions.js'));
const askHandler = require(path.join(ROOT, 'api/ai/mathis.js'));
const sweepHandler = require(path.join(ROOT, 'api/cron/mathis-actions-sweep.js'));

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 900) : '')); }
};
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
const section = t => console.log('\n' + t);
const flat = o => JSON.stringify(o);
// The card as text, without its ids and times: a random id or a timestamp can hold any digits, so a money
// check on the price (180) would fail by chance. \b also keeps 180 inside a longer number from counting.
const moneyText = o => JSON.stringify(o, (k, v) => (/^id$|_id$|Id$|_at$|At$|^at$|hash|token/i.test(k) ? undefined : v));
const pool_sql = makeSql(pool);

const CO = 'MATHFILE';
const TOKENS = {};
const IDS = {};
const TODAY = '2026-12-17';

async function cleanUp() {
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM po_deliveries WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM purchase_orders WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM daily_tracking WHERE company_code = $1', [CO]);
  await q('DELETE FROM record_tombstones WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM document_links WHERE document_id IN (SELECT id FROM project_documents WHERE company_code = $1)', [CO]);
  await q('DELETE FROM document_audit_log WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM project_documents WHERE company_code = $1', [CO]);
  await q('DELETE FROM project_folders WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_action_items WHERE action_id IN (SELECT id FROM mathis_actions WHERE company_code = $1)', [CO]);
  await q('DELETE FROM mathis_action_log WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_actions WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_messages WHERE thread_id IN (SELECT id FROM mathis_threads WHERE company_code = $1)', [CO]);
  await q('DELETE FROM mathis_threads WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_usage WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM mathis_gaps WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM mathis_library_docs WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_library_folders WHERE company_code = $1', [CO]);
  await q('DELETE FROM users WHERE company_code = $1', [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}

const PEOPLE = {
  'alex.r':     { roles: { turf: 'admin', paving: 'admin', kiewit: 'admin', quarry: 'admin', purchase_orders: 'admin' } },
  'sam.t':      { roles: { turf: 'level3', paving: 'level3' } },
  'jordan.m':   { roles: { turf: 'level2', paving: 'level2' } },
  'casey.p':    { roles: { turf: 'level2', paving: 'level2' } },
  'lee.k':      { roles: { turf: 'level1', paving: 'level1' } },
  'pat.s':      { roles: { turf: 'sales', paving: 'sales' } },
  'buyer.two':  { roles: { purchase_orders: 'level2' } },
  'buyer.view': { roles: { purchase_orders: 'level1' } },
  'mixed.u':    { roles: { turf: 'level1', purchase_orders: 'level2' } },
  'kiewit.k':   { roles: { kiewit: 'level2' } },
  'plat.a':     { roles: null, platform: true },
};

function token(username, roles, platform) {
  return jwt.sign({ userId: IDS[username], username, name: username, companyCode: CO, role: 'level1',
    divisionRoles: roles || undefined, isPlatformAdmin: Boolean(platform) }, process.env.JWT_SECRET);
}
async function setRoles(username, roles) {
  await q('UPDATE users SET division_roles = $1 WHERE id = $2', [JSON.stringify(roles), IDS[username]]);
  TOKENS[username] = token(username, roles, false);
}

async function setUp() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Filing Co', '{turf,paving,kiewit,quarry,purchase_orders}')", [CO]);
  for (const [username, p] of Object.entries(PEOPLE)) {
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
                         VALUES ($1, $2, 'x', $3, $4, $5) RETURNING id`,
      [username, CO, p.platform ? 'admin' : 'level1', p.roles ? JSON.stringify(p.roles) : null, Boolean(p.platform)]))[0].id;
    IDS[username] = id;
    TOKENS[username] = token(username, p.roles, p.platform);
  }
  const blob = (k, v) => q('INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb)', [`${CO}:${k}`, JSON.stringify(v)]);
  await blob('fct_projects_index', ['nf1', 'rv']);
  await blob('fct_project_nf1', { id: 'nf1', 'project-name': 'Northfield Park', 'job-number': '24-101',
    bidItems: [{ cost_code: '02-200', sub_code: '10', description: 'Stone Base' }] });
  await blob('fct_project_rv', { id: 'rv', 'project-name': 'Riverside Complex', 'job-number': '24-118',
    bidItems: [{ cost_code: '02-200', sub_code: '10', description: 'Stone Base' }, { cost_code: '03-100', sub_code: '', description: 'Drainage' }] });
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
    headers: Object.assign({ authorization: 'Bearer ' + TOKENS[as || 'alex.r'], 'x-fct-page-rev': '99' }, extra || {}) };
  await h(req, res);
  return res;
}
// The m13 console sends caps: ['files'] with every POST (a file card refuses
// confirm, cancel and undo without it); caps: null leaves it off (an older tab).
const act = (method, url, body, as) => call(actHandler, method, url,
  method === 'POST' && body && typeof body === 'object' && body.caps !== null && body.caps === undefined ? Object.assign({ caps: ['files'] }, body)
    : body && body.caps === null ? Object.assign({}, body, { caps: undefined }) : body, as);
async function authzOf(user) {
  const payload = await auth.requireAuth({ headers: { authorization: 'Bearer ' + TOKENS[user] } }, fakeRes());
  return mctx.authzFrom(payload);
}
async function newThread(user) {
  return Number((await q("INSERT INTO mathis_threads (company_code, user_id, division) VALUES ($1, $2, 'all') RETURNING id", [CO, IDS[user]]))[0].id);
}
let turnSeq = 0;
const turnId = () => `turn-${Date.now().toString(36)}-${++turnSeq}`;
async function propose(user, tool, input, o = {}) {
  const authz = await authzOf(user);
  const thread = o.thread || await newThread(user);
  const openNeeds = o.openNeeds === undefined
    ? await actions.store.openNeeds(pool_sql, { companyCode: CO, userId: IDS[user], threadId: thread }) : o.openNeeds;
  const out = await actions.propose({
    sql: pool_sql, authz, authorization: 'Bearer ' + TOKENS[user], threadId: thread, turnId: o.turnId || turnId(),
    message: o.message, today: TODAY, attachments: o.attachments || [], openNeeds, seenLibraryIds: o.seen || [],
  }, tool, input);
  return Object.assign(out, { thread });
}
const confirm = (user, card, extra) => act('POST', '/api/ai/mathis-actions', Object.assign({ op: 'confirm', id: card.id, thread: card.thread }, extra || {}), user);
const cancel = (user, card) => act('POST', '/api/ai/mathis-actions', { op: 'cancel', id: card.id, thread: card.thread }, user);
async function actionRow(id) { return (await q('SELECT * FROM mathis_actions WHERE id = $1', [id]))[0]; }
async function itemRows(id) { return q('SELECT * FROM mathis_action_items WHERE action_id = $1 ORDER BY seq', [id]); }
async function logOf(id) { return q('SELECT event, seq, detail FROM mathis_action_log WHERE action_id = $1 ORDER BY id', [id]); }
async function docsOf(division) {
  return q(`SELECT d.*, COALESCE((SELECT json_agg(json_build_object('t', l.link_type, 'id', l.target_id) ORDER BY l.link_type, l.target_id)
              FROM document_links l WHERE l.document_id = d.id), '[]') AS links
            FROM project_documents d WHERE d.company_code = $1 AND d.division = $2 ORDER BY d.uploaded_at, d.id`, [CO, division]);
}
async function folderById(id) { return (await q('SELECT * FROM project_folders WHERE id = $1', [String(id)]))[0]; }
// The usage counters read the log; each section starts from a quiet hour.
async function quietHour() { await q("UPDATE mathis_action_log SET created_at = created_at - INTERVAL '2 days' WHERE company_code = $1", [CO]); }
const ownCard = (p, thread) => Object.assign({}, p.card || p, { thread: thread || p.thread });

// ── Files in the library ────────────────────────────────────────────────────
const PNG = n => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]), Buffer.from('IHDR'), crypto.randomBytes(n)]);
const PDF = text => Buffer.from(`%PDF-1.4\n% ${text}\n${'0'.repeat(300)}\n%%EOF\n`);
const CT = { png: 'image/png', jpg: 'image/jpeg', pdf: 'application/pdf', md: 'text/markdown', txt: 'text/plain' };
async function libDoc(owner, o) {
  const bytes = o.bytes || PNG(600);
  const parts = o.parts || 1;
  const per = Math.ceil(bytes.length / parts);
  const ext = (/\.([a-z]+)$/i.exec(o.filename) || [])[1] || 'png';
  const r = await q(`INSERT INTO mathis_library_docs (company_code, owner_id, owner_name, visibility, division, min_level, title, filename,
                       content_type, kind, size_bytes, sha256, part_count, status, made_from_tier, text_chars, folder_id)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17) RETURNING id`,
  [CO, IDS[owner], owner, o.visibility || 'private', o.division || null, o.minLevel || 'basic', o.title || o.filename, o.filename,
    o.contentType || CT[ext.toLowerCase()] || 'image/png', o.kind || (ext === 'pdf' ? 'pdf' : 'image'), o.size || bytes.length,
    o.sha === undefined ? crypto.createHash('sha256').update(bytes).digest('hex') : o.sha, parts, o.status || 'ready',
    o.madeFromTier || null, o.text ? o.text.length : 0, o.folderId || null]);
  const id = Number(r[0].id);
  if (!o.noParts) {
    for (let k = 0; k < parts; k++) {
      await q('INSERT INTO mathis_library_parts (doc_id, company_code, part_no, bytes) VALUES ($1, $2, $3, $4)', [id, CO, k, bytes.subarray(k * per, (k + 1) * per)]);
    }
  }
  if (o.text) await q('INSERT INTO mathis_library_chunks (doc_id, company_code, chunk_no, page, body) VALUES ($1, $2, 0, 1, $3)', [id, CO, o.text]);
  return { id, bytes };
}
const att = (d, title, text) => ({ id: d.id, title: title || 'file', text: text || '' });

// ── Orders ──────────────────────────────────────────────────────────────────
async function pagePost(division, po, as) {
  return call(poHandler, 'POST', `/api/purchase-orders?division=${division}`, { purchaseOrder: po }, as || 'alex.r');
}
async function listOf(division) {
  const r = await q('SELECT value FROM app_data WHERE key = $1', [`${CO}:fct_purchase_orders:${division}`]);
  return r.length && Array.isArray(r[0].value) ? r[0].value : [];
}
function order(o) {
  return Object.assign({ id: 'o' + crypto.randomBytes(4).toString('hex'), po_number: '', title: '', supplier: 'Acme Aggregates', status: 'pending',
    date_created: '2026-12-01', project_id: '', cost_code: '', sub_code: '', notes: '', lines: [] }, o);
}
const ORD = {};
async function seedOrders() {
  const a = order({ id: 'po120', po_number: 'PO-0120', title: 'Stone for the lot', project_id: 'rv', cost_code: '02-200', sub_code: '10',
    lines: [{ id: 'ln1', date: '2026-12-03', qty: 20, unit: 'tons', unit_cost: 12, invoice_num: 'T-5512' },
      { id: 'ln2', date: '2026-12-09', qty: 15, unit: 'tons', unit_cost: 12, invoice_num: 'T-5530' }] });
  const b = order({ id: 'po121', po_number: 'PO-0121', title: 'Shop rags' });
  const c = order({ id: 'po122', po_number: 'PO-0122', title: 'Fill', project_id: 'nf1', cost_code: '02-200', sub_code: '10' });
  for (const o of [a, b, c]) {
    const r = await pagePost('turf', o);
    if (r.statusCode !== 200) throw new Error('seed order failed: ' + flat(r.body));
  }
  const p = order({ id: 'po300', po_number: 'PO-0300', title: 'Binder', project_id: 'hc', cost_code: '04-100' });
  const r = await pagePost('paving', p);
  if (r.statusCode !== 200) throw new Error('seed paving order failed: ' + flat(r.body));
  Object.assign(ORD, { a, b, c, p });
}

// ── The suites ──────────────────────────────────────────────────────────────

async function basics() {
  section('A library file copied onto an order');
  await quietHour();
  const d = await libDoc('alex.r', { filename: 'receipt.png', bytes: PNG(5000), parts: 3, text: 'Thank you for your business. PO 121.' });
  const message = 'attach this to PO-0120';
  const p = await propose('alex.r', 'propose_attach_to_purchase_order', { po: 'PO-0120', files: [{ attached: 1 }] },
    { message, attachments: [att(d, 'receipt.png', 'Thank you for your business. PO 121.')] });
  ok('a po.attach card is made', p.card && p.card.status === 'proposed' && p.card.kind === 'po.attach', p.error || p.card);
  if (!p.card) return;
  ok('  its title names the order, not the file', /Attach 1 file to PO-0120/.test(p.card.title) && !/receipt/.test(p.card.title), p.card.title);
  ok('  one file row: filed name, type, size, from this message, private copy', p.card.files.length === 1 && p.card.files[0].filedName === 'receipt.png'
    && p.card.files[0].typeLabel === 'PNG picture' && p.card.files[0].sourceKind === 'this message'
    && /stays private/.test(p.card.files[0].sourceLine), p.card.files);
  ok('  sections Where, Who will be able to read it, Afterwards', ['where', 'audience', 'afterwards'].every(k => (p.card.sections || []).some(s => s.key === k))
    && /PO-0120's own folder in Documents › Riverside Complex/.test(p.card.where) && /sales included/.test(p.card.audience), p.card.sections);
  const stored = await actionRow(p.card.id);
  ok('  the stored card and items hold no text from the file', !/Thank you for your business/.test(flat(stored)) && !/Thank you for your business/.test(flat(await itemRows(p.card.id))));
  ok('  the card shows no money and no supplier', !/\$|12\.00|unit_cost|Acme/.test(flat(p.card)), flat(p.card).slice(0, 400));
  calls.length = 0;
  const c = await confirm('alex.r', ownCard(p));
  ok('confirmed: done', c.statusCode === 200 && c.body.card.status === 'done', [c.statusCode, c.body]);
  const docs = (await docsOf('turf')).filter(x => !x.deleted_at);
  const doc = docs[docs.length - 1] || {};
  const obj = S3.get(doc.storage_key);
  ok('  the stored object equals the library file byte for byte', obj && Buffer.compare(obj.body, d.bytes) === 0, obj && obj.body.length);
  ok('  size_bytes is true', Number(doc.size_bytes) === d.bytes.length, doc.size_bytes);
  const folders = await Promise.all((doc.links || []).filter(l => l.t === 'folder').map(l => folderById(l.id)));
  ok('  links: the order, and its po-<id> folder (with the job\'s Purchase Orders folder, as the page files it)',
    (doc.links || []).some(l => l.t === 'po' && l.id === 'po120') && folders.some(f => f.slug === 'po-po120')
      && folders.every(f => ['po-po120', 'purchase-orders'].includes(f.slug)), [doc.links, folders.map(f => f.slug)]);
  ok('  uploaded by the user', doc.uploaded_by === 'alex.r', doc.uploaded_by);
  const audit = await q("SELECT action, detail FROM document_audit_log WHERE document_id = $1", [doc.id]);
  ok('  the audit row is tagged via mathis with the action id', audit.some(a => a.action === 'UPLOAD' && a.detail && a.detail.via === 'mathis'
    && a.detail.action_id === p.card.id), audit);
  const evs = (await logOf(p.card.id)).map(e => e.event);
  ok('  the log holds proposed, confirmed, filed and executed', ['proposed', 'confirmed', 'filed', 'executed'].every(e => evs.includes(e)), evs);
  ok('  every invoke named its division', calls.every(x => x.query && x.query.division === 'turf'), calls.map(x => [x.name, x.method, x.query]));
  const r = c.body.card.result;
  ok('  the result links the file in the vault, with the order', r.links && r.links[0].kind === 'vault' && r.links[0].poId === 'po120'
    && r.links[0].id === String(doc.id), r.links);
  ok('  touched is a doc touch naming the order and the job', r.touched && r.touched.kind === 'doc' && r.touched.poIds.join() === 'po120'
    && r.touched.projectIds.join() === 'rv' && r.touched.documentIds.join() === String(doc.id), r.touched);
  ok('  an admin is offered Undo to the trash and Take off the order', r.files[0].trash.offered && r.files[0].unlink.offered, r.files);
  const again = await confirm('alex.r', ownCard(p));
  ok('a confirm after done answers the result and files nothing more', again.statusCode === 200 && again.body.card.status === 'done'
    && (await docsOf('turf')).length === docs.length);

  section('A delivery');
  await quietHour();
  const d2 = await libDoc('jordan.m', { filename: 'ticket.pdf', bytes: PDF('ticket T-5530') });
  const p2 = await propose('jordan.m', 'propose_attach_to_purchase_order', { po: 'PO-0120', delivery: 'T-5530', files: [{ attached: 1 }] },
    { message: 'put this on the T-5530 delivery of PO-0120', attachments: [att(d2, 'ticket.pdf')] });
  ok('a level 2 gets a po.delivery.attach card', p2.card && p2.card.kind === 'po.delivery.attach', p2.error || p2.card);
  if (p2.card) {
    ok('  its delivery row is date, quantity and ticket, never money', p2.card.blocks[0].rows.some(r => r.key === 'delivery' && /12\/9/.test(r.after)
      && /15 tons/.test(r.after) && /T-5530/.test(r.after)) && !/\$|unit_cost|\b180\b/.test(moneyText(p2.card)), p2.card.blocks);
    const c2 = await confirm('jordan.m', ownCard(p2));
    ok('  confirmed: done', c2.statusCode === 200 && c2.body.card.status === 'done', c2.body);
    const all = await docsOf('turf');
    const dd = all[all.length - 1];
    const fids = dd.links.filter(l => l.t === 'folder').map(l => l.id);
    const fs = await Promise.all(fids.map(folderById));
    ok('  links: the order, the delivery and the cost-code folder', dd.links.some(l => l.t === 'po' && l.id === 'po120')
      && dd.links.some(l => l.t === 'po_line') && fs.some(f => f.kind === 'cost_code'), [dd.links, fs.map(f => [f.slug, f.kind])]);
    ok('  a level 2 is offered Undo and Take off the order (their own upload, as the page\'s Remove)', c2.body.card.result.files[0].trash.offered
      && c2.body.card.result.files[0].unlink.offered, c2.body.card.result.files[0]);
  }

  section('Documents: a job\'s Photos, and General > Office');
  await quietHour();
  const d3 = await libDoc('jordan.m', { filename: 'IMG_0042.png', bytes: PNG(800) });
  const p3j = await propose('jordan.m', 'propose_file_to_documents', { job: 'Northfield', folder: 'Photos', files: [{ attached: 1 }] },
    { message: 'file this in Northfield\'s Photos', attachments: [att(d3)] });
  ok('a job named in part: its division found, then the job asked with a button', p3j.card && p3j.card.status === 'needs'
    && p3j.card.needs.field === 'job' && p3j.card.division === 'turf' && p3j.card.needs.choices.some(c => /Northfield Park/.test(c.label))
    && p3j.card.needs.choices[0].value === 'General / Non-Job', p3j.error || p3j.card);
  const p3a = await propose('jordan.m', 'propose_file_to_documents', { job: 'Northfield Park', files: [{ attached: 1 }] },
    { message: 'file this in Northfield Park\'s documents', attachments: [att(d3)] });
  ok('no folder named: the card asks which folder, with buttons, never a default', p3a.card && p3a.card.status === 'needs'
    && p3a.card.needs.field === 'folder' && p3a.card.needs.choices.some(c => c.value === 'Photos'), p3a.error || p3a.card);
  const p3g = await propose('jordan.m', 'propose_file_to_documents', { folder: 'Office', general: true, files: [{ attached: 1 }] },
    { message: 'file this in General Office', attachments: [att(d3)] });
  ok('no division typed by a login with two: the card asks which division', p3g.card && p3g.card.status === 'needs' && p3g.card.needs.field === 'division',
    p3g.error || p3g.card);
  calls.length = 0;
  const p3 = await propose('jordan.m', 'propose_file_to_documents', { job: 'Northfield Park', folder: 'Photos', files: [{ attached: 1 }] },
    { message: 'file this in Northfield Park\'s Photos', attachments: [att(d3)] });
  ok('a docs.file card for Northfield Park › Photos', p3.card && p3.card.kind === 'docs.file' && /Documents › Northfield Park.* › Photos/.test(p3.card.where),
    p3.error || p3.card);
  ok('  reading the folders seeded nothing', !calls.some(x => x.method === 'PUT'), calls.map(x => x.method));
  const before = await q('SELECT COUNT(*)::int AS n FROM project_folders WHERE company_code = $1 AND project_id = $2', [CO, 'nf1']);
  if (p3.card) {
    const c3 = await confirm('jordan.m', ownCard(p3));
    ok('  confirmed: done', c3.statusCode === 200 && c3.body.card.status === 'done', c3.body);
    const fl = await q('SELECT slug, kind FROM project_folders WHERE company_code = $1 AND project_id = $2', [CO, 'nf1']);
    ok('  the never-opened job got its standard folders, and no cost-code folder', before[0].n === 0 && fl.some(f => f.slug === 'photos')
      && !fl.some(f => f.kind === 'cost_code'), fl);
    const dd = (await docsOf('turf')).pop();
    const f = await folderById(dd.links.find(l => l.t === 'folder').id);
    ok('  the file is in Photos', f && f.slug === 'photos' && dd.filename === 'IMG_0042.png', [f, dd.filename]);
  }
  const p4 = await propose('jordan.m', 'propose_file_to_documents', { division: 'turf', general: true, folder: 'Office', files: [{ attached: 1 }] },
    { message: 'file this in turf General Office', attachments: [att(d3)] });
  ok('General / Non-Job › Office', p4.card && /General \/ Non-Job › Office/.test(p4.card.where), p4.error || p4.card);
  if (p4.card) {
    const c4 = await confirm('jordan.m', ownCard(p4));
    const dd = (await docsOf('turf')).pop();
    const f = dd && await folderById(dd.links.find(l => l.t === 'folder').id);
    ok('  confirmed into the General area\'s Office folder', c4.body.card && c4.body.card.status === 'done' && f && f.slug === 'office' && !dd.project_id,
      [c4.body, f]);
  }
}

async function carveOut() {
  section('Central purchasing\'s carve-out');
  await quietHour();
  const d = await libDoc('buyer.two', { filename: 'quote.pdf', bytes: PDF('quote') });
  const d2 = await libDoc('buyer.two', { filename: 'quote2.pdf', bytes: PDF('quote two') });
  const p = await propose('buyer.two', 'propose_attach_to_purchase_order', { division: 'paving', po: 'PO-0300', files: [{ attached: 1 }, { attached: 2 }] },
    { message: 'attach these to paving PO-0300', attachments: [att(d), att(d2)] });
  ok('purchasing level 2 gets a one-file card with the sentence', p.card && p.card.files.length === 1
    && (p.card.notes || []).some(n => /one file per card/.test(n)) && p.card.notIncluded.length === 1, p.error || p.card);
  ok('  and is told nobody at their level can take it back', p.card && (p.card.sections.find(s => s.key === 'afterwards') || { items: [] })
    .items.some(i => /Purchasing cannot remove files/.test(i)), p.card && p.card.sections);
  if (!p.card) return;
  calls.length = 0;
  const c = await confirm('buyer.two', ownCard(p));
  ok('confirmed: done', c.statusCode === 200 && c.body.card.status === 'done', c.body);
  ok('  every vault call carried the order (poId)', calls.filter(x => x.name !== 'documents' || x.method !== 'GET').every(x => x.query.poId === 'po300'),
    calls.map(x => [x.name, x.method, x.query]));
  const dd = (await docsOf('paving')).pop();
  const fs = await Promise.all(dd.links.filter(l => l.t === 'folder').map(l => folderById(l.id)));
  ok('  the file is under po-<id> on the order\'s job', fs.some(f => f.slug === 'po-po300') && dd.project_id === 'hc' && dd.links.some(l => l.t === 'po' && l.id === 'po300'),
    [fs.map(f => f.slug), dd.project_id, dd.links]);
  const r = c.body.card.result;
  ok('  no Undo and no take-off are offered', !r.files[0].trash.offered && !r.files[0].unlink.offered && /Purchasing cannot remove files/.test(r.files[0].trash.note), r.files);
  const dl = await call(dlHandler, 'GET', `/api/document-download?division=paving&id=${dd.id}&poId=po300`, null, 'buyer.two');
  const dlNo = await call(dlHandler, 'GET', `/api/document-download?division=paving&id=${dd.id}`, null, 'buyer.two');
  ok('the done link opens for that login with poId, and is 403 without it', dl.statusCode === 200 && dlNo.statusCode === 403, [dl.statusCode, dl.body, dlNo.statusCode]);
  ok('  the link the card gives carries the poId', r.links[0].poId === 'po300', r.links);
  const p2 = await propose('buyer.two', 'propose_file_to_documents', { division: 'paving', job: 'Hillcrest Lot', folder: 'Contract', files: [{ attached: 1 }] },
    { message: 'file this in the paving Hillcrest Lot Contract folder', attachments: [att(d)] });
  ok('a docs.file by purchasing is refused with the sentence', !p2.card && /not add them to Paving Documents/.test(p2.error || ''), p2.error || p2.card);
  const p3 = await propose('buyer.view', 'propose_attach_to_purchase_order', { division: 'paving', po: 'PO-0300', files: [{ attached: 1 }] },
    { message: 'attach this to paving PO-0300', attachments: [att(d)] });
  ok('purchasing view-only is refused', !p3.card && /Attaching files takes level 2/.test(p3.error || ''), p3.error || p3.card);
}

async function levelsAndSources() {
  section('Levels, files and audiences');
  await quietHour();
  const mine = await libDoc('lee.k', { filename: 'note.png' });
  const p = await propose('lee.k', 'propose_attach_to_purchase_order', { po: 'PO-0120', files: [{ attached: 1 }] },
    { message: 'attach this to PO-0120', attachments: [att(mine)] });
  ok('a level 1 is refused with the page\'s sentence', !p.card && /Attaching files takes level 2 or above in Turf/.test(p.error || ''), p.error);
  const ps = await propose('pat.s', 'propose_file_to_documents', { division: 'turf', job: 'Riverside Complex', folder: 'Photos', files: [{ attached: 1 }] },
    { message: 'file this in Riverside Complex Photos', attachments: [att(mine)] });
  ok('a sales login is refused', !ps.card && /level 2 or above/.test(ps.error || ''), ps.error);
  const many = [];
  for (let i = 0; i < 3; i++) many.push(await libDoc('jordan.m', { filename: `site-${i}.png` }));
  const pm = await propose('jordan.m', 'propose_file_to_documents', { division: 'turf', job: 'Riverside Complex', folder: 'Photos',
    files: [{ attached: 1 }, { attached: 2 }, { attached: 3 }] }, { message: 'file these in Riverside Complex Photos', attachments: many.map(x => att(x)) });
  ok('a level 2 (D1: can take each back) gets one 3-file card, all or nothing', pm.card && pm.card.files.length === 3 && pm.card.allOrNothing
    && (pm.card.sections.find(s => s.key === 'afterwards') || { items: [] }).items.some(i => /All or nothing/.test(i)), pm.error || pm.card);
  const q1 = await propose('jordan.m', 'propose_attach_to_purchase_order', { po: 'PO-0120', files: [{ attached: 4 }] },
    { message: 'attach this to PO-0120', attachments: [att(mine)] });
  ok('{attached: n} past the files on the message is refused', !q1.card && /no file 4 on this message/.test(q1.error || ''), q1.error);
  const other = await libDoc('sam.t', { filename: 'sam-private.png', title: 'Sam private' });
  const q2 = await propose('jordan.m', 'propose_attach_to_purchase_order', { po: 'PO-0120', files: [{ library_id: other.id }] },
    { message: 'attach file to PO-0120', seen: [other.id] });
  ok('a colleague\'s private file gives no card and no name', !q2.card && !/sam-private|Sam private/.test(q2.error || '') && /not one you can open/.test(q2.error || ''), q2.error);
  const ok2 = await libDoc('jordan.m', { filename: 'unseen.png' });
  const q3 = await propose('jordan.m', 'propose_attach_to_purchase_order', { po: 'PO-0120', files: [{ library_id: ok2.id }] },
    { message: 'attach file to PO-0120' });
  ok('a library id not seen this turn is refused like an unknown one', !q3.card && /not one you can open/.test(q3.error || ''), q3.error);
  const dupA = await libDoc('jordan.m', { filename: 'IMG_0042.jpg', contentType: 'image/png', bytes: PNG(300) });
  const dupB = await libDoc('sam.t', { filename: 'IMG_0042.jpg', contentType: 'image/png', visibility: 'division', division: 'turf', minLevel: 'basic', bytes: PNG(310) });
  const hidden = await libDoc('alex.r', { filename: 'IMG_0042.jpg', contentType: 'image/png', bytes: PNG(320) });
  const q4 = await propose('jordan.m', 'propose_attach_to_purchase_order', { po: 'PO-0120', files: [{ title: 'IMG_0042.jpg' }] },
    { message: 'attach IMG_0042.jpg from my library to PO-0120' });
  const vals = q4.card && q4.card.needs ? q4.card.needs.choices.map(c => c.value) : [];
  ok('two readable "IMG_0042.jpg" give a question with only those two', q4.card && q4.card.status === 'needs' && vals.length === 2
    && vals.includes(`file #${dupA.id}`) && vals.includes(`file #${dupB.id}`) && !vals.includes(`file #${hidden.id}`), q4.error || q4.card);
  const q5 = await propose('jordan.m', 'propose_attach_to_purchase_order', { po: 'PO-0120', files: [{ title: `file #${dupA.id}` }] },
    { message: `file #${dupA.id}`, thread: q4.thread });
  ok('  the answer makes the card, filed as .png (the bytes are a PNG)', q5.card && q5.card.status === 'proposed' && q5.card.files[0].filedName === 'IMG_0042.png'
    && (q5.card.notes || []).some(n => /Filed as IMG_0042\.png: the file is a PNG picture/.test(n)), q5.error || q5.card);

  const md = await libDoc('jordan.m', { filename: 'notes.md', contentType: 'text/markdown', bytes: Buffer.from('# notes\n'), kind: 'md' });
  const plan = await libDoc('jordan.m', { filename: 'plans.pdf', bytes: PDF('plans'), kind: 'plans' });
  const busy = await libDoc('jordan.m', { filename: 'busy.png', status: 'processing' });
  const nosha = await libDoc('jordan.m', { filename: 'nosha.png', sha: null });
  const good = await libDoc('jordan.m', { filename: 'fine.png' });
  const q6 = await propose('jordan.m', 'propose_attach_to_purchase_order', { po: 'PO-0120',
    files: [{ attached: 1 }, { attached: 2 }, { attached: 3 }, { attached: 4 }, { attached: 5 }] },
  { message: 'attach these to PO-0120', attachments: [md, plan, busy, nosha, good].map(x => att(x)) });
  const ni = q6.card ? q6.card.notIncluded.map(x => `${x.name}: ${x.reason}`).join('\n') : '';
  ok('md, a plan set, a file still being read and one with no checksum are listed under Not included, the rest is filed',
    q6.card && q6.card.files.length === 1 && /notes\.md: Markdown files cannot go into Documents/.test(ni)
      && /plans\.pdf: A plan set is kept sheet by sheet/.test(ni) && /busy\.png: Still being uploaded/.test(ni)
      && /nosha\.png: This file has no recorded checksum/.test(ni), q6.error || ni);

  const madeFull = await libDoc('alex.r', { filename: 'margins.pdf', bytes: PDF('m'), madeFromTier: 'full' });
  const madeSales = await libDoc('alex.r', { filename: 'schedule.pdf', bytes: PDF('s'), madeFromTier: 'sales' });
  const r1 = await propose('alex.r', 'propose_attach_to_purchase_order', { po: 'PO-0120', files: [{ attached: 1 }] },
    { message: 'attach this to PO-0120', attachments: [att(madeFull)] });
  const r2 = await propose('alex.r', 'propose_file_to_documents', { division: 'turf', job: 'Riverside Complex', folder: 'Photos', files: [{ attached: 1 }] },
    { message: 'file this in Riverside Complex Photos', attachments: [att(madeFull)] });
  const r3 = await propose('alex.r', 'propose_attach_to_purchase_order', { po: 'PO-0120', files: [{ attached: 1 }] },
    { message: 'attach this to PO-0120', attachments: [att(madeSales)] });
  // docs8 D: a made file with no keys recorded (made_from_tier alone) is never
  // filed on an order or into Documents: its keys cannot say who may read it.
  ok('rule A: a file made from full-tier figures is refused for an order and for Documents (rule A\'s words); one from sales figures with no keys recorded is refused too (docs8 D)',
    !r1.card && /made from figures/.test(r1.error || '') && !r2.card && /made from figures/.test(r2.error || '')
      && !r3.card && /made from records that some people who can open .* purchase orders are not shown/.test(r3.error || '')
      && /Central purchasing reads an order's files without holding/.test(r3.error || ''),
    [r1.error, r2.error, r3.error]);

  const limited = await libDoc('sam.t', { filename: 'bid-tab.pdf', bytes: PDF('bid'), visibility: 'division', division: 'turf', minLevel: 'full' });
  const l2 = await propose('jordan.m', 'propose_attach_to_purchase_order', { po: 'PO-0120', files: [{ library_id: limited.id }] },
    { message: 'attach it to PO-0120', seen: [limited.id] });
  ok('rule D: a level-3 library file added by someone else is refused for a level 2', !l2.card, l2.error || l2.card);
  const l3 = await propose('alex.r', 'propose_attach_to_purchase_order', { po: 'PO-0120', files: [{ library_id: limited.id }] },
    { message: 'attach it to PO-0120', seen: [limited.id] });
  ok('  and offered to a division admin with the tick box', l3.card && l3.card.ack && l3.card.ack.key === 'audience'
    && /sales included/.test(l3.card.ack.label), l3.error || l3.card);
  if (l3.card) {
    const n0 = (await docsOf('turf')).length;
    const c0 = await confirm('alex.r', ownCard(l3));
    ok('  a confirm without the tick is refused with nothing written', c0.statusCode === 400 && (await actionRow(l3.card.id)).status === 'proposed'
      && (await docsOf('turf')).length === n0, [c0.statusCode, c0.body && c0.body.error]);
    const c1 = await confirm('alex.r', ownCard(l3), { acks: ['audience'] });
    ok('  with it ticked: done', c1.statusCode === 200 && c1.body.card.status === 'done', c1.body);
  }
  const ownBasic = await libDoc('jordan.m', { filename: 'own-basic.png', visibility: 'division', division: 'turf', minLevel: 'basic' });
  const l4 = await propose('jordan.m', 'propose_attach_to_purchase_order', { po: 'PO-0120', files: [{ attached: 1 }] },
    { message: 'attach this to PO-0120', attachments: [att(ownBasic)] });
  ok('  the owner of a level-1-and-up library file gets the tick box', l4.card && l4.card.ack, l4.error || l4.card);

  section('Words only the user typed');
  const pr = await libDoc('jordan.m', { filename: 'receipt-2.png' });
  const w1 = await propose('jordan.m', 'propose_attach_to_purchase_order', { files: [{ attached: 1 }] },
    { message: 'attach this receipt', attachments: [att(pr, 'receipt-2.png', 'Invoice for P.O. 120, delivered 12/3')] });
  const ch = w1.card && w1.card.needs ? w1.card.needs.choices : [];
  ok('a PO number printed on the file is one choice, labelled where it was seen, never used by itself', w1.card && w1.card.status === 'needs'
    && ch.length === 1 && /named in receipt-2\.png/.test(ch[0].label) && ch[0].value === 'PO-0120', w1.error || w1.card);
  const w2 = await propose('jordan.m', 'propose_attach_to_purchase_order', { po: 'PO-0120', files: [{ attached: 1 }], name: 'Paid invoice', note: 'paid in full' },
    { message: 'attach this to PO-0120', attachments: [att(pr)] });
  ok('a name or note not typed is left off, and said', w2.card && w2.card.files[0].filedName === 'receipt-2.png'
    && (w2.card.notes || []).some(n => /new name is used only when you type it/.test(n)) && (w2.card.notes || []).some(n => /note was left off/.test(n)), w2.error || w2.card);
  const w3 = await propose('jordan.m', 'propose_file_to_documents', { division: 'turf', folder: "PO-0120's folder", files: [{ attached: 1 }] },
    { message: "put this in PO-0120's folder", attachments: [att(pr)] });
  ok('"PO-0120\'s folder" is an attach to that order', w3.card && w3.card.kind === 'po.attach', w3.error || w3.card);
  const w4 = await propose('jordan.m', 'propose_attach_to_purchase_order', { po: 'PO-0120', delivery: 'T-5512', files: [{ attached: 1 }] },
    { message: 'attach this to the delivery on PO-0120', attachments: [att(pr, 'receipt-2.png', 'ticket T-5512')] });
  ok('a delivery ticket found only on the file is not used', !w4.card || w4.card.status !== 'proposed', w4.card);

  section('Documents scope');
  calls.length = 0;
  const s1 = await propose('alex.r', 'propose_file_to_documents', { folder: 'Office', files: [{ attached: 1 }] },
    { message: 'file this in quarry General Office', attachments: [att(pr)] });
  ok('docs.file into Quarry is refused with the sentence', !s1.card && /Quarry has no Documents tab/.test(s1.error || ''), s1.error);
  const s2 = await propose('jordan.m', 'propose_file_to_documents', { division: 'turf', job: 'Old Mill Job', folder: 'Photos', files: [{ attached: 1 }] },
    { message: 'file this in turf Old Mill Job Photos', attachments: [att(pr)] });
  ok('a job not on the live list is refused, and never reaches a seed, ticket or register',
    !s2.card && /Archived jobs' Documents are not open/.test(s2.error || '') && !calls.some(x => x.method !== 'GET'), [s2.error, calls.map(x => x.method)]);
}

async function stuckAndResume() {
  section('A card left stuck executing');
  await quietHour();
  const mk = async (n, user) => {
    const ds = [];
    for (let i = 0; i < n; i++) ds.push(await libDoc(user || 'alex.r', { filename: `stuck-${crypto.randomBytes(3).toString('hex')}.png` }));
    const p = await propose(user || 'alex.r', 'propose_attach_to_purchase_order', { po: 'PO-0122', files: ds.map((_, i) => ({ attached: i + 1 })) },
      { message: 'attach these to PO-0122', attachments: ds.map(x => att(x)) });
    return p;
  };
  // Kill the run at a chosen point: after `n` registers, before the state is saved.
  const killAfter = n => {
    let regs = 0;
    sqlHook = async (text, values) => {
      if (/UPDATE mathis_action_items/.test(text) && values.some(v => typeof v === 'string' && v.includes('"phase":"registered"'))) {
        regs++;
        if (regs > n) { sqlHook = null; throw new Error('killed'); }
      }
    };
  };
  const runs = [['zero', 0, 2], ['some', 1, 2], ['all', 2, 2]];
  const entries = ['readThread', 'readOne', 'turn start', 'sweep'];
  for (const [label, kills, n] of runs) {
    for (const entry of entries) {
      const p = await mk(n);
      if (!p.card) { ok(`(setup) ${label}/${entry}`, false, p.error); continue; }
      // Phase A as the runner does it, then (for "some" and "all") registers; the row is then put back to executing, old.
      if (kills === 0) {
        handlerHook = (name, req) => (name === 'documents' && req.method === 'POST' && req.body && req.body.documentId ? { status: 503, body: { error: 'down' } } : undefined);
      } else {
        let k = 0;
        handlerHook = (name, req) => {
          if (name === 'documents' && req.method === 'POST' && req.body && req.body.documentId) { k++; if (k > kills) return { status: 503, body: { error: 'down' } }; }
          return undefined;
        };
      }
      await confirm('alex.r', ownCard(p));
      handlerHook = null;
      // "Lost" the saved phase of the files: what a function killed before patchItem leaves.
      await q(`UPDATE mathis_action_items SET result = jsonb_set(result, '{file,phase}', '"copied"'), status = 'pending' WHERE action_id = $1`, [p.card.id]);
      await q("UPDATE mathis_actions SET status = 'executing', confirmed_at = NOW() - INTERVAL '10 minutes', finished_at = NULL WHERE id = $1", [p.card.id]);
      const authz = await authzOf('alex.r');
      if (entry === 'readThread') await act('GET', `/api/ai/mathis-actions?thread=${p.thread}`);
      else if (entry === 'readOne') await act('GET', `/api/ai/mathis-actions?id=${p.card.id}&thread=${p.thread}`);
      else if (entry === 'turn start') await actions.execute.settleStuck(pool_sql, { companyCode: CO, userId: IDS['alex.r'], threadId: p.thread }, authz);
      else await call(sweepHandler, 'GET', '/api/cron/mathis-actions-sweep', null, null, { authorization: 'Bearer sweep-secret' });
      const st = (await actionRow(p.card.id)).status;
      const want = kills === n ? 'done' : 'interrupted';
      ok(`${label} of ${n} registered, settled by ${entry}: ${want}`, st === want, st);
    }
  }
  // A document with no links does not count as filed.
  const p0 = await mk(1);
  handlerHook = (name, req) => (name === 'documents' && req.method === 'POST' && req.body && req.body.documentId ? { status: 503, body: { error: 'down' } } : undefined);
  await confirm('alex.r', ownCard(p0));
  handlerHook = null;
  const it = (await itemRows(p0.card.id))[0];
  const tk = it.result.file.ticket;
  await q(`INSERT INTO project_documents (id, company_code, division, project_id, filename, content_type, size_bytes, storage_key, uploaded_by)
           VALUES ($1, $2, 'turf', 'nf1', 'x.png', 'image/png', 1, $3, 'alex.r')`, [tk.documentId, CO, tk.storageKey]);
  await q("UPDATE mathis_actions SET status = 'executing', confirmed_at = NOW() - INTERVAL '10 minutes' WHERE id = $1", [p0.card.id]);
  await act('GET', `/api/ai/mathis-actions?id=${p0.card.id}&thread=${p0.thread}`);
  ok('a document row with no links counts as not filed: interrupted', (await actionRow(p0.card.id)).status === 'interrupted');
  await q('DELETE FROM project_documents WHERE id = $1', [tk.documentId]);

  section('State survives an interrupted exit');
  await quietHour();
  const p = await mk(1);
  killAfter(0);
  const c1 = await confirm('alex.r', ownCard(p));
  sqlHook = null;
  const it1 = (await itemRows(p.card.id))[0];
  ok('killed after the register, before its state was saved: interrupted', c1.body && c1.body.card && c1.body.card.status === 'interrupted', c1.body);
  ok('  the ticket\'s document id is still saved', it1.result && it1.result.file && it1.result.file.ticket && it1.result.file.ticket.documentId, it1.result);
  calls.length = 0;
  const c2 = await confirm('alex.r', ownCard(p));
  const rows = await q('SELECT id FROM project_documents WHERE company_code = $1 AND storage_key = $2', [CO, it1.result.file.ticket.storageKey]);
  ok('Confirm again: done, exactly one document, and no second ticket', c2.body.card && c2.body.card.status === 'done' && rows.length === 1
    && !calls.some(x => x.name === 'document-upload-url' && x.method === 'POST'), [c2.body.card && c2.body.card.status, rows.length, calls.map(x => [x.name, x.method])]);

  section('Stopped between the copy and the register');
  const pb = await mk(1);
  handlerHook = (name, req) => (name === 'documents' && req.method === 'POST' && req.body && req.body.documentId ? { status: 503, body: { error: 'down' } } : undefined);
  const b1 = await confirm('alex.r', ownCard(pb));
  handlerHook = null;
  const keys0 = S3.size;
  const b2 = await confirm('alex.r', ownCard(pb));
  ok('interrupted, then Confirm again: one document and no extra stored object', b1.body.card.status === 'interrupted' && b2.body.card.status === 'done'
    && S3.size === keys0, [b1.body.card.status, b2.body.card.status, keys0, S3.size]);
}

async function staleAfterPartial() {
  section('The order moved after two of three files were filed');
  await quietHour();
  const ds = [];
  for (let i = 0; i < 3; i++) ds.push(await libDoc('alex.r', { filename: `part-${i}.png` }));
  const p = await propose('alex.r', 'propose_attach_to_purchase_order', { po: 'PO-0121', files: [{ attached: 1 }, { attached: 2 }, { attached: 3 }] },
    { message: 'attach these to PO-0121', attachments: ds.map(x => att(x)) });
  ok('(setup) a 3-file card', p.card && p.card.files.length === 3, p.error || p.card);
  if (!p.card) return;
  let k = 0;
  handlerHook = (name, req) => {
    if (name === 'documents' && req.method === 'POST' && req.body && req.body.documentId) { k++; if (k === 3) return { status: 503, body: { error: 'down' } }; }
    return undefined;
  };
  const c1 = await confirm('alex.r', ownCard(p));
  handlerHook = null;
  ok('a 5xx on the third register: interrupted', c1.body.card.status === 'interrupted', c1.body);
  // The order moves to a job.
  const l = await listOf('turf');
  const o = l.find(x => x.id === 'po121');
  const moved = await pagePost('turf', Object.assign({}, o, { project_id: 'nf1', cost_code: '02-200', sub_code: '10' }));
  ok('(setup) PO-0121 moved to Northfield Park', moved.statusCode === 200, moved.body);
  const c2 = await confirm('alex.r', ownCard(p));
  ok('Confirm again: partial, listing the two filed', c2.statusCode === 409 && c2.body.card.status === 'partial'
    && c2.body.card.result.lines.filter(x => /is filed on PO-0121/.test(x)).length === 2, c2.body);
  const next = c2.body.next;
  ok('  the next card holds only the third file', next && next.files && next.files.length === 1 && next.files[0].filedName === 'part-2.png', next);
  if (next) {
    const c3 = await confirm('alex.r', ownCard(next, p.thread));
    const rows = (await docsOf('turf')).filter(d => /^part-/.test(d.filename) && !d.deleted_at);
    ok('  confirming it: 3 documents in all, no duplicate', c3.body.card && c3.body.card.status === 'done' && rows.length === 3
      && new Set(rows.map(r => r.filename)).size === 3, [c3.body.card && c3.body.card.status, rows.map(r => r.filename)]);
  }
  // Put the order back for later sections.
  await pagePost('turf', Object.assign({}, (await listOf('turf')).find(x => x.id === 'po121'), { project_id: '', cost_code: '', sub_code: '' }));
}

async function divisionLogRedaction() {
  section('The division log');
  await quietHour();
  const d = await libDoc('jordan.m', { filename: 'medical-note.pdf', bytes: PDF('private matter'), text: 'A private matter about my health.' });
  const p = await propose('jordan.m', 'propose_attach_to_purchase_order', { po: 'PO-0120', files: [{ attached: 1 }] },
    { message: 'attach this to PO-0120', attachments: [att(d, 'medical-note.pdf', 'A private matter about my health.')] });
  ok('(setup) a card with a private PDF', p.card && p.card.status === 'proposed', p.error);
  if (!p.card) return;
  const cx = await cancel('jordan.m', ownCard(p));
  ok('  cancelled', cx.statusCode === 200 && cx.body.card.status === 'cancelled', cx.body);
  const log = await act('GET', '/api/ai/mathis-actions?log=division&division=turf', null, 'alex.r');
  const mineCard = (log.body.actions || []).find(a => a.id === p.card.id);
  const s = flat(mineCard);
  // The size as a value of its own: the card's ISO times taken out first (a
  // time ending in .333 seconds is no size), and never part of a longer
  // number or a decimal.
  const noTimes = s.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g, '');
  const sizeShown = new RegExp(`(?<![\\d.])${d.bytes.length}(?!\\d)`).test(noTimes);
  ok('the admin\'s log shows the card with no file name, type, size or text', mineCard && !/medical-note|PDF|private matter|health/.test(s)
    && /a file from jordan\.m's Mathis library/.test(s) && !sizeShown, s.slice(0, 600));
  const own = await act('GET', `/api/ai/mathis-actions?id=${p.card.id}&thread=${p.thread}`, null, 'jordan.m');
  ok('  its asker still sees the file name', /medical-note\.pdf/.test(flat(own.body.card)), own.body);
}

async function replayAndRaces() {
  section('The register replayed (S2b)');
  await quietHour();
  const d = await libDoc('alex.r', { filename: 'half.png' });
  const p = await propose('alex.r', 'propose_attach_to_purchase_order', { po: 'PO-0122', files: [{ attached: 1 }] },
    { message: 'attach this to PO-0122', attachments: [att(d)] });
  if (!p.card) { ok('(setup) card', false, p.error); return; }
  // The register dies after the folder link, before the po link.
  sqlHook = async (text, values) => {
    if (/INSERT INTO document_links/.test(text) && /'po'/.test(text)) { sqlHook = null; throw new Error('cut'); }
  };
  const c1 = await confirm('alex.r', ownCard(p));
  sqlHook = null;
  const it = (await itemRows(p.card.id))[0];
  const docId = it.result.file.ticket.documentId;
  const links0 = (await q('SELECT link_type FROM document_links WHERE document_id = $1', [docId])).map(r => r.link_type);
  ok('cut after the folder link: interrupted, the row has its folder link only', c1.body.card.status === 'interrupted' && links0.join() === 'folder', [c1.body.card.status, links0]);
  const audits0 = (await q("SELECT COUNT(*)::int AS n FROM document_audit_log WHERE document_id = $1 AND action = 'UPLOAD'", [docId]))[0].n;
  const c2 = await confirm('alex.r', ownCard(p));
  const links1 = (await q('SELECT link_type FROM document_links WHERE document_id = $1 ORDER BY link_type', [docId])).map(r => r.link_type);
  const audits1 = await q("SELECT detail FROM document_audit_log WHERE document_id = $1 AND action = 'UPLOAD' ORDER BY id", [docId]);
  ok('Confirm again re-registers: the links are completed, done', c2.body.card.status === 'done' && links1.includes('po') && links1.includes('folder'), [c2.body.card.status, links1]);
  ok('  with an UPLOAD audit row because a link was added', audits1.length === audits0 + 1 && audits1[audits1.length - 1].detail.completed_links, audits1);
  const callsBefore = calls.length;
  const replay = await call(docHandler, 'POST', '/api/documents?division=turf&poId=po122&projectId=nf1', {
    documentId: docId, filename: 'half.png', storageKey: it.result.file.ticket.storageKey, sizeBytes: d.bytes.length,
    folderId: (await q("SELECT target_id FROM document_links WHERE document_id = $1 AND link_type = 'folder'", [docId]))[0].target_id, poId: 'po122' }, 'alex.r');
  const audits2 = await q("SELECT id FROM document_audit_log WHERE document_id = $1 AND action = 'UPLOAD'", [docId]);
  ok('a replay of a fully linked row answers 200 already and writes no second audit row', replay.statusCode === 200 && replay.body.already === true
    && audits2.length === audits1.length, [replay.statusCode, replay.body, audits2.length]);
  void callsBefore;
  const other = await call(docHandler, 'POST', '/api/documents?division=turf&poId=po122&projectId=nf1', {
    documentId: docId, filename: 'half.png', storageKey: it.result.file.ticket.storageKey, sizeBytes: d.bytes.length, poId: 'po122',
    folderId: (await q("SELECT target_id FROM document_links WHERE document_id = $1 AND link_type = 'folder'", [docId]))[0].target_id }, 'jordan.m');
  ok('  the same register by another login is still a 409', other.statusCode === 409, [other.statusCode, other.body]);

  section('Cancel racing a confirm');
  await quietHour();
  const d2 = await libDoc('alex.r', { filename: 'race.png' });
  const p2 = await propose('alex.r', 'propose_attach_to_purchase_order', { po: 'PO-0122', files: [{ attached: 1 }] },
    { message: 'attach this to PO-0122', attachments: [att(d2)] });
  handlerHook = (name, req) => (name === 'documents' && req.method === 'POST' && req.body && req.body.documentId ? { status: 503, body: { error: 'down' } } : undefined);
  await confirm('alex.r', ownCard(p2));
  handlerHook = null;
  const [x1, x2] = await Promise.all([cancel('alex.r', ownCard(p2)), confirm('alex.r', ownCard(p2))]);
  const st = (await actionRow(p2.card.id)).status;
  const docRows = (await docsOf('turf')).filter(x => x.filename === 'race.png' && !x.deleted_at);
  const key = (await itemRows(p2.card.id))[0].result.file.ticket.storageKey;
  ok('exactly one of them wins: cancelled with nothing filed and the key dropped, or done with one file',
    (st === 'cancelled' && docRows.length === 0 && !S3.has(key)) || (st === 'done' && docRows.length === 1 && S3.has(key)),
    [st, docRows.length, S3.has(key), x1.statusCode, x2.statusCode]);

  section('Cancel after a killed register');
  const d3 = await libDoc('jordan.m', { filename: 'killed.png' });
  const p3 = await propose('jordan.m', 'propose_attach_to_purchase_order', { po: 'PO-0120', files: [{ attached: 1 }] },
    { message: 'attach this to PO-0120', attachments: [att(d3)] });
  sqlHook = async (text, values) => {
    if (/UPDATE mathis_action_items/.test(text) && values.some(v => typeof v === 'string' && v.includes('"registered"'))) { sqlHook = null; throw new Error('killed'); }
  };
  await confirm('jordan.m', ownCard(p3));
  sqlHook = null;
  const ph = (await itemRows(p3.card.id))[0].result.file.phase;
  const cx = await cancel('jordan.m', ownCard(p3));
  const dd = (await docsOf('turf')).find(x => x.filename === 'killed.png');
  ok('the saved phase says copied, but the row exists: Cancel moves it to the trash (own upload, level 2)', ph === 'copied' && cx.body.card
    && cx.body.card.status === 'cancelled' && /moved to the trash/.test(cx.body.card.result.message) && dd && dd.deleted_at, [ph, cx.body, dd && dd.deleted_at]);

  section('Purchasing cancels');
  await quietHour();
  const d4 = await libDoc('buyer.two', { filename: 'buyer.pdf', bytes: PDF('b') });
  const p4 = await propose('buyer.two', 'propose_attach_to_purchase_order', { division: 'paving', po: 'PO-0300', files: [{ attached: 1 }] },
    { message: 'attach this to paving PO-0300', attachments: [att(d4)] });
  handlerHook = (name, req) => (name === 'documents' && req.method === 'POST' && req.body && req.body.documentId ? { status: 503, body: { error: 'down' } } : undefined);
  await confirm('buyer.two', ownCard(p4));
  handlerHook = null;
  const key4 = (await itemRows(p4.card.id))[0].result.file.ticket.storageKey;
  calls.length = 0;
  const c4 = await cancel('buyer.two', ownCard(p4));
  const del = calls.find(x => x.name === 'document-upload-url' && x.method === 'DELETE');
  ok('the ticket handler\'s DELETE carries &poId, answers, and leaves no key', c4.body.card && c4.body.card.status === 'cancelled'
    && del && del.query.poId === 'po300' && !S3.has(key4), [c4.body, del && del.query, S3.has(key4)]);
}

async function multiFileFailures() {
  section('A refusal after part of a card was filed');
  await quietHour();
  const three = async (user, po) => {
    const ds = [];
    for (let i = 0; i < 2; i++) ds.push(await libDoc(user, { filename: `mf-${crypto.randomBytes(3).toString('hex')}.png` }));
    return propose(user, 'propose_attach_to_purchase_order', { po, files: [{ attached: 1 }, { attached: 2 }] },
      { message: `attach these to ${po}`, attachments: ds.map(x => att(x)) });
  };
  const failSecond = status => {
    let k = 0;
    handlerHook = (name, req) => {
      if (name === 'documents' && req.method === 'POST' && req.body && req.body.documentId) { k++; if (k === 2) return { status, body: { error: 'refused for the test' } }; }
      return undefined;
    };
  };
  const p = await three('alex.r', 'PO-0122');
  failSecond(400);
  const c = await confirm('alex.r', ownCard(p));
  handlerHook = null;
  const filed = (await itemRows(p.card.id)).map(i => i.result.file);
  const first = (await docsOf('turf')).find(d => String(d.id) === String(filed[0].documentId));
  ok('a permanent refusal of the second file: the first goes to the trash, the card is refused', c.body.card.status === 'refused'
    && first && first.deleted_at && /moved to the trash/.test(c.body.card.result.lines.join(' ')), [c.body.card.status, c.body.card.result, first && first.deleted_at]);

  const pj = await three('alex.r', 'PO-0122');
  let k = 0;
  handlerHook = async (name, req) => {
    if (name === 'documents' && req.method === 'POST' && req.body && req.body.documentId) {
      k++;
      if (k === 2) {
        // The job is deleted meanwhile: its documents went to the trash with it.
        await q("UPDATE project_documents SET deleted_at = NOW() WHERE company_code = $1 AND project_id = 'nf1' AND deleted_at IS NULL", [CO]);
        return { status: 400, body: { error: 'That job is gone' } };
      }
    }
    return undefined;
  };
  const cj = await confirm('alex.r', ownCard(pj));
  handlerHook = null;
  ok('  a job deleted meanwhile: the card says the earlier file went to the trash with the job', cj.body.card.status === 'refused'
    && /went to the trash with the job/.test(cj.body.card.result.lines.join(' ')), cj.body.card.result);

  const p5 = await three('alex.r', 'PO-0122');
  failSecond(503);
  const c5 = await confirm('alex.r', ownCard(p5));
  handlerHook = null;
  const c6 = await confirm('alex.r', ownCard(p5));
  ok('  a 5xx: interrupted, and Confirm again finishes', c5.body.card.status === 'interrupted' && c6.body.card.status === 'done', [c5.body.card.status, c6.body.card.status]);

  const pd = await three('casey.p', 'PO-0122');
  k = 0;
  handlerHook = async (name, req) => {
    if (name === 'documents' && req.method === 'POST' && req.body && req.body.documentId) {
      k++;
      if (k === 2) { await setRoles('casey.p', { turf: 'level1', paving: 'level1' }); return undefined; }
    }
    return undefined;
  };
  const cd = await confirm('casey.p', ownCard(pd));
  handlerHook = null;
  await setRoles('casey.p', { turf: 'level2', paving: 'level2' });
  const fd = (await itemRows(pd.card.id)).map(i => i.result.file);
  ok('  demoted after the first register: the trash is refused too, so the card ends partial, listing what is filed',
    cd.body.card.status === 'partial' && /An administrator of Turf/.test(cd.body.card.result.lines.join(' ')) && fd[0].phase === 'registered', [cd.body.card.status, cd.body.card.result]);

  // REGRESSION (file cards review, 2026-12-18): the vault's reason was put
  // in brackets with its own full stop: "site-east.png could not be filed
  // (You do not have access to that folder.). The files already filed could
  // not all be moved to the trash."
  const pf = await three('alex.r', 'PO-0122');
  k = 0;
  handlerHook = (name, req) => {
    if (name === 'documents' && req.method === 'POST' && req.body && req.body.documentId) {
      k++;
      if (k === 2) return { status: 403, body: { error: 'You do not have access to that folder.' } };
    }
    if (name === 'documents' && req.method === 'DELETE') return { status: 500, body: { error: 'down' } };
    return undefined;
  };
  const cf = await confirm('alex.r', ownCard(pf));
  handlerHook = null;
  const second = pf.card.files[1].filedName;
  const msgF = cf.body.card && cf.body.card.result ? cf.body.card.result.message : '';
  ok('a refusal whose trash fails too: the reason reads as its own sentence, every fact kept, no ".)." and no doubled full stop',
    cf.body.card && cf.body.card.status === 'partial'
      && msgF === `${second} could not be filed. You do not have access to that folder. The files already filed could not all be moved to the trash.`
      && !/\.\)|\.\./.test(msgF), [cf.body.card && cf.body.card.status, msgF]);
  const pr = await three('alex.r', 'PO-0122');
  failSecond(400);
  const cr = await confirm('alex.r', ownCard(pr));
  handlerHook = null;
  const msgR = cr.body.card && cr.body.card.result ? cr.body.card.result.message : '';
  ok('  and a plain refusal: "Nothing is filed: … could not be filed. Refused for the test."',
    cr.body.card && cr.body.card.status === 'refused' && msgR === `Nothing is filed: ${pr.card.files[1].filedName} could not be filed. Refused for the test.`, msgR);
}

async function takeBacks() {
  section('Taking a file back');
  await quietHour();
  const d = await libDoc('alex.r', { filename: 'undo-me.png' });
  const p = await propose('alex.r', 'propose_attach_to_purchase_order', { po: 'PO-0122', files: [{ attached: 1 }] },
    { message: 'attach this to PO-0122', attachments: [att(d)] });
  const c = await confirm('alex.r', ownCard(p));
  ok('(setup) filed', c.body.card && c.body.card.status === 'done', c.body);
  const u = await act('POST', '/api/ai/mathis-actions', { op: 'undo', id: p.card.id, thread: p.thread, seq: 1, mode: 'trash' }, 'alex.r');
  ok('admin Undo: a delete card that needs the file name typed', u.statusCode === 200 && u.body.card.kind === 'docs.trash'
    && u.body.card.confirm && u.body.card.confirm.typed === 'undo-me.png', u.body);
  if (u.statusCode === 200) {
    const card = ownCard(u.body.card, p.thread);
    const bad = await confirm('alex.r', card, { confirmText: 'undo-me' });
    ok('  a wrong typed name is refused', bad.statusCode === 400, bad.body);
    const good = await confirm('alex.r', card, { confirmText: 'undo-me.png' });
    const docId = c.body.card.result.files[0].documentId;
    const row = (await q('SELECT deleted_at FROM project_documents WHERE id = $1', [docId]))[0];
    ok('  the typed name: the file goes to the trash', good.body.card && good.body.card.status === 'done' && row.deleted_at, [good.body, row]);
  }
  const d2 = await libDoc('jordan.m', { filename: 'take-off.png' });
  const p2 = await propose('jordan.m', 'propose_attach_to_purchase_order', { po: 'PO-0120', files: [{ attached: 1 }] },
    { message: 'attach this to PO-0120', attachments: [att(d2)] });
  const c2 = await confirm('jordan.m', ownCard(p2));
  const u3 = await act('POST', '/api/ai/mathis-actions', { op: 'undo', id: p2.card.id, thread: p2.thread, seq: 1, mode: 'trash' }, 'jordan.m');
  ok('a level 2, their own upload within 24 hours: Undo to the trash is offered', u3.statusCode === 200 && u3.body.card.kind === 'docs.trash', u3.body);
  const u2 = await act('POST', '/api/ai/mathis-actions', { op: 'undo', id: p2.card.id, thread: p2.thread, seq: 1, mode: 'unlink' }, 'jordan.m');
  ok('a level 2, their own upload: Take off the order', u2.statusCode === 200 && u2.body.card.kind === 'po.attach.unlink', u2.body);
  if (u2.statusCode === 200) {
    const g = await confirm('jordan.m', ownCard(u2.body.card, p2.thread));
    const docId = c2.body.card.result.files[0].documentId;
    const links = await q('SELECT link_type, target_id FROM document_links WHERE document_id = $1', [docId]);
    const fs = await Promise.all(links.filter(l => l.link_type === 'folder').map(l => folderById(l.target_id)));
    ok('  done: off the order, still in po-<id>', g.body.card && g.body.card.status === 'done' && !links.some(l => l.link_type === 'po')
      && fs.some(f => f.slug === 'po-po120'), [g.body, links]);
  }

  const u4 = await act('POST', '/api/ai/mathis-actions', { op: 'undo', id: p2.card.id, thread: p2.thread, seq: 1, mode: 'trash' }, 'jordan.m');
  ok('  once it is off the order, Undo to the trash is no longer offered (the file changed since)', u4.statusCode === 409 && /changed since/.test(u4.body.error), u4.body);
  // Take off the order, by the level 3.
  const d5 = await libDoc('sam.t', { filename: 'sam-file.png' });
  const p5 = await propose('sam.t', 'propose_attach_to_purchase_order', { po: 'PO-0120', files: [{ attached: 1 }] },
    { message: 'attach this to PO-0120', attachments: [att(d5)] });
  const c5 = await confirm('sam.t', ownCard(p5));
  const u5 = await act('POST', '/api/ai/mathis-actions', { op: 'undo', id: p5.card.id, thread: p5.thread, seq: 1, mode: 'unlink' }, 'sam.t');
  ok('a level 3: Take off the order', u5.statusCode === 200 && u5.body.card.kind === 'po.attach.unlink', u5.body);
  if (u5.statusCode === 200) {
    const g = await confirm('sam.t', ownCard(u5.body.card, p5.thread));
    const docId = c5.body.card.result.files[0].documentId;
    const links = await q('SELECT link_type, target_id FROM document_links WHERE document_id = $1', [docId]);
    const fs = await Promise.all(links.filter(l => l.link_type === 'folder').map(l => folderById(l.target_id)));
    ok('  done: off the order, still in po-<id>', g.body.card && g.body.card.status === 'done' && !links.some(l => l.link_type === 'po')
      && fs.some(f => f.slug === 'po-po120'), [g.body, links]);
  }
  // The fingerprint: a rename stops the offer.
  const d6 = await libDoc('alex.r', { filename: 'renamed.png' });
  const p6 = await propose('alex.r', 'propose_attach_to_purchase_order', { po: 'PO-0122', files: [{ attached: 1 }] },
    { message: 'attach this to PO-0122', attachments: [att(d6)] });
  const c6 = await confirm('alex.r', ownCard(p6));
  const id6 = c6.body.card.result.files[0].documentId;
  const ren = await call(docHandler, 'PATCH', `/api/documents?division=turf&id=${id6}`, { filename: 'renamed-by-hand.png' }, 'alex.r');
  const u6 = await act('POST', '/api/ai/mathis-actions', { op: 'undo', id: p6.card.id, thread: p6.thread, seq: 1, mode: 'trash' }, 'alex.r');
  ok('after a rename on the page, Undo is refused', ren.statusCode === 200 && u6.statusCode === 409 && /changed since/.test(u6.body.error), [ren.statusCode, u6.body]);
  const d7 = await libDoc('alex.r', { filename: 'old.png' });
  const p7 = await propose('alex.r', 'propose_attach_to_purchase_order', { po: 'PO-0122', files: [{ attached: 1 }] },
    { message: 'attach this to PO-0122', attachments: [att(d7)] });
  await confirm('alex.r', ownCard(p7));
  await q("UPDATE mathis_actions SET finished_at = NOW() - INTERVAL '25 hours' WHERE id = $1", [p7.card.id]);
  const u7 = await act('POST', '/api/ai/mathis-actions', { op: 'undo', id: p7.card.id, thread: p7.thread, seq: 1, mode: 'trash' }, 'alex.r');
  ok('after 24 hours, Undo is refused', u7.statusCode === 409 && /24 hours/.test(u7.body.error), u7.body);
  const r7 = await act('GET', `/api/ai/mathis-actions?id=${p7.card.id}&thread=${p7.thread}`, null, 'alex.r');
  ok('  and the card read again offers none', r7.body.card.result.files.every(f => !f.trash.offered && !f.unlink.offered), r7.body.card.result.files);
}

async function refusalsAtConfirm() {
  section('Refusals at confirm');
  await quietHour();
  const d = await libDoc('casey.p', { filename: 'demote.png' });
  const p = await propose('casey.p', 'propose_attach_to_purchase_order', { po: 'PO-0120', files: [{ attached: 1 }] },
    { message: 'attach this to PO-0120', attachments: [att(d)] });
  await setRoles('casey.p', { turf: 'level1', paving: 'level1' });
  const n0 = (await docsOf('turf')).length;
  const c = await confirm('casey.p', ownCard(p));
  await setRoles('casey.p', { turf: 'level2', paving: 'level2' });
  ok('demoted between the card and the confirm: refused, nothing filed', c.body.card && c.body.card.status === 'refused'
    && (await docsOf('turf')).length === n0, c.body);
  const shared = await libDoc('sam.t', { filename: 'shared.png', visibility: 'division', division: 'turf', minLevel: 'sales' });
  const p2 = await propose('jordan.m', 'propose_attach_to_purchase_order', { po: 'PO-0120', files: [{ library_id: shared.id }] },
    { message: 'attach it to PO-0120', seen: [shared.id] });
  ok('(setup) a card for a colleague\'s division-wide file, no tick box', p2.card && !p2.card.ack, p2.error || p2.card);
  await q("UPDATE mathis_library_docs SET visibility = 'private', division = NULL WHERE id = $1", [shared.id]);
  const c2 = await confirm('jordan.m', ownCard(p2));
  ok('  made private meanwhile: refused like a file that is gone, nothing filed', c2.body.card && c2.body.card.status === 'refused'
    && /no longer one you can open/.test(c2.body.card.result.message) && !/shared\.png/.test(c2.body.card.result.message), c2.body);
}

async function budget() {
  section('The time budget');
  await quietHour();
  const ds = [];
  for (let i = 0; i < 4; i++) ds.push(await libDoc('alex.r', { filename: `big-${i}.png`, bytes: PNG(2000) }));
  const p = await propose('alex.r', 'propose_attach_to_purchase_order', { po: 'PO-0122', files: ds.map((_, i) => ({ attached: i + 1 })) },
    { message: 'attach these to PO-0122', attachments: ds.map(x => att(x)) });
  let fake = Date.now();
  files.CLOCK.now = () => fake;
  // Each copy "takes" 12 s.
  s3Hook = async method => { if (method === 'PUT') fake += 12000; return undefined; };
  const c1 = await confirm('alex.r', ownCard(p));
  const reg1 = (await itemRows(p.card.id)).filter(i => i.result && i.result.file && i.result.file.phase === 'registered').length;
  ok('slow copies: interrupted in Phase A before a read it has no time for, nothing filed', c1.body.card.status === 'interrupted' && reg1 === 0
    && /Confirm again to carry on/.test(c1.body.card.result.message), [c1.body.card.result, reg1]);
  s3Hook = null;
  files.CLOCK.now = () => Date.now();
  const c2 = await confirm('alex.r', ownCard(p));
  ok('  Confirm again finishes', c2.body.card.status === 'done', c2.body.card.result);

  const ds2 = [];
  for (let i = 0; i < 3; i++) ds2.push(await libDoc('alex.r', { filename: `late-${i}.png` }));
  const p2 = await propose('alex.r', 'propose_attach_to_purchase_order', { po: 'PO-0122', files: ds2.map((_, i) => ({ attached: i + 1 })) },
    { message: 'attach these to PO-0122', attachments: ds2.map(x => att(x)) });
  fake = Date.now();
  files.CLOCK.now = () => fake;
  // The last HEAD leaves less than reserveB(3) = 14 s.
  let heads = 0;
  s3Hook = async method => { if (method === 'HEAD') { heads++; if (heads === 3) fake += 37000; } return undefined; };
  const c3 = await confirm('alex.r', ownCard(p2));
  s3Hook = null;
  files.CLOCK.now = () => Date.now();
  const reg = (await itemRows(p2.card.id)).filter(i => i.result.file.phase === 'registered').length;
  ok('Phase B stops before any register when its reserve is not left', c3.body.card.status === 'interrupted' && reg === 0
    && /Confirm again to finish filing/.test(c3.body.card.result.message), [c3.body.card.result, reg]);
  {
    // An interrupted register says how many are filed: "1 of 2 files is
    // filed", "0 of 3 files are filed".
    const said = typeof files.filedSoFar === 'function' ? files.filedSoFar : null;
    ok('  one file filed reads "1 of 2 files is filed"', said && said(1, 2) === '1 of 2 files is filed. Confirm again to finish filing.', said && said(1, 2));
    ok('  none or several read "files are filed"', said && said(0, 3) === '0 of 3 files are filed. Confirm again to finish filing.'
      && said(2, 3) === '2 of 3 files are filed. Confirm again to finish filing.', said && [said(0, 3), said(2, 3)]);
  }
  const c4 = await confirm('alex.r', ownCard(p2));
  ok('  Confirm again finishes', c4.body.card.status === 'done', c4.body.card.result);
}

async function sweepFiles() {
  section('The sweep');
  await quietHour();
  const ds = [];
  for (let i = 0; i < 2; i++) ds.push(await libDoc('alex.r', { filename: `sw-${i}.png` }));
  const p = await propose('alex.r', 'propose_attach_to_purchase_order', { po: 'PO-0122', files: [{ attached: 1 }, { attached: 2 }] },
    { message: 'attach these to PO-0122', attachments: ds.map(x => att(x)) });
  let k = 0;
  handlerHook = (name, req) => {
    if (name === 'documents' && req.method === 'POST' && req.body && req.body.documentId) { k++; if (k === 2) return { status: 503, body: { error: 'down' } }; }
    return undefined;
  };
  await confirm('alex.r', ownCard(p));
  handlerHook = null;
  const its = await itemRows(p.card.id);
  const keys = its.map(i => i.result.file.ticket.storageKey);
  await q("UPDATE mathis_actions SET finished_at = NOW() - INTERVAL '2 hours', confirmed_at = NOW() - INTERVAL '2 hours' WHERE id = $1", [p.card.id]);
  await call(sweepHandler, 'GET', '/api/cron/mathis-actions-sweep', null, null, { authorization: 'Bearer sweep-secret' });
  const row = await actionRow(p.card.id);
  ok('after an hour interrupted: the sweep keeps the filed file, deletes the unclaimed key, and the card ends partial',
    row.status === 'partial' && S3.has(keys[0]) && !S3.has(keys[1]), [row.status, S3.has(keys[0]), S3.has(keys[1])]);
  const p2 = await propose('alex.r', 'propose_attach_to_purchase_order', { po: 'PO-0122', files: [{ attached: 1 }] },
    { message: 'attach this to PO-0122', attachments: [att(ds[0])] });
  handlerHook = (name, req) => (name === 'documents' && req.method === 'POST' && req.body && req.body.documentId ? { status: 503, body: { error: 'down' } } : undefined);
  await confirm('alex.r', ownCard(p2));
  handlerHook = null;
  await q("UPDATE mathis_actions SET status = 'releasing', finished_at = NOW() - INTERVAL '10 minutes' WHERE id = $1", [p2.card.id]);
  await call(sweepHandler, 'GET', '/api/cron/mathis-actions-sweep', null, null, { authorization: 'Bearer sweep-secret' });
  ok('a clean-up left releasing past STUCK_MS is finished', (await actionRow(p2.card.id)).status === 'cancelled', (await actionRow(p2.card.id)).status);
}

async function moreChecks() {
  section('Two confirms at once');
  await quietHour();
  const d = await libDoc('alex.r', { filename: 'twice.png' });
  const p = await propose('alex.r', 'propose_attach_to_purchase_order', { po: 'PO-0122', files: [{ attached: 1 }] },
    { message: 'attach this to PO-0122', attachments: [att(d)] });
  const [a, b] = await Promise.all([confirm('alex.r', ownCard(p)), confirm('alex.r', ownCard(p))]);
  const rows = (await docsOf('turf')).filter(x => x.filename === 'twice.png' && !x.deleted_at);
  ok('two concurrent confirms give one document', rows.length === 1 && [a, b].some(x => x.body.card && x.body.card.status === 'done'),
    [rows.length, a.statusCode, b.statusCode, a.body.card && a.body.card.status, b.body.card && b.body.card.status]);

  section('Checks on the bytes, at the confirm');
  const zip = Buffer.concat([Buffer.from('PK\u0003\u0004'), crypto.randomBytes(400)]);
  const fake = await libDoc('alex.r', { filename: 'invoice.pdf', bytes: zip, contentType: 'application/pdf' });
  const pz = await propose('alex.r', 'propose_attach_to_purchase_order', { po: 'PO-0122', files: [{ attached: 1 }] },
    { message: 'attach this to PO-0122', attachments: [att(fake)] });
  const n0 = (await docsOf('turf')).length;
  const cz = await confirm('alex.r', ownCard(pz));
  ok('a ".pdf" that is a zip is refused at the confirm, nothing filed', cz.body.card && cz.body.card.status === 'refused'
    && (await docsOf('turf')).length === n0, cz.body.card && cz.body.card.result);
  const its = await itemRows(pz.card.id);
  ok('  and the key it was given is dropped', its[0].result.file.ticket && !S3.has(its[0].result.file.ticket.storageKey), its[0].result);
  process.env.S3_MAX_UPLOAD_BYTES = String(5 * 1048576);
  const big = await libDoc('alex.r', { filename: 'big.pdf', bytes: PDF('big'), size: 6 * 1048576 });
  const pb = await propose('alex.r', 'propose_attach_to_purchase_order', { po: 'PO-0122', files: [{ attached: 1 }] },
    { message: 'attach this to PO-0122', attachments: [att(big)] });
  delete process.env.S3_MAX_UPLOAD_BYTES;
  ok('over the vault\'s upload limit (5 MB here): refused with the ticket\'s sentence', !pb.card && /That file is 6\.0 MB\. The limit is 5 MB/.test(pb.error || ''), pb.error);
  const lf = Number((await q(`INSERT INTO mathis_library_folders (company_code, owner_id, owner_name, name, visibility)
                              VALUES ($1, $2, 'alex.r', 'Site photos', 'private') RETURNING id`, [CO, IDS['alex.r']]))[0].id);
  for (let i = 0; i < 11; i++) await libDoc('alex.r', { filename: `eleven-${i}.png`, bytes: PNG(50), folderId: lf });
  const pe = await propose('alex.r', 'propose_file_to_documents', { division: 'turf', job: 'Riverside Complex', folder: 'Photos',
    files: [{ library_folder: 'Site photos' }] }, { message: 'file my Site photos folder in turf Riverside Complex Photos' });
  ok('a library folder of 11 files: 10 on the card, and the card says to ask for the rest', pe.card && pe.card.files.length === 10
    && (pe.card.notes || []).some(n => /up to 10 files/.test(n)) && pe.card.files[0].sourceKind === 'your library', pe.error || (pe.card && pe.card.notes));
  if (!pe.card) return;

  section('Per-file state is merged, never replaced');
  await actions.store.patchItem(pool_sql, pe.card.id, 1, { file: { phase: 'ticketed', ticket: { documentId: 'x1' } } });
  await actions.store.patchItem(pool_sql, pe.card.id, 1, { status: 'done', file: { phase: 'registered' } });
  const it1 = (await itemRows(pe.card.id))[0];
  ok('two patches keep both keys, the later phase, and the status', it1.result.file.phase === 'registered' && it1.result.file.ticket
    && it1.result.file.ticket.documentId === 'x1' && it1.status === 'done', [it1.status, it1.result]);

  section('The policy equals the vault\'s own gates (the ticket)');
  const tiers = ['lee.k', 'jordan.m', 'sam.t', 'alex.r', 'plat.a', 'pat.s', 'buyer.view', 'buyer.two', 'mixed.u', 'kiewit.k'];
  const bad = [];
  for (const u of tiers) {
    const authz = await authzOf(u);
    for (const [division, po] of [['turf', 'po120'], ['paving', 'po300']]) {
      const docT = await call(require(path.join(ROOT, 'api/document-upload-url.js')), 'POST', `/api/document-upload-url?division=${division}`,
        { filename: 'x.png', sizeBytes: 10, projectId: division === 'turf' ? 'rv' : 'hc' }, u);
      const poT = await call(require(path.join(ROOT, 'api/document-upload-url.js')), 'POST', `/api/document-upload-url?division=${division}&poId=${po}`,
        { filename: 'x.png', sizeBytes: 10, poId: po }, u);
      const wantDoc = actions.policy.fileAllowed(authz, 'docs.file', division).ok;
      const wantPo = actions.policy.fileAllowed(authz, 'po.attach', division, { inList: true }).ok;
      if (wantDoc !== (docT.statusCode === 200)) bad.push([u, division, 'docs.file', wantDoc, docT.statusCode]);
      if (wantPo !== (poT.statusCode === 200)) bad.push([u, division, 'po.attach', wantPo, poT.statusCode]);
    }
  }
  ok('for every tier, docs.file and po.attach are allowed exactly where the ticket handler gives a ticket', bad.length === 0, bad);
}

async function reviewFindings() {
  section('Only the user\'s words pick the General area, the job and the folder');
  await quietHour();
  const g1 = await libDoc('jordan.m', { filename: 'rcpt-a.png' });
  const pa = await propose('jordan.m', 'propose_file_to_documents', { division: 'turf', general: true, job: 'Riverside Complex', folder: 'Repairs', files: [{ attached: 1 }] },
    { message: 'file this receipt in Repairs for Riverside Complex in turf', attachments: [att(g1)] });
  ok('the model\'s general:true over a typed job: the typed job is used', pa.card && pa.card.status === 'proposed'
    && /Riverside Complex \(24-118\) › Repairs/.test(pa.card.where || ''), pa.error || pa.card);
  const pb = await propose('jordan.m', 'propose_file_to_documents', { division: 'turf', general: true, folder: 'Repairs', files: [{ attached: 1 }] },
    { message: 'file this receipt in Repairs in turf', attachments: [att(g1)] });
  ok('general:true with no job and no General word typed: the job question, General first', pb.card && pb.card.status === 'needs'
    && pb.card.needs.field === 'job' && pb.card.needs.choices[0].value === 'General / Non-Job', pb.error || pb.card);
  const pc = await propose('jordan.m', 'propose_file_to_documents', { division: 'turf', job: 'shop', folder: 'Repairs', files: [{ attached: 1 }] },
    { message: 'file this receipt in Repairs in turf', attachments: [att(g1)] });
  ok('job "shop" the user never typed: asked, not General', pc.card && pc.card.status === 'needs' && pc.card.needs.field === 'job', pc.error || pc.card);
  const pd = await propose('jordan.m', 'propose_file_to_documents', { division: 'turf', general: true, job: 'Riverside Complex', folder: 'Photos', files: [{ attached: 1 }] },
    { message: 'file this photo in Photos for Riverside Complex in turf', attachments: [att(g1)] });
  ok('a typed job with a job-only folder: that job\'s Photos', pd.card && pd.card.status === 'proposed' && /Riverside Complex \(24-118\) › Photos/.test(pd.card.where || ''),
    pd.error || pd.card);
  // The job question answered with the General button: General, even though the first message named a job word.
  const th = await newThread('jordan.m');
  const q1 = await propose('jordan.m', 'propose_file_to_documents', { division: 'turf', job: 'Riverside', folder: 'Office', files: [{ attached: 1 }] },
    { message: 'file this in the Office folder for Riverside in turf', attachments: [att(g1)], thread: th });
  const q2 = q1.card && q1.card.status === 'needs' ? await propose('jordan.m', 'propose_file_to_documents',
    { division: 'turf', job: 'Riverside', folder: 'Office', files: [{ attached: 1 }] }, { message: 'General / Non-Job', thread: th }) : q1;
  ok('the General / Non-Job button answers the job question', q2.card && q2.card.status === 'proposed' && /General \/ Non-Job › Office/.test(q2.card.where || ''),
    [q1.card && q1.card.needs, q2.error || q2.card]);
  ok('  and the card quotes the request, not the button', q2.card && q2.card.request === 'file this in the Office folder for Riverside in turf', q2.card && q2.card.request);

  const ph = await propose('alex.r', 'propose_file_to_documents', { division: 'turf', job: 'Riverside Complex', folder: 'Photos', files: [{ attached: 1 }] },
    { message: 'put these photos in Riverside Complex documents in turf', attachments: [att(await libDoc('alex.r', { filename: 'ph.png' }))] });
  ok('"these photos" is the files, not the Photos folder: Mathis asks which folder (D2)', ph.card && ph.card.status === 'needs' && ph.card.needs.field === 'folder'
    && /^Which folder in Documents › Riverside Complex/.test(ph.card.needs.question) && ph.card.needs.choices.some(c => c.value === 'Photos'), ph.error || ph.card);
  // A folder whose name has the word "folder" in it, pressed as its button.
  const odd = await call(docHandler, 'POST', '/api/documents?division=turf&projectId=nf1&folder=1', { name: 'Old folder' }, 'alex.r');
  ok('(set up: a job folder called "Old folder")', odd.statusCode === 200 || odd.statusCode === 201, [odd.statusCode, odd.body]);
  const th2 = await newThread('alex.r');
  const ofd = await libDoc('alex.r', { filename: 'odd.png' });
  const of1 = await propose('alex.r', 'propose_file_to_documents', { division: 'turf', job: 'Northfield Park', files: [{ attached: 1 }] },
    { message: 'file this in the Turf documents for Northfield Park', attachments: [att(ofd)], thread: th2 });
  const hasOld = of1.card && of1.card.needs && of1.card.needs.choices.some(c => c.value === 'Old folder');
  const of2 = await propose('alex.r', 'propose_file_to_documents', { division: 'turf', job: 'Northfield Park', folder: 'Old folder', files: [{ attached: 1 }] },
    { message: 'Old folder', thread: th2 });
  ok('pressing the "Old folder" button files there (no question again)', hasOld && of2.card && of2.card.status === 'proposed' && / › Old folder$/.test(of2.card.where || ''),
    [hasOld, of2.error || (of2.card && (of2.card.where || of2.card.needs))]);

  section('A number from the receipt never picks the order or the delivery (D4)');
  await quietHour();
  const sc = await libDoc('alex.r', { filename: 'scale.png', text: 'Scale ticket. Ref PO-0120. 120 tons.' });
  const p3 = await propose('alex.r', 'propose_attach_to_purchase_order', { po: 'PO-0120', files: [{ attached: 1 }] },
    { message: 'attach this scale ticket, it was 120 tons', attachments: [att(sc, 'scale.png', 'Scale ticket. Ref PO-0120. 120 tons.')] });
  ok('"it was 120 tons" does not anchor PO-0120 from the receipt: the order question, with the receipt\'s number as one unpressed choice',
    p3.card && p3.card.status === 'needs' && p3.card.needs.field === 'po' && p3.card.needs.choices.length === 1
      && /named in scale\.png/.test(p3.card.needs.choices[0].label), p3.error || p3.card);
  const p3b = await propose('alex.r', 'propose_attach_to_purchase_order', { po: 'PO-0120', files: [{ attached: 1 }] },
    { message: 'attach this scale ticket to PO 120', attachments: [att(sc, 'scale.png', 'Scale ticket. Ref PO-0120. 120 tons.')] });
  ok('  "to PO 120" typed: the card', p3b.card && p3b.card.status === 'proposed' && /PO-0120/.test(p3b.card.title), p3b.error || p3b.card);
  const o130 = order({ id: 'po130', po_number: 'PO-0130', title: 'Sand', project_id: 'rv', cost_code: '02-200', sub_code: '10',
    lines: [{ id: 'l1', date: '2026-12-09', qty: 10, unit: 'tons', unit_cost: 5, invoice_num: '5530' },
      { id: 'l2', date: '2026-12-09', qty: 12, unit: 'tons', unit_cost: 5, invoice_num: '5531' }] });
  await pagePost('turf', o130);
  const tk = await libDoc('alex.r', { filename: 'tk.png', text: 'Ticket 5530' });
  const p13 = await propose('alex.r', 'propose_attach_to_purchase_order', { po: 'PO-0130', delivery: '12/9 5530', files: [{ attached: 1 }] },
    { message: 'attach this to the 12/9 delivery on PO-0130', attachments: [att(tk, 'tk.png', 'Ticket 5530')] });
  const dch = p13.card && p13.card.needs ? p13.card.needs.choices : [];
  ok('the day typed, the ticket only on the receipt: which delivery is asked, the receipt\'s one labelled and not pressed',
    p13.card && p13.card.status === 'needs' && p13.card.needs.field === 'delivery' && dch.length === 2
      && dch.filter(c => /named in tk\.png/.test(c.label)).length === 1 && /5530 · named in/.test(dch.find(c => /named in/.test(c.label)).label), p13.error || p13.card);
  const p13b = await propose('alex.r', 'propose_attach_to_purchase_order', { po: 'PO-0130', delivery: '12/9 5531', files: [{ attached: 1 }] },
    { message: 'attach this to the 12/9 ticket 5531 delivery on PO-0130', attachments: [att(tk, 'tk.png', 'Ticket 5530')] });
  ok('  the ticket typed: that delivery', p13b.card && p13b.card.status === 'proposed'
    && /5531/.test((p13b.card.blocks[0].rows.find(x => x.key === 'delivery') || {}).after), p13b.error || p13b.card);

  section('Words that say what the file is never refuse it as another division\'s');
  for (const [msg, inp] of [
    ['file this trucking ticket in the General Office folder', { general: true, folder: 'Office' }],
    ['file this purchasing receipt in General Office', { general: true, folder: 'Office' }],
    ['file the quarry stone invoice in General Office', { general: true, folder: 'Office' }],
  ]) {
    const d = await libDoc('kiewit.k', { filename: 'k.png' });
    const p = await propose('kiewit.k', 'propose_file_to_documents', Object.assign({ files: [{ attached: 1 }] }, inp), { message: msg, attachments: [att(d)] });
    ok(`"${msg}": General / Non-Job › Office`, p.card && p.card.status === 'proposed' && /General \/ Non-Job › Office/.test(p.card.where || ''), p.error || p.card);
  }
  const pq = await propose('alex.r', 'propose_file_to_documents', { folder: 'Office', files: [{ attached: 1 }] },
    { message: 'file this in purchasing documents', attachments: [att(g1)] });
  ok('"purchasing documents": central purchasing has no Documents tab (not "General has")', !pq.card && /^Central purchasing has no Documents tab/.test(pq.error || ''), pq.error);

  section('The per-user budget holds at the confirm (D12)');
  await quietHour();
  const keep = actions.store.LIMITS.filesHour;
  actions.store.LIMITS.filesHour = 3;
  try {
    const made = [];
    for (let i = 0; i < 2; i++) {
      const a = await libDoc('alex.r', { filename: `bud${i}a.png` });
      const b2 = await libDoc('alex.r', { filename: `bud${i}b.png` });
      made.push(await propose('alex.r', 'propose_attach_to_purchase_order', { po: 'PO-0122', files: [{ attached: 1 }, { attached: 2 }] },
        { message: 'attach these to PO-0122', attachments: [att(a), att(b2)] }));
    }
    const outs = [];
    for (const p of made) outs.push(await confirm('alex.r', ownCard(p)));
    const filed = (await q("SELECT COUNT(*)::int n FROM mathis_action_log WHERE company_code=$1 AND event='filed' AND created_at > NOW() - INTERVAL '1 hour'", [CO]))[0].n;
    ok('two 2-file cards proposed before any confirm, the hour\'s limit 3: the second confirm is refused (429) and its card stays open',
      made.every(p => p.card && p.card.status === 'proposed') && outs[0].statusCode === 200 && outs[1].statusCode === 429
        && outs[1].body.card.status === 'proposed' && filed === 2, [outs.map(o => [o.statusCode, o.body.card && o.body.card.status]), filed]);
  } finally { actions.store.LIMITS.filesHour = keep; }

  section('The job and the level are read again at the confirm');
  await quietHour();
  const blobKey = `${CO}:fct_project_nf1`;
  const site = await libDoc('alex.r', { filename: 'site.png' });
  const pr = await propose('alex.r', 'propose_file_to_documents', { division: 'turf', job: 'Northfield Park', folder: 'Photos', files: [{ attached: 1 }] },
    { message: 'file this in Northfield Park Photos in turf', attachments: [att(site)] });
  const before = (await q('SELECT value FROM app_data WHERE key = $1', [blobKey]))[0].value;
  await q('UPDATE app_data SET value = $2::jsonb WHERE key = $1', [blobKey, JSON.stringify(Object.assign({}, before, { archived: true }))]);
  calls.length = 0;
  const ca = await confirm('alex.r', ownCard(pr));
  await q('UPDATE app_data SET value = $2::jsonb WHERE key = $1', [blobKey, JSON.stringify(before)]);
  ok('a job archived after the card: stale, no seed, ticket or register', pr.card && ca.statusCode === 409 && ca.body.card.status === 'stale'
    && /no longer on Turf Management's job list/.test(ca.body.card.result.message) && !calls.some(x => x.method !== 'GET'), [ca.statusCode, ca.body.card && ca.body.card.result, calls.map(x => x.method)]);
  const idx = (await q('SELECT value FROM app_data WHERE key = $1', [`${CO}:fct_projects_index`]))[0].value;
  await q("INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
    [`${CO}:fct_project_gx`, JSON.stringify({ id: 'gx', 'project-name': 'Glenwood Yard', 'job-number': '24-150' })]);
  await q('UPDATE app_data SET value = $2::jsonb WHERE key = $1', [`${CO}:fct_projects_index`, JSON.stringify(idx.concat(['gx']))]);
  const gh = await libDoc('alex.r', { filename: 'ghost.png' });
  const pg = await propose('alex.r', 'propose_file_to_documents', { division: 'turf', job: 'Glenwood Yard', folder: 'Photos', files: [{ attached: 1 }] },
    { message: 'file this in Glenwood Yard Photos in turf', attachments: [att(gh)] });
  await q('UPDATE app_data SET value = $2::jsonb WHERE key = $1', [`${CO}:fct_projects_index`, JSON.stringify(idx)]);
  await q('DELETE FROM app_data WHERE key = $1', [`${CO}:fct_project_gx`]);
  const cg = await confirm('alex.r', ownCard(pg));
  const ghost = await q("SELECT id FROM project_folders WHERE company_code=$1 AND project_id='gx'", [CO]);
  ok('a job deleted after the card: stale, and no folders made for it', pg.card && cg.body.card && cg.body.card.status === 'stale' && !ghost.length,
    [cg.statusCode, cg.body.card && cg.body.card.status, ghost.length]);
  await setRoles('casey.p', { turf: 'level2', paving: 'level2' });
  const v1 = await libDoc('casey.p', { filename: 'v1.png' });
  const v2 = await libDoc('casey.p', { filename: 'v2.png' });
  const pv = await propose('casey.p', 'propose_attach_to_purchase_order', { po: 'PO-0120', files: [{ attached: 1 }, { attached: 2 }] },
    { message: 'attach these to PO-0120', attachments: [att(v1), att(v2)] });
  await setRoles('casey.p', { purchase_orders: 'level2' });
  const cv = await confirm('casey.p', ownCard(pv));
  const vdocs = (await docsOf('turf')).filter(x => /^v[12]\.png$/.test(x.filename) && !x.deleted_at);
  ok('a 2-file card confirmed once only purchasing\'s carve-out is left: nothing filed, and a fresh one-file card', pv.card && pv.card.files.length === 2
    && cv.body.card.status === 'stale' && vdocs.length === 0 && cv.body.next && cv.body.next.files.length === 1,
  [cv.statusCode, cv.body.card && cv.body.card.result, vdocs.length, cv.body.next && cv.body.next.files]);
  await setRoles('casey.p', { turf: 'level2', paving: 'level2' });

  section('A library file found by search stays fileable after a question');
  await quietHour();
  const found = await libDoc('alex.r', { filename: 'found.png', title: 'site walk photo' });
  const th3 = await newThread('alex.r');
  const s1 = await propose('alex.r', 'propose_file_to_documents', { division: 'turf', job: 'Riverside Complex', files: [{ library_id: found.id }] },
    { message: 'file the site walk picture from my library into Riverside Complex documents in turf', seen: [found.id], thread: th3 });
  const s2 = await propose('alex.r', 'propose_file_to_documents', { division: 'turf', job: 'Riverside Complex', folder: 'Photos', files: [{ library_id: found.id }] },
    { message: 'Photos', seen: [], thread: th3 });
  ok('the folder question, then the answer files it', s1.card && s1.card.needs && s1.card.needs.field === 'folder' && s2.card && s2.card.status === 'proposed'
    && s2.card.files[0].libraryId === found.id, [s1.card && s1.card.needs && s1.card.needs.field, s2.error || s2.card]);
  const s3 = await propose('alex.r', 'propose_file_to_documents', { division: 'turf', job: 'Riverside Complex', folder: 'Photos', files: [{ library_id: found.id + 999 }] },
    { message: 'Photos', seen: [], thread: await newThread('alex.r') });
  ok('  an id never shown is still refused', !s3.card || s3.card.status !== 'proposed', s3.card);

  section('Copied bytes gone before the register, and a register cut after its insert');
  await quietHour();
  const van = await libDoc('alex.r', { filename: 'van1.png' });
  const pvan = await propose('alex.r', 'propose_attach_to_purchase_order', { po: 'PO-0122', files: [{ attached: 1 }] }, { message: 'attach this to PO-0122', attachments: [att(van)] });
  let once = true;
  handlerHook = (name, req) => (name === 'documents' && req.method === 'POST' && req.body && req.body.documentId && once ? (once = false, { status: 503, body: { error: 'down' } }) : undefined);
  const cv1 = await confirm('alex.r', ownCard(pvan));
  handlerHook = null;
  const fvan = (await itemRows(pvan.card.id))[0].result.file;
  S3.delete(fvan.ticket.storageKey);
  const cv2 = await confirm('alex.r', ownCard(pvan));
  ok('a copied file whose stored bytes are gone is copied again on Confirm again', cv1.statusCode === 503 && fvan.phase === 'copied'
    && cv2.statusCode === 200 && cv2.body.card.status === 'done' && S3.has(fvan.ticket.storageKey), [cv1.statusCode, fvan.phase, cv2.statusCode, cv2.body.card && cv2.body.card.result]);
  const half = await libDoc('alex.r', { filename: 'half.png' });
  const phalf = await propose('alex.r', 'propose_attach_to_purchase_order', { po: 'PO-0122', files: [{ attached: 1 }] }, { message: 'attach this to PO-0122', attachments: [att(half)] });
  handlerHook = async (name, req) => {
    if (name === 'documents' && req.method === 'POST' && req.body && req.body.documentId) {
      const bd = req.body;
      await q(`INSERT INTO project_documents (id, company_code, division, project_id, filename, storage_key, content_type, size_bytes, uploaded_by)
               VALUES ($1,$2,'turf','nf1',$3,$4,'image/png',$5,'alex.r')`, [bd.documentId, CO, bd.filename, bd.storageKey, bd.sizeBytes]);
      throw new Error('FUNCTION_INVOCATION_TIMEOUT');
    }
    return undefined;
  };
  const ch1 = await confirm('alex.r', ownCard(phalf));
  handlerHook = null;
  await q("UPDATE mathis_actions SET confirmed_at = NOW() - INTERVAL '2 hours', created_at = NOW() - INTERVAL '2 hours', finished_at = NOW() - INTERVAL '2 hours' WHERE id = $1", [phalf.card.id]);
  const sw = await call(sweepHandler, 'GET', '/api/cron/mathis-actions-sweep', null, null, { authorization: 'Bearer sweep-secret' });
  const hrow = await actionRow(phalf.card.id);
  const hlines = (hrow.card.result && hrow.card.result.lines) || [];
  ok('the sweep never calls a file with no links "filed": it is saved but not on the order, and nothing is filed', ch1.statusCode === 503
    && hrow.status === 'cancelled' && !hlines.some(l => /is filed/.test(l)) && hlines.some(l => /half\.png was saved but is not on PO-0122/.test(l)), [ch1.statusCode, hrow.status, hlines]);
  ok('  and the sweep counts the file card it cleaned up', sw.body && sw.body.released >= 1, sw.body);

  section('An interrupted card says which files are filed; a part-filed card links them');
  await quietHour();
  const i1 = await libDoc('alex.r', { filename: 'pair-one.png' });
  const i2 = await libDoc('alex.r', { filename: 'pair-two.png' });
  const pi = await propose('alex.r', 'propose_attach_to_purchase_order', { po: 'PO-0121', files: [{ attached: 1 }, { attached: 2 }] },
    { message: 'attach these to PO-0121', attachments: [att(i1), att(i2)] });
  let n2 = 0;
  handlerHook = (name, req) => (name === 'documents' && req.method === 'POST' && req.body && req.body.documentId && ++n2 === 2 ? { status: 500, body: { error: 'down' } } : undefined);
  const ci = await confirm('alex.r', ownCard(pi));
  handlerHook = null;
  const ir = ci.body.card && ci.body.card.result;
  ok('interrupted after the first file: which file is on PO-0121 and which is not, its link and the touched pages',
    ci.statusCode === 503 && ci.body.card.status === 'interrupted' && /pair-one\.png is filed on PO-0121/.test(flat(ir.lines))
      && /pair-two\.png is not filed/.test(flat(ir.lines)) && ir.files && ir.files[0].filed && !ir.files[1].filed
      && ir.links && ir.links.length === 1 && ir.links[0].poId === 'po121' && ir.touched && ir.touched.documentIds.length === 1
      && ci.body.card.files[0].filed === true && !ir.files[0].trash.offered, ir);
  const ci2 = await confirm('alex.r', ownCard(pi));
  ok('  Confirm again finishes both', ci2.body.card && ci2.body.card.status === 'done' && ci2.body.card.result.files.every(f => f.filed), ci2.body.card && ci2.body.card.result);
  await setRoles('casey.p', { turf: 'level2', paving: 'level2' });
  const t1 = await libDoc('casey.p', { filename: 'trio-one.png' });
  const t2 = await libDoc('casey.p', { filename: 'trio-two.png' });
  const pt = await propose('casey.p', 'propose_attach_to_purchase_order', { po: 'PO-0122', files: [{ attached: 1 }, { attached: 2 }] },
    { message: 'attach these to PO-0122', attachments: [att(t1), att(t2)] });
  let n3 = 0;
  handlerHook = async (name, req) => {
    if (name === 'documents' && req.method === 'POST' && req.body && req.body.documentId && ++n3 === 2) { await setRoles('casey.p', { turf: 'level1', paving: 'level1' }); }
    return undefined;
  };
  const cp = await confirm('casey.p', ownCard(pt));
  handlerHook = null;
  await setRoles('casey.p', { turf: 'level2', paving: 'level2' });
  const pr2 = cp.body.card && cp.body.card.result;
  const aft = ((cp.body.card && cp.body.card.sections) || []).find(sx => sx.key === 'afterwards');
  ok('a part-filed card links the file it filed (Open, with the order) and no longer promises all or nothing', cp.body.card && cp.body.card.status === 'partial'
    && pr2.links && pr2.links.length === 1 && pr2.links[0].poId === 'po122' && pr2.touched && pr2.touched.documentIds.length === 1
    && !(aft && aft.items.some(x => /All or nothing/.test(x))) && cp.body.card.allOrNothing === false, [cp.body.card && cp.body.card.status, pr2, aft]);

  section('Undo follows the file\'s own 24 hours');
  await quietHour();
  const u1 = await libDoc('jordan.m', { filename: 'late-one.png' });
  const u2 = await libDoc('jordan.m', { filename: 'late-two.png' });
  const pu = await propose('jordan.m', 'propose_attach_to_purchase_order', { po: 'PO-0122', files: [{ attached: 1 }, { attached: 2 }] },
    { message: 'attach these to PO-0122', attachments: [att(u1), att(u2)] });
  let n4 = 0;
  handlerHook = (name, req) => (name === 'documents' && req.method === 'POST' && req.body && req.body.documentId && ++n4 === 2 ? { status: 503, body: { error: 'down' } } : undefined);
  await confirm('jordan.m', ownCard(pu));
  handlerHook = null;
  // The first file was filed 25 hours ago (the attempt that stopped); Confirm again now.
  const first = (await itemRows(pu.card.id))[0];
  // The vault's upload time and the card's own record of it, both moved back.
  const shifted = (await q("UPDATE project_documents SET uploaded_at = uploaded_at - INTERVAL '25 hours' WHERE id = $1 RETURNING uploaded_at",
    [first.result.file.documentId]))[0].uploaded_at;
  await q(`UPDATE mathis_action_items SET result = jsonb_set(result, '{file,uploadedAt}', to_jsonb($3::text)) WHERE action_id = $1 AND seq = $2`,
    [pu.card.id, first.seq, new Date(shifted).toISOString()]);
  const cu = await confirm('jordan.m', ownCard(pu));
  const rf = cu.body.card && cu.body.card.result && cu.body.card.result.files;
  ok('a level 2\'s Undo is not offered for a file uploaded more than 24 hours ago, though the card just finished', cu.body.card && cu.body.card.status === 'done'
    && rf && !rf[0].trash.offered && rf[1].trash.offered, rf);
  const read = await act('GET', `/api/ai/mathis-actions?id=${pu.card.id}&thread=${pu.thread}`, null, 'jordan.m');
  ok('  and the card read again says the same', !read.body.card.result.files[0].trash.offered && read.body.card.result.files[1].trash.offered, read.body.card.result.files);

  section('Other readers never see the name of a file that was not filed');
  await quietHour();
  await libDoc('jordan.m', { filename: 'Hale-termination-letter.pdf', title: 'Hale termination letter', bytes: PDF('x'), text: 'x' });
  const pl = await propose('jordan.m', 'propose_attach_to_purchase_order', { po: 'PO-0120', files: [{ title: 'Hale termination letter' }] },
    { message: 'attach my Hale termination letter to PO-0120', attachments: [] });
  await cancel('jordan.m', ownCard(pl));
  const lg = await act('GET', '/api/ai/mathis-actions?log=division&division=turf', null, 'alex.r');
  const la = (lg.body.actions || []).find(a => a.id === (pl.card && pl.card.id));
  const lc = la && la.card;
  ok('the division log does not quote the asker\'s typed request when a file was not filed', pl.card && lc && !/Hale|termination/i.test(flat(lc))
    && /A filing request from jordan\.m/.test(lc.request), [pl.error || (pl.card && (pl.card.status + ' ' + (pl.card.needs ? pl.card.needs.question : ''))), lc && { request: lc.request, files: lc.files }]);

  section('A console that cannot draw a file card, and a cancel in progress');
  await quietHour();
  const oc = await libDoc('alex.r', { filename: 'old-tab.png' });
  const po = await propose('alex.r', 'propose_attach_to_purchase_order', { po: 'PO-0121', files: [{ attached: 1 }] }, { message: 'attach this to PO-0121', attachments: [att(oc)] });
  const before2 = (await docsOf('turf')).length;
  const co = await act('POST', '/api/ai/mathis-actions', { op: 'confirm', id: po.card.id, thread: po.thread, caps: null }, 'alex.r');
  ok('a confirm without caps:[\'files\'] (a tab from before m13) is refused, nothing filed, the card still open', co.statusCode === 409
    && /out of date/.test(co.body.error) && co.body.card.status === 'proposed' && (await docsOf('turf')).length === before2, [co.statusCode, co.body.error]);
  await q("UPDATE mathis_actions SET status = 'releasing' WHERE id = $1", [po.card.id]);
  const rl = await act('GET', `/api/ai/mathis-actions?id=${po.card.id}&thread=${po.thread}`, null, 'alex.r');
  ok('a file card being cancelled reads as releasing (drawn as cancelling), not as being saved', rl.body.card && rl.body.card.status === 'releasing', rl.body.card && rl.body.card.status);
  await q("UPDATE mathis_actions SET status = 'cancelled' WHERE id = $1", [po.card.id]);
}

// REGRESSION (file cards review, 2026-12-18). Folder upload makes repeated
// names routine: Jobs 2025/Receipts and Jobs 2026/Receipts. A file card
// could not use a folder whose name two readable folders share (an error
// nothing could answer), and two files of one name in them gave choice
// buttons that read the same.
async function sameNames() {
  section('Library folders and files of one name');
  await quietHour();
  const folder = async (owner, name, parentId, o = {}) => Number((await q(`INSERT INTO mathis_library_folders
      (company_code, parent_id, owner_id, owner_name, name, visibility, division, min_level)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
  [CO, parentId || null, IDS[owner], owner, name, o.visibility || 'private', o.division || null, o.minLevel || 'basic']))[0].id);
  const j25 = await folder('jordan.m', 'Jobs 2025');
  const j26 = await folder('jordan.m', 'Jobs 2026');
  const r25 = await folder('jordan.m', 'Receipts', j25);
  const r26 = await folder('jordan.m', 'Receipts', j26);
  const hidTop = await folder('sam.t', 'Hidden jobs');
  const hid = await folder('sam.t', 'Receipts', hidTop);
  const a25 = await libDoc('jordan.m', { filename: 'receipt-scan.png', folderId: r25 });
  const a26 = await libDoc('jordan.m', { filename: 'receipt-scan.png', folderId: r26 });
  await libDoc('sam.t', { filename: 'receipt-scan.png', folderId: hid });
  const where = { division: 'turf', job: 'Riverside Complex', folder: 'Photos' };

  const th = await newThread('jordan.m');
  const q1 = await propose('jordan.m', 'propose_file_to_documents', Object.assign({ files: [{ library_folder: 'Receipts' }] }, where),
    { message: 'file my Receipts folder in turf Riverside Complex Photos', thread: th });
  const n1 = q1.card && q1.card.needs;
  const labels = n1 ? n1.choices.map(c => c.label) : [];
  const values = n1 ? n1.choices.map(c => c.value) : [];
  ok('two readable folders named "Receipts": a question, one choice per folder, each by its place in the library',
    q1.card && q1.card.status === 'needs' && labels.join(' | ') === 'Jobs 2025 \u203a Receipts | Jobs 2026 \u203a Receipts'
      && values.join() === `folder #${r25},folder #${r26}`, q1.error || (q1.card && q1.card.needs));
  ok('  a folder this login cannot read is neither offered nor named', !values.includes(`folder #${hid}`)
    && !/Hidden/.test(JSON.stringify(q1.card || q1.error || '')), n1);
  const q2 = await propose('jordan.m', 'propose_file_to_documents', Object.assign({ files: [{ library_folder: `folder #${r26}` }] }, where),
    { message: `folder #${r26}`, thread: th });
  ok('  the button\'s answer ("folder #<id>") makes the card, with the 2026 file only', q2.card && q2.card.status === 'proposed'
    && q2.card.files.length === 1 && q2.card.files[0].libraryId === a26.id, q2.error || (q2.card && [q2.card.status, q2.card.files]));
  const q3 = await propose('jordan.m', 'propose_file_to_documents', Object.assign({ files: [{ library_folder: `folder #${r26}` }] }, where),
    { message: 'file my Receipts folder in turf Riverside Complex Photos' });
  ok('  a "folder #<id>" the user never sent (the model\'s own) picks nothing', !q3.card && /not a folder the user picked/.test(q3.error || ''), q3.error || q3.card);
  const q4 = await propose('jordan.m', 'propose_file_to_documents', Object.assign({ files: [{ library_folder: `folder #${hid}` }] }, where),
    { message: `folder #${hid}` });
  ok('  one typed for a folder this login cannot read files nothing from it and names nothing',
    !(q4.card && (q4.card.files || []).length) && !/Hidden|receipt-scan/.test(JSON.stringify(q4.card || q4.error || '')), q4.error || q4.card);
  const q5 = await propose('jordan.m', 'propose_file_to_documents', Object.assign({ files: [{ library_folder: 'Jobs 2026/Receipts' }] }, where),
    { message: 'file Jobs 2026/Receipts in turf Riverside Complex Photos' });
  ok('  a place typed ("Jobs 2026/Receipts") picks that folder', q5.card && q5.card.status === 'proposed'
    && q5.card.files.length === 1 && q5.card.files[0].libraryId === a26.id, q5.error || (q5.card && [q5.card.status, q5.card.needs]));
  const q6 = await propose('jordan.m', 'propose_file_to_documents', Object.assign({ files: [{ library_folder: 'Jobs 2025 \u203a Receipts' }] }, where),
    { message: 'file Jobs 2025 \u203a Receipts in turf Riverside Complex Photos' });
  ok('  and "Jobs 2025 \u203a Receipts", as the question writes it, the 2025 one', q6.card && q6.card.status === 'proposed'
    && q6.card.files[0].libraryId === a25.id, q6.error || (q6.card && [q6.card.status, q6.card.needs]));

  await quietHour();
  const f1 = await propose('jordan.m', 'propose_attach_to_purchase_order', { po: 'PO-0120', files: [{ title: 'receipt-scan.png' }] },
    { message: 'attach receipt-scan.png from my library to PO-0120' });
  const fl = f1.card && f1.card.needs ? f1.card.needs.choices.map(c => c.label) : [];
  ok('two files of one name in two "Receipts" folders: the choices read apart, by the folder\'s full path and the upload time',
    fl.length === 2 && new Set(fl).size === 2 && fl.some(l => /Jobs 2025 \u203a Receipts/.test(l)) && fl.some(l => /Jobs 2026 \u203a Receipts/.test(l))
      && fl.every(l => /\d{1,2}\/\d{1,2} \d{1,2}:\d{2} [AP]M/.test(l)) && !fl.some(l => /Hidden/.test(l)), fl);
  // Same folder, same minute: the size tells them apart.
  const s1 = await libDoc('jordan.m', { filename: 'twin.png', folderId: r26, bytes: PNG(2000) });
  const s2 = await libDoc('jordan.m', { filename: 'twin.png', folderId: r26, bytes: PNG(60000) });
  await q("UPDATE mathis_library_docs SET created_at = '2026-12-17T14:05:00Z' WHERE id = ANY($1::bigint[])", [[s1.id, s2.id]]);
  const f2 = await propose('jordan.m', 'propose_attach_to_purchase_order', { po: 'PO-0120', files: [{ title: 'twin.png' }] },
    { message: 'attach twin.png from my library to PO-0120' });
  const tl = f2.card && f2.card.needs ? f2.card.needs.choices.map(c => c.label) : [];
  ok('  two in one folder uploaded the same minute: the size as well, so they still read apart',
    tl.length === 2 && new Set(tl).size === 2 && tl.every(l => /12\/17 9:05 AM/.test(l) && /\d+ KB$/.test(l)), tl);
  // More files of one name than the buttons show.
  for (let i = 0; i < 7; i++) await libDoc('jordan.m', { filename: 'many.png', bytes: PNG(100 + i) });
  const f3 = await propose('jordan.m', 'propose_attach_to_purchase_order', { po: 'PO-0120', files: [{ title: 'many.png' }] },
    { message: 'attach many.png from my library to PO-0120' });
  const n3 = f3.card && f3.card.needs;
  ok('  seven of one name: five buttons, and the question says seven match and the five newest are shown',
    n3 && n3.choices.length === 5 && /7 files match; the 5 newest are shown/.test(n3.question), n3 || f3.error);

  // REGRESSION (file cards follow-ups F1/F2, 2026-12-18): two folders of
  // one name side by side. Folder upload makes a second "Fuel slips" beside
  // one shared more narrowly (folder-upload.js: "Made a second … because
  // the one there is shared more narrowly"), and nothing forbids two
  // siblings of one name. Both buttons read "Jobs 2027 › Fuel slips", the
  // same question came back when the user typed that place, and the model,
  // shown only the labels, could not tell them apart either; two files of
  // one name, one in each, read apart only by "#id".
  await quietHour();
  const j27 = await folder('alex.r', 'Jobs 2027', null, { visibility: 'company', minLevel: 'basic' });
  const mine1 = await folder('jordan.m', 'Fuel slips', j27);
  const shared1 = await folder('sam.t', 'Fuel slips', j27, { visibility: 'company', minLevel: 'basic' });
  const shared2 = await folder('casey.p', 'Fuel slips', j27, { visibility: 'company', minLevel: 'basic' });
  const mine2 = await folder('jordan.m', 'Fuel slips', j27);
  const fsWhere = { division: 'turf', job: 'Riverside Complex', folder: 'Photos' };
  const tw1 = await propose('jordan.m', 'propose_file_to_documents', Object.assign({ files: [{ library_folder: 'Fuel slips' }] }, fsWhere),
    { message: 'file my Fuel slips folder in turf Riverside Complex Photos' });
  const tc = tw1.card && tw1.card.needs ? tw1.card.needs.choices : [];
  const tl2 = tc.map(c => c.label);
  const labelOf = id => (tc.find(c => c.value === `folder #${id}`) || {}).label || '';
  ok('four sibling folders named "Fuel slips": one choice each, and no two labels the same',
    tc.length === 4 && new Set(tl2).size === tl2.length, tl2);
  ok('  told apart first by who can read each: "Only you" for the user\'s own, "Everyone in the company" for the shared',
    /^Jobs 2027 \u203a Fuel slips \u00b7 Only you\b/.test(labelOf(mine1)) && /^Jobs 2027 \u203a Fuel slips \u00b7 Everyone in the company/.test(labelOf(shared1)), tl2);
  ok('  then by who made it, where the reading is the same', /made by sam\.t$/.test(labelOf(shared1)) && /made by casey\.p$/.test(labelOf(shared2)), tl2);
  ok('  and by "folder #<id>" only where even that ties (two of the user\'s own)',
    labelOf(mine1).endsWith(`folder #${mine1}`) && labelOf(mine2).endsWith(`folder #${mine2}`) && !/folder #/.test(labelOf(shared1) + labelOf(shared2)), tl2);
  const mv = tw1.card ? preview.modelView(tw1.card) : String(tw1.error || '');
  const mvChoices = (/Choices: (.*)/.exec(mv) || [])[1] || '';
  ok('  the model, shown only the labels, sees four different ones', new Set(mvChoices.split(' | ')).size === 4, mv);
  const tw2 = await propose('jordan.m', 'propose_file_to_documents', Object.assign({ files: [{ library_folder: 'Jobs 2027 \u203a Fuel slips' }] }, fsWhere),
    { message: 'file Jobs 2027 \u203a Fuel slips in turf Riverside Complex Photos' });
  const tl3 = tw2.card && tw2.card.needs ? tw2.card.needs.choices.map(c => c.label) : [];
  ok('  the place typed names all four again: its buttons read apart too', tl3.length === 4 && new Set(tl3).size === 4, tl3);
  const sw1 = await libDoc('jordan.m', { filename: 'slip.png', folderId: mine1, bytes: PNG(5000) });
  const sw2 = await libDoc('jordan.m', { filename: 'slip.png', folderId: shared1, bytes: PNG(5000) });
  await q("UPDATE mathis_library_docs SET created_at = '2026-12-17T15:10:00Z' WHERE id = ANY($1::bigint[])", [[sw1.id, sw2.id]]);
  const sf = await propose('jordan.m', 'propose_attach_to_purchase_order', { po: 'PO-0120', files: [{ title: 'slip.png' }] },
    { message: 'attach slip.png from my library to PO-0120' });
  const sc = sf.card && sf.card.needs ? sf.card.needs.choices : [];
  const slOf = id => (sc.find(c => c.value === `file #${id}`) || {}).label || '';
  ok('two files of one name and size, one in each twin folder, added the same minute: told apart by the folder, not by "#id"',
    sc.length === 2 && new Set(sc.map(c => c.label)).size === 2 && /folder: Only you/.test(slOf(sw1.id)) && /folder: Everyone in the company/.test(slOf(sw2.id))
      && !sc.some(c => /#\d+$/.test(c.label)), sc.map(c => c.label));
}

async function chatTurn() {
  section('The chat turn');
  await quietHour();
  const CONSOLE = ['query', 'library', 'open', 'action'];
  const FILES = CONSOLE.concat(['files']);
  const d = await libDoc('alex.r', { filename: 'chat.png', text: 'A receipt.' });
  const scan = await libDoc('alex.r', { filename: 'scan.pdf', bytes: PDF('scan'), status: 'no_text' });
  const ask = async (body, user) => { sent.length = 0; callIndex = 0; return call(askHandler, 'POST', '/api/ai/mathis', Object.assign({ division: 'all', turnId: turnId(), today: TODAY }, body), user || 'alex.r'); };
  const offered = () => (sent[0] && sent[0].tools || []).map(t => t.name).filter(n => /^propose_/.test(n));
  script = () => ({ text: 'Noted.', stop: 'end_turn' });
  await ask({ message: 'attach this to PO-0120', renders: CONSOLE, attachments: [d.id] });
  ok('a console without \'files\' gets no file tools', !offered().some(n => /attach_to_purchase_order|file_to_documents/.test(n)), offered());
  const old = await ask({ message: 'attach this to PO-0120', renders: CONSOLE, attachments: [scan.id] });
  ok('  and a no-text scan is refused as before (no file-only stub)', old.statusCode === 409, [old.statusCode, old.body]);
  const r = await ask({ message: 'attach this to PO-0120', renders: FILES, attachments: [d.id] });
  ok('with \'files\': the file tools are offered', offered().includes('propose_attach_to_purchase_order') && offered().includes('propose_file_to_documents'), offered());
  const r2 = await ask({ message: 'attach this to PO-0120', renders: FILES, attachments: [scan.id] });
  const qtext = flat(sent[0] && sent[0].messages);
  ok('  a no-text scan comes as a file-only stub', r2.statusCode === 200 && /attached to be filed only/.test(qtext), [r2.statusCode, r2.body && r2.body.error]);
  await ask({ message: 'summarize this file', renders: FILES, attachments: [d.id] });
  ok('"summarize this file": no file tools', offered().length === 0, offered());
  await ask({ message: 'attach this to PO-0120', renders: FILES, attachments: [d.id] }, 'lee.k');
  ok('a level 1 is offered no file tools', offered().length === 0, offered());
  const thread = r.body.threadId;
  const m = await q("SELECT attachment_ids FROM mathis_messages WHERE thread_id = $1 AND role = 'user' ORDER BY id DESC LIMIT 1", [thread]);
  ok('D11: the question keeps the ids of the files it carried', m[0] && flat(m[0].attachment_ids) === flat([d.id]), m);
  // The earlier file, by its name.
  script = (body, i) => i === 0
    ? { tools: [{ name: 'propose_attach_to_purchase_order', input: { po: 'PO-0122', files: [{ earlier: 'chat' }] } }], stop: 'tool_use' }
    : { text: 'Ready.', stop: 'end_turn' };
  const r3 = await ask({ message: 'attach the chat file I sent earlier to PO-0122', renders: FILES, threadId: thread });
  ok('"the one I sent earlier" is found from the stored ids', r3.body.proposals && r3.body.proposals[0] && r3.body.proposals[0].status === 'proposed'
    && r3.body.proposals[0].files[0].libraryId === d.id, r3.body.proposals || r3.body);
  // T(A)-4 as the owner set it (26 December): two files sent earlier and
  // "attach it": Mathis asks which, a button a file, and the button answers it.
  const d2 = await libDoc('alex.r', { filename: 'second-receipt.png', text: 'Another receipt.' });
  script = () => ({ text: 'Got it.', stop: 'end_turn' });
  await ask({ message: 'here is another receipt', renders: FILES, attachments: [d2.id], threadId: thread });
  const attachIt = ref => (body, i) => (i === 0
    ? { tools: [{ name: 'propose_attach_to_purchase_order', input: { po: 'PO-0121', files: [ref] } }], stop: 'tool_use' }
    : { text: 'Ready.', stop: 'end_turn' });
  script = attachIt({ earlier: 'it' });
  const r4 = await ask({ message: 'attach it to PO-0121', renders: FILES, threadId: thread });
  const n4 = (r4.body.proposals || [])[0];
  ok('"attach it to PO-0121" with two files sent earlier: "Which of the files you sent earlier?", one button a file, newest first, no card',
    n4 && n4.status === 'needs' && n4.kind === 'po.attach' && n4.needs.question === 'Which of the files you sent earlier?'
      && flat(n4.needs.choices.map(c => [c.label, c.value])) === flat([['second-receipt.png', `file #${d2.id}`], ['chat.png', `file #${d.id}`]]), r4.body.proposals || r4.body);
  script = attachIt({ earlier: `file #${d.id}` });
  const r5 = await ask({ message: `file #${d.id}`, renders: FILES, threadId: thread });
  const c5 = (r5.body.proposals || [])[0];
  ok('  the button for chat.png: the card attaches that file to PO-0121', c5 && c5.status === 'proposed' && c5.kind === 'po.attach'
    && c5.files.length === 1 && c5.files[0].libraryId === d.id && /PO-0121/.test(c5.title), r5.body.proposals || r5.body);
  // The button says only which file: the order the request named stands when the model sends the file alone.
  script = attachIt({ earlier: 'it' });
  await ask({ message: 'attach it to PO-0121', renders: FILES, threadId: thread });
  script = (body, i) => (i === 0
    ? { tools: [{ name: 'propose_attach_to_purchase_order', input: { files: [{ earlier: `file #${d2.id}` }] } }], stop: 'tool_use' }
    : { text: 'Ready.', stop: 'end_turn' });
  const r6 = await ask({ message: `file #${d2.id}`, renders: FILES, threadId: thread });
  const c6 = (r6.body.proposals || [])[0];
  ok('  the button for second-receipt.png, the model sending only the file: the card still attaches it to PO-0121', c6 && c6.status === 'proposed'
    && c6.kind === 'po.attach' && c6.files.length === 1 && c6.files[0].libraryId === d2.id && /PO-0121/.test(c6.title), r6.body.proposals || r6.body);

  // A picture dropped or picked as it is, 9,000 px wide (under the byte
  // limit, so it would go as itself): the model refuses any image past 8,000
  // px a side, and the whole question with it (the owner, 2026-12-22). The
  // stand-in model here does as the API does: a 400 for that picture.
  const crc = b => { let c = 0xffffffff; for (const x of b) { c ^= x; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; } return (c ^ 0xffffffff) >>> 0; };
  const chunkOf = (type, data) => {
    const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const realPng = (w, h) => {
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunkOf('IHDR', ihdr), chunkOf('IEND', Buffer.alloc(0))]);
  };
  const big = await libDoc('alex.r', { filename: 'Big gate photo.png', title: 'Big gate photo', bytes: realPng(9000, 40), status: 'no_text' });
  const bigB64 = big.bytes.toString('base64');
  const handedBig = body => JSON.stringify(body.messages || []).includes(bigB64);
  script = body => {
    if (handedBig(body)) { const e = new Error('400 invalid_request_error: image dimensions exceed max allowed size: 8000 pixels'); e.status = 400; throw e; }
    return { text: 'That picture is too big for me to see.', stop: 'end_turn' };
  };
  const noFiles = await ask({ message: 'what is in this picture?', renders: CONSOLE, attachments: [big.id] });
  ok('a 9,000 x 40 picture with no text, asked without \'files\' (the floating panel): refused 409 with the sentence saying why, before any model call',
    noFiles.statusCode === 409 && noFiles.body && noFiles.body.error === '"Big gate photo" is 9,000 \u00d7 40 pixels: too big for Mathis to look at (8,000 pixels wide or tall at most), '
      + 'and no text could be read from it, so the question was not sent. It is still in your library. Attach a smaller copy instead.' && sent.length === 0,
    [noFiles.statusCode, noFiles.body && noFiles.body.error, sent.length]);
  const withFiles = await ask({ message: 'what is in this picture?', renders: FILES, attachments: [big.id] });
  const blocks = (sent[0] && sent[0].messages || []).flatMap(m => (Array.isArray(m.content) ? m.content : []));
  const words = flat(sent[0] && sent[0].messages);
  ok('  with \'files\' (the Mathis page): answered (not "could not answer"), the model handed no picture, only the note of its size',
    withFiles.statusCode === 200 && sent.length >= 1 && !sent.some(handedBig) && !blocks.some(b => b && b.type === 'image')
      && words.includes('This picture is 9,000 \u00d7 40 pixels: too big to be shown to you (8,000 pixels wide or tall at most), and no text could be read from it.')
      && /attached to be filed only/.test(words), [withFiles.statusCode, withFiles.body && withFiles.body.error, sent.length]);
  script = null;
}

(async () => {
  try {
    await setUp();
    await seedOrders();
    await basics();
    await carveOut();
    await levelsAndSources();
    await stuckAndResume();
    await staleAfterPartial();
    await divisionLogRedaction();
    await replayAndRaces();
    await multiFileFailures();
    await takeBacks();
    await refusalsAtConfirm();
    await budget();
    await sweepFiles();
    await moreChecks();
    await reviewFindings();
    await sameNames();
    await chatTurn();
  } catch (err) {
    failed++;
    console.error('\nCRASH', err && err.stack);
  } finally {
    try { await cleanUp(); } catch (e) { console.error('cleanup failed', e.message); }
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
