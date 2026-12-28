#!/usr/bin/env node
'use strict';
/**
 * docs8 B: more places for a chat file, against a real Postgres: a library
 * folder with who can read it (library.file), the Safety Center
 * (safety.document.post) and the report logo (branding.logo).
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-mathis-places-sql.js
 *      (schema applied: auth-schema.sql then neon-schema.sql)
 *
 * Driven through the real handlers, in-process: api/ai/mathis-actions.js
 * (confirm, cancel, undo), api/document-upload-url.js and
 * api/safety-documents.js (the Safety Center's upload steps, signed in as the
 * user), api/company/branding.js, api/ai/mathis-library.js (the Library
 * drawer), the sweep, and api/ai/mathis.js with a stand-in model. The neon
 * driver is swapped for this pool; object storage is an in-memory S3 behind
 * global.fetch. Nothing reaches the network.
 *
 * Covers T(B)-1 to T(B)-9 and T1-T9 for the three kinds: the library's
 * levels and the library-or-Documents question; the tick box on the row
 * path; a Safety Center post byte for byte, landed and kept by the sweep, and
 * its Undo (the archive card); the logo and its Undo, exact; the branding
 * text card refused after a logo-only change; the refusals in the pages' own
 * words; a file the asker cannot read; the folder rules; another person's
 * file and a made file; the old console; Quarry, purchasing and Trucking; and
 * the existing readers of the touched tables. The review (FI) parts: a
 * level that is not one of the three asked until a button settles it; a
 * name never read as a level; a made file kept private; a folder narrowed or
 * widened before Confirm refused as changed; the Documents tool's sharing
 * words kept on its way to a library folder; the change logs naming no
 * private file; the old tab's refusal sent without the card; the logo run's
 * and Undo's re-checks; the Safety Center's announce and Undo; and the files
 * lines for the new places. Q19: "share this with Paving, level 1 and up"
 * with a file attached offers the library filing card alone, prefilled from
 * the typed words, refused at a login without Paving, and its Confirm files
 * it so. Its review: another request in the same message keeps its tools,
 * make words and the made file are never read as sharing, an old console
 * keeps its answer, the file named in the words, the words the library has
 * no level for, the level question's answer, a level lowered before Confirm,
 * two files, the card's words, a file already shared, and two earlier files:
 * "share it" there asks "Which of the files you sent earlier?" with a button
 * a file (the owner's call, 26 December), and the button's answer makes the
 * card with the request's words; every line under Afterwards on the library
 * card ends with a full stop.
 * Every name here is made up.
 */

const path   = require('path');
const crypto = require('crypto');
const Module = require('module');
const { Pool } = require('pg');

const ROOT = path.resolve(__dirname, '..');
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'mathis-places-secret';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://stub/neondb';
process.env.ANTHROPIC_API_KEY = 'sk-ant-test-stub';
process.env.CRON_SECRET = 'sweep-secret';
process.env.S3_ENDPOINT = 'https://acct.r2.cloudflarestorage.com';
process.env.S3_BUCKET = 'fct-test';
process.env.S3_ACCESS_KEY_ID = 'test';
process.env.S3_SECRET_ACCESS_KEY = 'test';
delete process.env.S3_MAX_UPLOAD_BYTES;

const pool = new Pool({ connectionString: URL_, max: 10 });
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

// ── Spies on the handlers invoke() runs ─────────────────────────────────────
const calls = [];
let handlerHook = null;
const REAL = {};
function spy(rel) {
  const p = path.join(ROOT, rel);
  const real = require(p);
  const name = rel.replace(/^api\//, '').replace(/\.js$/, '');
  REAL[name] = real;
  const wrapped = async (req, res) => {
    calls.push({ name, method: req.method, query: Object.assign({}, req.query), body: req.body && typeof req.body === 'object' ? Object.assign({}, req.body) : req.body });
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
spy('api/safety-documents.js');
spy('api/company/branding.js');

const jwt        = require('jsonwebtoken');
const auth       = require(path.join(ROOT, 'api/lib/auth.js'));
const mctx       = require(path.join(ROOT, 'api/lib/mathis-context.js'));
const actions    = require(path.join(ROOT, 'api/lib/mathis-actions'));
const execute    = require(path.join(ROOT, 'api/lib/mathis-actions/execute.js'));
const actHandler = require(path.join(ROOT, 'api/ai/mathis-actions.js'));
const askHandler = require(path.join(ROOT, 'api/ai/mathis.js'));
const libHandler = require(path.join(ROOT, 'api/ai/mathis-library.js'));
const safetyHandler = require(path.join(ROOT, 'api/safety-documents.js'));
const brandHandler = require(path.join(ROOT, 'api/company/branding.js'));
const sweepHandler = require(path.join(ROOT, 'api/cron/mathis-actions-sweep.js'));

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 900) : '')); }
};
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
const section = t => console.log('\n' + t);
const flat = o => JSON.stringify(o);
const pool_sql = makeSql(pool);

const CO = 'PLACESCO';
const TOKENS = {};
const IDS = {};
const TODAY = '2026-12-23';
const NEW_CAPS = ['files', 'multi', 'places'];
const OLD_CAPS = ['files', 'multi'];

async function cleanUp() {
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM document_links WHERE document_id IN (SELECT id FROM project_documents WHERE company_code = $1)', [CO]);
  await q('DELETE FROM document_audit_log WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM project_documents WHERE company_code = $1', [CO]);
  await q('DELETE FROM project_folders WHERE company_code = $1', [CO]);
  await q('DELETE FROM safety_signatures WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM safety_documents WHERE company_code = $1', [CO]);
  await q('DELETE FROM company_branding WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_action_items WHERE action_id IN (SELECT id FROM mathis_actions WHERE company_code = $1)', [CO]);
  await q('DELETE FROM mathis_action_log WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_actions WHERE company_code = $1', [CO]);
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

// Made-up logins, one per rule.
const PEOPLE = {
  'boss.a':     { role: 'admin', roles: { turf: 'admin', paving: 'admin' } },             // a company admin
  'boss.b':     { role: 'admin', roles: { turf: 'admin' } },                              // another company admin (reads the company log)
  'pave.three': { roles: { paving: 'level3', turf: 'level1' } },
  'pave.two':   { roles: { paving: 'level2' } },
  'turf.three': { roles: { turf: 'level3' } },                                           // no safety grant
  'pave.admin': { roles: { paving: 'admin', turf: 'level1' } },                          // a division admin, not a company admin (the account role is the Turf one)
  'safe.sup':   { roles: { turf: 'level3', safety: 'level3' } },                         // a safety supervisor
  'col.lee':    { roles: { turf: 'level3', safety: 'admin' } },                          // a colleague who owns files
  'quarry.two': { roles: { quarry: 'level2' } },
  'truck.two':  { roles: { trucking: 'level2' } },
};

function token(username, p) {
  return jwt.sign({ userId: IDS[username], username, name: username, companyCode: CO, role: p.role || 'level1',
    divisionRoles: p.roles || undefined, isPlatformAdmin: false }, process.env.JWT_SECRET);
}

async function setUp() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Places Co', '{turf,paving,quarry,trucking,purchase_orders,safety}')", [CO]);
  for (const [username, p] of Object.entries(PEOPLE)) {
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
                         VALUES ($1, $2, 'x', $3, $4, false) RETURNING id`, [username, CO, p.role || 'level1', JSON.stringify(p.roles)]))[0].id;
    IDS[username] = id;
    TOKENS[username] = token(username, p);
  }
  const blob = (k, v) => q('INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb)', [`${CO}:${k}`, JSON.stringify(v)]);
  await blob('fct_paving_projects_index', ['hc']);
  await blob('fct_paving_project_hc', { id: 'hc', 'project-name': 'Hillcrest Lot', 'job-number': '25-201',
    bidItems: [{ cost_code: '04-100', sub_code: '', description: 'Asphalt' }] });
  await blob('fct_paving_lists', { suppliers: [], employees: [] });
  await blob('fct_projects_index', ['rv']);
  await blob('fct_project_rv', { id: 'rv', 'project-name': 'Riverside Complex', 'job-number': '24-118', bidItems: [] });
  await blob('fct_lists', { suppliers: [], employees: [] });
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
// This build's console sends caps ['files', 'multi', 'places'] with every POST; OLD_CAPS is a tab from before.
const act = (body, as, caps) => call(actHandler, 'POST', '/api/ai/mathis-actions', Object.assign({ caps: caps || NEW_CAPS }, body), as);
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
    multi: true, places: o.places !== false,
  }, tool, input);
  return Object.assign(out, { thread });
}
const own = p => Object.assign({}, p.card, { thread: p.thread });
// With no card (the code before this change has no such tool), each answers nothing, so its checks fail and the run goes on.
const NONE = { statusCode: 0, body: {} };
const confirm = (user, p, extra, caps) => (p && p.card ? act(Object.assign({ op: 'confirm', id: p.card.id, thread: p.thread }, extra || {}), user, caps) : Promise.resolve(NONE));
const cancel = (user, p, caps) => (p && p.card ? act({ op: 'cancel', id: p.card.id, thread: p.thread }, user, caps) : Promise.resolve(NONE));
const undo = (user, p, extra, caps) => (p && p.card ? act(Object.assign({ op: 'undo', id: p.card.id, thread: p.thread, today: TODAY }, extra || {}), user, caps) : Promise.resolve(NONE));
async function actionRow(id) { return (await q('SELECT * FROM mathis_actions WHERE id = $1', [id]))[0]; }
async function logOf(id) { return q('SELECT event, seq, detail FROM mathis_action_log WHERE action_id = $1 ORDER BY id', [id]); }
async function docRow(id) { return (await q('SELECT * FROM mathis_library_docs WHERE id = $1', [id]))[0]; }
const sweep = () => call(sweepHandler, 'GET', '/api/cron/mathis-actions-sweep', null, null, { authorization: 'Bearer sweep-secret' });

// ── Files in the library (invented, round data) ─────────────────────────────
const PDF = text => Buffer.from(`%PDF-1.4\n% ${text}\n${'0'.repeat(300)}\n%%EOF\n`);
function pngOf(w, h, pad) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0); return Buffer.concat([len, Buffer.from(type, 'latin1'), data, Buffer.alloc(4)]); };
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', crypto.randomBytes(pad || 400)), chunk('IEND', Buffer.alloc(0))]);
}
const CT = { png: 'image/png', pdf: 'application/pdf', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', svg: 'image/svg+xml' };
async function libDoc(owner, o) {
  const bytes = o.bytes || pngOf(400, 200);
  const ext = (/\.([a-z]+)$/i.exec(o.filename) || [])[1] || 'png';
  const r = await q(`INSERT INTO mathis_library_docs (company_code, owner_id, owner_name, visibility, division, min_level, title, filename,
                       content_type, kind, size_bytes, sha256, part_count, status, made_from_tier, text_chars, folder_id)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 1, $13, $14, 0, $15) RETURNING id`,
  [CO, IDS[owner], owner, o.visibility || 'private', o.division || null, o.minLevel || 'basic', o.title || o.filename, o.filename,
    o.contentType || CT[ext.toLowerCase()] || 'image/png', ext === 'pdf' ? 'pdf' : ext === 'docx' ? 'docx' : 'image', bytes.length,
    crypto.createHash('sha256').update(bytes).digest('hex'), o.status || 'ready', o.madeFromTier || null, o.folderId || null]);
  const id = Number(r[0].id);
  await q('INSERT INTO mathis_library_parts (doc_id, company_code, part_no, bytes) VALUES ($1, $2, 0, $3)', [id, CO, bytes]);
  return { id, bytes };
}
async function libFolder(owner, name, o = {}) {
  const r = await q(`INSERT INTO mathis_library_folders (company_code, parent_id, owner_id, owner_name, name, visibility, division, min_level)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
  [CO, o.parentId || null, IDS[owner], owner, name, o.visibility || 'private', o.division || null, o.minLevel || 'basic']);
  return Number(r[0].id);
}
const att = (d, title) => ({ id: d.id, title: title || 'file', text: '' });

// ── The suites ──────────────────────────────────────────────────────────────

async function libraryLevels() {
  section('T(B)-1: the library\'s levels, and the library or a job\'s Documents');
  const specs = await libFolder('pave.three', 'Specs', { visibility: 'division', division: 'paving', minLevel: 'basic' });
  const d1 = await libDoc('pave.three', { filename: 'base-course-spec.pdf', bytes: PDF('base course spec one') });
  const M1 = 'put this in my library, in the Specs folder, shared with Paving level 2';
  const p1 = await propose('pave.three', 'propose_library_filing', { file: { attached: 1 }, folder: 'Specs', who: 'division', division: 'Paving', level: 'level 2' },
    { message: M1, attachments: [att(d1, 'base-course-spec.pdf')] });
  ok('"... shared with Paving level 2": one question, two buttons, and no card', p1.card && p1.card.status === 'needs' && p1.card.needs.field === 'level'
    && flat(p1.card.needs.choices.map(c => c.label)) === flat(['level 1 and up', 'level 3 and admins only']), p1.error || p1.card);
  ok('  nothing is filed while it asks', (await docRow(d1.id)).visibility === 'private');
  const p1b = await propose('pave.three', 'propose_library_filing', { file: { attached: 1 }, folder: 'Specs', who: 'division', division: 'Paving', level: 'level 1 and up' },
    { message: 'level 1 and up', thread: p1.thread });
  ok('  the answer "level 1 and up" makes the card: Paving, level 1 and up, in Specs, with the tick box', p1b.card && p1b.card.status === 'proposed'
    && p1b.card.kind === 'library.file' && /Everyone in Paving, level 1 and up/.test(flat(p1b.card.blocks)) && /Specs/.test(flat(p1b.card.blocks))
    && p1b.card.ack && p1b.card.ack.key === 'audience' && /Everyone in Paving, level 1 and up, and Mathis when any of them asks/.test(p1b.card.ack.label), p1b.error || p1b.card);
  await cancel('pave.three', p1b);
  const p2 = await propose('pave.three', 'propose_library_filing', { file: { attached: 1 }, folder: 'Specs', who: 'division', division: 'Paving', level: 'level 3' },
    { message: 'put this in my library, in the Specs folder, shared with Paving level 3', attachments: [att(d1)] });
  ok('"... shared with Paving level 3": the card at once (level 3 and admins only), with the tick box, no question', p2.card && p2.card.status === 'proposed'
    && /Everyone in Paving, level 3 and admins only/.test(flat(p2.card.blocks)) && p2.card.ack, p2.error || p2.card);
  const d2 = await libDoc('pave.two', { filename: 'two-spec.pdf', bytes: PDF('two spec') });
  const p3 = await propose('pave.two', 'propose_library_filing', { file: { attached: 1 }, who: 'division', division: 'Paving', level: 'level 2' },
    { message: 'share this with Paving level 2', attachments: [att(d2)] });
  ok('a Paving level 2 is asked too, with no "level 3 and admins only" button', p3.card && p3.card.status === 'needs'
    && flat(p3.card.needs.choices.map(c => c.label)) === flat(['level 1 and up']), p3.error || p3.card);

  // The library or a job's Documents, by the words (docs.file's tool, a console that claims 'places').
  const d3 = await libDoc('pave.three', { filename: 'curb-detail.pdf', bytes: PDF('curb detail') });
  const r1 = await propose('pave.three', 'propose_file_to_documents', { files: [{ attached: 1 }], folder: 'Specs' },
    { message: 'put this in my Specs folder', attachments: [att(d3)] });
  ok('"put this in my Specs folder", no job named, a library folder Specs: library.file', r1.card && r1.card.kind === 'library.file', r1.error || r1.card);
  const r2 = await propose('pave.three', 'propose_file_to_documents', { files: [{ attached: 1 }], folder: 'Specs', job: 'Hillcrest Lot' },
    { message: 'put this in Hillcrest Lot\'s Specs folder', attachments: [att(d3)] });
  ok('  with a job named: a job\'s Documents (docs.file)', r2.card && r2.card.kind === 'docs.file', r2.error || r2.card);
  const r0 = await propose('pave.three', 'propose_file_to_documents', { files: [{ attached: 1 }], folder: 'Specs' },
    { message: 'put this in my Specs folder', attachments: [att(d3)], places: false });
  ok('  an older console (no \'places\'): a job\'s Documents, as at ref', r0.card && r0.card.kind === 'docs.file', r0.error || r0.card);
  await q("INSERT INTO project_folders (id, company_code, division, project_id, name, kind) VALUES ('pf-specs', $1, 'paving', 'hc', 'Specs', 'user')", [CO]);
  const r3 = await propose('pave.three', 'propose_file_to_documents', { files: [{ attached: 1 }], folder: 'Specs' },
    { message: 'put this in my Specs folder', attachments: [att(d3)] });
  ok('  both a library folder and a job\'s Documents folder "Specs", no job named: one question, two buttons (B-9)', r3.card && r3.card.status === 'needs'
    && r3.card.needs.field === 'place' && flat(r3.card.needs.choices.map(c => c.value)) === flat(['My library folder Specs', 'A job\'s Documents folder']), r3.error || r3.card);
  const r4 = await propose('pave.three', 'propose_file_to_documents', { files: [{ attached: 1 }], folder: 'Specs' },
    { message: 'My library folder Specs', thread: r3.thread });
  ok('  "My library folder Specs" pressed: the library card', r4.card && r4.card.kind === 'library.file' && r4.card.status === 'proposed', r4.error || r4.card);
  const r5 = await propose('pave.three', 'propose_file_to_documents', { files: [{ attached: 1 }], folder: 'Specs' },
    { message: 'A job\'s Documents folder', thread: r3.thread });
  ok('  "A job\'s Documents folder" pressed: a job\'s Documents (docs.file)', r5.card && r5.card.kind === 'docs.file', r5.error || r5.card);
  const r6 = await propose('pave.three', 'propose_library_filing', { file: { attached: 1 } }, { message: 'save this to my library', attachments: [att(d3)] });
  ok('"save this to my library" for a chat upload: no card; already in the library, Only me', !r6.card && /already in your library: Only me/.test(r6.error || ''), r6);
  return { specs, p2, d1 };
}

async function libraryConfirm(ctx) {
  section('T(B)-ack, T3, T5, T6: the library card at Confirm and Undo');
  const { p2, d1, specs } = ctx;
  const no = await confirm('pave.three', p2);
  ok('a widening card without the tick is refused at Confirm, nothing written (T(B)-ack)', no.statusCode === 400 && /Tick the box/.test(no.body.error)
    && (await docRow(d1.id)).visibility === 'private' && (await actionRow(p2.card.id)).status === 'proposed', [no.statusCode, no.body]);
  const yes = await confirm('pave.three', p2, { acks: ['audience'] });
  const after = await docRow(d1.id);
  ok('ticked: done, and the file is exactly as the card said (Paving, level 3 and admins only, in Specs)', yes.statusCode === 200 && yes.body.card.status === 'done'
    && after.visibility === 'division' && after.division === 'paving' && after.min_level === 'full' && Number(after.folder_id) === specs, [yes.statusCode, yes.body, after]);
  ok('  the done card announces the library ({ kind: lib })', yes.body.card.result && yes.body.card.result.touched && yes.body.card.result.touched.kind === 'lib'
    && flat(yes.body.card.result.touched.ids) === flat([String(d1.id)]), yes.body.card.result);
  const again = await confirm('pave.three', p2, { acks: ['audience'] });
  const execs = (await logOf(p2.card.id)).filter(e => e.event === 'executed').length;
  ok('T5: Confirm sent again answers the done card and writes nothing more', again.statusCode === 200 && again.body.card.status === 'done' && execs === 1, [again.statusCode, execs]);
  // A reused turn: the same card, one row.
  const d4 = await libDoc('pave.three', { filename: 'joint-detail.pdf', bytes: PDF('joint detail') });
  const t = turnId();
  const thread = await newThread('pave.three');
  const a1 = await propose('pave.three', 'propose_library_filing', { file: { attached: 1 }, who: 'division', division: 'Paving', level: 'level 1' },
    { message: 'share this with Paving level 1', attachments: [att(d4)], turnId: t, thread });
  const a2 = await propose('pave.three', 'propose_library_filing', { file: { attached: 1 }, who: 'division', division: 'Paving', level: 'level 1' },
    { message: 'share this with Paving level 1', attachments: [att(d4)], turnId: t, thread });
  const rows = await q("SELECT id FROM mathis_actions WHERE company_code = $1 AND turn_id = $2", [CO, t]);
  ok('T5: the same turn sent again gets the same card, and one row', a1.card && a2.card && a1.card.id === a2.card.id && rows.length === 1, [a1.card && a1.card.id, a2.card && a2.card.id, rows.length]);
  const [c1, c2] = await Promise.all([confirm('pave.three', a1, { acks: ['audience'] }), confirm('pave.three', a1, { acks: ['audience'] })]);
  const ex2 = (await logOf(a1.card.id)).filter(e => e.event === 'executed').length;
  ok('T5: two Confirms at once: one change', ex2 === 1 && [c1, c2].some(x => x.body.card && x.body.card.status === 'done'), [c1.statusCode, c2.statusCode, ex2]);

  // Undo: back exactly as it was, only while unchanged, for 24 hours.
  const u = await undo('pave.three', p2);
  ok('T6: Undo makes a card that puts it back (private, out of the folder)', u.statusCode === 200 && u.body.card && u.body.card.kind === 'library.file'
    && u.body.card.undoOf === p2.card.id && /Only me/.test(flat(u.body.card.blocks)) && /Top of your library/.test(flat(u.body.card.blocks)) && !u.body.card.ack, [u.statusCode, u.body]);
  const uc = await act({ op: 'confirm', id: u.body.card.id, thread: p2.thread }, 'pave.three');
  const back = await docRow(d1.id);
  ok('  confirmed: the file is private and at the top again', uc.statusCode === 200 && uc.body.card.status === 'done' && back.visibility === 'private'
    && back.folder_id == null, [uc.statusCode, uc.body, back]);
  const u2 = await undo('pave.three', a1);
  await q("UPDATE mathis_library_docs SET title = 'Joint Detail (rev 2)', updated_at = NOW() WHERE id = $1", [d4.id]);
  const u3 = await act({ op: 'confirm', id: u2.body.card.id, thread: a1.thread }, 'pave.three');
  ok('T6/T4: a file changed since the Undo card was made: stale, nothing written', u3.statusCode === 409 && (await docRow(d4.id)).visibility === 'division', [u3.statusCode, u3.body]);
  const u4 = await undo('pave.three', a1);
  ok('T6: Undo is refused once the file changed since', u4.statusCode === 409 && /changed since/.test(u4.body.error), [u4.statusCode, u4.body]);
  await q("UPDATE mathis_actions SET finished_at = NOW() - INTERVAL '25 hours' WHERE id = $1", [p2.card.id]);
  const u5 = await undo('pave.three', p2);
  ok('T6: and after 24 hours', u5.statusCode === 409 && /24 hours/.test(u5.body.error), [u5.statusCode, u5.body]);
  // Stale at Confirm: someone re-filed it in the drawer after the card was made.
  const d5 = await libDoc('pave.three', { filename: 'grade-plan.pdf', bytes: PDF('grade plan') });
  const s1 = await propose('pave.three', 'propose_library_filing', { file: { attached: 1 }, who: 'division', division: 'Paving', level: 'level 3' },
    { message: 'share this with Paving level 3', attachments: [att(d5)] });
  await q("UPDATE mathis_library_docs SET title = 'Grade Plan B', updated_at = NOW() WHERE id = $1", [d5.id]);
  const s2 = await confirm('pave.three', s1, { acks: ['audience'] });
  ok('T4: changed since the card was made: stale, nothing written', s2.statusCode === 409 && (await docRow(d5.id)).visibility === 'private', [s2.statusCode, s2.body]);
}

async function libraryFolders() {
  section('T(B)-7: never wider than its folder; out of a narrower folder only by who could file it there');
  const narrow = await libFolder('pave.three', 'Narrow', { visibility: 'division', division: 'paving', minLevel: 'full' });
  const d = await libDoc('pave.three', { filename: 'narrow-note.pdf', bytes: PDF('narrow note'), visibility: 'division', division: 'paving', minLevel: 'full', folderId: narrow });
  const p = await propose('pave.three', 'propose_library_filing', { file: { library_id: d.id }, who: 'division', division: 'Paving', level: 'level 1' },
    { message: 'share narrow-note.pdf with Paving level 1', seen: [d.id] });
  ok('a filing wider than its folder: the builder refuses in the library\'s words', !p.card
    && /A file in this folder can be no more open than the folder \(Paving — level 3 and admins only\)/.test(p.error || ''), p);
  const board = await libFolder('boss.a', 'Board', { visibility: 'company', minLevel: 'full' });
  const e = await libDoc('pave.three', { filename: 'board-memo.pdf', bytes: PDF('board memo'), visibility: 'company', minLevel: 'full', folderId: board });
  const m = await propose('pave.three', 'propose_library_filing', { file: { library_id: e.id }, folder: 'top' },
    { message: 'move board-memo.pdf to the top of my library', seen: [e.id] });
  ok('out of a narrower folder by a login who could not file it there: refused in the library\'s words', !m.card
    && /You can't move this out of its folder: it would become visible to more people than you can share with/.test(m.error || ''), m);
  const n = await propose('pave.three', 'propose_library_filing', { file: { library_id: d.id }, folder: 'Nowhere Folder' },
    { message: 'move narrow-note.pdf to Nowhere Folder', seen: [d.id] });
  ok('a folder this login cannot read is not named', !n.card && /No library folder of that name is one you can read/.test(n.error || ''), n);
  const only = await propose('pave.three', 'propose_library_filing', { file: { library_id: e.id }, who: 'only_me' },
    { message: 'make board-memo.pdf only me', seen: [e.id] });
  ok('only the person who uploaded it can make it private: the owner here may (no refusal on that rule)', !/Only the person who uploaded/.test(only.error || ''), only);
  const colDoc = await libDoc('col.lee', { filename: 'crew-list.pdf', bytes: PDF('crew list'), visibility: 'division', division: 'turf', minLevel: 'basic' });
  const notOwner = await propose('turf.three', 'propose_library_filing', { file: { library_id: colDoc.id }, who: 'only_me' },
    { message: 'make crew-list.pdf only me', seen: [colDoc.id] });
  ok('  someone else\'s file: "Only the person who uploaded a document can make it private."', !notOwner.card
    && /Only the person who uploaded a document can make it private/.test(notOwner.error || ''), notOwner);
  const reader = await propose('safe.sup', 'propose_library_filing', { file: { library_id: colDoc.id }, who: 'division', division: 'Turf', level: 'level 3' },
    { message: 'make crew-list.pdf Turf level 3', seen: [colDoc.id] });
  ok('a Turf level 3 manages a Turf file (the drawer\'s rule) and may narrow it', reader.card && reader.card.status === 'proposed' && !reader.card.ack, reader.error || reader.card);
  const l1 = await libDoc('pave.three', { filename: 'level-one.pdf', bytes: PDF('level one') });
  const sales = await propose('pave.three', 'propose_library_filing', { file: { attached: 1 }, who: 'division', division: 'Turf', level: 'level 3' },
    { message: 'share this with Turf level 3', attachments: [att(l1)] });
  ok('a level above the asker\'s own there: the library\'s words', !sales.card && /You can only file a document in Turf Management for levels you hold there yourself/.test(sales.error || ''), sales);
}

async function safetyPost() {
  section('T(B)-2: a Safety Center post');
  const d = await libDoc('safe.sup', { filename: 'ladder-talk.pdf', bytes: PDF('ladder talk for the crew') });
  const M = 'post this PDF to the Safety Center for the week of 1/4, titled Ladder Safety';
  const p = await propose('safe.sup', 'propose_safety_document', { file: { attached: 1 }, title: 'Ladder Safety', week: 'week of 1/4' },
    { message: M, attachments: [att(d, 'ladder-talk.pdf')] });
  ok('a card: the file, its title and its week', p.card && p.card.status === 'proposed' && p.card.kind === 'safety.document.post'
    && /Ladder Safety/.test(p.card.title) && /Week of Jan 4, 2027/.test(flat(p.card.blocks)) && Array.isArray(p.card.files) && p.card.files.length === 1, p.error || p.card);
  ok('  no tick box for the asker\'s own private upload', !p.card.ack);
  ok('  no money anywhere on it', !/\$|cost|price|amount/i.test(flat(p.card)));
  calls.length = 0;
  const c = await confirm('safe.sup', p);
  const row = (await q('SELECT * FROM safety_documents WHERE company_code = $1 AND title = $2', [CO, 'Ladder Safety']))[0];
  ok('confirmed: done, one safety document for the week of 2027-01-04', c.statusCode === 200 && c.body.card.status === 'done' && row
    && new Date(row.week_of).toISOString().slice(0, 10) === '2027-01-04' && row.uploaded_by === 'safe.sup', [c.statusCode, c.body && c.body.card && c.body.card.status, row]);
  const obj = row && S3.get(row.storage_key);
  ok('T3: the stored object equals the library file, byte for byte', obj && Buffer.compare(obj.body, d.bytes) === 0, obj && obj.body.length);
  ok('  through the Safety Center\'s own steps (upload URL, then its POST), never the documents handler', calls.some(x => x.name === 'safety-documents' && x.method === 'POST')
    && calls.some(x => x.name === 'document-upload-url' && x.query.division === 'safety') && !calls.some(x => x.name === 'documents'), calls.map(x => [x.name, x.method]));
  ok('  the done card says where, links the Safety Center, and announces safety-doc', c.body.card.result && c.body.card.result.link
    && c.body.card.result.link.href === 'safety.html' && c.body.card.result.touched && c.body.card.result.touched.kind === 'safety-doc', c.body.card.result);
  const listed = await call(safetyHandler, 'GET', '/api/safety-documents', null, 'turf.three');
  ok('T9: the Safety Center\'s own list shows it (a login with no grant is refused as before)', listed.statusCode === 403, [listed.statusCode]);
  const listed2 = await call(safetyHandler, 'GET', '/api/safety-documents', null, 'col.lee');
  ok('  and a supervisor\'s list holds it', listed2.statusCode === 200 && flat(listed2.body).includes('Ladder Safety'), [listed2.statusCode]);

  // No title typed, no week typed: asked.
  const d2 = await libDoc('safe.sup', { filename: 'heat-stress.pdf', bytes: PDF('heat stress') });
  const t1 = await propose('safe.sup', 'propose_safety_document', { file: { attached: 1 } }, { message: 'post this to the Safety Center', attachments: [att(d2)] });
  ok('no title typed: asked, with the file\'s own name as a button', t1.card && t1.card.status === 'needs' && t1.card.needs.field === 'title'
    && t1.card.needs.choices.some(x => x.value === 'heat-stress'), t1.error || t1.card);
  const t2 = await propose('safe.sup', 'propose_safety_document', { file: { attached: 1 }, title: 'Heat Stress' },
    { message: 'post this to the Safety Center as Heat Stress', attachments: [att(d2)] });
  ok('no week typed: asked, with this week and next', t2.card && t2.card.status === 'needs' && t2.card.needs.field === 'week'
    && flat(t2.card.needs.choices.map(x => x.value)) === flat(['Week of Dec 21, 2026', 'Week of Dec 28, 2026']), t2.error || t2.card);
  const t3 = await propose('safe.sup', 'propose_safety_document', { file: { attached: 1 }, title: 'Heat Stress', week: 'Week of Dec 28, 2026' },
    { message: 'Week of Dec 28, 2026', thread: t2.thread });
  ok('  the pressed week makes the card', t3.card && t3.card.status === 'proposed' && /Week of Dec 28, 2026/.test(flat(t3.card.blocks)), t3.error || t3.card);

  section('T(B)-2: a post that landed is kept by the sweep, never cancelled');
  handlerHook = async (name, req) => {
    if (name === 'safety-documents' && req.method === 'POST') {
      await REAL['safety-documents'](req, fakeRes());
      return { status: 503, body: { error: 'down' } };
    }
    return undefined;
  };
  const c3 = await confirm('safe.sup', t3);
  handlerHook = null;
  const mid = (await q('SELECT * FROM safety_documents WHERE company_code = $1 AND title = $2', [CO, 'Heat Stress']))[0];
  ok('the POST landed but its answer was lost: the card is interrupted', c3.body.card && c3.body.card.status === 'interrupted' && mid && !mid.archived_at,
    [c3.statusCode, c3.body.card && c3.body.card.status, mid]);
  await q("UPDATE mathis_actions SET finished_at = NOW() - INTERVAL '2 hours', confirmed_at = NOW() - INTERVAL '2 hours' WHERE id = $1", [t3.card.id]);
  await sweep();
  const after = (await q('SELECT * FROM safety_documents WHERE company_code = $1 AND title = $2', [CO, 'Heat Stress']))[0];
  const st = (await actionRow(t3.card.id)).status;
  ok('after an hour the sweep reads the Safety Center\'s table: the post stays on the crew\'s list, its stored file kept, the card says it stays',
    st === 'partial' && after && !after.archived_at && S3.has(after.storage_key), [st, after]);

  // A card cut off mid-run (its saved phase lost), settled at the next turn's start.
  const d4 = await libDoc('safe.sup', { filename: 'lockout.pdf', bytes: PDF('lockout tagout') });
  const t4 = await propose('safe.sup', 'propose_safety_document', { file: { attached: 1 }, title: 'Lockout', week: 'this week' },
    { message: 'post this to the Safety Center as Lockout for this week', attachments: [att(d4)] });
  const c4 = await confirm('safe.sup', t4);
  ok('a second post files', c4.statusCode === 200 && c4.body.card.status === 'done', [c4.statusCode, c4.body.card && c4.body.card.status]);
  await q(`UPDATE mathis_action_items SET result = jsonb_set(result, '{file,phase}', '"copied"'), status = 'pending' WHERE action_id = $1`, [t4.card.id]);
  await q("UPDATE mathis_actions SET status = 'executing', confirmed_at = NOW() - INTERVAL '10 minutes', finished_at = NULL WHERE id = $1", [t4.card.id]);
  await actions.execute.settleStuck(pool_sql, { companyCode: CO, userId: IDS['safe.sup'], threadId: t4.thread }, await authzOf('safe.sup'));
  const lk = (await q('SELECT * FROM safety_documents WHERE company_code = $1 AND title = $2', [CO, 'Lockout']))[0];
  ok('  cut off after it landed, settled at the next turn: done, and still one live document', (await actionRow(t4.card.id)).status === 'done' && lk && !lk.archived_at
    && (await q('SELECT 1 FROM safety_documents WHERE company_code = $1 AND title = $2', [CO, 'Lockout'])).length === 1, [(await actionRow(t4.card.id)).status, lk]);

  section('T6: Undo of a post is the Safety Center\'s own archive card');
  const u = await undo('safe.sup', p, { seq: 1, mode: 'trash' });
  ok('Undo opens the red archive card: its title typed', u.statusCode === 200 && u.body.card.kind === 'safety.document.archive' && u.body.card.danger
    && u.body.card.undoOf === p.card.id && u.body.card.confirm && u.body.card.confirm.typed === 'Ladder Safety', [u.statusCode, u.body]);
  const uc = await act({ op: 'confirm', id: u.body.card.id, thread: p.thread, confirmText: 'Ladder Safety' }, 'safe.sup');
  const arch = (await q('SELECT * FROM safety_documents WHERE company_code = $1 AND title = $2', [CO, 'Ladder Safety']))[0];
  ok('  confirmed: archived, kept', uc.statusCode === 200 && uc.body.card.status === 'done' && arch.archived_at, [uc.statusCode, uc.body]);
  const u2 = await undo('safe.sup', p, { seq: 1, mode: 'trash' });
  ok('  Undo again: nothing to undo (already off the list)', u2.statusCode === 409 && /no longer on the crew's list/.test(u2.body.error), [u2.statusCode, u2.body]);

  section('T(B)-5: the Safety Center\'s refusals');
  const docx = await libDoc('safe.sup', { filename: 'sign-in-sheet.docx', bytes: Buffer.concat([Buffer.from('PK\u0003\u0004'), crypto.randomBytes(300)]) });
  const x1 = await propose('safe.sup', 'propose_safety_document', { file: { attached: 1 }, title: 'Sign In', week: 'this week' },
    { message: 'post this to the Safety Center as Sign In for this week', attachments: [att(docx)] });
  ok('a DOCX: "The Safety Center takes PDF documents only."', !x1.card && /The Safety Center takes PDF documents only\./.test(x1.error || ''), x1);
  const d3 = await libDoc('turf.three', { filename: 'turf-talk.pdf', bytes: PDF('turf talk') });
  const x2 = await propose('turf.three', 'propose_safety_document', { file: { attached: 1 }, title: 'Turf Talk', week: 'this week' },
    { message: 'post this to the Safety Center as Turf Talk for this week', attachments: [att(d3)] });
  ok('a Turf level 3 with no safety grant: the handler\'s own sentence', !x2.card && /Only a safety supervisor can post a document/.test(x2.error || ''), x2);
  const x3 = await propose('turf.three', 'propose_file_to_documents', { files: [{ attached: 1 }] },
    { message: 'put this in the safety center', attachments: [att(d3)] });
  ok('  and by the Documents tool\'s words too', !x3.card && /Only a safety supervisor can post a document/.test(x3.error || ''), x3);
  const x4 = await propose('safe.sup', 'propose_file_to_documents', { files: [{ attached: 1 }] },
    { message: 'put this in the safety center', attachments: [att(d2)] });
  ok('  a supervisor\'s "put this in the safety center" goes to the Safety Center\'s card', x4.card && x4.card.kind === 'safety.document.post', x4.error || x4.card);
}

async function logo() {
  section('T(B)-3: the report logo');
  const prev = pngOf(300, 100, 900);
  const seed = await call(brandHandler, 'PUT', '/api/company/branding', { logo: { base64: prev.toString('base64'), mime: 'image/png' }, display_name: 'Places Co' }, 'boss.a');
  ok('a logo is there before (the Branding tab\'s own PUT)', seed.statusCode === 200, [seed.statusCode, seed.body]);
  const img = await libDoc('boss.a', { filename: 'new-mark.png', bytes: pngOf(400, 200, 1200) });
  const p = await propose('boss.a', 'propose_branding_logo', { file: { attached: 1 } }, { message: 'use this as our report logo', attachments: [att(img)] });
  ok('a card: the image now and the one there, no tick box for the asker\'s own upload', p.card && p.card.status === 'proposed' && p.card.kind === 'branding.logo'
    && /PNG, 400×200 pixels/.test(flat(p.card.blocks)) && /PNG, 300×100 pixels/.test(flat(p.card.blocks)) && !p.card.ack, p.error || p.card);
  const stored = await q('SELECT request FROM mathis_action_items WHERE action_id = $1', [p.card.id]);
  ok('  the request keeps the file\'s id and hash, never the new image itself', stored[0] && stored[0].request.file && !flat(stored[0].request).includes(img.bytes.toString('base64').slice(0, 40)),
    stored[0] && Object.keys(stored[0].request));
  const c = await confirm('boss.a', p);
  const g = await call(brandHandler, 'GET', '/api/company/branding', null, 'boss.a');
  ok('confirmed: the logo is the library image, byte for byte (T3)', c.statusCode === 200 && c.body.card.status === 'done'
    && g.body.branding.logo && g.body.branding.logo.base64 === img.bytes.toString('base64'), [c.statusCode, c.body]);
  ok('  the text fields stay as they were', g.body.branding.display_name === 'Places Co');
  ok('  the done card announces the branding (an open Branding tab reads it again)', c.body.card && c.body.card.result && c.body.card.result.touched
    && c.body.card.result.touched.kind === 'branding', c.body.card && c.body.card.result);
  ok('  through the branding handler\'s own PUT', calls.some(x => x.name === 'company/branding' && x.method === 'PUT'));
  const u = await undo('boss.a', p);
  ok('Undo makes the card that puts the previous logo back', u.statusCode === 200 && u.body.card.kind === 'branding.logo' && /previous/.test(u.body.card.title), [u.statusCode, u.body]);
  const uc = await act({ op: 'confirm', id: u.body.card.id, thread: p.thread }, 'boss.a');
  const g2 = await call(brandHandler, 'GET', '/api/company/branding', null, 'boss.a');
  ok('  confirmed: exactly the previous logo again', uc.statusCode === 200 && uc.body.card.status === 'done' && g2.body.branding.logo.base64 === prev.toString('base64'), [uc.statusCode, uc.body]);
  const again = await undo('boss.a', p);
  ok('  the first card\'s Undo is no longer offered (the branding changed since)', again.statusCode === 409, [again.statusCode, again.body]);

  section('T(B)-4 (a guard): the branding text card after a logo-only change');
  const b1 = await propose('boss.a', 'propose_branding_change', { display_name: 'Places Company' }, { message: 'change the display name to Places Company' });
  ok('a branding text card', b1.card && b1.card.kind === 'branding.edit', b1.error || b1.card);
  await new Promise(r => setTimeout(r, 15));
  const other = await call(brandHandler, 'PUT', '/api/company/branding', { logo: { base64: pngOf(200, 100, 300).toString('base64'), mime: 'image/png' } }, 'pave.admin');
  const b2 = await confirm('boss.a', b1);
  ok('  a division admin changed only the logo on the Branding tab (the handler lets them)', other.statusCode === 200, [other.statusCode, other.body]);
  ok('  so the text card is stale, nothing written', b2.statusCode === 409
    && (await call(brandHandler, 'GET', '/api/company/branding', null, 'boss.a')).body.branding.display_name === 'Places Co', [b2.statusCode, b2.body]);

  section('T(B)-5: the logo\'s refusals, in the endpoint\'s own words');
  const own1 = await libDoc('pave.admin', { filename: 'pave-mark.png', bytes: pngOf(400, 200) });
  const r1 = await propose('pave.admin', 'propose_branding_logo', { file: { attached: 1 } }, { message: 'use this as our report logo', attachments: [att(own1)] });
  ok('a division admin who is not a company admin, with their own image: refused', !r1.card && /Only a company admin can change the report branding\./.test(r1.error || ''), r1);
  const wide = await libDoc('boss.a', { filename: 'wide.png', bytes: pngOf(1300, 200) });
  const r2 = await propose('boss.a', 'propose_branding_logo', { file: { attached: 1 } }, { message: 'use this as our report logo', attachments: [att(wide)] });
  ok('1300 × 200: "keep it within 1200×600 pixels"', !r2.card && /The logo is 1300×200 — keep it within 1200×600 pixels\./.test(r2.error || ''), r2);
  const big = await libDoc('boss.a', { filename: 'big.png', bytes: pngOf(400, 200, 210 * 1024) });
  const r3 = await propose('boss.a', 'propose_branding_logo', { file: { attached: 1 } }, { message: 'use this as our report logo', attachments: [att(big)] });
  ok('over 200 KB: "keep it under 200 KB"', !r3.card && /The logo is too large — keep it under 200 KB\./.test(r3.error || ''), r3);
  const svg = await libDoc('boss.a', { filename: 'mark.svg', bytes: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>') });
  const r4 = await propose('boss.a', 'propose_branding_logo', { file: { attached: 1 } }, { message: 'use this as our report logo', attachments: [att(svg)] });
  ok('an SVG: "SVG logos are not accepted"', !r4.card && /SVG logos are not accepted — save the logo as a PNG or JPEG\./.test(r4.error || ''), r4);
  const pdf = await libDoc('boss.a', { filename: 'mark.pdf', bytes: PDF('mark') });
  const r5 = await propose('boss.a', 'propose_branding_logo', { file: { attached: 1 } }, { message: 'use this as our report logo', attachments: [att(pdf)] });
  ok('a PDF: "must be a PNG or JPEG"', !r5.card && /The logo must be a PNG or JPEG image whose size can be read\./.test(r5.error || ''), r5);
}

async function othersAndMade() {
  section('T(B)-8: another person\'s file, and a file Mathis made');
  const colFile = await libDoc('col.lee', { filename: 'trench-talk.pdf', bytes: PDF('trench talk'), visibility: 'division', division: 'turf', minLevel: 'full' });
  const s1 = await propose('safe.sup', 'propose_safety_document', { file: { library_id: colFile.id }, title: 'Trench Talk', week: 'this week' },
    { message: 'post trench-talk.pdf to the Safety Center as Trench Talk for this week', seen: [colFile.id] });
  ok('a colleague\'s file (Turf, level 3 and admins only) to the Safety Center by a supervisor who is neither its owner nor a company admin: refused',
    !s1.card && /Its owner \(col\.lee\) or a company admin can post it to the Safety Center/.test(s1.error || ''), s1);
  const s2 = await propose('col.lee', 'propose_safety_document', { file: { library_id: colFile.id }, title: 'Trench Talk', week: 'this week' },
    { message: 'post trench-talk.pdf to the Safety Center as Trench Talk for this week', seen: [colFile.id] });
  ok('  by its owner: the card needs the tick box', s2.card && s2.card.status === 'proposed' && s2.card.ack
    && /Everyone with access to the Safety Center, at every level/.test(s2.card.ack.label), s2.error || s2.card);
  const s2c = await confirm('col.lee', s2);
  ok('  and Confirm without the tick is refused, nothing written', s2c.statusCode === 400
    && !(await q('SELECT 1 FROM safety_documents WHERE company_code = $1 AND title = $2', [CO, 'Trench Talk'])).length, [s2c.statusCode, s2c.body]);
  const colImg = await libDoc('col.lee', { filename: 'crew-mark.png', bytes: pngOf(300, 150), visibility: 'division', division: 'turf', minLevel: 'full' });
  const l1 = await propose('boss.a', 'propose_branding_logo', { file: { library_id: colImg.id } }, { message: 'use crew-mark.png as our report logo', seen: [colImg.id] });
  ok('a colleague\'s image as the logo, by a company admin who is not its owner: refused', !l1.card && /Only its owner \(col\.lee\) can make it the report logo/.test(l1.error || ''), l1);
  const bossImg = await libDoc('boss.a', { filename: 'boss-mark.png', bytes: pngOf(300, 150), visibility: 'division', division: 'turf', minLevel: 'full' });
  const l2 = await propose('boss.a', 'propose_branding_logo', { file: { library_id: bossImg.id } }, { message: 'use boss-mark.png as our report logo', seen: [bossImg.id] });
  ok('  by its owner: the customer-reports tick box', l2.card && l2.card.ack
    && /This image will be on customer reports and their emails\. In the library it is limited to/.test(l2.card.ack.label), l2.error || l2.card);
  const made = await libDoc('safe.sup', { filename: 'made-summary.pdf', bytes: PDF('made summary'), madeFromTier: 'full' });
  const m1 = await propose('safe.sup', 'propose_safety_document', { file: { attached: 1 }, title: 'Made', week: 'this week' },
    { message: 'post this to the Safety Center as Made for this week', attachments: [att(made)] });
  ok('a made file (made_from_tier) to the Safety Center: refused', !m1.card && /Mathis made this file/.test(m1.error || ''), m1);
  const madeImg = await libDoc('boss.a', { filename: 'made-chart.png', bytes: pngOf(300, 150), madeFromTier: 'basic' });
  const m2 = await propose('boss.a', 'propose_branding_logo', { file: { attached: 1 } }, { message: 'use this as our report logo', attachments: [att(madeImg)] });
  ok('  and as the logo: refused', !m2.card && /Mathis made this file/.test(m2.error || ''), m2);

  section('T(B)-6: a library file the asker cannot read');
  const hidden = await libDoc('col.lee', { filename: 'secret-plan.pdf', title: 'Hidden Ledger Plan', bytes: PDF('hidden') });
  const tries = [
    ['pave.three', 'propose_library_filing', { file: { title: 'Hidden Ledger Plan' } }, 'put Hidden Ledger Plan in my library'],
    ['pave.three', 'propose_library_filing', { file: { library_id: hidden.id } }, `put file #${hidden.id} in my library`],
    ['safe.sup', 'propose_safety_document', { file: { title: 'Hidden Ledger Plan' }, title: 'X', week: 'this week' }, 'post Hidden Ledger Plan to the Safety Center as X for this week'],
    ['boss.a', 'propose_branding_logo', { file: { title: 'Hidden Ledger Plan' } }, 'use Hidden Ledger Plan as our report logo'],
    ['boss.a', 'propose_branding_logo', { file: { library_id: hidden.id } }, `use file #${hidden.id} as our report logo`],
  ];
  for (const [user, tool, input, message] of tries) {
    const r = await propose(user, tool, input, { message, seen: [hidden.id] });
    ok(`${tool} by ${user}: "No such file in your library." and nothing of it`, !r.card && /^No such file in your library\./.test(r.error || '')
      && !/secret-plan|col\.lee/.test(flat(r)), r);
  }
}

async function oldConsole() {
  section('T(B)-9 (T8): an old tab and a new one');
  const d = await libDoc('pave.three', { filename: 'old-tab.pdf', bytes: PDF('old tab') });
  const p = await propose('pave.three', 'propose_library_filing', { file: { attached: 1 }, who: 'division', division: 'Paving', level: 'level 1' },
    { message: 'share this with Paving level 1', attachments: [att(d)] });
  const c0 = await confirm('pave.three', p, { acks: ['audience'] }, OLD_CAPS);
  // Without the card: a tab from before the places (m23) draws a 409 that
  // carries a card as "the card changed", and shows nothing (review FI-B1).
  ok('an old tab\'s Confirm of a library card: the out-of-date sentence with no card (so that tab shows it), nothing written', c0.statusCode === 409
    && c0.body.error === execute.OLD_PLACES && !c0.body.card && (await docRow(d.id)).visibility === 'private', [c0.statusCode, c0.body]);
  const c1 = await confirm('pave.three', p, { acks: ['audience'] });
  ok('a new console\'s Confirm succeeds (its caps carry \'places\')', c1.statusCode === 200 && c1.body.card.status === 'done', [c1.statusCode, c1.body]);
  const u0 = await undo('pave.three', p, {}, OLD_CAPS);
  ok('an old tab\'s Undo: the out-of-date sentence', u0.statusCode === 409 && u0.body.error === execute.OLD_PLACES, [u0.statusCode, u0.body]);
  const d2 = await libDoc('pave.three', { filename: 'old-tab-2.pdf', bytes: PDF('old tab two') });
  const p2 = await propose('pave.three', 'propose_library_filing', { file: { attached: 1 }, who: 'division', division: 'Paving', level: 'level 1' },
    { message: 'share this with Paving level 1', attachments: [att(d2)] });
  const x = await cancel('pave.three', p2, OLD_CAPS);
  ok('an old tab\'s Cancel of a proposed card succeeds and writes nothing', x.statusCode === 200 && (await actionRow(p2.card.id)).status === 'cancelled'
    && (await docRow(d2.id)).visibility === 'private', [x.statusCode, x.body]);
  const img = await libDoc('boss.a', { filename: 'old-mark.png', bytes: pngOf(320, 160) });
  const l = await propose('boss.a', 'propose_branding_logo', { file: { attached: 1 } }, { message: 'use this as our report logo', attachments: [att(img)] });
  const lc = await confirm('boss.a', l, {}, OLD_CAPS);
  ok('  the logo card likewise', lc.statusCode === 409 && lc.body.error === execute.OLD_PLACES && !lc.body.card, [lc.statusCode, lc.body]);
  await cancel('boss.a', l);
  const sd = await libDoc('safe.sup', { filename: 'old-safety.pdf', bytes: PDF('old safety') });
  const s = await propose('safe.sup', 'propose_safety_document', { file: { attached: 1 }, title: 'Old Tab Talk', week: 'this week' },
    { message: 'post this to the Safety Center as Old Tab Talk for this week', attachments: [att(sd)] });
  const sc = await confirm('safe.sup', s, {}, OLD_CAPS);
  ok('  and the Safety Center\'s (a file card that needs \'places\')', sc.statusCode === 409 && sc.body.error === execute.OLD_PLACES && !sc.body.card
    && !(await q('SELECT 1 FROM safety_documents WHERE company_code = $1 AND title = $2', [CO, 'Old Tab Talk'])).length, [sc.statusCode, sc.body]);
  await cancel('safe.sup', s);

  section('T(B)-9: the chat turn offers the three tools only to a console that claims \'places\'');
  const CONSOLE = ['query', 'library', 'open', 'action', 'files', 'multi'];
  const PLACES = CONSOLE.concat(['places']);
  const ask = async (body, user) => { sent.length = 0; callIndex = 0; return call(askHandler, 'POST', '/api/ai/mathis', Object.assign({ division: 'all', turnId: turnId(), today: TODAY }, body), user); };
  const offered = () => (sent[0] && sent[0].tools || []).map(t => t.name).filter(n => /^propose_/.test(n));
  const PLACE_TOOLS = ['propose_library_filing', 'propose_safety_document', 'propose_branding_logo'];
  script = () => ({ text: 'Noted.', stop: 'end_turn' });
  const f = await libDoc('boss.a', { filename: 'chat-mark.png', bytes: pngOf(300, 150) });
  await ask({ message: 'use this as our report logo', renders: CONSOLE, attachments: [f.id] }, 'boss.a');
  ok('a console without \'places\': none of the three on a fresh turn', !offered().some(n => PLACE_TOOLS.includes(n)), offered());
  await ask({ message: 'use this as our report logo', renders: PLACES, attachments: [f.id] }, 'boss.a');
  ok('with it: the logo tool for a company admin', offered().includes('propose_branding_logo'), offered());
  const pf = await libDoc('pave.admin', { filename: 'pave-chat-mark.png', bytes: pngOf(300, 150) });
  await ask({ message: 'use this as our report logo', renders: PLACES, attachments: [pf.id] }, 'pave.admin');
  ok('  never for a division admin (other tools are offered on the same words)', !offered().includes('propose_branding_logo') && sent.length > 0, offered());
  const sf = await libDoc('turf.three', { filename: 'chat-talk.pdf', bytes: PDF('chat talk') });
  await ask({ message: 'post this PDF to the Safety Center', renders: PLACES, attachments: [sf.id] }, 'turf.three');
  ok('  nor the Safety Center for a Turf level 3 with no grant', !offered().includes('propose_safety_document'), offered());
  // An open library question, answered from an old tab and from a new one.
  const g = await libDoc('pave.three', { filename: 'chat-spec.pdf', bytes: PDF('chat spec') });
  script = (body, i) => i === 0
    ? { tools: [{ name: 'propose_library_filing', input: { file: { attached: 1 }, who: 'division', division: 'Paving', level: 'level 2' } }], stop: 'tool_use' }
    : { text: 'Which level?', stop: 'end_turn' };
  const r = await ask({ message: 'put this in my library, shared with Paving level 2', renders: PLACES, attachments: [g.id] }, 'pave.three');
  ok('a new console\'s turn asks the level question', r.statusCode === 200 && r.body.proposals && r.body.proposals[0] && r.body.proposals[0].status === 'needs', [r.statusCode, r.body && (r.body.proposals || r.body.error)]);
  script = () => ({ text: 'Noted.', stop: 'end_turn' });
  await ask({ message: 'level 1 and up', renders: CONSOLE, threadId: r.body.threadId }, 'pave.three');
  ok('  the answer from a tab without \'places\': the library tool is not offered', !offered().includes('propose_library_filing'), offered());
  await ask({ message: 'level 1 and up', renders: PLACES, threadId: r.body.threadId }, 'pave.three');
  ok('  from a new console: it is', offered().includes('propose_library_filing'), offered());
  script = null;
}

async function otherDivisions() {
  section('T(B)-quarry: Quarry, purchasing and Trucking');
  const d = await libDoc('quarry.two', { filename: 'scale-ticket.pdf', bytes: PDF('scale ticket') });
  const a = await propose('quarry.two', 'propose_file_to_documents', { files: [{ attached: 1 }] }, { message: 'put this in quarry documents', attachments: [att(d)] });
  ok('a Quarry level 2: today\'s paperclip sentence, then the library offer', !a.card
    && /Quarry has no Documents tab\. A file for a Quarry order can go on the order's paperclip: say which order\. I can also keep it in your library and share it with Quarry \(everyone there, sales included \/ level 1 and up\)\./.test(a.error || ''), a);
  const a0 = await propose('quarry.two', 'propose_file_to_documents', { files: [{ attached: 1 }] }, { message: 'put this in quarry documents', attachments: [att(d)], places: false });
  ok('  an older console: today\'s sentence alone', !a0.card && /paperclip: say which order\. Nothing was prepared\.$/.test(a0.error || ''), a0);
  const t = await libDoc('truck.two', { filename: 'haul-sheet.pdf', bytes: PDF('haul sheet') });
  const b = await propose('truck.two', 'propose_file_to_documents', { files: [{ attached: 1 }] }, { message: 'put this in trucking', attachments: [att(t)] });
  ok('Trucking: no place for files on its pages, and the library offer', !b.card
    && /Trucking has no place for files on its pages\. I can keep it in your library and share it with Trucking \(everyone there, sales included \/ level 1 and up\)\./.test(b.error || ''), b);
}

async function allowLists() {
  section('T2: every row and section in its tier\'s allow-list: the card, the model\'s copy, the stored card, the read-back');
  const rowKinds = require(path.join(ROOT, 'api/lib/mathis-actions/kinds'));
  const registry = actions.registry;
  const rowKeys = card => (card.blocks || []).flatMap(b => b.rows || []).map(r => r.key);
  const MONEY = /\$\s?\d|\bcost\b|\bprice\b|\bamount\b|\brate\b/i;
  const allowOf = (kind, tier) => (rowKinds.isRowKind(kind) ? rowKinds.spec(kind).cardFields[tier] : registry.CARD_FIELDS[kind] && registry.CARD_FIELDS[kind][tier]);
  const check = async (who, kind, tier, r) => {
    const allow = allowOf(kind, tier);
    const keys = r.card ? rowKeys(r.card) : [];
    ok(`${kind} by ${who} (${tier}): a card, every row and section in the allow-list`, r.card && allow && keys.length > 0
      && keys.every(k => allow.rows.includes(k)) && (r.card.sections || []).every(x => allow.sections.includes(x.key)), r.error || [keys, allow]);
    ok('  the model\'s copy names no money and no stored key', typeof r.modelText === 'string' && !MONEY.test(r.modelText) && !/storageKey|storage_key|base64/.test(r.modelText), r.modelText);
    if (!r.card) return;
    const stored = (await actionRow(r.card.id)).card;
    ok('  the stored card holds the same rows, and no image bytes', flat(rowKeys(stored)) === flat(keys) && !/iVBORw0KGgo/.test(flat(stored)), rowKeys(stored));
    const read = await call(actHandler, 'GET', `/api/ai/mathis-actions?id=${r.card.id}&thread=${r.thread}`, null, who);
    ok('  read back by its maker: the same rows', read.statusCode === 200 && read.body.card && flat(rowKeys(read.body.card)) === flat(keys), [read.statusCode, read.body && read.body.card && rowKeys(read.body.card)]);
  };
  const libs = [['pave.two', 'level1'], ['pave.three', 'level3'], ['boss.a', 'level3']];
  for (const [who, tier] of libs) {
    const d = await libDoc(who, { filename: `${who}-allow.pdf`, bytes: PDF(`allow ${who}`) });
    const r = await propose(who, 'propose_library_filing', { file: { attached: 1 }, who: 'division', division: 'Paving', level: 'level 1' },
      { message: 'put this in my library, shared with Paving level 1', attachments: [att(d)] });
    await check(who, 'library.file', tier, r);
    if (r.card) await cancel(who, r);
  }
  const sd = await libDoc('safe.sup', { filename: 'allow-safety.pdf', bytes: PDF('allow safety') });
  const s1 = await propose('safe.sup', 'propose_safety_document', { file: { attached: 1 }, title: 'Allow Talk', week: 'this week' },
    { message: 'post this to the Safety Center as Allow Talk for this week', attachments: [att(sd)] });
  await check('safe.sup', 'safety.document.post', 'level3', s1);
  if (s1.card) await cancel('safe.sup', s1);
  const ld = await libDoc('boss.a', { filename: 'allow-mark.png', bytes: pngOf(500, 250) });
  const l1 = await propose('boss.a', 'propose_branding_logo', { file: { attached: 1 } }, { message: 'use this as our report logo', attachments: [att(ld)] });
  await check('boss.a', 'branding.logo', 'admin', l1);
  if (l1.card) await cancel('boss.a', l1);
  ok('the logo: no card fields below admin', ['sales', 'level1', 'level2', 'level3', 'none'].every(t => {
    const a = rowKinds.spec('branding.logo').cardFields[t] || { rows: [], sections: [] };
    return !a.rows.length && !a.sections.length;
  }));
}

async function existingReaders() {
  section('T9: the touched tables\' readers answer as before');
  const d = await libDoc('pave.three', { filename: 'drawer.pdf', bytes: PDF('drawer') });
  const patch = await call(libHandler, 'PATCH', `/api/ai/mathis-library?id=${d.id}`, { visibility: 'division', division: 'paving', minLevel: 'basic' }, 'pave.three');
  ok('the Library drawer\'s PATCH re-files as before', patch.statusCode === 200 && patch.body.document && patch.body.document.visibility === 'division', [patch.statusCode, patch.body]);
  const listing = await call(libHandler, 'GET', '/api/ai/mathis-library', null, 'pave.three');
  ok('  and its listing answers', listing.statusCode === 200, [listing.statusCode]);
  await q(`INSERT INTO safety_documents (id, company_code, title, week_of, filename, content_type, size_bytes, storage_key, uploaded_by, archived_at)
           VALUES ('reader-check-1', $1, 'Reader Check', '2026-12-14', 'reader-check.pdf', 'application/pdf', 100, $2, 'col.lee', NOW())`,
  [CO, `${CO}/safety/general/reader-check-1/reader-check.pdf`]);
  const sup = await call(safetyHandler, 'GET', '/api/safety-documents?include=archived', null, 'col.lee');
  ok('the Safety Center\'s list (archived too, for a supervisor) answers as before', sup.statusCode === 200 && flat(sup.body).includes('Reader Check'), [sup.statusCode]);
  const crew = await call(safetyHandler, 'GET', '/api/safety-documents', null, 'col.lee');
  ok('  and the crew\'s list leaves an archived one out', crew.statusCode === 200 && !flat(crew.body).includes('Reader Check'), [crew.statusCode]);
  const brand = await call(brandHandler, 'GET', '/api/company/branding', null, 'turf.three');
  ok('the Branding tab\'s GET answers as before', brand.statusCode === 200 && brand.body.branding && brand.body.branding.logo && brand.body.branding.logo.mime === 'image/png', [brand.statusCode]);
  const b = await propose('boss.a', 'propose_branding_change', { phone: '555-0100' }, { message: 'set the report phone to 555-0100' });
  const bc = b.card ? await confirm('boss.a', b) : null;
  ok('a branding text card behaves as before', bc && bc.statusCode === 200 && bc.body.card.status === 'done', bc && [bc.statusCode, bc.body]);
  // A job's Documents card, from an old tab (it needs 'files' alone) and a new one.
  const f = await libDoc('pave.three', { filename: 'hill-photo.png', bytes: pngOf(200, 100) });
  const p = await propose('pave.three', 'propose_file_to_documents', { files: [{ attached: 1 }], division: 'paving', job: 'Hillcrest Lot', folder: 'Photos' },
    { message: 'put this in Hillcrest Lot\'s Photos in paving', attachments: [att(f)] });
  const pc = p.card && p.card.status === 'proposed' ? await confirm('pave.three', p, {}, ['files']) : null;
  ok('a job\'s Documents card files as before, from a tab that claims \'files\' only', pc && pc.statusCode === 200 && pc.body.card.status === 'done',
    pc ? [pc.statusCode, pc.body.card && pc.body.card.status] : (p.error || p.card));
}

// ── Review (FI): the group's findings, each a check that fails before its fix ──
const logCard = async (user, division, id) => {
  const r = await call(actHandler, 'GET', `/api/ai/mathis-actions?log=division&division=${division}`, null, user);
  const found = ((r.body && r.body.actions) || []).find(a => a && String(a.id) === String(id));
  return { status: r.statusCode, card: found ? found.card : null };
};
const questionOf = () => {
  const texts = ((sent[0] && sent[0].messages) || []).filter(m => m.role === 'user')
    .map(m => (typeof m.content === 'string' ? m.content : (m.content || []).map(b => (b && typeof b.text === 'string' ? b.text : '')).join('\n')))
    .filter(t => t.includes('\n\nQUESTION: '));
  return texts.length ? texts[texts.length - 1].split('\n\nQUESTION: ')[0] : '';
};

async function reviewLevels() {
  section('Review (FI): a level that is not one of the three is never settled by the model or by an answer with no level');
  const d1 = await libDoc('pave.three', { filename: 'review-one.pdf', bytes: PDF('review one') });
  const e1 = await propose('pave.three', 'propose_library_filing', { file: { attached: 1 }, who: 'division', division: 'Paving', level: 'everyone' },
    { message: 'share this with everyone at level 2 in Paving', attachments: [att(d1)] });
  ok('"share this with everyone at level 2 in Paving", the model\'s level "everyone": the level question, never sales', e1.card && e1.card.status === 'needs'
    && e1.card.needs.field === 'level', e1.error || e1.card);
  const e2 = await propose('pave.three', 'propose_library_filing', { file: { attached: 1 }, who: 'division', division: 'Paving', level: 'level 1' },
    { message: 'share this with Paving at level 2, not level 1', attachments: [att(d1)] });
  ok('  "... at level 2, not level 1", the model\'s "level 1": asked too', e2.card && e2.card.status === 'needs' && e2.card.needs.field === 'level', e2.error || e2.card);
  const t1 = await propose('pave.three', 'propose_library_filing', { file: { attached: 1 }, who: 'division', division: 'Paving', level: 'level 2' },
    { message: 'share this with Paving level 2', attachments: [att(d1)] });
  const t2 = await propose('pave.three', 'propose_library_filing', { file: { attached: 1 }, who: 'division', division: 'Paving' },
    { message: 'just Paving please', thread: t1.thread });
  ok('an answer that names no level ("just Paving please"): asked again, never level 1 and up', t1.card && t1.card.status === 'needs'
    && t2.card && t2.card.status === 'needs' && t2.card.needs.field === 'level', [t1.card && t1.card.status, t2.error || t2.card]);
  const t3 = await propose('pave.three', 'propose_library_filing', { file: { attached: 1 }, who: 'division', division: 'Paving', level: 'level 3 and admins only' },
    { message: 'level 3 and admins only', thread: t2.thread });
  ok('  the button then settles it', t3.card && t3.card.status === 'proposed' && /Everyone in Paving, level 3 and admins only/.test(flat(t3.card.blocks)), t3.error || t3.card);
  if (t3.card && t3.card.status === 'proposed') await cancel('pave.three', t3);
  const d2 = await libDoc('pave.two', { filename: 'review-two.pdf', bytes: PDF('review two') });
  const q2 = await propose('pave.two', 'propose_library_filing', { file: { attached: 1 }, who: 'division', division: 'Paving', level: 'level 2' },
    { message: 'share this with Paving level 2', attachments: [att(d2)] });
  ok('a Paving level 2 is told the one level it can share with, and no other is named', q2.card && q2.card.status === 'needs'
    && /you can share a file only for level 1 and up/.test(q2.card.needs.question) && !/level 3 and admins only/.test(q2.card.needs.question), q2.error || q2.card);

  section('Review (FI): a name in the words is never a level');
  const sales = await libDoc('pave.three', { filename: 'sales-tax-summary.pdf', title: 'Sales Tax Summary', bytes: PDF('sales tax summary') });
  const n1 = await propose('pave.three', 'propose_library_filing', { file: { title: 'Sales Tax Summary' }, who: 'division', division: 'Paving' },
    { message: 'share the Sales Tax Summary with Paving', seen: [sales.id] });
  ok('"share the Sales Tax Summary with Paving": level 1 and up (the drawer\'s default), never sales', n1.card && n1.card.status === 'proposed'
    && /Everyone in Paving, level 1 and up/.test(flat(n1.card.blocks)) && !/sales included/.test(flat(n1.card)), n1.error || n1.card);
  if (n1.card && n1.card.status === 'proposed') await cancel('pave.three', n1);
  const adm = await libDoc('pave.three', { filename: 'admin-checklist.pdf', title: 'Admin Checklist', bytes: PDF('admin checklist') });
  const n2 = await propose('pave.three', 'propose_library_filing', { file: { title: 'Admin Checklist' }, who: 'division', division: 'Paving' },
    { message: 'share the Admin Checklist with Paving', seen: [adm.id] });
  ok('"share the Admin Checklist with Paving": level 1 and up, never level 3 and admins only by its name', n2.card && n2.card.status === 'proposed'
    && /Everyone in Paving, level 1 and up/.test(flat(n2.card.blocks)), n2.error || n2.card);
  if (n2.card && n2.card.status === 'proposed') await cancel('pave.three', n2);

  section('Review (FI): a file Mathis made stays private in the library');
  const made = await libDoc('pave.three', { filename: 'made-paving.pdf', bytes: PDF('made paving'), madeFromTier: 'full' });
  const mf = await propose('pave.three', 'propose_library_filing', { file: { attached: 1 }, who: 'division', division: 'Paving', level: 'level 3' },
    { message: 'share this with Paving level 3', attachments: [att(made)] });
  ok('a made file shared even at its own level (Paving, level 3 and admins only): refused, it stays private', !mf.card
    && /Mathis made this file from company records, so it stays private to you/.test(mf.error || ''), mf);
  const mf2 = await propose('pave.three', 'propose_library_filing', { file: { attached: 1 }, who: 'division', division: 'Paving', level: 'level 1' },
    { message: 'share this with Paving level 1', attachments: [att(made)] });
  ok('  and below it: refused', !mf2.card && /Mathis made this file/.test(mf2.error || ''), mf2);

  section('Review (FI): the model\'s words never stand for the user\'s');
  const d43 = await libDoc('pave.three', { filename: 'review-division.pdf', bytes: PDF('review division') });
  const p43 = await propose('pave.three', 'propose_library_filing', { file: { attached: 1 }, who: 'division', division: 'Paving', level: 'level 3' },
    { message: 'share this with my division at level 3', attachments: [att(d43)] });
  ok('a division the user never typed: asked which, never the model\'s', p43.card && p43.card.status === 'needs' && p43.card.needs.field === 'division', p43.error || p43.card);
  const co = await libDoc('boss.a', { filename: 'co-wide-review.pdf', bytes: PDF('co wide review') });
  const w = await propose('boss.a', 'propose_library_filing', { file: { attached: 1 }, who: 'company', level: 'level 3' },
    { message: 'share this with level 3', attachments: [att(co)] });
  ok('"company" from the model with no company words typed: never the whole company', !(w.card && /Everyone in the company/.test(flat(w.card))), w.error || w.card);
  const st = await libDoc('safe.sup', { filename: 'review-talk.pdf', bytes: PDF('review talk') });
  const s40 = await propose('safe.sup', 'propose_safety_document', { file: { attached: 1 }, title: 'Invented Model Title', week: 'this week' },
    { message: 'post this to the Safety Center for this week', attachments: [att(st)] });
  ok('a Safety Center title the user never typed: asked, never the model\'s', s40.card && s40.card.status === 'needs' && s40.card.needs.field === 'title'
    && !/Invented Model Title/.test(flat(s40.card)), s40.error || s40.card);
  const s41 = await propose('safe.sup', 'propose_safety_document', { file: { attached: 1 }, title: 'Week Guard', week: '2027-01-11' },
    { message: 'post this to the Safety Center as Week Guard', attachments: [att(st)] });
  ok('  a week the user never typed: asked', s41.card && s41.card.status === 'needs' && s41.card.needs.field === 'week', s41.error || s41.card);
  const s5 = await propose('safe.sup', 'propose_safety_document', { file: { attached: 1 }, title: 'Rigging 1/2' },
    { message: 'post this as Rigging 1/2 for the week of 1/4 to the Safety Center', attachments: [att(st)] });
  ok('a date in the title is not the week: "Rigging 1/2 for the week of 1/4" is the week of Jan 4, 2027', s5.card && s5.card.status === 'proposed'
    && /Week of Jan 4, 2027/.test(flat(s5.card.blocks)), s5.error || s5.card);
  if (s5.card && s5.card.status === 'proposed') await cancel('safe.sup', s5);
  const colRead = await libDoc('col.lee', { filename: 'turf-reader.pdf', bytes: PDF('turf reader'), visibility: 'division', division: 'turf', minLevel: 'basic' });
  const m29 = await propose('pave.three', 'propose_library_filing', { file: { library_id: colRead.id }, who: 'division', division: 'Turf', level: 'level 1' },
    { message: `share file #${colRead.id} with Turf level 1`, seen: [colRead.id] });
  ok('a file the asker may read but not change (Turf level 1): "You can read this document but not change it."', !m29.card
    && /You can read this document but not change it\./.test(m29.error || ''), m29);
}

async function reviewFolders() {
  section('Review (FI): a folder changed between the card and its Confirm');
  const fn = await libFolder('pave.three', 'Field Notes Review', { visibility: 'division', division: 'paving', minLevel: 'basic' });
  const fd = await libDoc('pave.three', { filename: 'field-note-review.pdf', bytes: PDF('field note review'), visibility: 'division', division: 'paving', minLevel: 'basic', folderId: fn });
  const mv = await propose('pave.three', 'propose_library_filing', { file: { library_id: fd.id }, folder: 'top' },
    { message: `move file #${fd.id} to the top of my library`, seen: [fd.id] });
  ok('out of its folder to the top, the same readers: a card with no tick box', mv.card && mv.card.status === 'proposed' && !mv.card.ack, mv.error || mv.card);
  await q("UPDATE mathis_library_folders SET min_level = 'full' WHERE id = $1", [fn]);
  const mvc = await confirm('pave.three', mv);
  const fdNow = await docRow(fd.id);
  ok('  its folder narrowed to level 3 before Confirm: refused as changed, the file still in its folder', mvc.statusCode === 409 && mvc.body.error === 'Changed'
    && /Who can read it changed since this card was made/.test(flat(mvc.body.card)) && Number(fdNow.folder_id) === fn, [mvc.statusCode, mvc.body, fdNow && fdNow.folder_id]);
  const hold = await libFolder('pave.three', 'Hold Review', { visibility: 'division', division: 'paving', minLevel: 'full' });
  const close = await libFolder('pave.three', 'Closeout Review', { visibility: 'division', division: 'paving', minLevel: 'full' });
  const cd = await libDoc('pave.three', { filename: 'closeout-review.pdf', bytes: PDF('closeout review'), visibility: 'division', division: 'paving', minLevel: 'basic', folderId: hold });
  const into = await propose('pave.three', 'propose_library_filing', { file: { library_id: cd.id }, folder: 'Closeout Review' },
    { message: `move file #${cd.id} to my Closeout Review folder`, seen: [cd.id] });
  ok('from one level 3 folder into another: a card with no tick box', into.card && into.card.status === 'proposed' && !into.card.ack, into.error || into.card);
  await q("UPDATE mathis_library_folders SET min_level = 'basic' WHERE id = $1", [close]);
  const ic = await confirm('pave.three', into);
  const cdNow = await docRow(cd.id);
  ok('  the folder it goes into widened to level 1 before Confirm: refused as changed, the file still where it was', ic.statusCode === 409 && ic.body.error === 'Changed'
    && Number(cdNow.folder_id) === hold, [ic.statusCode, ic.body, cdNow && cdNow.folder_id]);

  section('Review (FI): the Documents tool sent to a library folder keeps the sharing words');
  await libFolder('pave.three', 'Gravel Box', { visibility: 'division', division: 'paving', minLevel: 'basic' });
  const g1 = await libDoc('pave.three', { filename: 'gravel-one.pdf', bytes: PDF('gravel one') });
  const r1 = await propose('pave.three', 'propose_file_to_documents', { files: [{ attached: 1 }], folder: 'Gravel Box' },
    { message: 'put this in my Gravel Box folder, shared with Paving level 2', attachments: [att(g1)] });
  ok('"put this in my Gravel Box folder, shared with Paving level 2": the library\'s level question, never "Only me"', r1.card && r1.card.kind === 'library.file'
    && r1.card.status === 'needs' && r1.card.needs.field === 'level', r1.error || r1.card);
  const r2 = await propose('pave.three', 'propose_file_to_documents', { files: [{ attached: 1 }], folder: 'Gravel Box' },
    { message: 'put this in my Gravel Box folder, shared with Paving level 3', attachments: [att(g1)] });
  ok('  "... shared with Paving level 3": Paving, level 3 and admins only, with the tick box', r2.card && r2.card.status === 'proposed'
    && /Everyone in Paving, level 3 and admins only/.test(flat(r2.card.blocks)) && r2.card.ack, r2.error || r2.card);
  if (r2.card && r2.card.status === 'proposed') await cancel('pave.three', r2);
  const r3 = await propose('pave.three', 'propose_file_to_documents', { files: [{ attached: 1 }], folder: 'Gravel Box' },
    { message: 'put this in my Gravel Box folder', attachments: [att(g1)] });
  ok('  with no sharing words it stays "Only me" (as before)', r3.card && r3.card.status === 'proposed' && /Only me/.test(flat(r3.card.blocks)), r3.error || r3.card);
  if (r3.card && r3.card.status === 'proposed') await cancel('pave.three', r3);
  await libFolder('quarry.two', 'Closeout', { visibility: 'private' });
  const qd = await libDoc('quarry.two', { filename: 'quarry-closeout.pdf', bytes: PDF('quarry closeout') });
  const qr = await propose('quarry.two', 'propose_file_to_documents', { files: [{ attached: 1 }], folder: 'Closeout' },
    { message: 'put this in my Closeout folder', attachments: [att(qd)] });
  ok('a login that files in no division\'s Documents: its library folder "Closeout" is the place, never asked against Documents', qr.card && qr.card.kind === 'library.file'
    && qr.card.status === 'proposed', qr.error || qr.card);
  if (qr.card && qr.card.status === 'proposed') await cancel('quarry.two', qr);

  section('Review (FI): the Safety Center\'s audience counts the folders above a file');
  const crew = await libFolder('safe.sup', 'Crew Only Review', { visibility: 'division', division: 'turf', minLevel: 'full' });
  const wideIn = await libDoc('safe.sup', { filename: 'wide-in-narrow.pdf', bytes: PDF('wide in narrow'), visibility: 'company', minLevel: 'sales', folderId: crew });
  const s13 = await propose('safe.sup', 'propose_safety_document', { file: { attached: 1 }, title: 'Chain Talk', week: 'this week' },
    { message: 'post this to the Safety Center as Chain Talk for this week', attachments: [att(wideIn)] });
  ok('a company-wide file inside a level 3 folder: the tick box (its folder limits it)', s13.card && s13.card.status === 'proposed' && s13.card.ack, s13.error || s13.card);
  if (s13.card && s13.card.status === 'proposed') await cancel('safe.sup', s13);
}

async function reviewLogs() {
  section('Review (FI): the change logs never name a private library file to another reader');
  const priv = await libDoc('safe.sup', { filename: 'private-incident-notes.pdf', bytes: PDF('private incident notes') });
  const sp = await propose('safe.sup', 'propose_safety_document', { file: { attached: 1 }, title: 'Weekly Talk Review', week: 'this week' },
    { message: 'post this to the Safety Center as Weekly Talk Review for this week', attachments: [att(priv)] });
  ok('the asker\'s own card names the file', sp.card && sp.card.status === 'proposed' && /private-incident-notes/.test(flat(sp.card.blocks)), sp.error || sp.card);
  const seen1 = await logCard('col.lee', 'safety', sp.card && sp.card.id);
  ok('the Safety Center log, read by a safety admin: the card, with no file name anywhere', seen1.status === 200 && seen1.card
    && !/private-incident-notes/.test(flat(seen1.card)) && /a file from safe\.sup's Mathis library/.test(flat(seen1.card.blocks)), seen1);
  await cancel('safe.sup', sp);
  const seen2 = await logCard('col.lee', 'safety', sp.card && sp.card.id);
  ok('  and after it was cancelled, likewise', seen2.card && !/private-incident-notes/.test(flat(seen2.card)), seen2);
  const done = (await q("SELECT id FROM mathis_actions WHERE company_code = $1 AND kind = 'safety.document.post' AND status = 'done' ORDER BY created_at LIMIT 1", [CO]))[0];
  const seen3 = done ? await logCard('col.lee', 'safety', done.id) : { card: null };
  ok('  a post that was done keeps its file\'s name (the Safety Center shows it to all)', seen3.card && /\.pdf/.test(flat(seen3.card.blocks)), seen3);

  const img = await libDoc('boss.a', { filename: 'draft-mark-idea.png', title: 'Draft Mark Idea', bytes: pngOf(400, 200, 700) });
  const lp = await propose('boss.a', 'propose_branding_logo', { file: { attached: 1 } }, { message: 'use this as our report logo', attachments: [att(img)] });
  ok('the asker\'s own logo card names the image', lp.card && lp.card.status === 'proposed' && /Draft Mark Idea/.test(lp.card.title), lp.error || lp.card);
  await cancel('boss.a', lp);
  const other = await logCard('boss.b', 'company', lp.card && lp.card.id);
  ok('the company log, read by another company admin: the card, with no title of the private image', other.status === 200 && other.card
    && !/Draft Mark Idea|draft-mark-idea/.test(flat(other.card)) && /an image from boss\.a's Mathis library/i.test(flat(other.card)), other);
  const mine = await logCard('boss.a', 'company', lp.card && lp.card.id);
  ok('  its asker still reads it in full', mine.card && /Draft Mark Idea/.test(flat(mine.card)), mine);
}

async function reviewConfirm() {
  section('Review (FI): the logo run and its Undo, and the Safety Center\'s Undo');
  const own = await libDoc('boss.a', { filename: 'recheck-mark.png', bytes: pngOf(360, 180, 500) });
  const l = await propose('boss.a', 'propose_branding_logo', { file: { attached: 1 } }, { message: 'use this as our report logo', attachments: [att(own)] });
  ok('the asker\'s own private image: no tick box', l.card && l.card.status === 'proposed' && !l.card.ack, l.error || l.card);
  const before = (await call(brandHandler, 'GET', '/api/company/branding', null, 'boss.a')).body.branding.logo;
  await q("UPDATE mathis_library_docs SET visibility = 'division', division = 'turf', min_level = 'full' WHERE id = $1", [own.id]);
  const c = await confirm('boss.a', l);
  const after = (await call(brandHandler, 'GET', '/api/company/branding', null, 'boss.a')).body.branding.logo;
  ok('  shared with Turf level 3 before Confirm: refused as changed, the logo not set', c.statusCode === 409
    && /Who can read that library file changed/.test(flat(c.body)) && flat(after) === flat(before), [c.statusCode, c.body]);
  const img2 = await libDoc('boss.a', { filename: 'undo-mark.png', bytes: pngOf(380, 190, 600) });
  const l2 = await propose('boss.a', 'propose_branding_logo', { file: { attached: 1 } }, { message: 'use this as our report logo', attachments: [att(img2)] });
  const c2 = await confirm('boss.a', l2);
  ok('a second logo card is done', c2.statusCode === 200 && c2.body.card.status === 'done', [c2.statusCode, c2.body]);
  await new Promise(r => setTimeout(r, 15));
  const txtPut = await call(brandHandler, 'PUT', '/api/company/branding', { display_name: 'Places Co Review' }, 'boss.a');
  const u2 = await undo('boss.a', l2);
  ok('  the branding text changed since (the logo the same): its Undo is no longer offered', txtPut.statusCode === 200 && u2.statusCode === 409
    && /The report branding changed since/.test(flat(u2.body)), [txtPut.statusCode, u2.statusCode, u2.body]);
  await call(brandHandler, 'PUT', '/api/company/branding', { display_name: 'Places Co' }, 'boss.a');

  const sd = await libDoc('safe.sup', { filename: 'undo-guard.pdf', bytes: PDF('undo guard') });
  const sp = await propose('safe.sup', 'propose_safety_document', { file: { attached: 1 }, title: 'Undo Guard Talk', week: 'week of 1/11' },
    { message: 'post this to the Safety Center as Undo Guard Talk for the week of 1/11', attachments: [att(sd)] });
  const sc = await confirm('safe.sup', sp);
  ok('a post by a supervisor is done', sc.statusCode === 200 && sc.body.card.status === 'done', [sc.statusCode, sc.body && sc.body.card && sc.body.card.status]);
  ok('  its done card announces the new document by id (an open Safety Center re-reads)', sc.body && sc.body.card && sc.body.card.result && sc.body.card.result.touched
    && Array.isArray(sc.body.card.result.touched.documentIds) && sc.body.card.result.touched.documentIds.length === 1
    && sc.body.card.result.touched.documentIds[0] === String((await q('SELECT id FROM safety_documents WHERE company_code = $1 AND title = $2', [CO, 'Undo Guard Talk']))[0].id),
    sc.body && sc.body.card && sc.body.card.result && sc.body.card.result.touched);
  const p = PEOPLE['safe.sup'];
  await q('UPDATE users SET division_roles = $2 WHERE id = $1', [IDS['safe.sup'], JSON.stringify({ turf: 'level3' })]);
  const saved = TOKENS['safe.sup'];
  TOKENS['safe.sup'] = token('safe.sup', { roles: { turf: 'level3' } });
  const u = await undo('safe.sup', sp, { seq: 1, mode: 'trash' });
  TOKENS['safe.sup'] = saved;
  await q('UPDATE users SET division_roles = $2 WHERE id = $1', [IDS['safe.sup'], JSON.stringify(p.roles)]);
  ok('  its asker no longer a safety supervisor: Undo refused at their level, in the Safety Center\'s words', u.statusCode === 403
    && /Undo is not available at your level\. A safety supervisor can archive it in the Safety Center\./.test(flat(u.body)), [u.statusCode, u.body]);
}

async function reviewTurns() {
  section('Review (FI): the chat turn\'s files lines for the new places');
  const CONSOLE = ['query', 'library', 'open', 'action', 'files', 'multi'];
  const PLACES = CONSOLE.concat(['places']);
  const ask = async (body, user) => { sent.length = 0; callIndex = 0; return call(askHandler, 'POST', '/api/ai/mathis', Object.assign({ division: 'all', turnId: turnId(), today: TODAY }, body), user); };
  script = () => ({ text: 'Noted.', stop: 'end_turn' });
  await ask({ message: 'can you post a PDF to the Safety Center?', renders: PLACES }, 'safe.sup');
  const q1 = questionOf();
  ok('"can you post a PDF to the Safety Center?" with nothing attached: where this login can file, the Safety Center among it', /FILES THIS LOGIN CAN FILE/.test(q1)
    && /to the Safety Center as a week's document/.test(q1), q1.slice(-1500));
  await ask({ message: 'can you use an image as our report logo?', renders: PLACES }, 'boss.a');
  const q2 = questionOf();
  ok('  "can you use an image as our report logo?" for a company admin: the logo among it', /as the report logo \(a PNG or JPEG\)/.test(q2), q2.slice(-1500));
  const pf = await libDoc('safe.sup', { filename: 'old-console-talk.pdf', bytes: PDF('old console talk') });
  await ask({ message: 'post this PDF to the Safety Center for this week', renders: CONSOLE, attachments: [pf.id] }, 'safe.sup');
  const q3 = questionOf();
  ok('a console from before the places, asked to post to the Safety Center: told this page is from before it, and to reload',
    /from before a chat file could be filed/.test(q3) && /Reloading the page/.test(q3), q3.slice(-1500));
  await ask({ message: 'post this PDF to the Safety Center for this week', renders: PLACES, attachments: [pf.id] }, 'safe.sup');
  ok('  a console that claims them is never told that', !/from before a chat file could be filed/.test(questionOf()));
  script = null;
}

async function shareTurns() {
  section('Q19: "share this with Paving, level 1 and up" with a file attached offers the library filing card');
  const FULL = ['query', 'library', 'open', 'action', 'files', 'multi', 'places', 'po-file', 'make', 'tags'];
  const CONSOLE = ['query', 'library', 'open', 'action', 'files', 'multi'];
  const g = (message, o = {}) => actions.intent.gate(Object.assign({ message, renders: FULL, threadOwned: true, shared: false, needs: null,
    fileCount: 1, records: [], hadFiles: false, drafts: 0 }, o));
  const alone = x => x.share === true && x.places === true && flat(x.placeKinds) === flat(['library.file']) && !x.files && !x.offer && !x.po
    && !x.tags && !x.save && !x.make && !x.makeHelp && !x.filesAsked;
  const M = 'share this with Paving, level 1 and up';
  ok(`"${M}" with a file attached: the library filing card alone`, alone(g(M)), g(M));
  for (const m of ['let Turf level 2 and up see this', 'make this visible to everyone in Dust Control', 'make the pdf available to Paving level 1 and up',
    'share it with the whole company', 'can you share this with Paving level 1+?', 'Mathis, please share the attached file with Kiewit Pinetree, level 3 and admins only',
    'open this up to Quarry level 3', 'give Paving level 1 and up access to this', 'share with Paving']) {
    ok(`  "${m}": the same`, alone(g(m)), g(m));
  }
  const none = g(M, { fileCount: 0 });
  ok('without a file on this turn or earlier: no tool (as before)', !none.share && !none.places && !none.files && !none.offer && !none.save && !none.tags, none);
  for (const m of ['share this with Turf managers', 'share this with Paving and Turf', 'share this with everyone', 'share this conversation with Paving',
    'share this with quarry sales', 'how do I share this with Paving?', 'don\'t share this with Paving', 'share this with the Safety Center',
    'share this with Paving and pave.two', 'I shared this with Paving yesterday']) {
    const x = g(m);
    ok(`  "${m}" with a file: not read as sharing with a division`, !x.share && !(x.places && flat(x.placeKinds) === flat(['library.file']) && !x.files), x);
  }
  // Tags and the order's paperclip keep their own tools.
  for (const m of ['share this with pave.two', 'share this file with pave.two and turf.three', 'tag pave.two on it']) {
    const x = g(m);
    ok(`"${m}": the tag tools, as before`, x.tags === true && !x.share && !x.places, x);
  }
  for (const m of ['put it on PO-0118', 'attach this to PO-0118']) {
    const x = g(m);
    ok(`"${m}": the filing tools for an order, as before`, x.files === true && !x.share && !x.places, x);
  }
  // A file attached earlier in this conversation, pointed at; a file Mathis made keeps its own save card.
  const e1 = g('share it with Paving, level 1 and up', { fileCount: 0, hadFiles: true });
  ok('with a file attached earlier in the conversation, "share it with Paving, level 1 and up": the card', alone(e1), e1);
  const e2 = g('share it with Paving, level 1 and up', { fileCount: 0, hadFiles: true, drafts: 1 });
  ok('  but not while a file Mathis made waits to be saved here (that file keeps its own save card)', !e2.share && !e2.places, e2);
  const e3 = g('share with Paving level 1 and up', { fileCount: 0, hadFiles: true });
  ok('  nor with no file pointed at', !e3.share && !e3.places, e3);
  const e4 = g(M, { drafts: 1 });
  ok('  a file attached to this very message with a draft waiting: the card (D-9)', alone(e4), e4);
  // A pressed button answering another open question is never read as this.
  const needs = { kind: 'docs.file', card: { needs: { field: 'place', choices: [{ label: 'Share it', value: M }, { label: 'Keep it', value: 'Keep it' }] } } };
  const b1 = g(M, { needs });
  ok('a button of another open question that reads the same: answers that question, never the share card', !b1.share && b1.files === true
    && flat(b1.fileKinds) === flat(['docs.file']), b1);
  const old = g(M, { renders: CONSOLE });
  ok('a console without \'places\': no card, and told this page is from before it (a reload brings it)', !old.share && !old.places && old.placesOld === true, old);
  ok('a shared conversation: nothing', !g(M, { shared: true }).share && !g(M, { shared: true }).places);
  ok('the floating panel (it claims no files): nothing', !g(M, { renders: ['query', 'library', 'open', 'preview', 'action', 'multi'] }).places);

  section('Q19 through the chat turn: the card prefilled from the words, refused at a login without Paving, and its Confirm');
  const ask = async (body, user) => { sent.length = 0; callIndex = 0; return call(askHandler, 'POST', '/api/ai/mathis', Object.assign({ division: 'all', turnId: turnId(), today: TODAY }, body), user); };
  const offered = () => (sent[0] && sent[0].tools || []).map(t => t.name).filter(n => /^propose_/.test(n));
  const cardOf = r => (r.body && r.body.proposals && r.body.proposals[0]) || null;
  const lastResult = () => {
    const msgs = (sent[sent.length - 1] && sent[sent.length - 1].messages) || [];
    const blocks = msgs.flatMap(m => (Array.isArray(m.content) ? m.content : [])).filter(b => b && b.type === 'tool_result');
    return blocks.length ? flat(blocks[blocks.length - 1].content) : '';
  };
  const callTool = input => (body, i) => (i === 0
    ? { tools: [{ name: 'propose_library_filing', input }], stop: 'tool_use' }
    : { text: 'Here is the card.', stop: 'end_turn' });
  const d1 = await libDoc('pave.three', { filename: 'share-spec.pdf', bytes: PDF('share spec') });
  script = callTool({ file: { attached: 1 }, who: 'division', division: 'Paving', level: 'level 1 and up' });
  const r1 = await ask({ message: M, renders: FULL, attachments: [d1.id] }, 'pave.three');
  const offered1 = (sent[0] && sent[0].tools || []).map(t => t.name).filter(n => /^propose_/.test(n));
  ok(`"${M}" with a file: propose_library_filing alone is offered, with the server's line`, flat(offered1) === flat(['propose_library_filing'])
    && /The user asked to share a file: propose_library_filing/.test(questionOf()), offered1);
  const c1 = cardOf(r1);
  ok('  the card: File share-spec.pdf in your library, Everyone in Paving, level 1 and up, with the tick box', c1 && c1.kind === 'library.file' && c1.status === 'proposed'
    && /"Who can read it","after":"Everyone in Paving, level 1 and up","before":"Only me"/.test(flat(c1.blocks))
    && c1.ack && c1.ack.key === 'audience', [r1.statusCode, r1.body && (r1.body.proposals || r1.body.error)]);
  const read0 = await call(libHandler, 'GET', `/api/ai/mathis-library?id=${d1.id}`, null, 'pave.two');
  ok('  nothing is shared before Confirm (a Paving level 2 cannot open it yet)', (await docRow(d1.id)).visibility === 'private' && read0.statusCode === 404, read0.statusCode);
  const no = c1 ? await act({ op: 'confirm', id: c1.id, thread: r1.body.threadId }, 'pave.three') : NONE;
  ok('  Confirm without the tick: refused, nothing written', no.statusCode === 400 && (await docRow(d1.id)).visibility === 'private', [no.statusCode, no.body]);
  const yes = c1 ? await act({ op: 'confirm', id: c1.id, thread: r1.body.threadId, acks: ['audience'] }, 'pave.three') : NONE;
  const after1 = await docRow(d1.id);
  ok('  Confirm with the tick: done, and the library file is Paving, level 1 and up (the real handler, read back from the table)', yes.statusCode === 200
    && yes.body.card && yes.body.card.status === 'done' && after1.visibility === 'division' && after1.division === 'paving' && after1.min_level === 'basic',
  [yes.statusCode, yes.body && (yes.body.card && yes.body.card.status || yes.body.error), after1 && [after1.visibility, after1.division, after1.min_level]]);
  const read1 = await call(libHandler, 'GET', `/api/ai/mathis-library?id=${d1.id}`, null, 'pave.two');
  ok('  a Paving level 2 can now open it in the library', read1.statusCode === 200, [read1.statusCode, read1.body && read1.body.error]);

  // The model leaves who out: the typed sharing words fill it, never a guess.
  const d2 = await libDoc('pave.three', { filename: 'share-plan.pdf', bytes: PDF('share plan') });
  script = callTool({ file: { attached: 1 } });
  const r2 = await ask({ message: M, renders: FULL, attachments: [d2.id] }, 'pave.three');
  const c2 = cardOf(r2);
  ok('the model leaves who out: the card is still Paving, level 1 and up, from the typed words', c2 && c2.kind === 'library.file'
    && /"after":"Everyone in Paving, level 1 and up"/.test(flat(c2.blocks)), [r2.body && (r2.body.proposals || r2.body.error), lastResult().slice(0, 400)]);
  if (c2) await act({ op: 'cancel', id: c2.id, thread: r2.body.threadId }, 'pave.three');

  // "let Paving level 2 and up see this": level 2 is not one of the library's levels, so it is asked, never mapped.
  const d3 = await libDoc('pave.three', { filename: 'share-grade.pdf', bytes: PDF('share grade') });
  script = callTool({ file: { attached: 1 } });
  const r3 = await ask({ message: 'let Paving level 2 and up see this', renders: FULL, attachments: [d3.id] }, 'pave.three');
  const c3 = cardOf(r3);
  ok('"let Paving level 2 and up see this": Paving, and the level question with the library\'s own buttons', c3 && c3.status === 'needs' && c3.needs.field === 'level'
    && flat(c3.needs.choices.map(c => c.label)) === flat(['level 1 and up', 'level 3 and admins only']) && /in Paving\?/.test(c3.needs.question), c3);

  // A login without Paving: refused in the library's words, nothing prepared.
  const d4 = await libDoc('turf.three', { filename: 'turf-share.pdf', bytes: PDF('turf share') });
  script = callTool({ file: { attached: 1 }, who: 'division', division: 'Paving', level: 'level 1 and up' });
  const r4 = await ask({ message: M, renders: FULL, attachments: [d4.id] }, 'turf.three');
  ok('a Turf level 3 (no Paving): offered the card\'s tool, which refuses in plain words; no card', !cardOf(r4)
    && /A document can only be filed to a division you hold\. Nothing was prepared\./.test(lastResult()), [cardOf(r4), lastResult().slice(0, 400)]);
  script = callTool({ file: { attached: 1 } });
  const r5 = await ask({ message: M, renders: FULL, attachments: [d4.id] }, 'turf.three');
  ok('  the same when the model leaves who out (never another division in its place)', !cardOf(r5)
    && /A document can only be filed to a division you hold\./.test(lastResult()), [cardOf(r5), lastResult().slice(0, 400)]);
  script = callTool({ file: { attached: 1 }, who: 'division' });
  const r5b = await ask({ message: M, renders: FULL, attachments: [d4.id] }, 'turf.three');
  ok('  and when the model gives who but leaves the division out: refused, never asked which of its own divisions', !cardOf(r5b)
    && /A document can only be filed to a division you hold\./.test(lastResult()), [cardOf(r5b), lastResult().slice(0, 400)]);
  ok('  and the file stays private', (await docRow(d4.id)).visibility === 'private');
  // A level above the asker's own there: the library's words.
  const d5 = await libDoc('pave.two', { filename: 'two-share.pdf', bytes: PDF('two share') });
  script = callTool({ file: { attached: 1 } });
  const r6 = await ask({ message: 'share this with Paving, level 3 and admins only', renders: FULL, attachments: [d5.id] }, 'pave.two');
  ok('a Paving level 2 asking for "level 3 and admins only": refused in the library\'s words', !cardOf(r6)
    && /You can only file a document in Paving for levels you hold there yourself\./.test(lastResult()), [cardOf(r6), lastResult().slice(0, 400)]);
  // The whole company: a company admin's only.
  const d6 = await libDoc('pave.three', { filename: 'company-share.pdf', bytes: PDF('company share') });
  script = callTool({ file: { attached: 1 } });
  const r7 = await ask({ message: 'share it with the whole company', renders: FULL, attachments: [d6.id] }, 'pave.three');
  ok('"share it with the whole company" from a login that is not a company admin: refused in the library\'s words', !cardOf(r7)
    && /Only a company admin can file a document for the whole company\./.test(lastResult()), [cardOf(r7), lastResult().slice(0, 400)]);
  const d7 = await libDoc('boss.a', { filename: 'boss-share.pdf', bytes: PDF('boss share') });
  const r8 = await ask({ message: 'share it with the whole company', renders: FULL, attachments: [d7.id] }, 'boss.a');
  const c8 = cardOf(r8);
  ok('  from a company admin: the card, Everyone in the company, level 1 and up', c8 && c8.kind === 'library.file'
    && /"after":"Everyone in the company, level 1 and up"/.test(flat(c8.blocks)), [r8.body && (r8.body.proposals || r8.body.error), lastResult().slice(0, 400)]);
  if (c8) await act({ op: 'cancel', id: c8.id, thread: r8.body.threadId }, 'boss.a');

  // A file attached earlier in the conversation, pointed at.
  const d9 = await libDoc('pave.three', { filename: 'earlier-share.pdf', bytes: PDF('earlier share') });
  script = () => ({ text: 'Got it.', stop: 'end_turn' });
  const r9a = await ask({ message: 'here is the curb spec', renders: FULL, attachments: [d9.id] }, 'pave.three');
  script = callTool({ file: { earlier: 'it' } });
  const r9 = await ask({ message: 'share it with Paving, level 1 and up', renders: FULL, threadId: r9a.body && r9a.body.threadId }, 'pave.three');
  const offered9 = (sent[0] && sent[0].tools || []).map(t => t.name).filter(n => /^propose_/.test(n));
  const c9 = cardOf(r9);
  ok('"share it with Paving, level 1 and up" with the file two messages back: the library card alone, with the earlier-files line',
    flat(offered9) === flat(['propose_library_filing']) && /Files attached earlier in this conversation can still be filed/.test(questionOf()), offered9);
  ok('  the card is for that file: Everyone in Paving, level 1 and up', c9 && c9.kind === 'library.file' && /earlier-share\.pdf/.test(flat(c9.blocks))
    && /"after":"Everyone in Paving, level 1 and up"/.test(flat(c9.blocks)), [r9.body && (r9.body.proposals || r9.body.error), lastResult().slice(0, 400)]);
  if (c9) await act({ op: 'cancel', id: c9.id, thread: r9.body.threadId }, 'pave.three');

  // Without a file: not offered.
  script = () => ({ text: 'Noted.', stop: 'end_turn' });
  await ask({ message: M, renders: FULL }, 'pave.three');
  ok(`"${M}" with no file: propose_library_filing is not offered (and no server line)`, !offered().includes('propose_library_filing')
    && !/The user asked to share a file/.test(questionOf()), offered());
  // Tags and the order's paperclip, through the turn.
  const d8 = await libDoc('pave.three', { filename: 'tag-share.pdf', bytes: PDF('tag share') });
  await ask({ message: 'share this with pave.two', renders: FULL, attachments: [d8.id] }, 'pave.three');
  ok('"share this with pave.two" with a file: the tag tools, not the library card', offered().includes('propose_tag_people') && !offered().includes('propose_library_filing'), offered());
  await ask({ message: 'put it on PO-0118', renders: FULL, attachments: [d8.id] }, 'pave.three');
  ok('"put it on PO-0118" with a file: the order\'s filing tool, not the library card', offered().includes('propose_attach_to_purchase_order')
    && !offered().includes('propose_library_filing'), offered());
  script = null;
}

// The review of Q19: another request in the same message keeps its tools,
// make words and the made file are never this, an old console keeps its
// answer, the words read and not read, the level question's answer, a level
// lowered before Confirm, several files, the card's words, and a file
// already shared.
async function shareReview() {
  section('Q19 review: another request beside the sharing words keeps its own tools; make words, the made file and an old console as before');
  const FULL = ['query', 'library', 'open', 'action', 'files', 'multi', 'places', 'po-file', 'make', 'tags'];
  const CONSOLE = ['query', 'library', 'open', 'action', 'files', 'multi'];
  const PANEL = ['query', 'library', 'open', 'preview', 'action', 'multi'];
  const g = (message, o = {}) => actions.intent.gate(Object.assign({ message, renders: FULL, threadOwned: true, shared: false, needs: null,
    fileCount: 1, records: [], hadFiles: false, drafts: 0 }, o));
  const alone = x => x.share === true && x.places === true && flat(x.placeKinds) === flat(['library.file']) && !x.files && !x.offer && !x.po
    && !x.tags && !x.save && !x.make && !x.makeHelp && !x.filesAsked;
  const beside = x => x.share === true && x.shareMore === true && x.places === true && (x.placeKinds || []).includes('library.file');
  for (const [m, want, what] of [
    ['Attach this to PO-0118. Share it with Paving too.', x => x.files === true && !x.offer, 'the order\'s filing tools'],
    ['Put this on PO-0118, please. Then share it with Paving, level 1 and up.', x => x.files === true && !x.offer, 'the order\'s filing tools'],
    ['Share this with Paving, level 1 and up. Also attach it to PO-0118.', x => x.files === true && !x.offer, 'the order\'s filing tools'],
    ['Share this with Paving. Then change the quantity on PO-0118 to 5.', x => x.offer === true && x.po === true && !x.del, 'the order\'s change tools'],
    ['Share this with Paving. Delete PO-0118.', x => x.offer === true && x.po === true && x.del === true, 'the order\'s change and delete tools'],
  ]) {
    const x = g(m);
    ok(`"${m}": ${what}, as before, and the library card beside them`, beside(x) && want(x), x);
  }
  const poOpen = { kind: 'po.create', card: { needs: { field: 'job', choices: [{ label: 'Hillcrest Lot', value: 'Hillcrest Lot' }] } } };
  const oq = g('Share this with Paving. Thanks!', { needs: poOpen });
  ok('an order\'s question still open: its tools stay, as before, with the library card beside them (and no "something else" line)', oq.share === true
    && oq.offer === true && flat(oq.kinds) === flat(['po.create']) && (oq.placeKinds || []).includes('library.file') && !oq.shareMore, oq);
  const mk = g('Make a PDF of the open Paving jobs. Share it with Paving, level 1 and up.', { fileCount: 0, hadFiles: true });
  ok('make words in another sentence with a file attached earlier: "it" is the file asked to be made (make, no library card)', mk.make === true && !mk.share && !mk.places, mk);
  const mk1 = g('Make a PDF of the open Paving jobs. Share it with Paving, level 1 and up.');
  ok('  the same with a file on this message', mk1.make === true && !mk1.share && !mk1.places, mk1);
  for (const o of [{ drafts: 1 }, {}]) {
    const x = g('Save the file you made. Share it with Paving.', o);
    ok(`"Save the file you made. Share it with Paving." with a file attached${o.drafts ? ' and a made file waiting' : ''}: never the share card for the attached file`, !x.share && !x.places, x);
  }
  const oldMake = g('Share this with Paving. Make a PDF of the open purchase orders.', { renders: CONSOLE });
  ok('an old console (no places, no make), sharing words beside make words: still "cannot make a file", and no order tool', oldMake.makeHelp === true
    && !oldMake.offer && !oldMake.po && !oldMake.share, oldMake);
  const panelMake = g('Share this with Paving. Make a PDF of the open purchase orders.', { renders: PANEL, fileCount: 0, hadFiles: true });
  ok('  the floating panel the same', panelMake.makeHelp === true && !panelMake.offer && !panelMake.po, panelMake);
  const tg = g('Share this with Paving. Also tag pave.two on it.');
  ok('tag words beside the sharing words: the tag card (tag words are read first)', tg.tags === true && !tg.share && !tg.places, tg);
  const sv = g('share it with Paving, level 1 and up', { fileCount: 0, hadFiles: true, drafts: 0, saveDraft: 7 });
  ok('a pressed Save button whose text reads as sharing words: the save card (a made file\'s save is read first)', sv.save === true && !sv.share && !sv.places, sv);

  section('Q19 review: the file named in the sharing words, and words the library has no level for');
  for (const m of ['share the curb spec with Paving, level 1 and up', 'share my curb spec with Paving', 'share sample-named-x.pdf with Paving, level 1 and up',
    'share "Curb Spec" with Paving', 'share the second one with Paving, level 1 and up', 'let Paving see the attached spec',
    'share this with everyone in Paving, sales included', 'share this with Paving, level 3 and admins only']) {
    ok(`"${m}": the library card`, alone(g(m)), g(m));
  }
  for (const m of ['share this with Paving sales', 'share this with the Paving sales team', 'share this with Paving level 1 only', 'share this with Paving admins only',
    'share the report with Paving', 'share the weekly report with Paving', 'share the list with Paving']) {
    const x = g(m);
    ok(`"${m}": not read as sharing a file (the card is never wider than the words)`, !x.share && !(x.places && flat(x.placeKinds) === flat(['library.file'])), x);
  }

  section('Q19 review through the chat turn');
  const ask = async (body, user) => { sent.length = 0; callIndex = 0; return call(askHandler, 'POST', '/api/ai/mathis', Object.assign({ division: 'all', turnId: turnId(), today: TODAY }, body), user); };
  const offered = () => (sent[0] && sent[0].tools || []).map(t => t.name).filter(n => /^propose_/.test(n));
  const cardOf = r => (r.body && r.body.proposals && r.body.proposals[0]) || null;
  const whoOf = c => { const m = /"Who can read it","after":"([^"]*)"/.exec(flat(c && c.blocks)); return m ? m[1] : null; };
  const lastResult = () => {
    const msgs = (sent[sent.length - 1] && sent[sent.length - 1].messages) || [];
    const blocks = msgs.flatMap(m => (Array.isArray(m.content) ? m.content : [])).filter(b => b && b.type === 'tool_result');
    return blocks.length ? flat(blocks[blocks.length - 1].content) : '';
  };
  const callTool = input => (body, i) => (i === 0
    ? { tools: [{ name: 'propose_library_filing', input }], stop: 'tool_use' }
    : { text: 'Here is the card.', stop: 'end_turn' });

  // A PO request in another sentence keeps its tool, with the library card beside it.
  const dA = await libDoc('pave.three', { filename: 'combo-spec.pdf', bytes: PDF('combo spec') });
  script = () => ({ text: 'ok', stop: 'end_turn' });
  await ask({ message: 'Attach this to PO-0118. Share it with Paving too.', renders: FULL, attachments: [dA.id] }, 'pave.three');
  ok('"Attach this to PO-0118. Share it with Paving too.": the order\'s attach tool and the library card, and told one card a message',
    offered().includes('propose_attach_to_purchase_order') && offered().includes('propose_library_filing')
    && /Their message asks for something else too: one card is made per message/.test(questionOf()), offered());
  await ask({ message: 'Share this with Paving. Then change the quantity on PO-0118 to 5.', renders: FULL, attachments: [dA.id] }, 'pave.three');
  ok('"Share this with Paving. Then change the quantity on PO-0118 to 5.": the order\'s change tool and the library card',
    offered().includes('propose_purchase_order_change') && offered().includes('propose_library_filing'), offered());
  await ask({ message: 'share this with Paving, level 1 and up', renders: FULL, attachments: [dA.id] }, 'pave.three');
  ok('  the sharing words alone: no "something else" line', !/Their message asks for something else too/.test(questionOf())
    && /The user asked to share a file/.test(questionOf()), questionOf().slice(-600));

  // Make words, then "share it", with a private file attached earlier: never that file.
  const dE = await libDoc('pave.three', { filename: 'private-bid-notes.pdf', bytes: PDF('private bid notes') });
  script = () => ({ text: 'Got it.', stop: 'end_turn' });
  const rE0 = await ask({ message: 'here are my bid notes', renders: FULL, attachments: [dE.id] }, 'pave.three');
  script = callTool({ file: { earlier: 'it' } });
  const rE = await ask({ message: 'Make a PDF of the open Paving jobs. Share it with Paving, level 1 and up.', renders: FULL,
    threadId: rE0.body && rE0.body.threadId }, 'pave.three');
  ok('"Make a PDF of the open Paving jobs. Share it with Paving, level 1 and up." after an earlier private file: no library card offered, no sharing line',
    !offered().includes('propose_library_filing') && !/The user asked to share a file/.test(questionOf()) && !cardOf(rE), [offered(), cardOf(rE)]);
  ok('  a model that calls it anyway gets no such tool, and the earlier file stays private',
    /There is no tool called propose_library_filing here/.test(lastResult()) && (await docRow(dE.id)).visibility === 'private', lastResult().slice(0, 300));

  // An old console (no places, no make): make words beside the sharing words keep its answer.
  script = () => ({ text: 'ok', stop: 'end_turn' });
  await ask({ message: 'Share this with Paving. Make a PDF of the open purchase orders.', renders: CONSOLE, attachments: [dA.id] }, 'pave.three');
  ok('an old console: "Share this with Paving. Make a PDF of the open purchase orders." offers no order tool and says the page cannot make files',
    !offered().some(n => /purchase_order|delivery/.test(n)) && /from before Mathis could make files here/.test(questionOf()), offered());

  // The level question's answer: the request's sharing words still say who, when the model leaves who out both times.
  const dL = await libDoc('pave.three', { filename: 'grade-sheet.pdf', bytes: PDF('grade sheet') });
  script = callTool({ file: { attached: 1 } });
  const rL = await ask({ message: 'let Paving level 2 and up see this', renders: FULL, attachments: [dL.id] }, 'pave.three');
  const cL = cardOf(rL);
  ok('"let Paving level 2 and up see this": the level question', cL && cL.status === 'needs' && cL.needs.field === 'level', cL || lastResult().slice(0, 300));
  script = callTool({ file: { attached: 1 } });
  const rL2 = await ask({ message: 'level 1 and up', renders: FULL, threadId: rL.body && rL.body.threadId }, 'pave.three');
  const cL2 = cardOf(rL2);
  ok('  the answer "level 1 and up" with who left out again: the card, Everyone in Paving, level 1 and up (never "already in your library")',
    cL2 && cL2.status === 'proposed' && whoOf(cL2) === 'Everyone in Paving, level 1 and up', [cL2 && cL2.status, whoOf(cL2), lastResult().slice(0, 300)]);
  const yL = cL2 ? await act({ op: 'confirm', id: cL2.id, thread: rL2.body.threadId, acks: ['audience'] }, 'pave.three') : NONE;
  const aL = await docRow(dL.id);
  ok('  Confirm with the tick files it so', yL.statusCode === 200 && aL.visibility === 'division' && aL.division === 'paving' && aL.min_level === 'basic',
    [yL.statusCode, yL.body && yL.body.error, aL && [aL.visibility, aL.division, aL.min_level]]);
  script = callTool({ file: { attached: 1 }, who: 'division', division: 'Paving' });
  const rM = await ask({ message: 'let Paving level 2 and up see this', renders: FULL, attachments: [(await libDoc('pave.three', { filename: 'grade-two.pdf', bytes: PDF('grade two') })).id] }, 'pave.three');
  script = callTool({ file: { attached: 1 } });
  const rM2 = await ask({ message: 'level 3 and admins only', renders: FULL, threadId: rM.body && rM.body.threadId }, 'pave.three');
  ok('  the same when the model named Paving only on the first turn', cardOf(rM2) && whoOf(cardOf(rM2)) === 'Everyone in Paving, level 3 and admins only',
    [cardOf(rM2) && cardOf(rM2).status, whoOf(cardOf(rM2)), lastResult().slice(0, 300)]);
  if (cardOf(rM2)) await act({ op: 'cancel', id: cardOf(rM2).id, thread: rM2.body.threadId }, 'pave.three');

  // A level lowered between the card and its Confirm: refused, the file stays private.
  const lowId = Number((await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
    VALUES ('share.low', $1, 'x', 'level1', $2, false) RETURNING id`, [CO, JSON.stringify({ paving: 'level3' })]))[0].id);
  IDS['share.low'] = lowId;
  TOKENS['share.low'] = token('share.low', { roles: { paving: 'level3' } });
  const dW = await libDoc('share.low', { filename: 'lowered.pdf', bytes: PDF('lowered') });
  script = callTool({ file: { attached: 1 } });
  const rW = await ask({ message: 'share this with Paving, level 3 and admins only', renders: FULL, attachments: [dW.id] }, 'share.low');
  const cW = cardOf(rW);
  ok('a Paving level 3: the card, Everyone in Paving, level 3 and admins only', cW && whoOf(cW) === 'Everyone in Paving, level 3 and admins only', cW || lastResult().slice(0, 300));
  await q('UPDATE users SET division_roles = $1 WHERE id = $2', [JSON.stringify({ paving: 'level1' }), lowId]);
  const yW = cW ? await act({ op: 'confirm', id: cW.id, thread: rW.body.threadId, acks: ['audience'] }, 'share.low') : NONE;
  ok('  lowered to Paving level 1 before Confirm: refused in the library\'s words, and the file stays private', yW.statusCode === 403
    && /levels you hold there yourself/.test(flat(yW.body)) && (await docRow(dW.id)).visibility === 'private', [yW.statusCode, yW.body]);

  // Two files attached, "share these": one card, which says so.
  const d2a = await libDoc('pave.three', { filename: 'two-a.pdf', bytes: PDF('two a') });
  const d2b = await libDoc('pave.three', { filename: 'two-b.pdf', bytes: PDF('two b') });
  script = callTool({ file: { attached: 1 }, who: 'division', division: 'Paving', level: 'level 1 and up' });
  const r2 = await ask({ message: 'share these with Paving, level 1 and up', renders: FULL, attachments: [d2a.id, d2b.id] }, 'pave.three');
  const c2 = cardOf(r2);
  ok('two files attached, "share these with Paving, level 1 and up": one card, which says it is for the first only and the other is not changed',
    c2 && (c2.notes || []).some(n => /this card is for "two-a\.pdf" only\. The other file attached is not changed: confirm this one, then ask for the next\./.test(typeof n === 'string' ? n : String(n && n.text || ''))), c2 && c2.notes);
  ok('  and the model is told the same', /this card is for \\"two-a\.pdf\\" only\. The other file attached is not changed/.test(lastResult()), lastResult().slice(0, 500));
  if (c2) await act({ op: 'cancel', id: c2.id, thread: r2.body.threadId }, 'pave.three');

  // The card's words for everyone in a division.
  const dV = await libDoc('pave.three', { filename: 'visible-memo.pdf', bytes: PDF('visible memo') });
  script = callTool({ file: { attached: 1 } });
  const rV = await ask({ message: 'make this visible to everyone in Paving', renders: FULL, attachments: [dV.id] }, 'pave.three');
  const cV = cardOf(rV);
  ok('"make this visible to everyone in Paving": "Everyone in Paving, sales included" (never "everyone" twice)', cV && whoOf(cV) === 'Everyone in Paving, sales included'
    && cV.ack && /^Everyone in Paving, sales included, and Mathis/.test(cV.ack.label), [whoOf(cV), cV && cV.ack]);
  if (cV) await act({ op: 'cancel', id: cV.id, thread: rV.body.threadId }, 'pave.three');

  // A file already shared that way.
  const dS = await libDoc('pave.three', { filename: 'shared-already.pdf', bytes: PDF('shared already'), visibility: 'division', division: 'paving', minLevel: 'basic' });
  script = callTool({ file: { attached: 1 } });
  const rS = await ask({ message: 'share this with Paving, level 1 and up', renders: FULL, attachments: [dS.id] }, 'pave.three');
  ok('a file already shared with Paving, level 1 and up: "already shared that way", never "Say who to share it with"', !cardOf(rS)
    && /is already shared that way in your library: Everyone in Paving, level 1 and up\. There is nothing to change\./.test(lastResult())
    && !/Say who to share it with/.test(lastResult()), lastResult().slice(0, 300));

  // Two files sent earlier: one named by its file name is shared; "it" is never guessed.
  script = () => ({ text: 'Got it.', stop: 'end_turn' });
  const dF = await libDoc('pave.three', { filename: 'sample-first-earlier.pdf', bytes: PDF('first earlier') });
  const dG = await libDoc('pave.three', { filename: 'sample-second-earlier.pdf', bytes: PDF('second earlier') });
  const rF = await ask({ message: 'here is the first one', renders: FULL, attachments: [dF.id] }, 'pave.three');
  const th = rF.body && rF.body.threadId;
  await ask({ message: 'and here is the second one', renders: FULL, attachments: [dG.id], threadId: th }, 'pave.three');
  script = callTool({ file: { earlier: 'sample-second-earlier.pdf' } });
  const rG = await ask({ message: 'share sample-second-earlier.pdf with Paving, level 1 and up', renders: FULL, threadId: th }, 'pave.three');
  ok('two files sent earlier, "share sample-second-earlier.pdf with Paving, level 1 and up": the card for that file', cardOf(rG)
    && /sample-second-earlier/.test(flat(cardOf(rG).blocks)) && whoOf(cardOf(rG)) === 'Everyone in Paving, level 1 and up', [offered(), lastResult().slice(0, 300)]);
  if (cardOf(rG)) await act({ op: 'cancel', id: cardOf(rG).id, thread: rG.body.threadId }, 'pave.three');
  // The owner's call (26 December): "share it" there asks which, one button a file.
  script = callTool({ file: { earlier: 'it' } });
  const rH = await ask({ message: 'share it with Paving, level 1 and up', renders: FULL, threadId: th }, 'pave.three');
  const nH = cardOf(rH);
  ok('  "share it with Paving, level 1 and up" there: "Which of the files you sent earlier?", a button a file, newest first, never a guess',
    nH && nH.status === 'needs' && nH.kind === 'library.file' && nH.needs.question === 'Which of the files you sent earlier?'
      && flat(nH.needs.choices.map(c => [c.label, c.value])) === flat([['sample-second-earlier.pdf', `file #${dG.id}`], ['sample-first-earlier.pdf', `file #${dF.id}`]]),
    [nH, lastResult().slice(0, 300)]);
  ok('  …and both stay private while it asks', (await docRow(dF.id)).visibility === 'private' && (await docRow(dG.id)).visibility === 'private');
  // The button for the first file; the model sends it back and leaves who out.
  script = callTool({ file: { earlier: `file #${dF.id}` } });
  const rI = await ask({ message: `file #${dF.id}`, renders: FULL, threadId: th }, 'pave.three');
  const cI = cardOf(rI);
  ok('  its button pressed: the card for sample-first-earlier.pdf, Everyone in Paving, level 1 and up (the request\'s words kept)', cI && cI.status === 'proposed'
    && cI.kind === 'library.file' && /sample-first-earlier/.test(flat(cI.blocks)) && !/sample-second-earlier/.test(flat(cI))
    && whoOf(cI) === 'Everyone in Paving, level 1 and up', [rI.body && (rI.body.proposals || rI.body.error), lastResult().slice(0, 300)]);
  const bullets = c => ((c && c.sections) || []).filter(x => x.key === 'afterwards').flatMap(x => x.items || []).map(x => (typeof x === 'string' ? x : x && x.text) || '');
  ok('  every Afterwards line on the card ends with a full stop', bullets(cI).length === 3 && bullets(cI).every(t => /\.$/.test(t)), bullets(cI));
  const yI = cI ? await act({ op: 'confirm', id: cI.id, thread: rI.body.threadId, acks: ['audience'] }, 'pave.three') : NONE;
  const fI = await docRow(dF.id);
  ok('  Confirm with the tick: that file is Paving, level 1 and up; the other stays private', yI.statusCode === 200 && yI.body.card.status === 'done'
    && fI.visibility === 'division' && fI.division === 'paving' && fI.min_level === 'basic' && (await docRow(dG.id)).visibility === 'private', [yI.statusCode, yI.body, fI]);
  // An older console (no 'places') keeps its answer: no card, no question, nothing shared.
  script = callTool({ file: { earlier: 'it' } });
  const rJ = await ask({ message: 'share it with Paving, level 1 and up', renders: CONSOLE, threadId: th }, 'pave.three');
  ok('  an older console asking the same: no library tool and no question, as before (it is told a reload brings it)', !offered().includes('propose_library_filing')
    && !cardOf(rJ) && (await docRow(dG.id)).visibility === 'private', [offered(), rJ.body && rJ.body.proposals]);
  // The card's lines when it makes a file private again.
  const dK = await libDoc('pave.three', { filename: 'shared-notes.pdf', bytes: PDF('shared notes'), visibility: 'division', division: 'paving', minLevel: 'basic' });
  const pK = await propose('pave.three', 'propose_library_filing', { file: { attached: 1 }, who: 'only_me' },
    { message: 'make this only me again', attachments: [att(dK)] });
  const cK = pK.card;
  ok('the card that makes a file private again: "Only me", and every Afterwards line ends with a full stop', cK && cK.status === 'proposed' && whoOf(cK) === 'Only me'
    && bullets(cK).length === 3 && bullets(cK).every(t => /\.$/.test(t)) && bullets(cK)[0] === 'Only you can read it, and Mathis when you ask.', [bullets(cK), pK.error]);
  await cancel('pave.three', pK);
  script = null;
}

(async () => {
  // Each part runs on its own: one that throws is one failure, and the rest still run.
  const part = async (f, arg) => {
    try { return await f(arg); } catch (err) {
      failed++;
      console.log(`  ✗ ${f.name} threw: ` + String(err && err.stack || err).split('\n').slice(0, 3).join(' | '));
      script = null; handlerHook = null;
      return undefined;
    }
  };
  try {
    await setUp();
    const ctx = await part(libraryLevels);
    await part(libraryConfirm, ctx || {});
    await part(libraryFolders);
    await part(safetyPost);
    await part(logo);
    await part(othersAndMade);
    await part(oldConsole);
    await part(otherDivisions);
    await part(allowLists);
    await part(existingReaders);
    await part(reviewLevels);
    await part(reviewFolders);
    await part(reviewLogs);
    await part(reviewConfirm);
    await part(reviewTurns);
    await part(shareTurns);
    await part(shareReview);
  } catch (err) {
    failed++;
    console.log('  ✗ the suite threw: ' + (err && err.stack || err));
  } finally {
    try { await cleanUp(); } catch { /* left for the next run */ }
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
