#!/usr/bin/env node
'use strict';
/**
 * Mathis files what it is given (PR 1F), the page half, in a real browser,
 * against the real handlers on a real Postgres (PLAN-attach-files section 8,
 * "test-mathis-files-browser.js").
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-mathis-files-browser.js
 *      (schema applied: auth-schema.sql then neon-schema.sql; Chromium at
 *       PW_CHROMIUM or /opt/pw-browsers/chromium; skips when playwright or
 *       Chromium is missing). ONLY=<words> runs the sections whose names hold
 *       them. SHOTS=<folder> also saves preview pictures, at twice the pixels,
 *       each under a red "PREVIEW — STAND-IN DATA, NOT DATAWATCH" banner.
 *
 * What it holds the pages to:
 *   - the console (mathis.html, widget m13) claims 'files' as well as
 *     'action'; a library file is attached as a chip ("file only" for one it
 *     cannot read) and goes with the question;
 *   - a file card: the order or folder in its title, one row per file with
 *     its name, type and size and where it came from, a thumbnail (a
 *     picture) or its first lines (a document), Where / Who will be able to
 *     read it / Afterwards, never a dollar figure, every value text;
 *   - before it is confirmed, Preview on the card opens the reader on the
 *     library copy (Escape closes it, the card still confirms), only for a
 *     file the reader shows: a Word file once its first lines are back, never
 *     one the library could not read;
 *   - Confirm double-clicked files once; the done card lists each file with
 *     Open (the vault, with the order for the purchasing carve-out), Undo and
 *     Take off the order, each with its note; since widget m16 a picture or
 *     PDF also has Preview, the reader asking the vault through the same
 *     order;
 *   - an open purchase-orders.html tab shows the order's paperclip count go
 *     up, and back down after Undo, with no reload (S6, the 'doc' message);
 *   - an open tracker.html PO tab shows the delivery's paperclip count go up
 *     (S7);
 *   - an open tracker.html Documents tab on the job shows the files filed
 *     into its folder with no reload, but never under the user's hand: not
 *     while the cursor is in its search box or one of its dialogs is open,
 *     and as soon as they are done (S7);
 *   - no folder named: a question with one button per folder, none pressed;
 *     the button pressed is sent as the next message and the card follows;
 *   - three files on one card: "3 files", one row each;
 *   - a PO number printed on a file is ONE unselected button, labelled where
 *     it was seen; nothing is made until it is pressed;
 *   - the audience tick box keeps Confirm off until it is ticked, and the
 *     confirm says so (acks);
 *   - Undo opens a red card under the done one that needs the file name
 *     typed; once it lands, the file's row says where it went;
 *   - a level 2 takes a file off the order;
 *   - level 1 gets no card; a PR 1 console build (renders without 'files')
 *     and the floating panel are offered no file tools;
 *   - the division change log names the files of a card, and another
 *     reader's unfiled file only as "a file from …'s Mathis library";
 *   - a 390 px phone: the card and its done state fit, the buttons in reach.
 *
 * Harness (as scripts/test-mathis-actions-browser.js): a local server serving
 * the repository's own pages and running api/ai/mathis.js (with a stand-in
 * model: the SDK is replaced in-process and nothing reaches the network),
 * api/ai/mathis-actions.js, api/ai/mathis-module.js, api/ai/mathis-library.js,
 * api/purchase-orders.js, api/po-catalog.js, api/daily-rows.js,
 * api/documents.js, api/document-upload-url.js and api/document-download.js
 * in-process on this Postgres. Object storage is an in-memory S3 behind the
 * server's global.fetch and, for the browser, behind a route on the bucket's
 * host. The job pages' /api/data reads are answered from app_data. The test
 * runs against whatever files sit beside it: copied into a worktree of an
 * older commit, it runs against that commit's pages and server.
 *
 * Company MATHFILB; invented jobs, orders, files and people. Every row it
 * stores is deleted at the end.
 */

let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
const fs     = require('fs');
const path   = require('path');
const http   = require('http');
const zlib   = require('zlib');
const crypto = require('crypto');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const CHROME = [process.env.PW_CHROMIUM, '/opt/pw-browsers/chromium', '/opt/pw-browsers/chromium-1194/chrome-linux/chrome']
  .find(p => p && fs.existsSync(p));
if (!CHROME) { console.log('no Chrome/Chromium on this box — skipping'); process.exit(0); }

const { Pool } = require('pg');
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'mathis-files-browser-secret';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://stub/neondb';
// The model is stubbed below; this placeholder only gets the handler past its
// "configured?" check. Nothing here reaches the network.
process.env.ANTHROPIC_API_KEY = 'sk-ant-test-stub';
process.env.S3_ENDPOINT = 'https://acct.r2.cloudflarestorage.com';
process.env.S3_BUCKET = 'fct-test';
process.env.S3_ACCESS_KEY_ID = 'test';
process.env.S3_SECRET_ACCESS_KEY = 'test';
delete process.env.S3_MAX_UPLOAD_BYTES;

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

// ── The in-memory object store (the server's side) ─────────────────────────
const S3 = new Map();          // key -> { body: Buffer, type }
function s3Res(status, headers, body) {
  const h = Object.assign({}, headers || {});
  return { ok: status >= 200 && status < 300, status,
    headers: { get: k => (h[String(k).toLowerCase()] == null ? null : String(h[String(k).toLowerCase()])) },
    text: async () => (body == null ? '' : String(body)),
    arrayBuffer: async () => (Buffer.isBuffer(body) ? body : Buffer.from(String(body || ''))) };
}
const s3Key = url => new URL(String(url)).pathname.split('/').slice(2).map(s => decodeURIComponent(s)).join('/');
global.fetch = async (url, init = {}) => {
  const method = String(init.method || 'GET').toUpperCase();
  const key = s3Key(url);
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
// `model`: (the user's words, the tools offered) -> a tool call { tool, input }
// or { text }. A turn after a tool result is the answer.
const sdkPath = require.resolve('@anthropic-ai/sdk');
const sent = [];
let model = null;
const ANSWER = 'The card is ready to confirm.';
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
    const json = JSON.stringify(t.input || {});
    yield { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: json.slice(0, 5) } };
    yield { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: json.slice(5) } };
    yield { type: 'content_block_stop', index };
    index++;
  }
  yield { type: 'message_delta', delta: { stop_reason: turn.stop || 'end_turn' } };
  yield { type: 'message_stop' };
}
function planTurn(body) {
  const msgs = body.messages || [];
  const last = msgs[msgs.length - 1] || {};
  const parts = Array.isArray(last.content) ? last.content : [{ type: 'text', text: String(last.content || '') }];
  if (parts.some(x => x && x.type === 'tool_result')) return { text: ANSWER, stop: 'end_turn' };
  const all = parts.filter(x => x && x.type === 'text').map(x => x.text).join('\n');
  const at = all.lastIndexOf('QUESTION: ');
  const words = at >= 0 ? all.slice(at + 10) : all;
  const offered = (body.tools || []).map(t => t.name);
  const t = model ? model(words, offered) : null;
  if (t && t.tool && offered.includes(t.tool)) return { tools: [{ name: t.tool, input: t.input }], stop: 'tool_use' };
  return { text: (t && t.text) || 'Noted.', stop: 'end_turn' };
}
function FakeAnthropic() {
  this.messages = {
    create: (body) => {
      sent.push(body);
      const gen = eventsFor(planTurn(body));
      return Promise.resolve({ [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve(gen.next()) }) });
    },
  };
}
require.cache[sdkPath] = { id: sdkPath, filename: sdkPath, loaded: true, exports: FakeAnthropic };

const jwt = require('jsonwebtoken');
const handler = rel => { try { return require(path.join(ROOT, rel)); } catch (e) { console.log('    (no ' + rel + ': ' + e.message + ')'); return null; } };
// A register or a trash of the vault that fails, for the cards that end
// interrupted, part filed or refused. Only the card runner's own calls (they
// carry req.mathis) are failed: set docFail, press Confirm, clear it.
let docFail = null;
try {
  const docsPath = require.resolve(path.join(ROOT, 'api/documents.js'));
  const realDocs = require(docsPath);
  const failing = async (req, res) => {
    const f = docFail;
    const b = req.body || {};
    if (f && req.mathis && req.method === 'POST' && b.storageKey && f.registerFailFrom != null) {
      f.count = (f.count || 0) + 1;
      if (f.count >= f.registerFailFrom) return res.status(f.status || 500).json({ error: f.msg || 'The vault is down.' });
    }
    if (f && req.mathis && req.method === 'DELETE' && f.delFail) return res.status(403).json({ error: 'The trash refused.' });
    return realDocs(req, res);
  };
  require.cache[docsPath].exports = Object.assign(failing, realDocs);
} catch (e) { console.log('    (no api/documents.js: ' + e.message + ')'); }
const HANDLERS = {
  '/api/ai/mathis':          handler('api/ai/mathis.js'),
  '/api/ai/mathis-actions':  handler('api/ai/mathis-actions.js'),
  '/api/ai/mathis-module':   handler('api/ai/mathis-module.js'),
  '/api/ai/mathis-library':  handler('api/ai/mathis-library.js'),
  '/api/purchase-orders':    handler('api/purchase-orders.js'),
  '/api/po-catalog':         handler('api/po-catalog.js'),
  '/api/daily-rows':         handler('api/daily-rows.js'),
  '/api/documents':          handler('api/documents.js'),
  '/api/document-upload-url': handler('api/document-upload-url.js'),
  '/api/document-download':  handler('api/document-download.js'),
};
// The library never reads a file with the model here: every file is put in
// by hand below, already read.
try {
  const lib = require(path.join(ROOT, 'api/lib/mathis-library.js'));
  if (lib && lib._deps) lib._deps.docOcr = async () => ({ text: '', pages: 1 });
} catch { /* an older tree */ }

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 1200) : '')); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);

// ── The company ─────────────────────────────────────────────────────────────
const CO = 'MATHFILB';
const PEOPLE = {
  'alex.r': { name: 'Alex R.', roles: { turf: 'admin', paving: 'admin', purchase_orders: 'admin' } },
  'sam.t':  { name: 'Sam T.',  roles: { turf: 'level2' } },
  'lee.k':  { name: 'Lee K.',  roles: { turf: 'level1' } },
};
const IDS = {}, TOKENS = {};

async function cleanUp() {
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM po_deliveries WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM purchase_orders WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM daily_tracking WHERE company_code = $1', [CO]);
  await q('DELETE FROM record_tombstones WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM record_tombstone_rejects WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM procurement_items WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM document_links WHERE document_id IN (SELECT id FROM project_documents WHERE company_code = $1)', [CO]);
  await q('DELETE FROM document_audit_log WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM project_documents WHERE company_code = $1', [CO]);
  await q('DELETE FROM project_folders WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_action_items WHERE action_id IN (SELECT id FROM mathis_actions WHERE company_code = $1)', [CO]).catch(() => {});
  await q('DELETE FROM mathis_action_log WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_actions WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_messages WHERE thread_id IN (SELECT id FROM mathis_threads WHERE company_code = $1)', [CO]);
  await q('DELETE FROM mathis_threads WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_usage WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM mathis_gaps WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM mathis_library_docs WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_library_folders WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM users WHERE company_code = $1', [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}

function fakeRes() {
  return { statusCode: 200, body: null, headers: {}, chunks: [],
    setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; },
    writeHead(c) { this.statusCode = c; return this; }, write(s) { this.chunks.push(String(s)); return true; } };
}
async function callApi(method, url, body, as, extra) {
  const u = new URL(url, 'http://x');
  const res = fakeRes();
  await HANDLERS[u.pathname]({ method, query: Object.fromEntries(u.searchParams), body: body == null ? {} : body,
    headers: Object.assign({ authorization: 'Bearer ' + TOKENS[as || 'alex.r'], 'x-fct-page-rev': '99' }, extra || {}) }, res);
  return res;
}
const latest = async user => (await q('SELECT id, status, kind, card FROM mathis_actions WHERE company_code = $1 AND user_id = $2 ORDER BY created_at DESC, id DESC LIMIT 1', [CO, IDS[user]]))[0] || null;
const actionCount = async () => Number((await q('SELECT count(*)::int AS n FROM mathis_actions WHERE company_code = $1', [CO]))[0].n);
async function docsOn(poId) {
  return q(`SELECT d.id, d.filename, d.deleted_at FROM project_documents d
            WHERE d.company_code = $1 AND d.deleted_at IS NULL
              AND EXISTS (SELECT 1 FROM document_links l WHERE l.document_id = d.id AND l.link_type = 'po' AND l.target_id = $2)
            ORDER BY d.id`, [CO, poId]);
}
const liveDocs = () => q('SELECT id, filename FROM project_documents WHERE company_code = $1 AND deleted_at IS NULL ORDER BY id', [CO]);

// ── Pictures and documents (invented) ───────────────────────────────────────
function crc32(buf) {
  let crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    let c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
// A small real picture (a stone pile under a sky, in the given tints), padded
// with a comment to a round size so the card reads "512 KB".
function png(tint, padTo) {
  const w = 160, h = 120;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = y * (w * 3 + 1) + 1 + x * 3;
      const pile = y > 55 + Math.abs(x - 80) * 0.6 && y < 100;
      const rgb = pile ? [128 + tint[0], 124 + tint[1], 118] : y < 60 ? [150, 190 + tint[2], 230] : [86, 140 + tint[1], 70];
      raw[o] = Math.min(255, rgb[0]); raw[o + 1] = Math.min(255, rgb[1]); raw[o + 2] = Math.min(255, rgb[2]);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const head = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk('IHDR', ihdr), pngChunk('IDAT', zlib.deflateSync(raw))]);
  const end = pngChunk('IEND', Buffer.alloc(0));
  const fill = padTo - head.length - end.length - 12;
  const pad = fill > 8 ? pngChunk('tEXt', Buffer.concat([Buffer.from('Comment\0'), Buffer.alloc(fill - 8, 0x20)])) : Buffer.alloc(0);
  return Buffer.concat([head, pad, end]);
}
const PDF = (text, size) => {
  const base = Buffer.from(`%PDF-1.4\n% ${text}\n`);
  return Buffer.concat([base, Buffer.alloc(Math.max(0, size - base.length - 6), 0x30), Buffer.from('\n%%EOF')]);
};
const HALF_MB = 524288, ONE_MB = 1048576;
const CT = { png: 'image/png', pdf: 'application/pdf', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };
async function libDoc(owner, o) {
  const bytes = o.bytes;
  const ext = (/\.([a-z]+)$/i.exec(o.filename) || [])[1] || 'png';
  const r = await q(`INSERT INTO mathis_library_docs (company_code, owner_id, owner_name, visibility, division, min_level, title, filename,
                       content_type, kind, size_bytes, sha256, part_count, status, text_chars)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 1, $13, $14) RETURNING id`,
  [CO, IDS[owner], owner, o.visibility || 'private', o.division || null, o.minLevel || 'basic', o.title || o.filename, o.filename,
    CT[ext.toLowerCase()] || 'image/png', ext === 'pdf' ? 'pdf' : ext === 'docx' ? 'docx' : 'image', bytes.length,
    crypto.createHash('sha256').update(bytes).digest('hex'), o.status || 'ready', o.text ? o.text.length : 0]);
  const id = Number(r[0].id);
  await q('INSERT INTO mathis_library_parts (doc_id, company_code, part_no, bytes) VALUES ($1, $2, 0, $3)', [id, CO, bytes]);
  if (o.text) await q('INSERT INTO mathis_library_chunks (doc_id, company_code, chunk_no, page, body) VALUES ($1, $2, 0, 1, $3)', [id, CO, o.text]);
  return { id, bytes, filename: o.filename };
}
const LIB = {};

function order(o) {
  return Object.assign({ id: 'o' + crypto.randomBytes(4).toString('hex'), po_number: '', title: '', supplier: 'Acme Aggregates', status: 'pending',
    date_created: '2026-12-01', project_id: '', cost_code: '', sub_code: '', notes: '', lines: [] }, o);
}
const HOSTILE = 'survey <img src=x onerror="window.__pwned=1">.png';
// A camera export's name: one long run with no space to break at.
const LONG_NAME = 'DJI_20261203_074512_NORTHGATE_' + 'PANORAMA'.repeat(8) + '.png';

async function setUp() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Files Browser Co', '{turf,paving,purchase_orders}')", [CO]);
  for (const [username, p] of Object.entries(PEOPLE)) {
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
                         VALUES ($1, $2, 'x', 'level1', $3, false) RETURNING id`, [username, CO, JSON.stringify(p.roles)]))[0].id;
    IDS[username] = id;
    TOKENS[username] = jwt.sign({ userId: id, username, name: p.name, companyCode: CO, role: 'level1', divisionRoles: p.roles },
      process.env.JWT_SECRET);
  }
  const blob = (k, v) => q('INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb)', [`${CO}:${k}`, JSON.stringify(v)]);
  await blob('fct_projects_index', ['nf1', 'rv']);
  const bid = [{ cost_code: '02-200', sub_code: '10', description: 'Stone Base' }, { cost_code: '03-100', sub_code: '', description: 'Drainage' }];
  await blob('fct_project_nf1', { id: 'nf1', 'project-name': 'Northfield Park', 'job-number': '24-101', bidItems: [bid[0]] });
  await blob('fct_project_rv', { id: 'rv', 'project-name': 'Riverside Complex', 'job-number': '24-118', bidItems: bid });
  await blob('fct_lists', { suppliers: [{ name: 'Acme Aggregates' }], employees: [{ name: 'Alex R.' }, { name: 'Sam T.' }] });
  const seed = [
    order({ id: 'po120', po_number: 'PO-0120', title: 'Stone for the lot', project_id: 'rv', cost_code: '02-200', sub_code: '10',
      lines: [{ id: 'ln1', date: '2026-12-03', qty: 20, unit: 'tons', unit_cost: 10, invoice_num: 'T-5512' },
        { id: 'ln2', date: '2026-12-09', qty: 10, unit: 'tons', unit_cost: 10, invoice_num: 'T-5530' }] }),
    order({ id: 'po121', po_number: 'PO-0121', title: 'Shop rags' }),
    order({ id: 'po122', po_number: 'PO-0122', title: 'Fill', project_id: 'nf1', cost_code: '02-200', sub_code: '10' }),
  ];
  for (const po of seed) {
    const r = await callApi('POST', '/api/purchase-orders?division=turf', { purchaseOrder: po });
    if (r.statusCode !== 200) throw new Error('seed ' + po.po_number + ' failed: ' + r.statusCode + ' ' + JSON.stringify(r.body));
  }
  LIB.receipt = await libDoc('alex.r', { filename: 'receipt.png', bytes: png([0, 0, 0], HALF_MB), text: 'Thank you for your business.' });
  LIB.ticket = await libDoc('alex.r', { filename: 'ticket-scan.pdf', bytes: PDF('scan', ONE_MB), status: 'no_text' });
  LIB.north = await libDoc('alex.r', { filename: 'site-north.png', bytes: png([10, 0, 0], HALF_MB), text: 'site photo' });
  LIB.east = await libDoc('alex.r', { filename: 'site-east.png', bytes: png([0, 20, 0], HALF_MB), text: 'site photo' });
  LIB.south = await libDoc('alex.r', { filename: 'site-south.png', bytes: png([0, 0, 20], HALF_MB), text: 'site photo' });
  LIB.west = await libDoc('alex.r', { filename: 'site-west.png', bytes: png([20, 10, 0], HALF_MB), text: 'site photo' });
  LIB.note = await libDoc('alex.r', { filename: 'delivery-note.pdf', bytes: PDF('note', ONE_MB),
    text: 'Delivery note for P.O. 120. Riverside Complex, 20 tons of stone base, dropped at the north gate.' });
  LIB.limited = await libDoc('alex.r', { filename: HOSTILE, bytes: png([30, 30, 30], HALF_MB), text: 'sketch',
    visibility: 'division', division: 'turf', minLevel: 'full' });
  LIB.receipt2 = await libDoc('alex.r', { filename: 'receipt.png', bytes: png([5, 5, 5], HALF_MB), text: 'Thank you for your business.' });
  LIB.sam = await libDoc('sam.t', { filename: 'rags-receipt.png', bytes: png([0, 10, 10], HALF_MB), text: 'Thank you.' });
  LIB.sam2 = await libDoc('sam.t', { filename: 'private-sketch.png', bytes: png([15, 0, 15], HALF_MB), text: 'sketch' });
  LIB.lee = await libDoc('lee.k', { filename: 'lee-receipt.png', bytes: png([0, 5, 25], HALF_MB), text: 'Thank you.' });
  LIB.int1 = await libDoc('alex.r', { filename: 'int-one.png', bytes: png([40, 0, 0], HALF_MB), text: 'receipt' });
  LIB.int2 = await libDoc('alex.r', { filename: 'int-two.png', bytes: png([0, 40, 0], HALF_MB), text: 'receipt' });
  LIB.ref1 = await libDoc('alex.r', { filename: 'ref-one.png', bytes: png([0, 0, 40], HALF_MB), text: 'receipt' });
  LIB.ref2 = await libDoc('alex.r', { filename: 'ref-two.png', bytes: png([40, 40, 0], HALF_MB), text: 'receipt' });
  LIB.going = await libDoc('alex.r', { filename: 'going.png', bytes: png([0, 40, 40], HALF_MB), text: 'receipt' });
  LIB.long = await libDoc('alex.r', { filename: LONG_NAME, bytes: png([40, 0, 40], HALF_MB), text: 'site photo' });
  LIB.oldf = await libDoc('alex.r', { filename: 'gate-sketch.png', bytes: png([20, 20, 40], HALF_MB), text: 'sketch' });
  LIB.photo = await libDoc('alex.r', { filename: 'gate-photo.png', bytes: png([40, 20, 20], HALF_MB), text: 'site photo' });
  // Word files (stand-in bytes): one whose text the library kept, one it could not read.
  const DOCX = tag => Buffer.concat([Buffer.from('PK\x03\x04 stand-in ' + tag + ' '), Buffer.alloc(4000, 0x20)]);
  LIB.scope = await libDoc('alex.r', { filename: 'scope-notes.docx', bytes: DOCX('scope'), text: 'Scope notes for the stand-in order.' });
  LIB.blank = await libDoc('alex.r', { filename: 'scanned-form.docx', bytes: DOCX('scan'), status: 'no_text' });
}

// ── The server: the repository's pages, and the handlers in-process ────────
const st = { calls: [] };
const FLOAT_PAGE = '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Turf</title>' +
  '<script>const DIVISION = \'turf\';</script><script src="mathis.js" defer></script></head><body><h1>Turf</h1></body></html>';
const TYPES = { '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };
function readBody(req) {
  return new Promise(resolve => {
    let s = '';
    req.on('data', d => { s += d; });
    req.on('end', () => resolve(s));
    req.on('error', () => resolve(s));
  });
}
// The job pages read their records through /api/data (answered from app_data).
async function dataApi(req, u, p, send) {
  const key = decodeURIComponent(p.slice('/api/data/'.length));
  const read = async k => { const r = await q('SELECT value, updated_at FROM app_data WHERE key = $1', [CO + ':' + k]); return r[0] || null; };
  if (key === '_batch') {
    const keys = String(u.searchParams.get('keys') || '').split(',').filter(Boolean);
    const values = {};
    for (const k of keys) { const r = await read(k); if (r) values[k] = r.value; }
    return send(200, { values });
  }
  if (key === '_keys') {
    const idx = await read('fct_projects_index');
    return send(200, { ids: idx && Array.isArray(idx.value) ? idx.value : [] });
  }
  if (req.method === 'GET') { const r = await read(key); return send(200, { value: r ? r.value : null, updatedAt: r ? r.updated_at : null }); }
  return send(200, { ok: true, updatedAt: new Date().toISOString() });
}
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
  if (req.url.startsWith('/_vercel/')) { res.writeHead(200, { 'Content-Type': 'text/javascript' }); return res.end(''); }
  if (p.startsWith('/api/')) {
    let body = {};
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const raw = await readBody(req);
      try { body = raw ? JSON.parse(raw) : {}; } catch { body = {}; }
    }
    const from = String(req.headers.referer || '').replace(/^https?:\/\/[^/]+/, '').split('?')[0];
    const call = { method: req.method, path: p, query: Object.fromEntries(u.searchParams), body, accept: String(req.headers.accept || ''),
      from, at: Date.now(), status: null, out: null };
    st.calls.push(call);
    const send = (code, o) => { call.status = code; call.out = o; res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    const h = HANDLERS[p];
    if (!h && p.startsWith('/api/data/')) return dataApi(req, u, p, send);
    if (!h) return send(200, {});
    const vreq = { method: req.method, url: req.url, query: call.query, body, headers: req.headers };
    res.status = c => { res.statusCode = c; return res; };
    res.json = o => {
      call.status = res.statusCode; call.out = o;
      if (!res.headersSent) res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(o));
      return res;
    };
    res.redirect = (c, loc) => { call.status = c; res.writeHead(c, { Location: loc }); res.end(); return res; };
    try { await h(vreq, res); }
    catch (e) {
      console.log('    (handler threw)', p, e.message);
      if (!res.headersSent) { res.statusCode = 500; res.end('{"error":"threw"}'); }
    }
    if (call.status == null) call.status = res.statusCode;
    if (!res.writableEnded) res.end();
    return;
  }
  if (p === '/float.html') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(FLOAT_PAGE); }
  const f = path.join(ROOT, decodeURIComponent(p === '/' ? '/index.html' : p));
  if (!f.startsWith(ROOT + path.sep) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream' });
  res.end(fs.readFileSync(f));
});
const BASE = new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));

const asks = () => st.calls.filter(c => c.path === '/api/ai/mathis' && c.method === 'POST');
const posts = op => st.calls.filter(c => c.path === '/api/ai/mathis-actions' && c.method === 'POST' && c.body && c.body.op === op);
const FILE_TOOLS = ['propose_attach_to_purchase_order', 'propose_file_to_documents'];

// ── Browser helpers ─────────────────────────────────────────────────────────
const EXPECTED = /Failed to load resource: the server responded with a status of (400|403|404|409|429|503)/;
const SHOTS = process.env.SHOTS ? path.resolve(process.env.SHOTS) : null;
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
let browser;
function userFor(name) {
  const p = PEOPLE[name];
  return { id: IDS[name], username: name, name: p.name, role: 'level1', companyCode: CO, divisionRoles: p.roles,
    allowedDivisions: Object.keys(p.roles) };
}
function watchErrors(page) {
  page.errors = [];
  page.on('pageerror', e => page.errors.push('pageerror: ' + e.message));
  page.on('console', m => { if (m.type() === 'error' && !EXPECTED.test(m.text())) page.errors.push('console: ' + m.text()); });
}
async function newContext(o = {}) {
  const ctx = await browser.newContext(Object.assign({ viewport: o.viewport || { width: 1440, height: 1000 }, deviceScaleFactor: SHOTS ? 2 : 1 },
    o.phone ? { isMobile: true, hasTouch: true } : {}));
  // The bucket, for a file opened from a card: the bytes the server stored.
  await ctx.route(/^https:\/\/acct\.r2\.cloudflarestorage\.com\//, route => {
    const o2 = S3.get(s3Key(route.request().url()));
    return o2 ? route.fulfill({ status: 200, contentType: o2.type || 'application/octet-stream', body: o2.body })
      : route.fulfill({ status: 404, body: 'NoSuchKey' });
  });
  return ctx;
}
async function newPage(ctx, user, o = {}) {
  const page = await ctx.newPage();
  page.setDefaultTimeout(10000);
  watchErrors(page);
  page.on('dialog', d => d.accept().catch(() => {}));
  await page.addInitScript(({ token, u, division }) => {
    localStorage.setItem('fct_token', token);
    localStorage.setItem('fct_user', JSON.stringify(u));
    localStorage.setItem('fct_mathis_scope_hint', 'done');
    ['turf', 'paving', 'kiewit', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    if (division) localStorage.setItem('fct_division', division);
  }, { token: TOKENS[user], u: userFor(user), division: o.division || null });
  return page;
}
async function openConsole(user, o = {}) {
  const ctx = o.ctx || await newContext(o);
  const page = await newPage(ctx, user);
  await page.goto((await BASE) + (o.path || '/mathis.html'));
  await page.waitForFunction(() => window.Mathis && typeof window.Mathis.ask === 'function', null, { timeout: 15000 });
  await page.waitForTimeout(300);
  // A new conversation: the console reopens the last one, and its cards.
  await fresh(page);
  return { ctx, page };
}
async function openPoPage(ctx, user) {
  const page = await newPage(ctx, user, { division: 'purchase_orders' });
  await page.goto((await BASE) + '/purchase-orders.html');
  await page.waitForFunction(() => typeof purchaseOrders !== 'undefined' && purchaseOrders.length >= 3
    && document.querySelector('[data-docs-po="po120"]'), null, { timeout: 30000 });
  await page.waitForTimeout(400);
  await page.evaluate(() => {
    window.__stillHere = 'yes';
    window.__msgs = [];
    const ch = new BroadcastChannel('fct-records');
    ch.onmessage = e => window.__msgs.push(e.data);
  });
  return page;
}
async function openTracker(ctx, user) {
  const tr = await newPage(ctx, user, { division: 'turf' });
  await tr.goto((await BASE) + '/tracker.html');
  await tr.waitForFunction(() => typeof projectsList !== 'undefined' && projectsList.some(p => p.id === 'rv')
    && typeof _poLoadOk !== 'undefined' && _poLoadOk && purchaseOrders.some(o => o.po_number === 'PO-0120') && !!window.FCTDocuments,
  null, { timeout: 45000 });
  await sleep(800);
  await tr.evaluate(() => { window.__stillHere = 'yes'; });
  return tr;
}
// A library file on the next question, as the library page's "Attach to next question" puts it.
async function attach(page, docs) {
  return page.evaluate(async ids => {
    const out = [];
    for (const id of ids) {
      const r = await fetch('/api/ai/mathis-library?id=' + id, { headers: { Authorization: 'Bearer ' + localStorage.getItem('fct_token') } });
      const j = await r.json();
      out.push(Boolean(j.document) && window.Mathis.library.attach(j.document));
    }
    return out;
  }, docs.map(d => d.id));
}
const chips = page => page.evaluate(() => [...document.querySelectorAll('#mathis-attach .mathis-chip')].map(c => c.textContent));
async function ask(page, text) {
  const ok_ = await page.evaluate(t => window.Mathis.ask(t), text);
  if (!ok_) throw new Error('the widget did not take the question: ' + text);
  await page.waitForFunction(() => !window.Mathis.busy(), null, { timeout: 20000 });
  await page.waitForTimeout(250);
}
async function fresh(page) {
  await page.waitForFunction(() => !window.Mathis.busy(), null, { timeout: 20000 });
  await page.evaluate(() => window.Mathis.newThread());
  await page.waitForTimeout(100);
}
const SEL = '#mathis-log .mathis-card, #mathis-log .mathis-needs';
async function cardInfo(page, i = -1) {
  return page.evaluate(([sel, i]) => {
    const els = [...document.querySelectorAll(sel)];
    const el = i < 0 ? els[els.length + i] : els[i];
    if (!el) return null;
    const one = s => el.querySelector(s);
    const txt = s => { const x = one(s); return x ? x.textContent : null; };
    const ack = one('.mathis-card-ack input[type="checkbox"]');
    return {
      count: els.length,
      status: el.dataset.status, cls: el.className, text: el.textContent,
      title: txt('.mathis-card-title'), titleB: txt('.mathis-card-title b'), meta: txt('.mathis-card-meta'),
      filesHead: txt('.mathis-card-files .mathis-card-bh'),
      files: [...el.querySelectorAll('.mathis-card-file')].map(r => ({
        seq: r.dataset.seq, k: r.querySelector('.mathis-card-k').textContent,
        name: (r.querySelector('.mathis-card-fn') || {}).textContent || null,
        src: [...r.querySelectorAll('.mathis-card-src')].map(s => s.textContent),
        badge: r.querySelector('.mathis-card-new') ? r.querySelector('.mathis-card-new').textContent : null,
        thumb: (() => { const im = r.querySelector('img.mathis-card-thumb'); return im ? { w: im.naturalWidth, alt: im.alt, src: im.src.slice(0, 5) } : null; })(),
        head: (r.querySelector('.mathis-card-head1') || {}).textContent || null,
      })),
      rows: [...el.querySelectorAll('.mathis-card-row:not(.mathis-card-file)')].map(r => ({
        k: r.querySelector('.mathis-card-k').textContent, v: r.querySelector('.mathis-card-v').textContent })),
      secs: [...el.querySelectorAll('.mathis-card-sec')].map(s => ({ key: s.dataset.key, h: s.querySelector('.h').textContent,
        items: [...s.querySelectorAll('li')].map(l => l.textContent) })),
      buttons: [...el.querySelectorAll('button')].map(b => ({ k: b.dataset.k, text: b.textContent, disabled: b.disabled,
        pressed: b.getAttribute('aria-pressed') })),
      ack: ack ? { checked: ack.checked, label: (one('.mathis-card-ack label') || {}).textContent || '' } : null,
      fr: [...el.querySelectorAll('.mathis-card-fr')].map(r => ({ seq: r.dataset.seq, name: (r.querySelector('.mathis-card-fn') || {}).textContent,
        text: r.textContent, buttons: [...r.querySelectorAll('button')].map(b => ({ k: b.dataset.k, text: b.textContent, disabled: b.disabled })) })),
      res: txt('.mathis-card-res'), err: txt('.mathis-card-err'), req: txt('.mathis-card-req'),
      question: txt('.mathis-needs-q'),
      typed: one('.mathis-card-ti') ? { id: one('.mathis-card-ti').id, label: txt('.mathis-card-tl') } : null,
      markup: el.querySelectorAll('script,iframe,b img,img:not(.mathis-card-thumb)').length,
    };
  }, [SEL, i]);
}
const btn = (info, k) => info && info.buttons.find(b => b.k === k);
async function waitCard(page, i, test, ms = 15000) {
  const t0 = Date.now();
  for (;;) {
    const c = await cardInfo(page, i);
    if (c && test(c)) return c;
    if (Date.now() - t0 > ms) return c;
    await sleep(100);
  }
}
const cardLoc = page => page.locator(SEL).last();
async function click(page, k, i = -1) {
  const n = await page.locator(SEL).count();
  const idx = i < 0 ? n + i : i;
  await page.locator(SEL).nth(idx).locator(`[data-k="${k}"]`).click();
}
async function until(fn, ms = 8000, step = 100) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await sleep(step); }
}
const BANNER = 'PREVIEW — STAND-IN DATA, NOT DATAWATCH';
// A preview picture: the screen as it stands, the card scrolled into view,
// under the red banner that says the data is invented.
async function shot(page, name, locator) {
  if (!SHOTS) return;
  const vp = page.viewportSize();
  let grown = false;
  try {
    if (locator) {
      // A card taller than the screen: the screen made tall enough for it.
      const h = await locator.evaluate(el => el.getBoundingClientRect().height);
      if (vp && h > vp.height - 160) { await page.setViewportSize({ width: vp.width, height: Math.min(Math.ceil(h) + 320, 2600) }); grown = true; }
      await locator.evaluate(el => el.scrollIntoView({ block: 'center' }));
    }
    await page.evaluate(text => {
      let b = document.getElementById('__preview_banner');
      if (!b) {
        b = document.createElement('div');
        b.id = '__preview_banner';
        b.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:2147483647;background:#c8102e;color:#fff;'
          + 'font:700 14px/1.2 system-ui,-apple-system,Segoe UI,sans-serif;letter-spacing:0.06em;text-align:center;padding:8px 6px;pointer-events:none';
        document.body.appendChild(b);
      }
      b.textContent = text;
    }, BANNER);
    await page.waitForTimeout(250);
    await page.screenshot({ path: path.join(SHOTS, name + '.png') });
    await page.evaluate(() => { const b = document.getElementById('__preview_banner'); if (b) b.remove(); });
  } catch (e) { console.log('    (shot ' + name + ' failed: ' + e.message + ')'); }
  if (grown) await page.setViewportSize(vp).catch(() => {});
}
const ONLY = (process.env.ONLY || '').split(',').map(x => x.trim()).filter(Boolean);
async function section(name, fn) {
  if (ONLY.length && !ONLY.some(o => name.includes(o))) return;
  console.log('\n══════════ ' + name + ' ══════════');
  try { await fn(); }
  catch (e) { ok(name + ' ran to the end', false, (e.stack || e.message).split('\n').slice(0, 6).join(' | ')); }
}
async function noErrors(page, what) {
  ok(`${what}: no script errors`, page.errors.length === 0, page.errors);
}
const noMoney = t => !/\$\s?\d|\d+\.\d\d\b|unit cost|unit_cost/i.test(t || '');

// ── The stand-in's proposals ────────────────────────────────────────────────
// The words typed pick the proposal; the files are the ones on the message,
// by position. An answer to a question the server asked is the same tool,
// with the answer in its field (as the model would send it).
let FILES_N = 1;
let awaiting = null;
const refs = () => Array.from({ length: FILES_N }, (_, i) => ({ attached: i + 1 }));
function standIn(words) {
  if (awaiting) {
    const a = awaiting;
    awaiting = null;
    return { tool: a.tool, input: Object.assign({}, a.input, { [a.field]: words.trim() }) };
  }
  let m;
  if ((m = /attach (?:this|these) to (PO-\d+) delivery (T-\d+)/i.exec(words))) {
    return { tool: FILE_TOOLS[0], input: { division: 'turf', po: m[1], delivery: m[2], files: refs() } };
  }
  if ((m = /attach (?:this|these) to (PO-\d+)/i.exec(words))) return { tool: FILE_TOOLS[0], input: { division: 'turf', po: m[1], files: refs() } };
  if (/attach this to the order it names/i.test(words)) return { tool: FILE_TOOLS[0], input: { division: 'turf', files: refs() } };
  if ((m = /file (?:this|these) in the Turf documents for Riverside Complex, (Photos) folder/i.exec(words))) {
    return { tool: FILE_TOOLS[1], input: { division: 'turf', job: 'Riverside Complex', folder: m[1], files: refs() } };
  }
  if (/file these photos in the Turf documents for Riverside Complex/i.test(words)) {
    return { tool: FILE_TOOLS[1], input: { division: 'turf', job: 'Riverside Complex', folder: 'Photos', files: refs() } };
  }
  if (/file (?:this|these) in the Turf documents for Riverside Complex/i.test(words)) {
    return { tool: FILE_TOOLS[1], input: { division: 'turf', job: 'Riverside Complex', files: refs() } };
  }
  return null;
}

// ── The sections ────────────────────────────────────────────────────────────

// From chat to an order; the done card, Open, Undo; an open Purchase Orders tab.
let doneOrderCard = null;
async function toAnOrder() {
  const ctx = await newContext();
  const { page } = await openConsole('alex.r', { ctx });
  const po = await openPoPage(ctx, 'alex.r');
  const clip = () => po.evaluate(() => { const b = document.querySelector('[data-docs-po="po120"]'); return b ? b.textContent.replace(/\s+/g, '') : null; });
  ok('(setup) the order\'s paperclip on the Purchase Orders tab counts nothing', (await clip()) === '\u{1F4CE}', await clip());

  FILES_N = 1;
  const att = await attach(page, [LIB.receipt]);
  ok('a library file goes on the next question as a chip', att[0] === true && (await chips(page)).some(t => /receipt\.png/.test(t) && !/file only/.test(t)),
    [att, await chips(page)]);
  await ask(page, 'attach this to PO-0120');
  const a = asks()[asks().length - 1];
  ok('the console claims file cards as well as change cards, and sends the file with the question',
    a && Array.isArray(a.body.renders) && a.body.renders.includes('files') && a.body.renders.includes('action')
      && Array.isArray(a.body.attachments) && a.body.attachments.map(Number).includes(LIB.receipt.id), a && a.body);
  const row = await latest('alex.r');
  ok('  the model was offered the filing tools', sent.some(b => (b.tools || []).some(t => t.name === FILE_TOOLS[0])));
  const c = await waitCard(page, -1, x => x.status === 'proposed' && x.files.length && x.files[0].thumb && x.files[0].thumb.w > 0);
  ok('a file card is drawn, proposed', c && c.status === 'proposed' && row && row.kind === 'po.attach', c ? [c.status, row && row.kind] : null);
  if (!c) return;
  ok('  its title names the order', /PO-0120/.test(c.title || '') && !/receipt/.test(c.titleB || ''), c.title);
  // Its kind as the drawer, the caption row under an answer and the reader write it (m16), not
  // the server's 'PNG picture': the reader its Preview opens says 'Picture · 512 KB' too.
  ok('  one file row: the name, its kind and size (written as everywhere), where it comes from', c.filesHead === 'The file' && c.files.length === 1
    && c.files[0].name === 'receipt.png' && c.files[0].src.some(s => s === 'Picture \u00b7 512 KB')
    && c.files[0].src.some(s => /Your library copy stays private\./.test(s)), c.files);
  ok('  a thumbnail of the picture, drawn from the file, with no text of its own', c.files[0].thumb && c.files[0].thumb.w === 160
    && c.files[0].thumb.alt === '' && c.files[0].thumb.src === 'blob:', c.files[0].thumb);
  ok('  Where, Who will be able to read it, Afterwards', ['where', 'audience', 'afterwards'].every(k => c.secs.some(s => s.key === k)), c.secs);
  ok('  no dollar figure anywhere on it', noMoney(c.text), c.text);
  ok('  no tick box (the asker\'s own private file), Confirm on', !c.ack && btn(c, 'confirm') && !btn(c, 'confirm').disabled, c.buttons);
  await shot(page, 'f1-attach-to-po-card', cardLoc(page));
  // F3: Preview on the proposed card, for a file the reader shows: it opens the reader on the
  // library copy, Escape closes it, and the card is still there to confirm.
  const fpv = page.locator(SEL).last().locator('[data-k="fpv-1"]');
  ok('F3: the proposed card offers Preview for a library picture', (await fpv.count()) === 1 && await fpv.isVisible(), await fpv.count());
  const l0 = st.calls.length;
  await fpv.click();
  await page.waitForFunction(() => { const i = document.querySelector('.mpv-root .mpv-body img'); return Boolean(i && i.complete && i.naturalWidth > 0); }, null, { timeout: 10000 }).catch(() => {});
  const shown = await page.evaluate(() => { const i = document.querySelector('.mpv-root .mpv-body img'); return i ? { w: i.naturalWidth, title: (document.querySelector('.mpv-root .mpv-title') || {}).textContent } : null; });
  const libReads = st.calls.slice(l0).filter(x => x.path === '/api/ai/mathis-library' && String(x.query.id) === String(LIB.receipt.id));
  ok('  it opens the reader on the library copy, before anything is filed', shown && shown.w === 160 && shown.title === 'receipt.png' && libReads.length > 0
    && !st.calls.slice(l0).some(x => x.path === '/api/document-download'), [shown, libReads.map(x => x.query)]);
  await page.keyboard.press('Escape');
  await page.waitForSelector('.mpv-root', { state: 'detached', timeout: 5000 }).catch(() => {});
  const still = await cardInfo(page, -1);
  ok('  Escape closes it; the card is still proposed, Confirm on, the focus back on Preview', !(await page.$('.mpv-root')) && still && still.status === 'proposed'
    && btn(still, 'confirm') && !btn(still, 'confirm').disabled && await page.evaluate(() => document.activeElement && document.activeElement.dataset.k === 'fpv-1'),
  still && [still.status, still.buttons]);

  const n0 = (await docsOn('po120')).length;
  const p0 = posts('confirm').length;
  await page.locator(SEL).last().locator('[data-k="confirm"]').dblclick();
  const d = await waitCard(page, -1, x => x.status === 'done' && x.fr.length > 0);
  ok('Confirm double-clicked: done, and one file on the order', d && d.status === 'done' && (await docsOn('po120')).length === n0 + 1,
    [d && d.status, (await docsOn('po120')).map(x => x.filename)]);
  ok('  one confirm sent', posts('confirm').length - p0 === 1, posts('confirm').length - p0);
  const sentConfirm = posts('confirm').slice(p0)[0];
  ok('  and it says this console draws file cards (caps), so the server lets it confirm one', sentConfirm && Array.isArray(sentConfirm.body.caps)
    && sentConfirm.body.caps.includes('files'), sentConfirm && sentConfirm.body);
  if (!d) return;
  ok('  the file row says filed', d.files[0] && d.files[0].badge === 'filed', d.files);
  const fr = d.fr[0] || { buttons: [] };
  ok('  the result: the file, with Open, Undo and Take off the order', fr.name === 'receipt.png'
    && ['open-1', 'trash-1', 'unlink-1'].every(k => fr.buttons.some(b => b.k === k && !b.disabled))
    && fr.buttons.find(b => b.k === 'trash-1').text === 'Undo' && fr.buttons.find(b => b.k === 'unlink-1').text === 'Take off the order', fr);
  ok('  each with its note', /Undo moves it to the trash/.test(fr.text) && /Takes it off PO-0120\. It stays in Documents\./.test(fr.text), fr.text);
  ok('  and still no dollar figure', noMoney(d.text), d.text);
  ok('  where it went said once, not again under the message', (d.res.match(/receipt\.png is on PO-0120/g) || []).length === 1, d.res);
  doneOrderCard = (await latest('alex.r')).id;
  await shot(page, 'f4-done-card-with-undo', cardLoc(page));

  const counted = await until(async () => (await clip()) === '\u{1F4CE}1', 8000);
  ok('the open Purchase Orders tab shows the paperclip at 1, with no reload', counted && (await po.evaluate(() => window.__stillHere)) === 'yes', await clip());
  const msg = await po.evaluate(() => window.__msgs.find(m => m && m.kind === 'doc'));
  const docId = String(((await docsOn('po120'))[0] || {}).id);
  ok('  told by a doc message naming the order, the job and the file', msg && msg.division === 'turf' && msg.ids.join() === 'po120'
    && msg.projectIds.join() === 'rv' && msg.documentIds.join() === docId && Array.isArray(msg.poLineIds), msg);

  // Open: the vault, with the order (the purchasing carve-out), in a new tab.
  const n1 = st.calls.length;
  const [tab] = await Promise.all([ctx.waitForEvent('page', { timeout: 8000 }), page.locator(SEL).last().locator('[data-k="open-1"]').click()]);
  await tab.waitForURL(/cloudflarestorage\.com/, { timeout: 8000 }).catch(() => {});
  const dl = await until(() => st.calls.slice(n1).find(x => x.path === '/api/document-download' && x.status != null), 4000);
  ok('Open asks the vault for the file, with its order, and opens it in a new tab', dl && dl.query.division === 'turf' && dl.query.id === docId
    && dl.query.poId === 'po120' && dl.status === 200 && /^https:\/\/acct\.r2\.cloudflarestorage\.com\//.test(tab.url()), [dl && dl.query, dl && dl.status, tab.url()]);
  await tab.close().catch(() => {});

  // Preview (m16): the reader, through the same order (poId) Open uses; the
  // bucket gives no CORS here, so the picture is shown by its address.
  const n2 = st.calls.length;
  await page.locator(SEL).last().locator('[data-k="pv-1"]').click();
  await page.waitForSelector('.mpv-root', { timeout: 8000 }).catch(() => {});
  const pv = await until(() => st.calls.slice(n2).find(x => x.path === '/api/document-download' && x.status != null), 6000);
  const pic = await until(() => page.evaluate(() => {
    const i = document.querySelector('.mpv-root .mpv-body img');
    return Boolean(i && i.complete && i.naturalWidth > 0);
  }), 8000);
  ok('Preview opens the reader on the file, asking the vault with its order, inline, and shows it', pv && pv.query.division === 'turf'
    && pv.query.id === docId && pv.query.poId === 'po120' && pv.query.inline === '1' && pv.status === 200 && pic, [pv && pv.query, pv && pv.status, pic]);
  await page.keyboard.press('Escape');
  await page.waitForSelector('.mpv-root', { state: 'detached', timeout: 5000 }).catch(() => {});
  ok('  and Escape closes it', !(await page.$('.mpv-root')));

  // Undo: a red card under it that needs the file name typed.
  await page.locator(SEL).last().locator('[data-k="trash-1"]').click();
  const u = await waitCard(page, -1, x => x.status === 'proposed' && /danger/.test(x.cls));
  ok('Undo opens a red card under the done one: move receipt.png to the trash', u && u.count === 2 && /danger/.test(u.cls)
    && /receipt\.png/.test(u.title || '') && /trash/i.test(u.title || '') && u.typed, u && [u.count, u.cls, u.title, u.typed]);
  if (!u) return;
  ok('  its Confirm is off until the name is typed', btn(u, 'confirm') && btn(u, 'confirm').disabled, u.buttons);
  const typed = page.locator(SEL).last().locator('[data-k="typed"]');
  await typed.fill('receipt');
  ok('  a part of the name does not turn it on', (await cardInfo(page, -1)).buttons.find(b => b.k === 'confirm').disabled);
  await typed.fill('receipt.png');
  ok('  the whole name does', !(await cardInfo(page, -1)).buttons.find(b => b.k === 'confirm').disabled);
  const orig = await cardInfo(page, 0);
  ok('  the done card says the file has a card below, and offers no second Undo', orig.fr[0] && /See the card below\./.test(orig.fr[0].text)
    && !orig.fr[0].buttons.some(b => b.k === 'trash-1' || b.k === 'unlink-1'), orig.fr);
  await shot(page, 'f6-undo-typed-name', cardLoc(page));
  await click(page, 'confirm');
  const ud = await waitCard(page, -1, x => x.status === 'done');
  ok('  confirmed: done, and the file is off the order', ud && ud.status === 'done' && (await docsOn('po120')).length === n0, ud && [ud.status, ud.res]);
  const orig2 = await waitCard(page, 0, x => x.fr[0] && /Moved to the trash/.test(x.fr[0].text));
  ok('  the done card\'s row now says it went to the trash, with no Open', orig2.fr[0] && /Moved to the trash: see the card below\./.test(orig2.fr[0].text)
    && !orig2.fr[0].buttons.some(b => b.k === 'open-1'), orig2.fr);
  const back = await until(async () => (await clip()) === '\u{1F4CE}', 8000);
  ok('the open Purchase Orders tab shows the paperclip empty again, with no reload', back && (await po.evaluate(() => window.__stillHere)) === 'yes', await clip());

  // Opened again: the conversation draws both cards as they stand.
  await page.reload();
  await page.waitForFunction(() => window.Mathis && typeof window.Mathis.ask === 'function', null, { timeout: 15000 });
  const again = await waitCard(page, 0, x => x.status === 'done' && x.fr.length > 0);
  ok('the conversation opened again: the done card still says the file went to the trash', again && again.count === 2
    && again.fr[0] && /Moved to the trash: see the card below\./.test(again.fr[0].text), again && [again.count, again.fr]);
  await noErrors(page, 'console');
  await noErrors(po, 'Purchase Orders tab');
  await ctx.close();
}

// F3: a proposed card offers Preview only where the reader can show the file: a Word
// file once its first lines say the library kept its text; a Word file it could not
// read, never. The card is cancelled after.
async function cardPreviewGate() {
  const ctx = await newContext();
  const { page } = await openConsole('alex.r', { ctx });
  FILES_N = 2;
  await attach(page, [LIB.scope, LIB.blank]);
  await ask(page, 'attach these to PO-0121');
  const c = await waitCard(page, -1, x => x.status === 'proposed' && x.files.length === 2 && x.files.every(f => f.head !== null || f.src.length));
  ok('(setup) a card proposing two Word files', c && c.status === 'proposed' && c.files.map(f => f.name).join() === 'scope-notes.docx,scanned-form.docx', c && c.files);
  if (!c) { await ctx.close(); return; }
  const vis = k => page.locator(SEL).last().locator('[data-k="' + k + '"]').isVisible().catch(() => false);
  const shownAt = await until(() => vis('fpv-1'), 8000);
  await page.waitForTimeout(600);
  ok('F3: the Word file whose text was kept: Preview, once its first lines are back', Boolean(shownAt) && await vis('fpv-1'));
  ok('  the Word file the library could not read: no Preview (the reader would have nothing to show)', !(await vis('fpv-2')),
    await page.locator(SEL).last().locator('[data-k="fpv-2"]').count());
  await page.locator(SEL).last().locator('[data-k="fpv-1"]').click();
  await page.waitForFunction(() => /Scope notes for the stand-in order\./.test((document.querySelector('.mpv-root .mpv-text') || {}).textContent || ''), null, { timeout: 10000 }).catch(() => {});
  ok('  its Preview shows the kept text', await page.evaluate(() => /Scope notes for the stand-in order\./.test((document.querySelector('.mpv-root .mpv-text') || {}).textContent || '')));
  await page.keyboard.press('Escape');
  await page.waitForSelector('.mpv-root', { state: 'detached', timeout: 5000 }).catch(() => {});
  await click(page, 'cancel');
  const x = await waitCard(page, -1, y => y.status === 'cancelled');
  ok('  closed and cancelled, nothing filed', !(await page.$('.mpv-root')) && x && x.status === 'cancelled' && (await docsOn('po121')).length === 0, x && x.status);
  await noErrors(page, 'console');
  FILES_N = 1;
  await ctx.close();
}

// To a delivery, with a file the console cannot read; an open tracker PO tab.
async function toADelivery() {
  const ctx = await newContext();
  const tr = await openTracker(ctx, 'alex.r');
  await tr.click('.tab-btn[data-tab="po"]');
  await tr.waitForSelector('#po-root');
  await tr.evaluate(() => { if (!_poExpanded.has('po120')) _togglePOLines('po120'); });
  await tr.waitForSelector('#po-lines-po120 button.po-line-clip');
  const lineClip = () => tr.evaluate(() => {
    const b = document.querySelector('button.po-line-clip[data-line-docs-po="po120"][data-line-docs-line="ln1"]');
    return b ? { text: b.textContent.replace(/\s+/g, ''), lit: b.classList.contains('has-docs') } : null;
  });
  ok('(setup) the delivery\'s paperclip on the job page counts nothing', (await until(async () => (await lineClip()) && (await lineClip()).text === '\u{1F4CE}', 6000)) !== false
    && (await lineClip()).text === '\u{1F4CE}', await lineClip());

  const { page } = await openConsole('alex.r', { ctx });
  FILES_N = 1;
  await attach(page, [LIB.ticket]);
  ok('a scan with no text goes on as a "file only" chip', (await chips(page)).some(t => /ticket-scan\.pdf/.test(t) && /file only/.test(t)), await chips(page));
  await ask(page, 'attach this to PO-0120 delivery T-5512');
  const c = await waitCard(page, -1, x => x.status === 'proposed');
  const row = await latest('alex.r');
  ok('a delivery card: the order and the delivery, the file', c && c.status === 'proposed' && row.kind === 'po.delivery.attach'
    && c.files.length === 1 && c.files[0].name === 'ticket-scan.pdf' && c.files[0].src.some(s => /^PDF/.test(s) && /1\.0 MB/.test(s)),
  c && [row.kind, c.title, c.files]);
  ok('  the delivery by its date and ticket, never a cost', c && /T-5512/.test(c.text) && noMoney(c.text), c && c.text);
  await click(page, 'confirm');
  const d = await waitCard(page, -1, x => x.status === 'done');
  ok('confirmed: done', d && d.status === 'done', d && [d.status, d.res, d.err]);
  ok('  the line that says more than the message stays: on the delivery and on the order', d && /on the delivery and on PO-0120/.test(d.res || ''), d && d.res);
  const lit = await until(async () => { const s = await lineClip(); return s && s.text === '\u{1F4CE}1' && s.lit; }, 8000);
  ok('the job page\'s PO tab shows the delivery\'s paperclip at 1, with no reload', lit && (await tr.evaluate(() => window.__stillHere)) === 'yes', await lineClip());
  const orderClip = await tr.evaluate(() => { const b = document.querySelector('button[data-po-docs="po120"]'); return b ? b.textContent.replace(/\s+/g, '') : null; });
  ok('  and the order\'s paperclip counts it too', orderClip === '\u{1F4CE}1', orderClip);
  await noErrors(page, 'console');
  await noErrors(tr, 'tracker.html');
  await ctx.close();
}

// Into a job's Photos: the folder question; three files; the Documents tab.
async function intoDocuments() {
  const ctx = await newContext();
  const tr = await openTracker(ctx, 'alex.r');
  await tr.evaluate(() => { docsProjectId = 'rv'; });
  await tr.click('.tab-btn[data-tab="docs"]');
  const photos = tr.locator('#fctdoc-tree [data-folder]', { hasText: 'Photos' }).first();
  await photos.waitFor({ timeout: 15000 });
  await photos.click();
  await tr.waitForFunction(() => /Nothing filed here yet/.test((document.getElementById('fctdoc-main') || {}).textContent || ''), null, { timeout: 8000 });
  const listed = () => tr.evaluate(() => [...document.querySelectorAll('#fctdoc-main [data-doc] [data-open]')].map(a => a.textContent));

  const { page } = await openConsole('alex.r', { ctx });
  FILES_N = 3;
  await attach(page, [LIB.north, LIB.east, LIB.south]);
  ok('three files go on as three chips', (await chips(page)).filter(t => /site-/.test(t)).length === 3, await chips(page));
  const before = await actionCount();
  await ask(page, 'file these in the Turf documents for Riverside Complex');
  const n = await waitCard(page, -1, x => x.status === 'needs');
  ok('no folder named: a question, with one button per folder', n && /folder/i.test(n.question || '') && n.buttons.some(b => b.text === 'Photos')
    && n.buttons.length >= 3, n && [n.question, n.buttons.map(b => b.text)]);
  ok('  none of them pressed, and no card made', n && n.buttons.every(b => b.pressed !== 'true' && !b.disabled)
    && !(await q("SELECT 1 FROM mathis_actions WHERE company_code = $1 AND status = 'proposed' AND kind = 'docs.file'", [CO])).length,
  n && n.buttons);
  await shot(page, 'f2-folder-question', cardLoc(page));
  awaiting = { tool: FILE_TOOLS[1], input: { division: 'turf', job: 'Riverside Complex', files: refs() }, field: 'folder' };
  const choice = n.buttons.find(b => b.text === 'Photos');
  const a0 = asks().length;
  await page.locator(SEL).last().locator(`[data-k="${choice.k}"]`).click();
  await page.waitForFunction(() => !window.Mathis.busy(), null, { timeout: 20000 });
  const sentMsg = asks().slice(a0)[0];
  ok('  the button pressed is sent as the next message', sentMsg && /^Photos$|Photos/.test(sentMsg.body.message), sentMsg && sentMsg.body.message);
  const c = await waitCard(page, -1, x => x.status === 'proposed' && x.files.length === 3 && x.files.every(f => f.thumb && f.thumb.w > 0));
  ok('then the card: three files, one row each, a thumbnail each', c && c.status === 'proposed' && /^3 files/.test(c.filesHead || '')
    && c.files.map(f => f.k).join() === 'File 1,File 2,File 3' && c.files.map(f => f.name).join() === 'site-north.png,site-east.png,site-south.png',
  c && [c.filesHead, c.files]);
  ok('  into Photos on Riverside Complex', c && /Photos/.test(c.text) && /Riverside Complex/.test(c.text), c && c.text);
  ok('  and it quotes the request, not the button pressed', c && c.req === '\u201cfile these in the Turf documents for Riverside Complex\u201d', c && c.req);
  ok('  every value text, never markup', c && c.markup === 0, c && c.markup);
  ok('(setup) one question and one card were made', (await actionCount()) >= before + 1);
  await shot(page, 'f3-three-file-card', cardLoc(page));

  // The cursor in the Documents tab's search box: no redraw under it.
  await tr.locator('#fctdoc-search').click();
  await tr.keyboard.type('si');
  await tr.keyboard.press('Backspace');
  await tr.keyboard.press('Backspace');
  await click(page, 'confirm');
  const d = await waitCard(page, -1, x => x.status === 'done');
  ok('confirmed: done, three files filed', d && d.status === 'done' && d.fr.length === 3, d && [d.status, d.res, d.fr.length]);
  await sleep(1500);
  const held = await tr.evaluate(() => ({ focus: document.activeElement && document.activeElement.id,
    listed: [...document.querySelectorAll('#fctdoc-main [data-doc]')].length }));
  ok('the open Documents tab does not redraw while the cursor is in its search box', held.focus === 'fctdoc-search' && held.listed === 0, held);
  await tr.evaluate(() => document.activeElement && document.activeElement.blur());
  const shown = await until(async () => (await listed()).length === 3, 8000);
  ok('  and shows the three files once the cursor leaves, with no reload', shown && (await tr.evaluate(() => window.__stillHere)) === 'yes', await listed());

  // A dialog of the tab open: no redraw until it is closed.
  await fresh(page);
  FILES_N = 1;
  await attach(page, [LIB.west]);
  await ask(page, 'file this in the Turf documents for Riverside Complex, Photos folder');
  const c2 = await waitCard(page, -1, x => x.status === 'proposed');
  ok('(setup) a folder named: the card at once', c2 && c2.status === 'proposed' && c2.files.length === 1, c2 && [c2.status, c2.question]);
  await tr.locator('#fctdoc-newfolder').click();
  await tr.waitForSelector('[data-fctdoc-modal]', { timeout: 5000 }).catch(() => {});
  await click(page, 'confirm');
  const d2 = await waitCard(page, -1, x => x.status === 'done');
  ok('  confirmed', d2 && d2.status === 'done', d2 && [d2.status, d2.res, d2.err]);
  await sleep(1500);
  ok('with a dialog of the Documents tab open, the tab underneath is not redrawn', (await listed()).length === 3
    && await tr.evaluate(() => document.querySelectorAll('[data-fctdoc-modal]').length === 1), await listed());
  await tr.keyboard.press('Escape');
  const shown2 = await until(async () => (await listed()).includes('site-west.png'), 8000);
  ok('  and shows the file once it is closed', shown2 && (await listed()).length === 4, await listed());
  await noErrors(page, 'console');
  await noErrors(tr, 'tracker.html');
  await ctx.close();
}

// A file narrower in the library than where it goes: the tick box.
async function tickBox() {
  const { ctx, page } = await openConsole('alex.r');
  FILES_N = 1;
  await attach(page, [LIB.limited]);
  await ask(page, 'attach this to PO-0121');
  const c = await waitCard(page, -1, x => x.status === 'proposed');
  ok('a card with the audience tick box, unticked, its words the server\'s', c && c.ack && c.ack.checked === false
    && /Everyone in Turf/.test(c.ack.label) && /sales included/.test(c.ack.label), c && c.ack);
  ok('  Confirm off until it is ticked', c && btn(c, 'confirm') && btn(c, 'confirm').disabled, c && c.buttons);
  ok('  the file\'s name drawn as text', c && c.markup === 0 && !(await page.evaluate(() => window.__pwned)), c && c.files);
  if (!c || !c.ack) { await ctx.close(); return; }
  await page.locator(SEL).last().locator('.mathis-card-ack input[type="checkbox"]').check();
  ok('  ticked: Confirm on', !(await cardInfo(page, -1)).buttons.find(b => b.k === 'confirm').disabled);
  await page.locator(SEL).last().locator('.mathis-card-ack input[type="checkbox"]').uncheck();
  ok('  unticked again: off again', (await cardInfo(page, -1)).buttons.find(b => b.k === 'confirm').disabled);
  await page.locator(SEL).last().locator('.mathis-card-ack input[type="checkbox"]').check();
  const p0 = posts('confirm').length;
  await click(page, 'confirm');
  const d = await waitCard(page, -1, x => x.status === 'done');
  const sentC = posts('confirm').slice(p0)[0];
  ok('the confirm says it was ticked, and the file is filed', sentC && Array.isArray(sentC.body.acks) && sentC.body.acks.join() === 'audience'
    && d && d.status === 'done', [sentC && sentC.body, d && d.status, d && d.err]);
  await noErrors(page, 'console');
  await ctx.close();
}

// A PO number printed on the file: one choice, never used by itself.
async function orderNamedInFile() {
  const { ctx, page } = await openConsole('alex.r');
  FILES_N = 1;
  await attach(page, [LIB.note]);
  await ask(page, 'attach this to the order it names');
  const n = await waitCard(page, -1, x => x.status === 'needs');
  const ch = n ? n.buttons.filter(b => /^choice-/.test(b.k || '')) : [];
  ok('no order typed: the question, with one button for the PO number on the file, labelled where it was seen',
    n && ch.length === 1 && /PO-0120/.test(ch[0].text) && /named in delivery-note\.pdf/.test(ch[0].text), n && [n.question, n.buttons]);
  ok('  not pressed, and no card made', ch.length === 1 && ch[0].pressed !== 'true' && !ch[0].disabled
    && !(await q("SELECT 1 FROM mathis_actions WHERE company_code = $1 AND status = 'proposed' AND kind = 'po.attach' AND card->'files'->0->>'filedName' = 'delivery-note.pdf'", [CO])).length);
  if (!ch.length) { await ctx.close(); return; }
  awaiting = { tool: FILE_TOOLS[0], input: { division: 'turf', files: refs() }, field: 'po' };
  await page.locator(SEL).last().locator(`[data-k="${ch[0].k}"]`).click();
  await page.waitForFunction(() => !window.Mathis.busy(), null, { timeout: 20000 });
  const c = await waitCard(page, -1, x => x.status === 'proposed' && x.files.length && x.files[0].head);
  ok('pressed: the card for PO-0120, with the file\'s first lines', c && c.status === 'proposed' && /PO-0120/.test(c.title || '')
    && /^From the file: Delivery note for P\.O\. 120/.test(c.files[0].head || ''), c && [c.title, c.files]);
  await click(page, 'cancel');
  const x = await waitCard(page, -1, y => y.status === 'cancelled');
  ok('  cancelled: nothing filed', x && x.status === 'cancelled', x && x.status);
  await noErrors(page, 'console');
  await ctx.close();
}

// A level 2 takes a file off the order; a level 1 gets no card.
async function levels() {
  const { ctx, page } = await openConsole('sam.t');
  FILES_N = 1;
  await attach(page, [LIB.sam]);
  await ask(page, 'attach this to PO-0122');
  const c = await waitCard(page, -1, x => x.status === 'proposed');
  ok('a level 2 gets the card', c && c.status === 'proposed' && c.files.length === 1, c && [c.status, c.text]);
  await click(page, 'confirm');
  const d = await waitCard(page, -1, x => x.status === 'done' && x.fr.length > 0);
  const fr = d && d.fr[0];
  ok('  done, with Take off the order', fr && fr.buttons.some(b => b.k === 'unlink-1' && b.text === 'Take off the order'), fr);
  await page.locator(SEL).last().locator('[data-k="unlink-1"]').click();
  const u = await waitCard(page, -1, x => x.status === 'proposed' && x.count === 2);
  ok('  which opens its card: take rags-receipt.png off PO-0122', u && /rags-receipt\.png/.test(u.title || '') && /PO-0122/.test(u.title || ''), u && u.title);
  await click(page, 'confirm');
  const ud = await waitCard(page, -1, x => x.status === 'done');
  ok('  confirmed: off the order', ud && ud.status === 'done' && (await docsOn('po122')).length === 0, ud && [ud.status, ud.res]);
  const o = await waitCard(page, 0, x => x.fr[0] && /Taken off the order/.test(x.fr[0].text));
  ok('  the done card\'s row says so', o.fr[0] && /Taken off the order: see the card below\./.test(o.fr[0].text), o.fr);
  await noErrors(page, 'console');
  await ctx.close();

  const l = await openConsole('lee.k');
  const n0 = await actionCount();
  await attach(l.page, [LIB.lee]);
  await ask(l.page, 'attach this to PO-0120');
  await sleep(500);
  ok('a level 1 gets no card', (await l.page.locator(SEL).count()) === 0 && (await actionCount()) === n0);
  await noErrors(l.page, 'level 1 console');
  await l.ctx.close();
}

// Older consoles and the floating panel are offered no file tools.
async function olderConsoles() {
  const s0 = sent.length;
  const r = await callApi('POST', '/api/ai/mathis', { message: 'attach this to PO-0120', division: 'all', renders: ['query', 'library', 'open', 'action'],
    attachments: [LIB.receipt.id], turnId: 'pr1-console-0001', today: '2026-12-18' });
  const offered = sent.slice(s0).flatMap(b => (b.tools || []).map(t => t.name));
  ok('a PR 1 console build (renders with \'action\', without \'files\') is offered no file tools', r.statusCode === 200
    && offered.length > 0 && !offered.some(n => FILE_TOOLS.includes(n)), [r.statusCode, offered]);

  const ctx = await newContext();
  const page = await newPage(ctx, 'alex.r', { division: 'turf' });
  await page.goto((await BASE) + '/float.html');
  await page.waitForFunction(() => window.Mathis && typeof window.Mathis.ask === 'function', null, { timeout: 15000 });
  const canAttach = await page.evaluate(async id => {
    const r = await fetch('/api/ai/mathis-library?id=' + id, { headers: { Authorization: 'Bearer ' + localStorage.getItem('fct_token') } });
    const j = await r.json();
    return window.Mathis.library.attachable(j.document);
  }, LIB.ticket.id);
  ok('the floating panel takes no "file only" chip', canAttach === false, canAttach);
  const a0 = asks().length;
  await ask(page, 'attach this to PO-0120');
  const a = asks().slice(a0)[0];
  ok('  and claims neither change nor file cards', a && Array.isArray(a.body.renders) && !a.body.renders.includes('files') && !a.body.renders.includes('action'),
    a && a.body.renders);
  ok('  and draws no card', (await page.locator(SEL).count()) === 0);
  await noErrors(page, 'floating panel');
  await ctx.close();
}

// The division change log: the files of a card; another's unfiled file masked.
async function changeLog() {
  const s = await openConsole('sam.t');
  FILES_N = 1;
  await attach(s.page, [LIB.sam2]);
  await ask(s.page, 'attach this to PO-0122');
  const c = await waitCard(s.page, -1, x => x.status === 'proposed');
  ok('(setup) Sam T. makes a card and cancels it', c && c.status === 'proposed');
  if (c) { await click(s.page, 'cancel'); await waitCard(s.page, -1, x => x.status === 'cancelled'); }
  await s.ctx.close();

  const { ctx, page } = await openConsole('alex.r');
  await page.click('#openLog');
  await page.waitForFunction(() => document.body.classList.contains('changes') && document.querySelectorAll('#logList > li').length > 0, null, { timeout: 8000 });
  const items = await page.evaluate(() => [...document.querySelectorAll('#logList > li')].map(li => ({ t: li.querySelector('.log-t').textContent,
    m: [...li.querySelectorAll('.log-m')].map(x => x.textContent), w: li.querySelector('.log-w').textContent })));
  const mine = items.find(i => i.m.some(m => /^File: receipt\.png$/.test(m)));
  ok('a division admin\'s log names the file of a card', Boolean(mine), items.map(i => [i.t, i.m]));
  const sams = items.find(i => /^Asked by sam\.t/.test(i.w) && /Cancelled/.test(i.t) && i.m.some(m => /^File: /.test(m)));
  ok('  and another\'s unfiled file only as a file from their library', sams && sams.m.some(m => m === 'File: a file from sam.t\'s Mathis library')
    && !items.some(i => i.m.some(m => /private-sketch/.test(m))), sams || items.map(i => [i.t, i.m, i.w]));
  ok('  a part-filed card would read "Part filed" (the status the log knows)', await page.evaluate(() => typeof LOG_STATUS === 'undefined'
    || Boolean(LOG_STATUS.partial)));
  await noErrors(page, 'console');
  await ctx.close();
}

// A card that filed part of its files (the server's 'partial'), for real:
// the second register is refused and the first file cannot be moved to the
// trash. Which went, which did not, Open and the take-backs for the one that
// went, and no "all or nothing" left on a card that could not keep it.
async function partFiled() {
  const { ctx, page } = await openConsole('alex.r');
  await page.evaluate(() => {
    window.__msgs = [];
    const ch = new BroadcastChannel('fct-records');
    ch.onmessage = e => window.__msgs.push(e.data);
  });
  FILES_N = 3;
  await attach(page, [LIB.north, LIB.east, LIB.south]);
  await ask(page, 'attach these to PO-0121');
  const c = await waitCard(page, -1, x => x.status === 'proposed' && x.files.length === 3);
  ok('(setup) a three-file card for PO-0121', c && c.status === 'proposed', c && [c.status, c.files.length]);
  if (!c) { await ctx.close(); return; }
  ok('  it promises all or nothing', c.secs.some(sc => sc.items.some(i => /^All or nothing/.test(i))), c.secs);
  docFail = { registerFailFrom: 2, status: 403, msg: 'You do not have access to that folder.', delFail: true };
  await click(page, 'confirm');
  const d = await waitCard(page, -1, x => x.status === 'partial' || x.status === 'refused' || x.status === 'done');
  docFail = null;
  ok('a part-filed card says so', d && d.status === 'partial' && /Part filed/.test(d.meta || d.text), d && [d.status, d.meta]);
  ok('  each file filed or not', d && d.files.map(f => f.badge).join() === 'filed,not filed,not filed', d && d.files);
  ok('  the server\'s words for what happened', d && /site-north\.png is filed on PO-0121/.test(d.res || '')
    && /site-east\.png is not filed/.test(d.res || ''), d && d.res);
  ok('  Open, Undo and Take off the order only for the file that went', d && d.fr.length === 1 && d.fr[0].name === 'site-north.png'
    && ['open-1', 'trash-1', 'unlink-1'].every(k => d.fr[0].buttons.some(b => b.k === k)), d && d.fr);
  ok('  and no "all or nothing" promise left on it', d && !d.secs.some(sc => sc.items.some(i => /All or nothing/.test(i))), d && d.secs);
  const m = await until(() => page.evaluate(() => window.__msgs.find(x => x && x.kind === 'doc')), 3000);
  ok('  the open pages of the division are told a file landed, by its id', m && m.division === 'turf' && m.ids.join() === 'po121'
    && Array.isArray(m.documentIds) && m.documentIds.length === 1, m);
  await shot(page, 'f8-part-filed-card', cardLoc(page));
  await noErrors(page, 'console');
  await ctx.close();
}

// A card stopped part-way (interrupted), one refused after its first file was
// filed and moved to the trash, and one being cancelled ('releasing').
async function brokenRuns() {
  const ctx = await newContext();
  const po = await openPoPage(ctx, 'alex.r');
  const { page } = await openConsole('alex.r', { ctx });
  const clip = id => po.evaluate(i => { const b = document.querySelector('[data-docs-po="' + i + '"]'); return b ? b.textContent.replace(/\s+/g, '') : null; }, id);
  const before = (await docsOn('po121')).length;
  const clipFor = n => '\u{1F4CE}' + (n ? String(n) : '');
  await until(async () => (await clip('po121')) === clipFor(before), 8000);

  FILES_N = 2;
  await attach(page, [LIB.int1, LIB.int2]);
  await ask(page, 'attach these to PO-0121');
  const c = await waitCard(page, -1, x => x.status === 'proposed' && x.files.length === 2);
  ok('(setup) a two-file card for PO-0121', c && c.status === 'proposed', c && c.status);
  if (!c) { await ctx.close(); return; }
  docFail = { registerFailFrom: 2, status: 500 };
  await click(page, 'confirm');
  const i1 = await waitCard(page, -1, x => x.status === 'interrupted');
  docFail = null;
  ok('a card stopped after its first file says which file is on PO-0121 and which is not', i1 && i1.status === 'interrupted'
    && /int-one\.png is filed on PO-0121/.test(i1.res || '') && /int-two\.png is not filed/.test(i1.res || ''), i1 && [i1.status, i1.res]);
  ok('  its file rows say filed and not filed', i1 && i1.files.map(f => f.badge).join() === 'filed,not filed', i1 && i1.files);
  ok('  Open for the one filed, and Confirm again', i1 && i1.fr.length === 1 && i1.fr[0].name === 'int-one.png'
    && i1.fr[0].buttons.some(b => b.k === 'open-1') && btn(i1, 'again') && !btn(i1, 'again').disabled, i1 && [i1.fr, i1.buttons]);
  await shot(page, 'f9-interrupted-card', cardLoc(page));
  const intOne = String(((await docsOn('po121')).find(x => x.filename === 'int-one.png') || {}).id);
  const msgI = await until(() => po.evaluate(id => (window.__msgs || []).find(m => m && m.kind === 'doc' && (m.documentIds || []).includes(id)), intOne), 5000);
  ok('  the open Purchase Orders tab is told by a doc message naming the filed one', msgI && msgI.ids.join() === 'po121', [intOne, msgI]);
  const told = await until(async () => (await clip('po121')) === clipFor(before + 1), 8000);
  ok('  and shows it, with no reload', told && (await po.evaluate(() => window.__stillHere)) === 'yes', await clip('po121'));
  await click(page, 'again');
  const d1 = await waitCard(page, -1, x => x.status === 'done');
  ok('  Confirm again files the other: done, both on the order', d1 && d1.status === 'done' && (await docsOn('po121')).length === before + 2,
    d1 && [d1.status, d1.res, d1.err]);
  const told2 = await until(async () => (await clip('po121')) === clipFor(before + 2), 8000);
  ok('  and the tab shows both', told2, await clip('po121'));

  await fresh(page);
  await attach(page, [LIB.ref1, LIB.ref2]);
  await ask(page, 'attach these to PO-0121');
  const c2 = await waitCard(page, -1, x => x.status === 'proposed' && x.files.length === 2);
  ok('(setup) another two-file card', c2 && c2.status === 'proposed', c2 && c2.status);
  docFail = { registerFailFrom: 2, status: 403, msg: 'You do not have access to that folder.' };
  await click(page, 'confirm');
  const r1 = await waitCard(page, -1, x => x.status === 'refused' || x.status === 'partial' || x.status === 'done');
  docFail = null;
  ok('a refused card says the file filed first was moved to the trash', r1 && r1.status === 'refused'
    && /ref-two\.png could not be filed/.test(r1.res || '') && /ref-one\.png was filed and then moved to the trash/.test(r1.res || ''),
  r1 && [r1.status, r1.res]);
  ok('  and nothing of it is left on the order', (await docsOn('po121')).length === before + 2, (await docsOn('po121')).map(x => x.filename));

  // A cancel that is taking back what an earlier attempt stored.
  await fresh(page);
  FILES_N = 1;
  await attach(page, [LIB.going]);
  await ask(page, 'attach this to PO-0121');
  const c3 = await waitCard(page, -1, x => x.status === 'proposed');
  ok('(setup) a card to cancel', c3 && c3.status === 'proposed', c3 && c3.status);
  const id3 = (await latest('alex.r')).id;
  await q("UPDATE mathis_actions SET status = 'releasing' WHERE id = $1", [id3]);
  await page.reload();
  await page.waitForFunction(() => window.Mathis && typeof window.Mathis.ask === 'function', null, { timeout: 15000 });
  const rl = await waitCard(page, -1, x => x.status !== 'proposed', 8000);
  ok('a file card being cancelled reads "Cancelling", not "Storing the file"', rl && rl.status === 'releasing' && /Cancelling/.test(rl.meta || '')
    && /Taking back the copies stored so far/.test(rl.res || '') && !/Storing|Working/.test(rl.text), rl && [rl.status, rl.meta, rl.res]);
  ok('  with no button to press', rl && rl.buttons.length === 0, rl && rl.buttons);
  await q("UPDATE mathis_actions SET status = 'cancelled', card = jsonb_set(card, '{result}', $2::jsonb) WHERE id = $1",
    [id3, JSON.stringify({ ok: false, message: 'Cancelled. Nothing was filed.', lines: [] })]);
  const gone = await waitCard(page, -1, x => x.status === 'cancelled', 8000);
  ok('  and it is watched until it ends, with no reload', gone && gone.status === 'cancelled' && /Nothing was filed/.test(gone.res || ''),
    gone && [gone.status, gone.res]);
  // Back to being cancelled, its last words still on it (as an interrupted card's are).
  await q("UPDATE mathis_actions SET status = 'releasing' WHERE id = $1", [id3]);
  await page.click('#openLog');
  await page.waitForFunction(() => document.body.classList.contains('changes') && document.querySelectorAll('#logList > li').length > 0, null, { timeout: 8000 });
  const items = await page.evaluate(() => [...document.querySelectorAll('#logList > li')].map(li => ({ st: (li.querySelector('.log-st') || {}).textContent,
    m: [...li.querySelectorAll('.log-m')].map(x => x.textContent) })));
  const going = items.find(i => i.m.some(x => x === 'File: going.png'));
  ok('  the change log says it is being cancelled, not the words of its last attempt', going && going.st === 'Cancelling'
    && going.m.some(x => /^Being cancelled/.test(x)) && !going.m.some(x => /Nothing was filed/.test(x)), going || items.slice(0, 3));
  await q("UPDATE mathis_actions SET status = 'cancelled' WHERE id = $1", [id3]);
  await noErrors(page, 'console');
  await noErrors(po, 'Purchase Orders tab');
  await ctx.close();
}

// The Undo card's "Type <name>" label with a long camera-export name, at 1440
// and on a 390 px phone: the name wraps inside the card, all of it on screen.
async function longNames() {
  const { ctx, page } = await openConsole('alex.r');
  FILES_N = 1;
  await attach(page, [LIB.long]);
  await ask(page, 'attach this to PO-0121');
  const c = await waitCard(page, -1, x => x.status === 'proposed');
  ok('(setup) a card for a file with a long name', c && c.status === 'proposed', c && c.status);
  if (!c) { await ctx.close(); return; }
  await click(page, 'confirm');
  const d = await waitCard(page, -1, x => x.status === 'done' && x.fr.length > 0);
  ok('(setup) filed', d && d.fr[0] && d.fr[0].buttons.some(b => b.k === 'trash-1'), d && [d.status, d.fr]);
  if (!d) { await ctx.close(); return; }
  await page.locator(SEL).last().locator('[data-k="trash-1"]').click();
  const u = await waitCard(page, -1, x => x.status === 'proposed' && /danger/.test(x.cls) && x.typed);
  ok('(setup) the Undo card asks for the name typed', u && u.typed && u.typed.label.includes(LONG_NAME), u && u.typed);
  const measure = () => page.evaluate(sel => {
    const card = [...document.querySelectorAll(sel)].pop();
    const cr = card.getBoundingClientRect();
    const tl = card.querySelector('.mathis-card-tl');
    const rg = document.createRange();
    rg.selectNodeContents(tl);
    const rights = [...rg.getClientRects()].map(r => r.right);
    return { cardRight: Math.round(cr.right), textRight: Math.round(Math.max(...rights)), vw: window.innerWidth,
      scroll: tl.scrollWidth, client: tl.clientWidth };
  }, SEL);
  const m1 = await measure();
  ok('the name to type wraps inside the Undo card at 1440', m1.textRight <= m1.cardRight && m1.scroll <= m1.client + 1, m1);
  await page.setViewportSize({ width: 390, height: 844 });
  await sleep(400);
  const m2 = await measure();
  ok('  and on a 390 px phone, all of it on screen', m2.textRight <= Math.min(m2.cardRight, m2.vw) && m2.scroll <= m2.client + 1, m2);
  await shot(page, 'f10-undo-long-name-phone', cardLoc(page));
  await click(page, 'cancel');
  await noErrors(page, 'console');
  await ctx.close();
}

// Only the user's words pick the folder (D2): "these photos" names the files,
// not the Photos folder; a folder whose name has the word "folder" in it can
// be picked with its button.
async function folderWords() {
  const seeded = await callApi('PUT', '/api/documents?division=turf&projectId=rv', { costCodes: [] });
  const made = await callApi('POST', '/api/documents?division=turf&projectId=rv&folder=1', { name: 'Old folder' });
  ok('(setup) a job folder called "Old folder"', seeded.statusCode === 200 && (made.statusCode === 200 || made.statusCode === 201),
    [seeded.statusCode, made.statusCode, made.body]);
  const { ctx, page } = await openConsole('alex.r');
  FILES_N = 1;
  await attach(page, [LIB.photo]);
  const n0 = await actionCount();
  await ask(page, 'file these photos in the Turf documents for Riverside Complex');
  const n = await waitCard(page, -1, x => x.status === 'needs' || x.status === 'proposed');
  ok('"these photos" names the files: Mathis asks which folder, with a Photos button not pressed', n && n.status === 'needs'
    && /^Which folder/.test(n.question || '') && n.buttons.some(b => b.text === 'Photos' && b.pressed !== 'true'), n && [n.status, n.title, n.question]);
  ok('  and no card is made', !(await q("SELECT 1 FROM mathis_actions WHERE company_code = $1 AND status = 'proposed' AND kind = 'docs.file' AND card->'files'->0->>'filedName' = 'gate-photo.png'", [CO])).length
    && (await actionCount()) === n0 + 1, await actionCount() - n0);
  await fresh(page);
  await attach(page, [LIB.oldf]);
  await ask(page, 'file this in the Turf documents for Riverside Complex');
  const q1 = await waitCard(page, -1, x => x.status === 'needs');
  const oldBtn = q1 && q1.buttons.find(b => b.text === 'Old folder');
  ok('(setup) the folder question has an "Old folder" button', Boolean(oldBtn), q1 && q1.buttons.map(b => b.text));
  if (!oldBtn) { await ctx.close(); return; }
  awaiting = { tool: FILE_TOOLS[1], input: { division: 'turf', job: 'Riverside Complex', files: refs() }, field: 'folder' };
  await page.locator(SEL).last().locator(`[data-k="${oldBtn.k}"]`).click();
  await page.waitForFunction(() => !window.Mathis.busy(), null, { timeout: 20000 });
  const c = await waitCard(page, -1, x => x.status === 'proposed' || (x.status === 'needs' && x.count > q1.count), 8000);
  ok('pressing "Old folder" makes the card for it, with no question again', c && c.status === 'proposed' && /Old folder/.test(c.title || ''),
    c && [c.status, c.title, c.question]);
  ok('  and the card quotes the request', c && c.req === '\u201cfile this in the Turf documents for Riverside Complex\u201d', c && c.req);
  if (c && c.status === 'proposed') { await click(page, 'cancel'); await waitCard(page, -1, x => x.status === 'cancelled'); }
  await noErrors(page, 'console');
  await ctx.close();
}

// A 390 px phone: the card and its done state fit.
async function phone() {
  const { ctx, page } = await openConsole('alex.r', { viewport: { width: 390, height: 844 }, phone: true });
  FILES_N = 1;
  await attach(page, [LIB.receipt2]);
  await ask(page, 'attach this to PO-0120');
  const c = await waitCard(page, -1, x => x.status === 'proposed' && x.files.length && x.files[0].thumb && x.files[0].thumb.w > 0);
  ok('a card on a phone', c && c.status === 'proposed', c && c.status);
  const fit = () => page.evaluate(sel => {
    const card = [...document.querySelectorAll(sel)].pop();
    const r = card.getBoundingClientRect();
    const over = [...card.querySelectorAll('*')].filter(x => { const b = x.getBoundingClientRect(); return b.width && b.right > window.innerWidth + 0.5; })
      .map(x => x.className || x.tagName).slice(0, 5);
    const bs = [...card.querySelectorAll('button')].filter(b => b.offsetWidth).map(b => { const x = b.getBoundingClientRect(); return { k: b.dataset.k, h: x.height, right: x.right }; });
    return { w: window.innerWidth, sw: document.documentElement.scrollWidth, right: r.right, over, bs };
  }, SEL);
  const f1 = await fit();
  ok('  nothing runs past the screen', f1.sw <= f1.w && f1.right <= f1.w && !f1.over.length, f1);
  ok('  Confirm and Cancel on screen, as tall as every card\'s', f1.bs.filter(b => b.k === 'confirm' || b.k === 'cancel').length === 2
    && f1.bs.filter(b => b.k === 'confirm' || b.k === 'cancel').every(b => b.h >= 36 && b.right <= f1.w), f1.bs);
  await shot(page, 'f7-attach-card-phone', cardLoc(page));
  await click(page, 'confirm');
  const d = await waitCard(page, -1, x => x.status === 'done' && x.fr.length > 0);
  ok('  done, with Undo', d && d.fr[0] && d.fr[0].buttons.some(b => b.k === 'trash-1'), d && d.fr);
  const f2 = await fit();
  ok('  the done card fits too, its buttons in reach', f2.sw <= f2.w && f2.right <= f2.w && !f2.over.length
    && f2.bs.every(b => b.right <= f2.w && b.h >= 36), f2);
  await shot(page, 'f5-done-card-phone', cardLoc(page));
  await noErrors(page, 'phone console');
  await ctx.close();
}

(async () => {
  let launched = false;
  try {
    await setUp();
    browser = await chromium.launch({ headless: true, executablePath: CHROME });
    launched = true;
    model = standIn;
    await section('To an order, and an open Purchase Orders tab', toAnOrder);
    await section('Preview on a proposed card, only for what the reader shows', cardPreviewGate);
    await section('To a delivery, and an open job page', toADelivery);
    await section('Into Documents, and an open Documents tab', intoDocuments);
    await section('The audience tick box', tickBox);
    await section('A PO number on the file', orderNamedInFile);
    await section('Level 2 and level 1', levels);
    await section('Older consoles and the floating panel', olderConsoles);
    await section('The division change log', changeLog);
    await section('A part-filed card', partFiled);
    await section('Stopped, refused and cancelling cards', brokenRuns);
    await section('A long file name on the Undo card', longNames);
    await section('Which folder: the user\'s words', folderWords);
    await section('A phone', phone);
  } catch (err) {
    failed++;
    console.log('  ✗ threw: ' + (err && err.stack || err));
  } finally {
    if (launched) await browser.close().catch(() => {});
    server.close();
    await cleanUp().catch(() => {});
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
