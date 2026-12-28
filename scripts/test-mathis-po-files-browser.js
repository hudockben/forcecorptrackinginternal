#!/usr/bin/env node
'use strict';
/**
 * Lane G, the page half: one Confirm makes a purchase order and attaches the
 * PDF it was read from, in a real browser, against the real handlers on a
 * real Postgres.
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-mathis-po-files-browser.js
 *      (schema applied: auth-schema.sql then neon-schema.sql; Chromium at
 *       PW_CHROMIUM or /opt/pw-browsers/chromium; skips when playwright or
 *       Chromium is missing). ONLY=<words> runs the sections whose names hold
 *       them. SHOTS=<folder> also saves preview pictures, at twice the pixels,
 *       each under a red "PREVIEW — STAND-IN DATA, NOT DATAWATCH" banner.
 *
 * What it holds the console to (mathis.html, widget m24):
 *   - it claims 'po-file', so the order tool takes the document, and an
 *     invoice on the question makes ONE card: the order's rows (each value
 *     read from the file says so), the file's row, "Invoice total read",
 *     where the file goes, one Confirm; done says both, "Undo order",
 *     whose request names the order's Undo (mode 'order');
 *   - an invoice already on an order: the line saying where, and "Book it
 *     again anyway" ticked before Confirm can be pressed;
 *   - the file fails after the order is saved: partial, the open pages told
 *     of the new order, "Attach the file again" sends the next question and
 *     its card attaches the file;
 *   - a tab of the build before (no 'po-file' claim) pressing Confirm on
 *     such a card: the words saying the tab is out of date, on the card;
 *   - a level 2: unit costs on the card, no "Undo order", the sentence why.
 *
 * Harness copied from scripts/test-mathis-files-browser.js (the handlers
 * in-process, a stand-in model in place of the SDK, an in-memory S3).
 * Company POFILEB; an invented job, supplier, orders, files and people.
 * Every row it stores is deleted at the end.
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

process.env.JWT_SECRET = 'mathis-po-files-browser-secret';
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
const CO = 'POFILEB';
const PEOPLE = {
  'alex.r': { name: 'Alex R.', roles: { turf: 'admin', purchase_orders: 'admin' } },
  'sam.t':  { name: 'Sam T.',  roles: { turf: 'level2' } },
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

// An invoice as the library read it: 12 tons at $40.00, total $480.00.
const invoiceText = n => `ACME AGGREGATES\nInvoice ${n}\nDate 12/01/2026\nCrushed stone 12 tons @ 40.00 = 480.00\nTotal $480.00`;
async function setUp() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Sample Turf Co.', '{turf,purchase_orders}')", [CO]);
  for (const [username, p] of Object.entries(PEOPLE)) {
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
                         VALUES ($1, $2, 'x', 'level1', $3, false) RETURNING id`, [username, CO, JSON.stringify(p.roles)]))[0].id;
    IDS[username] = id;
    TOKENS[username] = jwt.sign({ userId: id, username, name: p.name, companyCode: CO, role: 'level1', divisionRoles: p.roles },
      process.env.JWT_SECRET);
  }
  const blob = (k, v) => q('INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb)', [`${CO}:${k}`, JSON.stringify(v)]);
  await blob('fct_projects_index', ['nf1']);
  await blob('fct_project_nf1', { id: 'nf1', 'project-name': 'Northfield Park', 'job-number': '24-101',
    bidItems: [{ cost_code: '02-200', sub_code: '', description: 'Stone Base' }] });
  await blob('fct_lists', { suppliers: [{ name: 'Acme Aggregates' }], employees: [] });
  // An order that already has invoice T-4999 on it.
  const seed = order({ id: 'po118', po_number: 'PO-0118', title: 'Stone', project_id: 'nf1', cost_code: '02-200',
    lines: [{ id: 'ln1', date: '2026-12-01', qty: 5, unit: 'tons', unit_cost: 40, invoice_num: 'T-4999' }] });
  const r = await callApi('POST', '/api/purchase-orders?division=turf', { purchaseOrder: seed });
  if (r.statusCode !== 200) throw new Error('seed failed: ' + r.statusCode + ' ' + JSON.stringify(r.body));
  for (const [k, n, who] of [['inv1', '4471', 'alex.r'], ['dup', 'T-4999', 'alex.r'], ['inv3', '4480', 'alex.r'], ['inv4', '4490', 'sam.t'], ['inv5', '4495', 'alex.r']]) {
    LIB[k] = await libDoc(who, { filename: `invoice-${n}.pdf`, bytes: PDF('invoice ' + n, 200000), text: invoiceText(n) });
    LIB[k].inv = n;
  }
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
function standIn(words) {
  let m;
  if ((m = /Attach the file "([^"]+)" to (PO-\d+) again/i.exec(words))) {
    return { tool: FILE_TOOLS[0], input: { division: 'turf', po: m[2], files: [{ title: m[1] }] } };
  }
  if ((m = /make a PO for this on job (\S+), code (\S+), invoice (\S+)/i.exec(words))) {
    const doc = Object.values(LIB).find(d => d.inv === m[3]);
    const s = String(doc ? doc.id : 0);
    return { tool: 'propose_purchase_order', input: { division: 'turf', job: m[1], cost_code: m[2], supplier: 'Acme Aggregates',
      deliveries: [{ date: '12/01/2026', qty: 12, unit_cost: 40, invoice_num: m[3] }],
      sources: { supplier: s, 'deliveries.0.date': s, 'deliveries.0.qty': s, 'deliveries.0.unit_cost': s, 'deliveries.0.invoice_num': s, invoice_total: s },
      invoice_total: 480, document: { attached: 1 } } };
  }
  return null;
}
const PO_ASK = n => `make a PO for this on job 24-101, code 02-200, invoice ${n}`;
const rowOf = (c, label) => c && c.rows.find(r => r.k === label);
const ordersNow = async () => {
  const r = await q('SELECT value FROM app_data WHERE key = $1', [`${CO}:fct_purchase_orders:turf`]);
  return r.length && Array.isArray(r[0].value) ? r[0].value : [];
};
async function linksOf(poId) {
  return q(`SELECT l.link_type AS t, l.target_id AS id FROM document_links l JOIN project_documents d ON d.id = l.document_id
            WHERE d.company_code = $1 AND d.deleted_at IS NULL AND l.document_id IN
              (SELECT document_id FROM document_links WHERE link_type = 'po' AND target_id = $2) ORDER BY 1, 2`, [CO, poId]);
}

// ── The sections ────────────────────────────────────────────────────────────
async function oneConfirm() {
  const { ctx, page } = await openConsole('alex.r');
  const att = await attach(page, [LIB.inv1]);
  ok('(setup) the invoice goes on the question as a chip', att[0] === true, att);
  await ask(page, PO_ASK('4471'));
  const a = asks()[asks().length - 1];
  ok('the console claims \'po-file\'', a && Array.isArray(a.body.renders) && a.body.renders.includes('po-file'), a && a.body.renders);
  const tool = sent.length && (sent[sent.length - 1].tools || []).find(t => t.name === 'propose_purchase_order');
  ok('  so the order tool offered takes the document', Boolean(tool && tool.input_schema && tool.input_schema.properties.document));
  const c = await waitCard(page, -1, x => x.status === 'proposed');
  const row = await latest('alex.r');
  ok('ONE card, proposed, that makes the order and attaches the file', c && c.status === 'proposed' && c.count === 1 && row && row.kind === 'po.create.files',
    c ? [c.status, c.count, row && row.kind] : null);
  if (!c) return;
  ok('  its title names the file', /invoice-4471\.pdf/.test(c.title || ''), c.title);
  const dl = c.rows.find(r => /^Delivery/.test(r.k));
  ok('  the delivery, read from the invoice, unit cost shown', dl && /12 \u00d7 \$40\.00 = \$480\.00/.test(dl.v) && /read from invoice-4471\.pdf/.test(dl.v), c.rows);
  ok('  "Invoice total read: $480.00 \u00b7 this card: $480.00"', rowOf(c, 'Invoice total') && rowOf(c, 'Invoice total').v === 'Invoice total read: $480.00 \u00b7 this card: $480.00', c.rows);
  ok('  the file\'s own row', c.files.length === 1 && c.files[0].name === 'invoice-4471.pdf', c.files);
  ok('  where it goes, in Turf\'s words', c.secs.some(s => s.key === 'where' && s.items.includes(
    'invoice-4471.pdf: on the order\'s paperclip, on this delivery, and in the order\'s folder in Turf Management Documents.')), c.secs);
  ok('  one Confirm button, on', btn(c, 'confirm') && !btn(c, 'confirm').disabled && c.buttons.filter(b => b.k === 'confirm').length === 1, c.buttons);
  await shot(page, 'po-file-proposed', cardLoc(page));
  const p0 = posts('confirm').length;
  await click(page, 'confirm');
  const d = await waitCard(page, -1, x => x.status === 'done');
  ok('one Confirm: done', d && d.status === 'done' && posts('confirm').length - p0 === 1, d && [d.status, d.res, d.err]);
  ok('  "Created PO-…. invoice-4471.pdf is on it."', d && /Created PO-\d{4} in Turf Management\. invoice-4471\.pdf is on it\./.test(d.res || ''), d && d.res);
  ok('  "Undo order" offered (level 3 and up)', d && btn(d, 'undo') && btn(d, 'undo').text === 'Undo order', d && d.buttons);
  const items = await q('SELECT record_id FROM mathis_action_items WHERE action_id = $1 AND seq = 1', [row.id]);
  const poId = items[0] && items[0].record_id;
  const links = poId ? await linksOf(poId) : [];
  ok('the order is saved, and the file on it and on its delivery', (await ordersNow()).some(o => o.id === poId)
    && links.some(l => l.t === 'po') && links.some(l => l.t === 'po_line'), links);
  await shot(page, 'po-file-done', cardLoc(page));
  const u0 = posts('undo').length;
  await click(page, 'undo');
  await until(() => posts('undo').length > u0 && posts('undo')[u0].status != null);
  const sentU = posts('undo')[u0];
  ok('"Undo order" asks for the order\'s Undo (mode \'order\'), which opens its delete card', sentU && sentU.body.mode === 'order'
    && sentU.status === 200 && sentU.out && sentU.out.card && sentU.out.card.kind === 'po.delete', sentU && [sentU.body, sentU.status, sentU.out && sentU.out.error]);
  await noErrors(page, 'the console');
  await ctx.close();
}

async function alreadyBooked() {
  const { ctx, page } = await openConsole('alex.r');
  await attach(page, [LIB.dup]);
  await ask(page, PO_ASK('T-4999'));
  const c = await waitCard(page, -1, x => x.status === 'proposed');
  ok('the card says where the invoice is already booked', c && rowOf(c, 'Already booked')
    && rowOf(c, 'Already booked').v === 'Invoice T-4999 from Acme Aggregates is already on PO-0118 (delivery of 12/1).', c && c.rows);
  const box = page.locator(SEL).last().locator('[data-k="again-ack"]');
  ok('  "Book it again anyway", unticked, and Confirm off until it is', c && /Book it again anyway/.test(c.text) && await box.count() === 1
    && !(await box.isChecked()) && btn(c, 'confirm') && btn(c, 'confirm').disabled, c && c.buttons);
  await shot(page, 'po-file-already-booked', cardLoc(page));
  await box.check();
  const c2 = await cardInfo(page);
  ok('ticked: Confirm on', btn(c2, 'confirm') && !btn(c2, 'confirm').disabled, c2 && c2.buttons);
  const p0 = posts('confirm').length;
  await click(page, 'confirm');
  const d = await waitCard(page, -1, x => x.status === 'done');
  const sentC = posts('confirm').slice(p0)[0];
  ok('  the confirm says so, and the card is done', d && d.status === 'done' && sentC && (sentC.body.acks || []).includes('again'), [d && d.status, sentC && sentC.body]);
  await noErrors(page, 'the console');
  await ctx.close();
}

async function fileFails() {
  const { ctx, page } = await openConsole('alex.r');
  await attach(page, [LIB.inv3]);
  await ask(page, PO_ASK('4480'));
  const c = await waitCard(page, -1, x => x.status === 'proposed');
  ok('(setup) a card', c && c.status === 'proposed', c && c.status);
  // What the open pages hear (the Purchase Orders page re-reads on 'po').
  await page.evaluate(() => {
    window.__heard = [];
    window.__ear = new BroadcastChannel('fct-records');
    window.__ear.onmessage = e => window.__heard.push(e.data);
  });
  docFail = { registerFailFrom: 1, status: 400, msg: 'That folder was removed.' };
  await click(page, 'confirm');
  const p = await waitCard(page, -1, x => x.status === 'partial');
  docFail = null;
  ok('partial: the order stands and the file is named', p && p.status === 'partial' && /PO-\d{4} was saved; invoice-4480\.pdf could not be attached\./.test(p.res || ''), p && [p.status, p.res]);
  ok('  "Attach the file again"', p && btn(p, 'attach-again') && btn(p, 'attach-again').text === 'Attach the file again', p && p.buttons);
  const heard = await until(() => page.evaluate(() => window.__heard.filter(m => m && m.kind === 'po' && m.division === 'turf')), 4000)
    .then(x => x || []);
  const poMsgs = await page.evaluate(() => window.__heard.filter(m => m && m.kind === 'po' && m.division === 'turf'));
  ok('  the open pages are told of the new order, once (break: told only when a file landed)', poMsgs.length === 1 && poMsgs[0].ids.length === 1, [heard, poMsgs]);
  await shot(page, 'po-file-partial', cardLoc(page));
  const n0 = asks().length;
  await click(page, 'attach-again');
  await page.waitForFunction(() => !window.Mathis.busy(), null, { timeout: 20000 });
  const q2 = asks().slice(n0)[0];
  ok('  sends the next question, the name quoted', q2 && /^Attach the file "invoice-4480\.pdf" to PO-\d{4} again$/.test(q2.body.message || ''), q2 && q2.body.message);
  const c2 = await waitCard(page, -1, x => x.status === 'proposed');
  const row = await latest('alex.r');
  ok('  whose card attaches the file to that order', c2 && row && row.kind === 'po.attach' && c2.files.some(f => f.name === 'invoice-4480.pdf'), c2 && [row && row.kind, c2.files]);
  await noErrors(page, 'the console');
  await ctx.close();
}

async function olderTab() {
  const { ctx, page } = await openConsole('alex.r');
  await attach(page, [LIB.inv5]);
  await ask(page, PO_ASK('4495'));
  const c = await waitCard(page, -1, x => x.status === 'proposed');
  ok('(setup) a card made in a current tab', c && c.status === 'proposed', c && c.status);
  // The build before: the same console, claiming neither 'po-file' on its
  // questions nor in its caps.
  const src = fs.readFileSync(path.join(ROOT, 'mathis.js'), 'utf8');
  // (With docs8 B's 'places' before it in both lists, and docs8 F1's
  // 'make' and F2's 'tags' after it, which a tab from before 'po-file' never claimed either.)
  const old = src.replace("'compare', 'places', 'po-file', 'make', 'tags'])", "'compare', 'places'])")
    .replace("payload.caps = inConsole() ? ['files', 'multi', 'places', 'po-file', 'make', 'tags']", "payload.caps = inConsole() ? ['files', 'multi', 'places']");
  ok('(setup) a console that does not claim \'po-file\'', old !== src && !/'po-file'(?:, '[a-z-]+')*\]/.test(old));
  const pb = await newPage(ctx, 'alex.r');
  // The same conversation, as a second tab of it would open it.
  const kept = await page.evaluate(() => JSON.stringify(Object.fromEntries(Object.entries(sessionStorage))));
  await pb.addInitScript(k => { const o = JSON.parse(k); Object.keys(o).forEach(x => sessionStorage.setItem(x, o[x])); }, kept);
  await pb.route(/\/mathis\.js(\?|$)/, route => route.fulfill({ status: 200, contentType: 'text/javascript', body: old }));
  await pb.goto((await BASE) + '/mathis.html');
  await pb.waitForFunction(() => window.Mathis && typeof window.Mathis.ask === 'function', null, { timeout: 15000 });
  const cb = await waitCard(pb, -1, x => x.status === 'proposed');
  ok('the older tab shows the card (the conversation reopened)', cb && cb.status === 'proposed', cb && [cb.status, cb.title]);
  if (!cb) return;
  const p0 = posts('confirm').length;
  await click(pb, 'confirm');
  await until(() => posts('confirm').length > p0 && posts('confirm')[p0].status != null);
  const e = await waitCard(pb, -1, x => Boolean(x.err));
  const sentC = posts('confirm')[p0];
  ok('its Confirm: "This Mathis tab is out of date", in words on the card (break: a 409 it only redraws)', e
    && /This Mathis tab is out of date: reload the page, then confirm it again\./.test(e.err || ''), [e && e.status, e && e.err, sentC && sentC.status]);
  const row = await latest('alex.r');
  ok('  nothing written: the card still waits for a current tab', row && row.kind === 'po.create.files' && row.status === 'proposed', row && [row.kind, row.status]);
  await shot(pb, 'po-file-older-tab', cardLoc(pb));
  await noErrors(pb, 'the older tab');
  await ctx.close();
}

async function levelTwo() {
  const { ctx, page } = await openConsole('sam.t');
  await attach(page, [LIB.inv4]);
  await ask(page, PO_ASK('4490'));
  const c = await waitCard(page, -1, x => x.status === 'proposed');
  ok('a level 2 gets the card, unit costs shown, the supplier as typed', c && c.status === 'proposed' && /\$40\.00/.test(c.text)
    && rowOf(c, 'Vendor') && /Acme Aggregates/.test(rowOf(c, 'Vendor').v), c && c.rows);
  if (!c) return;
  await click(page, 'confirm');
  const d = await waitCard(page, -1, x => x.status === 'done');
  ok('  done, with no "Undo order" and the sentence why', d && d.status === 'done' && !btn(d, 'undo')
    && /Undo is not available at your level\. Ask a level 3 user to delete PO-\d{4}\./.test(d.res || ''), d && [d.status, d.res, d.buttons]);
  await noErrors(page, 'the console');
  await ctx.close();
}

(async () => {
  let launched = false;
  try {
    await setUp();
    browser = await chromium.launch({ headless: true, executablePath: CHROME });
    launched = true;
    model = standIn;
    await section('One card, one Confirm', oneConfirm);
    await section('An invoice already booked', alreadyBooked);
    await section('The file fails after the order', fileFails);
    await section('An older tab', olderTab);
    await section('Level 2', levelTwo);
  } catch (err) {
    failed++;
    console.log('  \u2717 threw: ' + (err && err.stack || err));
  } finally {
    if (launched) await browser.close().catch(() => {});
    server.close();
    await cleanUp().catch(() => {});
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
