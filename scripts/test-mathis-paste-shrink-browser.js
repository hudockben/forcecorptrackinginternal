#!/usr/bin/env node
'use strict';
/**
 * A screenshot pasted into the Mathis chat box that is too big for Mathis to
 * look at is made smaller in the browser before it is uploaded (the owner,
 * 2026-12-22: "Shrink it"), in Chromium, against the real library, chat and
 * module handlers on a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/<db with test in its name> \
 *      PW_CHROMIUM=/opt/pw-browsers/chromium node scripts/test-mathis-paste-shrink-browser.js
 *      (schema applied: auth-schema.sql then neon-schema.sql; skips when
 *       playwright or Chromium is missing). ONLY=<words> runs the sections
 *      whose names hold them. SHOTS=<folder> also saves preview pictures, at
 *      twice the pixels, each under a red "PREVIEW — STAND-IN DATA, NOT
 *      DATAWATCH" banner.
 *
 * A picture goes to the model as itself only up to IMAGE_ATTACH_BYTES
 * (3,932,160 bytes) and 8,000 pixels a side (api/lib/mathis-tools.js). What
 * it holds the panel (mathis.js) to, on a job page's floating panel
 * (tracker.html) and on the full Mathis page (mathis.html):
 *   - the widget's two figures are the server's (IMAGE_ATTACH_BYTES,
 *     IMAGE_MAX_SIDE);
 *   - a big screenshot pasted (a 3840 x 2160 PNG of fine text and noise,
 *     8 MB) is stored under the limit, within 8,000 px, as a JPEG named
 *     "Screenshot YYYY-MM-DD HH.MM.SS.jpg", still 3840 x 2160 (saved again,
 *     not made smaller in pixels, when that is enough), byte for byte this
 *     browser's own JPEG of it at 0.92 (or 0.85); the chip says "made
 *     smaller" and the line says why; the next question carries it and the
 *     stand-in model is handed it as a picture, byte for byte the stored
 *     file;
 *   - a bigger one (5120 x 2880 of noise, past the library's 20 MB) on the
 *     Mathis page: tried at full size at 0.92, then 0.85, then made smaller
 *     in pixels, step by step, until it fits;
 *   - one of 6000 x 4000: never drawn on a canvas past 16.7 million pixels;
 *   - a real paste off the system clipboard (Ctrl+V): made smaller;
 *   - a small screenshot goes exactly as pasted, byte for byte, as a PNG,
 *     with no tag and no line;
 *   - a tall capture (2000 x 12000) is made no taller than 8,000 px, both
 *     one past the byte limit and one under it (1200 x 9000), and the line
 *     says only that it was made smaller (its size is read after that, so
 *     never that it is too big to look at);
 *   - a transparent PNG gets a white background, not black;
 *   - a JPEG turned by its EXIF is stored the right way up;
 *   - a moving GIF keeps its first frame, and the line says so; a still one
 *     says nothing of frames;
 *   - a picture that will not decode: said in plain words, sent as it was,
 *     nothing thrown (one under the limit: nothing said); refused after all
 *     (past 20 MB, or unreadable to the library): never said to have gone;
 *     a HEIC is refused in the library's own words;
 *   - a JPEG that never comes: after a minute the original goes as it was,
 *     and nothing more is drawn after;
 *   - a phone whose canvas refuses big pictures: made smaller until one it
 *     takes;
 *   - three chips on already: refused as before, nothing made or sent;
 *   - a paste while one is being made smaller: not taken, said as any
 *     paste while a file uploads is;
 *   - a picture DROPPED, PICKED with the paperclip (named image.png too), or
 *     a file copied in a file manager and pasted, under its own name or one
 *     a pasted picture has (image (1).png, image001.png, saved days ago):
 *     never changed, the original stored byte for byte (it may be filed onto
 *     an order later).
 *
 * Harness: as scripts/test-mathis-paste-drop-browser.js — a local server
 * serving the repository's pages and running api/ai/mathis.js (a stand-in
 * model, every request off this machine refused), api/ai/mathis-library.js
 * (its reader of scans replaced) and api/ai/mathis-module.js in-process over
 * the real Neon driver, bridged to this Postgres. The test runs against
 * whatever files sit beside it: copied into a worktree of an older commit, it
 * runs against that commit's widget.
 *
 * Company PASTESHRINK; an invented job, files and people. Every row it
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

const ROOT = path.resolve(__dirname, '..');
const CHROME = [process.env.PW_CHROMIUM, process.env.CHROME_EXECUTABLE_PATH, '/opt/pw-browsers/chromium', '/opt/pw-browsers/chromium-1194/chrome-linux/chrome']
  .find(p => p && fs.existsSync(p));
if (!CHROME) { console.log('no Chrome/Chromium on this box — skipping'); process.exit(0); }

const { Pool } = require('pg');
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'mathis-paste-shrink-browser-secret';
process.env.DATABASE_URL = 'postgres://pshrink:test@ep-pshrink-test.us-east-2.aws.neon.tech/neondb';
// The model is stubbed below; this placeholder only gets the handler past its
// "configured?" check. Nothing here reaches the network (global.fetch below).
process.env.ANTHROPIC_API_KEY = 'sk-ant-test-stub';
process.env.S3_ENDPOINT = 'https://acct.r2.cloudflarestorage.com';
process.env.S3_BUCKET = 'fct-test';
process.env.S3_ACCESS_KEY_ID = 'test';
process.env.S3_SECRET_ACCESS_KEY = 'test';

const OFF_BOX = [];
global.fetch = async url => { OFF_BOX.push(String(url)); throw new Error('no network in this test: ' + url); };

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 1200) : '')); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, timeout = 6000) {
  const end = Date.now() + timeout;
  for (;;) {
    let v;
    try { v = await fn(); } catch { v = false; }
    if (v || Date.now() > end) return v;
    await sleep(80);
  }
}

const LIMIT = 3932160;
const SIDE = 8000;
const SMALLER = 'The screenshot was too big for Mathis to look at, so it was made smaller before it was added.';
const FIRST_FRAME = ' It moved: only its first frame was kept.';
const NOT_SMALLER = 'This screenshot is too big for Mathis to look at, and this browser could not make it smaller.';
const FAILED = 'This screenshot is too big for Mathis to look at, and this browser could not make it smaller, so it went as it was.';
const CANVAS_CAP = 16777216;
const SHOT_NAME = /^Screenshot \d{4}-\d\d-\d\d \d\d\.\d\d\.\d\d$/;

// ── Postgres, through the real Neon driver ─────────────────────────────────
const pool = new Pool({ connectionString: URL_, max: 8 });
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
const realNeon = require('@neondatabase/serverless');
const RAW = { rowMode: 'array', types: { getTypeParser: () => v => v } };
realNeon.neonConfig.fetchFunction = async (url, init) => {
  const batch = JSON.parse(init.body);
  const shape = r => ({ command: r.command, rowCount: r.rowCount, rowAsArray: true, fields: (r.fields || []).map(f => ({ name: f.name, dataTypeID: f.dataTypeID })), rows: r.rows || [] });
  if (Array.isArray(batch.queries)) {
    const tx = await pool.connect();
    let out, st = 200;
    try {
      await tx.query('BEGIN');
      const results = [];
      for (const x of batch.queries) results.push(shape(await tx.query({ text: x.query, values: x.params, ...RAW })));
      await tx.query('COMMIT');
      out = JSON.stringify({ results });
    } catch (e) { await tx.query('ROLLBACK').catch(() => {}); st = 400; out = JSON.stringify({ message: e.message, code: e.code }); }
    finally { tx.release(); }
    return new Response(out, { status: st, headers: { 'Content-Type': 'application/json' } });
  }
  let body, status = 200;
  try { body = JSON.stringify(shape(await pool.query({ text: batch.query, values: batch.params, ...RAW }))); }
  catch (e) { status = 400; body = JSON.stringify({ message: e.message, code: e.code }); }
  return new Response(body, { status, headers: { 'Content-Type': 'application/json' } });
};

// ── The stand-in model ──────────────────────────────────────────────────────
const sdkPath = require.resolve('@anthropic-ai/sdk');
const sent = [];
function* eventsFor(text) {
  yield { type: 'message_start', message: {} };
  yield { type: 'content_block_start', index: 0, content_block: { type: 'text' } };
  yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } };
  yield { type: 'content_block_stop', index: 0 };
  yield { type: 'message_delta', delta: { stop_reason: 'end_turn' } };
  yield { type: 'message_stop' };
}
function FakeAnthropic() {
  this.messages = {
    create: (body) => {
      sent.push(body);
      const gen = eventsFor('That is a sample screenshot.');
      return Promise.resolve({ [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve(gen.next()) }) });
    },
  };
}
require.cache[sdkPath] = { id: sdkPath, filename: sdkPath, loaded: true, exports: FakeAnthropic };

const jwt = require('jsonwebtoken');
const handler = rel => { try { return require(path.join(ROOT, rel)); } catch (e) { console.log('    (no ' + rel + ': ' + e.message + ')'); return null; } };
const HANDLERS = {
  '/api/ai/mathis':         handler('api/ai/mathis.js'),
  '/api/ai/mathis-library': handler('api/ai/mathis-library.js'),
  '/api/ai/mathis-module':  handler('api/ai/mathis-module.js'),
};
// The library's reader of scans (a picture is read with the model): a
// stand-in, so no picture leaves this machine. With READER.failJunk on it
// fails on a "PNG" that is not one, as the real reader does.
const LIB = require(path.join(ROOT, 'api/lib/mathis-library.js'));
const READER = { failJunk: false };
LIB._deps.docOcr = () => ({ ocrDocument: async ({ buffer }) => {
  const b = Buffer.from(buffer || []);
  if (READER.failJunk && b[0] === 0x89 && b.length > 16 && b.slice(12, 16).toString('latin1') !== 'IHDR') throw new Error('Could not process image');
  return { pages: [{ page: 1, text: 'Sample screenshot text' }] };
} });

// ── The company ─────────────────────────────────────────────────────────────
const CO = 'PASTESHRINK';
const PEOPLE = { 'pat.s': { name: 'Pat S.', role: 'admin', roles: { turf: 'admin', paving: 'admin' } } };
const IDS = {}, TOKENS = {};
const JOB = { id: 'ps1', 'project-name': 'Sample Field 2', 'job-number': '99-002', status: 'In Progress',
  bidItems: [{ id: 'b1', cost_code: '02-200', sub_code: '10', description: 'Sample Base', unit: 'TON', quantity: '100' }] };

async function cleanUp() {
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM mathis_messages WHERE thread_id IN (SELECT id FROM mathis_threads WHERE company_code = $1)', [CO]);
  await q('DELETE FROM mathis_threads WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_usage WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM mathis_gaps WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM mathis_library_docs WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_library_folders WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM users WHERE company_code = $1', [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}
async function setUp() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Sample Lawns Co', '{turf,paving}')", [CO]);
  for (const [username, p] of Object.entries(PEOPLE)) {
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
                         VALUES ($1, $2, 'x', $3, $4, false) RETURNING id`, [username, CO, p.role, JSON.stringify(p.roles)]))[0].id;
    IDS[username] = Number(id);
    TOKENS[username] = jwt.sign({ userId: Number(id), username, name: p.name, companyCode: CO, role: p.role, divisionRoles: p.roles }, process.env.JWT_SECRET);
  }
  const blob = (k, v) => q('INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb)', [`${CO}:${k}`, JSON.stringify(v)]);
  await blob('fct_projects_index', ['ps1']);
  await blob('fct_project_ps1', JOB);
  await blob('fct_lists', { suppliers: [{ name: 'Sample Supply', state: '', address: '', phone: '', website: '' }], employees: [{ name: 'Pat S.' }],
    equipment: [], _crm_lists_seeded: true });
}
const docByName = async filename => (await q('SELECT id, filename, title, status, content_type, size_bytes, sha256 FROM mathis_library_docs WHERE company_code = $1 AND filename = $2 ORDER BY id DESC', [CO, filename]))[0] || null;
async function storedBytes(id) {
  const parts = await q('SELECT part_no, bytes FROM mathis_library_parts WHERE doc_id = $1 ORDER BY part_no', [id]);
  return Buffer.concat(parts.map(p => p.bytes));
}

// ── Small files (invented) ──────────────────────────────────────────────────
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
function png(tint) {
  const w = 120, h = 80;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = y * (w * 3 + 1) + 1 + x * 3;
      const rgb = y < 14 ? [22 + tint, 163, 74] : (y % 20 < 3 ? [210, 215, 222] : [248, 250, 252 - tint]);
      raw[o] = rgb[0]; raw[o + 1] = rgb[1]; raw[o + 2] = rgb[2];
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))]);
}
// A GIF of the given frames (each w x h palette indexes), its picture data
// written as plain 9-bit codes (a clear code every 200), so it is as big as
// it has pixels: a moving picture past the limit without a GIF encoder.
function gif(w, h, frames) {
  const out = [];
  const push = (...b) => b.forEach(x => out.push(x & 255));
  const le16 = n => push(n & 255, n >> 8);
  out.push(...Buffer.from('GIF89a', 'latin1'));
  le16(w); le16(h); push(0xf7, 0, 0);               // a global table of 256 colours
  for (let i = 0; i < 256; i++) push(i < 128 ? 200 : 20, i < 128 ? 40 : 60, i < 128 ? 40 : 200);   // 0-127 reds, 128-255 blues
  push(0x21, 0xff, 11, ...Buffer.from('NETSCAPE2.0', 'latin1'), 3, 1, 0, 0, 0);
  for (const fr of frames) {
    push(0x21, 0xf9, 4, 0, 10, 0, 0, 0);             // 0.1 s a frame
    push(0x2c); le16(0); le16(0); le16(w); le16(h); push(0);
    push(8);
    const bytes = [];
    let acc = 0, nb = 0;
    const put = code => { acc |= code << nb; nb += 9; while (nb >= 8) { bytes.push(acc & 255); acc >>>= 8; nb -= 8; } };
    put(256);
    for (let i = 0; i < fr.length; i++) { if (i && i % 200 === 0) put(256); put(fr[i]); }
    put(257);
    if (nb) bytes.push(acc & 255);
    for (let i = 0; i < bytes.length; i += 255) { const part = bytes.slice(i, i + 255); push(part.length, ...part); }
    push(0);
  }
  push(0x3b);
  return Buffer.from(out);
}
function noiseFrame(w, h, lo, seed) {
  const a = new Uint8Array(w * h);
  let x = seed;
  for (let i = 0; i < a.length; i++) { x = (x * 1103515245 + 12345) & 0x7fffffff; a[i] = lo + (x % 128); }
  return a;
}

// ── The server ──────────────────────────────────────────────────────────────
const st = { calls: [], gate: null, held: [] };
const release = () => { const h = st.held.splice(0); st.gate = null; h.forEach(f => f()); };
const TYPES = { '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.mjs': 'text/javascript' };
function readBody(req) {
  return new Promise(resolve => {
    const ch = [];
    req.on('data', d => ch.push(d));
    req.on('end', () => resolve(Buffer.concat(ch).toString('utf8')));
    req.on('error', () => resolve(''));
  });
}
const userOf = req => { try { return jwt.verify(String(req.headers.authorization || '').replace(/^Bearer /, ''), process.env.JWT_SECRET).username; } catch { return null; } };
async function dataApi(req, u, p, send) {
  const key = decodeURIComponent(p.slice('/api/data/'.length));
  const read = async k => { const r = await q('SELECT value, updated_at FROM app_data WHERE key = $1', [CO + ':' + k]); return r[0] || null; };
  if (key === '_batch') {
    const values = {};
    for (const k of String(u.searchParams.get('keys') || '').split(',').filter(Boolean)) { const r = await read(k); if (r) values[k] = r.value; }
    return send(200, { values });
  }
  if (key === '_keys') { const idx = await read('fct_projects_index'); return send(200, { ids: idx && Array.isArray(idx.value) ? idx.value : [] }); }
  if (req.method === 'GET') { const r = await read(key); return send(200, { value: r ? r.value : null, updatedAt: r ? r.updated_at : null }); }
  return send(200, { ok: true, updatedAt: new Date().toISOString() });
}
function stub(p) {
  if (p === '/api/purchase-orders') return { purchaseOrders: [], updatedAt: '2026-12-01T00:00:00.000Z', retiredNumbers: [] };
  if (p === '/api/daily-rows') return { rows: [], hasMore: false };
  if (p === '/api/deadlines') return { deadlines: [] };
  return {};
}
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
  if (p.startsWith('/_vercel/')) { res.writeHead(200, { 'Content-Type': 'text/javascript' }); return res.end(''); }
  if (p.startsWith('/api/')) {
    const raw = req.method !== 'GET' && req.method !== 'HEAD' ? await readBody(req) : '';
    let body = {};
    try { body = raw ? JSON.parse(raw) : {}; } catch { body = {}; }
    // A part's data is not kept here (a few MB each): only its length.
    const kept = body && typeof body.data === 'string' ? Object.assign({}, body, { data: '(' + body.data.length + ')' }) : body;
    const call = { method: req.method, path: p, query: Object.fromEntries(u.searchParams), body: kept, user: userOf(req), at: Date.now(), status: null };
    st.calls.push(call);
    const send = (code, o) => { call.status = code; res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (st.gate && st.gate(call)) await new Promise(r => st.held.push(r));
    const h = HANDLERS[p];
    if (!h && p.startsWith('/api/data/')) return dataApi(req, u, p, send);
    if (!h) return send(200, stub(p));
    res.status = c => { res.statusCode = c; return res; };
    res.json = o => {
      call.status = res.statusCode;
      if (!res.headersSent) res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(o));
      return res;
    };
    try { await h({ method: req.method, url: req.url, query: call.query, body, headers: req.headers }, res); }
    catch (e) {
      console.log('    (handler threw)', p, e.message);
      if (!res.headersSent) { res.statusCode = 500; res.end('{"error":"threw"}'); }
    }
    if (call.status == null) call.status = res.statusCode;
    if (!res.writableEnded) res.end();
    return;
  }
  const f = path.join(ROOT, decodeURIComponent(p === '/' ? '/index.html' : p));
  if (!f.startsWith(ROOT + path.sep) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  res.end(fs.readFileSync(f));
});
const BASE = new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));

const libCalls = () => st.calls.filter(c => c.path === '/api/ai/mathis-library');
const starts = () => libCalls().filter(c => c.method === 'POST' && c.body && c.body.action === 'start');
const asks = () => st.calls.filter(c => c.path === '/api/ai/mathis' && c.method === 'POST');

// ── Browser helpers ─────────────────────────────────────────────────────────
const SHOTS = process.env.SHOTS ? path.resolve(process.env.SHOTS) : null;
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
const ONLY = process.env.ONLY ? String(process.env.ONLY).toLowerCase() : '';
let browser;
const TZ = 'America/Chicago';
async function newContext(o = {}) {
  return browser.newContext(Object.assign({ viewport: o.viewport || { width: 1440, height: 900 }, deviceScaleFactor: SHOTS ? 2 : 1,
    timezoneId: TZ, locale: 'en-US' }, o.phone ? { isMobile: true, hasTouch: true } : {}));
}
function userFor(name) {
  const p = PEOPLE[name];
  return { id: IDS[name], username: name, name: p.name, role: p.role, companyCode: CO, divisionRoles: p.roles, allowedDivisions: Object.keys(p.roles) };
}
// In every page: make the big pictures here (a canvas, its PNG or JPEG),
// keep them by name, paste, drop or pick them, and look at what was stored.
const PAGE_KIT = () => {
  // The biggest canvas the page asks a 2D context of while kit.rec is on.
  // And each JPEG it asks for then, its size and quality, in order.
  const getCtx = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (kind, o) {
    if (kind === '2d' && window.__ps && window.__ps.rec != null) window.__ps.rec = Math.max(window.__ps.rec, this.width * this.height);
    return getCtx.call(this, kind, o);
  };
  const toBlob = HTMLCanvasElement.prototype.toBlob;
  HTMLCanvasElement.prototype.toBlob = function (cb, type, q) {
    if (type === 'image/jpeg' && window.__ps && window.__ps.rec != null) window.__ps.jpegs.push({ w: this.width, h: this.height, q });
    return toBlob.call(this, cb, type, q);
  };
  const kit = window.__ps = {
    files: {},
    // Files of their own (a file manager's): pasted as they are, their time with them.
    own: {},
    rec: null,
    jpegs: [],
    rnd(seed) { let x = seed; return () => { x = (x * 1103515245 + 12345) & 0x7fffffff; return x / 0x7fffffff; }; },
    // A stand-in screen: a green bar, rows of fine text, and noise on the
    // right-hand `noise` part of it (amplitude amp), as a canvas.
    screen(w, h, amp, noise, seed) {
      const c = document.createElement('canvas'); c.width = w; c.height = h;
      const g = c.getContext('2d');
      g.fillStyle = '#f8fafc'; g.fillRect(0, 0, w, h);
      g.fillStyle = '#16a34a'; g.fillRect(0, 0, w, 60);
      g.fillStyle = '#111'; g.font = '13px sans-serif';
      for (let y = 90; y < h; y += 18) g.fillText('Sample row ' + y + ' \u2014 Sample Field 2, 100 tons, sample words at a small size', 20, y);
      if (amp > 0 && noise > 0) {
        const x0 = Math.floor(w * (1 - noise));
        const id = g.getImageData(x0, 0, w - x0, h), d = id.data, R = kit.rnd(seed);
        for (let i = 0; i < d.length; i += 4) {
          const n = (R() - 0.5) * amp;
          d[i] = Math.max(0, Math.min(255, 120 + n)); d[i + 1] = Math.max(0, Math.min(255, 140 + n * 0.8)); d[i + 2] = Math.max(0, Math.min(255, 160 - n));
        }
        g.putImageData(id, x0, 0);
      }
      return c;
    },
    blobOf(c, type, q) { return new Promise(r => c.toBlob(r, type, q)); },
    async make(key, spec) {
      let blob;
      if (spec.kind === 'screen') {
        const c = kit.screen(spec.w, spec.h, spec.amp || 0, spec.noise || 0, spec.seed || 1);
        if (spec.clear) {         // a transparent top-left square
          const g = c.getContext('2d');
          g.clearRect(0, 0, spec.clear, spec.clear);
        }
        blob = await kit.blobOf(c, spec.type || 'image/png', spec.q);
        c.width = 0; c.height = 0;
        if (spec.exif) blob = new Blob([kit.withOrientation(new Uint8Array(await blob.arrayBuffer()), spec.exif)], { type: 'image/jpeg' });
      } else if (spec.kind === 'b64') {
        const b = atob(spec.b64); const u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i);
        blob = new Blob([u], { type: spec.type });
      } else if (spec.kind === 'junk') {
        const u = new Uint8Array(spec.size); const R = kit.rnd(9);
        u.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        for (let i = 8; i < u.length; i++) u[i] = Math.floor(R() * 256);
        blob = new Blob([u], { type: spec.type || 'image/png' });
      }
      kit.files[key] = new File([blob], spec.name, Object.assign({ type: spec.type || blob.type }, spec.lastModified ? { lastModified: spec.lastModified } : {}));
      if (spec.lastModified) kit.own[key] = true;
      const buf = new Uint8Array(await blob.arrayBuffer());
      const h = await crypto.subtle.digest('SHA-256', buf);
      return { size: blob.size, sha256: [...new Uint8Array(h)].map(x => x.toString(16).padStart(2, '0')).join('') };
    },
    // A JPEG turned by EXIF: an APP1 with Orientation = o after its APP0.
    withOrientation(j, o) {
      const at = 4 + ((j[4] << 8) | j[5]);
      const tiff = [0x49, 0x49, 0x2a, 0x00, 0x08, 0, 0, 0, 0x01, 0x00, 0x12, 0x01, 0x03, 0x00, 0x01, 0, 0, 0, o, 0x00, 0, 0, 0, 0, 0, 0];
      const exif = [0x45, 0x78, 0x69, 0x66, 0, 0].concat(tiff);
      const seg = [0xff, 0xe1, (exif.length + 2) >> 8, (exif.length + 2) & 255].concat(exif);
      const out = new Uint8Array(j.length + seg.length);
      out.set(j.subarray(0, at), 0); out.set(seg, at); out.set(j.subarray(at), at + seg.length);
      return out;
    },
    // As a browser hands over a picture off the clipboard: a file made as
    // the paste is read (its time that moment); a file of its own as it is.
    paste(sel, keys, text) {
      const el = document.querySelector(sel);
      const dt = new DataTransfer();
      if (text != null) dt.setData('text/plain', text);
      keys.forEach(k => { const f = kit.files[k]; dt.items.add(kit.own[k] ? f : new File([f], f.name, { type: f.type })); });
      const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true, composed: true });
      el.dispatchEvent(ev);
      return { prevented: ev.defaultPrevented };
    },
    drop(sel, keys) {
      const el = document.querySelector(sel);
      const dt = new DataTransfer();
      keys.forEach(k => dt.items.add(kit.files[k]));
      Object.defineProperty(dt, 'effectAllowed', { configurable: true, get: () => 'all', set() {} });
      const ev = new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true, composed: true });
      el.dispatchEvent(ev);
      return { prevented: ev.defaultPrevented };
    },
    // As the paperclip's file picker hands a file over.
    pick(key) {
      const input = document.getElementById('mathis-file');
      const dt = new DataTransfer();
      dt.items.add(kit.files[key]);
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    },
    // A file made here, saved again as this browser saves a JPEG at each
    // quality asked, at its full size on white: the fingerprints.
    async jpegsOf(key, qs) {
      const url = URL.createObjectURL(kit.files[key]);
      const img = new Image();
      await new Promise((res, rej) => { img.onload = res; img.onerror = () => rej(new Error('undecodable')); img.src = url; });
      const w = img.naturalWidth, h = img.naturalHeight, out = [];
      for (const q of qs) {
        const c = document.createElement('canvas'); c.width = w; c.height = h;
        const g = c.getContext('2d');
        g.fillStyle = '#fff'; g.fillRect(0, 0, w, h);
        g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high';
        g.drawImage(img, 0, 0, w, h);
        const b = await kit.blobOf(c, 'image/jpeg', q);
        c.width = 0; c.height = 0;
        const d = await crypto.subtle.digest('SHA-256', new Uint8Array(await b.arrayBuffer()));
        out.push({ q, size: b.size, sha256: [...new Uint8Array(d)].map(x => x.toString(16).padStart(2, '0')).join('') });
      }
      URL.revokeObjectURL(url);
      return out;
    },
    // A stored picture, decoded here: its size and the pixels asked for.
    async look(b64, type, points) {
      const b = atob(b64); const u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i);
      const url = URL.createObjectURL(new Blob([u], { type }));
      const img = new Image();
      await new Promise((res, rej) => { img.onload = res; img.onerror = () => rej(new Error('undecodable')); img.src = url; });
      const w = img.naturalWidth, h = img.naturalHeight;
      const c = document.createElement('canvas'); c.width = w; c.height = h;
      const g = c.getContext('2d'); g.drawImage(img, 0, 0);
      const px = (points || []).map(([x, y]) => Array.from(g.getImageData(x < 0 ? w + x : x, y < 0 ? h + y : y, 1, 1).data));
      c.width = 0; URL.revokeObjectURL(url);
      return { w, h, px };
    },
  };
};
async function newPage(ctx, user, o = {}) {
  const page = await ctx.newPage();
  page.setDefaultTimeout(20000);
  page.errors = [];
  page.on('pageerror', e => page.errors.push('pageerror: ' + e.message + ' @ ' + String(e.stack || '').split('\n').slice(1, 3).join(' ')));
  page.on('dialog', d => d.accept().catch(() => {}));
  await page.addInitScript(({ token, u, division }) => {
    localStorage.setItem('fct_token', token);
    localStorage.setItem('fct_user', JSON.stringify(u));
    localStorage.setItem('fct_mathis_scope_hint', 'done');
    ['turf', 'paving'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    if (division) localStorage.setItem('fct_division', division);
  }, { token: TOKENS[user], u: userFor(user), division: o.division || null });
  await page.addInitScript(PAGE_KIT);
  if (o.init) await page.addInitScript(o.init);
  return page;
}
const widgetErrors = page => page.errors.filter(e => /mathis\.js/.test(e));
async function openTracker(ctx, user, o = {}) {
  const page = await newPage(ctx, user, Object.assign({ division: 'turf' }, o));
  await page.goto((await BASE) + '/tracker.html');
  await page.waitForFunction(() => window.Mathis && typeof window.Mathis.ask === 'function' && typeof projectsList !== 'undefined'
    && projectsList.some(p => p.id === 'ps1'), null, { timeout: 45000 });
  await sleep(500);
  await page.evaluate(() => document.getElementById('mathis-launch').click());
  await page.waitForSelector('#mathis-clip:not([hidden])', { timeout: 10000 });
  return page;
}
async function openConsole(ctx, user, o = {}) {
  const page = await newPage(ctx, user, o);
  await page.goto((await BASE) + '/mathis.html');
  await page.waitForFunction(() => window.Mathis && typeof window.Mathis.ask === 'function', null, { timeout: 20000 });
  await sleep(400);
  await page.waitForSelector('#mathis-clip:not([hidden])', { timeout: 10000 });
  return page;
}
const chipInfo = page => page.evaluate(() => [...document.querySelectorAll('#mathis-attach .mathis-chip')].map(c => ({
  title: c.querySelector('span') ? c.querySelector('span').textContent : '',
  tags: [...c.querySelectorAll('em')].map(e => e.textContent),
  tagTitle: [...c.querySelectorAll('em')].map(e => e.title).join('|'),
})));
const chips = async page => (await chipInfo(page)).map(c => c.title);
const line = page => page.evaluate(() => { const l = document.querySelector('#mathis-attach .mathis-up'); return l ? { text: l.textContent, err: l.classList.contains('err') } : null; });
const settled = page => page.waitForFunction(() => !(window.Mathis && window.Mathis.library && window.Mathis.library.uploading()), null, { timeout: 90000 });
const clearChips = page => page.evaluate(() => { document.querySelectorAll('#mathis-attach .mathis-chip button').forEach(b => b.click()); });
async function make(page, key, spec) { return page.evaluate(([k, s]) => window.__ps.make(k, s), [key, spec]); }
// Paste one picture made here; resolves once its upload is over.
async function pasteOne(page, key, o = {}) {
  const n = (await chips(page)).length, s = starts().length;
  const r = await page.evaluate(([k, t]) => window.__ps.paste('#mathis-input', [k], t), [key, o.text == null ? null : o.text]);
  await sleep(150);
  await settled(page);
  await sleep(150);
  const up = starts().slice(s);
  return { r, chips: await chipInfo(page), added: (await chips(page)).length - n, up: up.map(c => c.body), line: await line(page) };
}
// What the library holds for an upload's start: its row, and its bytes.
async function stored(start) {
  const doc = start && await docByName(start.filename);
  if (!doc) return null;
  const bytes = await storedBytes(doc.id);
  return { doc, bytes, size: Number(doc.size_bytes), b64: bytes.toString('base64'), sha: crypto.createHash('sha256').update(bytes).digest('hex') };
}
async function look(page, s, points) {
  if (!s) return null;
  try { return await page.evaluate(([b64, t, p]) => window.__ps.look(b64, t, p), [s.b64, s.doc.content_type, points || []]); }
  catch (e) { return { error: e.message }; }
}
async function ask(page, text) {
  const took = await page.evaluate(t => window.Mathis.ask(t), text);
  if (!took) throw new Error('the widget did not take the question: ' + text);
  await page.waitForFunction(() => !window.Mathis.busy(), null, { timeout: 30000 });
  await sleep(200);
}
// The pictures the stand-in model was handed with the latest question.
function picturesSent(from) {
  return sent.slice(from).map(b => {
    const last = (b.messages || [])[(b.messages || []).length - 1];
    return Array.isArray(last && last.content) ? last.content.filter(x => x && x.type === 'image') : [];
  }).find(x => x.length) || [];
}

async function shot(page, name) {
  if (!SHOTS) return;
  const b = await page.locator('#mathis-panel').boundingBox();
  const vp = page.viewportSize();
  // Cut off at the panel's foot, so nothing of the page below it shows. A
  // phone: the screen's whole width from its top, the banner across its top
  // (its layout is wider than the screen, so its sides cannot be cut
  // reliably).
  const clip = vp.width < 600 ? { x: 0, y: 0, width: vp.width, height: Math.min(vp.height, Math.ceil(b.y + b.height) + 4) }
    : { x: Math.max(0, b.x - 24), y: Math.max(0, b.y - 44), width: Math.min(vp.width - Math.max(0, b.x - 24), b.width + 48), height: Math.min(vp.height - Math.max(0, b.y - 44), b.height + 46) };
  await page.evaluate(([c, phone]) => {
    let el = document.getElementById('__pv_banner');
    if (!el) { el = document.createElement('div'); el.id = '__pv_banner'; document.body.appendChild(el); }
    el.textContent = 'PREVIEW \u2014 STAND-IN DATA, NOT DATAWATCH';
    el.style.cssText = 'position:fixed;z-index:2147483647;background:#b91c1c;color:#fff;font:700 13px/1 system-ui,sans-serif;' +
      'letter-spacing:.04em;text-align:center;padding:9px 0;pointer-events:none;box-sizing:border-box;' +
      (!phone ? 'top:' + c.y + 'px;left:' + c.x + 'px;width:' + c.width + 'px'
        // the top of the screen, which on a phone may sit lower in the page's layout
        : 'top:' + visualViewport.offsetTop + 'px;left:' + visualViewport.offsetLeft + 'px;width:' + visualViewport.width + 'px');
  }, [clip, vp.width < 600]);
  await page.screenshot({ path: path.join(SHOTS, name + '.png'), clip });
  await page.evaluate(() => { const el = document.getElementById('__pv_banner'); if (el) el.remove(); });
}

// ── Sections ────────────────────────────────────────────────────────────────
async function sectionFigures() {
  const tools = require(path.join(ROOT, 'api/lib/mathis-tools.js'));
  const widget = fs.readFileSync(path.join(ROOT, 'mathis.js'), 'utf8');
  const fig = name => { const m = new RegExp('var ' + name + ' = (\\d+);').exec(widget); return m ? Number(m[1]) : null; };
  ok('the widget\'s limits are the server\'s: IMAGE_ATTACH_BYTES and IMAGE_MAX_SIDE (mathis.js, api/lib/mathis-tools.js)',
    fig('IMAGE_ATTACH_BYTES') === tools.IMAGE_ATTACH_BYTES && fig('IMAGE_MAX_SIDE') === tools.IMAGE_MAX_SIDE
      && tools.IMAGE_ATTACH_BYTES === LIMIT && tools.IMAGE_MAX_SIDE === SIDE,
    { widget: [fig('IMAGE_ATTACH_BYTES'), fig('IMAGE_MAX_SIDE')], server: [tools.IMAGE_ATTACH_BYTES, tools.IMAGE_MAX_SIDE] });
}

async function sectionPanel() {
  const ctx = await newContext();
  const page = await openTracker(ctx, 'pat.s');

  // A full screen of a big monitor: fine text, and noise as a photo has.
  const a = await make(page, 'a', { kind: 'screen', w: 3840, h: 2160, amp: 40, noise: 0.5, seed: 1, name: 'image.png', type: 'image/png' });
  ok('(setup) a 3840 x 2160 screenshot past the limit as a PNG', a.size > LIMIT, a);
  const p = await pasteOne(page, 'a');
  const up = p.up[0] || {};
  const s = await stored(up);
  const seen = await look(page, s, [[10, 10]]);
  ok('a big screenshot pasted on a job page\'s panel is taken and uploaded once', p.r.prevented && p.up.length === 1 && p.added === 1, p);
  ok('  as a JPEG named "Screenshot YYYY-MM-DD HH.MM.SS.jpg" (the time kept, the type it is now)', /^Screenshot \d{4}-\d\d-\d\d \d\d\.\d\d\.\d\d\.jpg$/.test(up.filename || '')
    && up.contentType === 'image/jpeg' && SHOT_NAME.test((p.chips[0] || {}).title || '') && up.filename === p.chips[0].title + '.jpg', [up, p.chips]);
  ok('  the library holds it under the limit, as a JPEG', s && s.size <= LIMIT && s.bytes.length === s.size && s.doc.content_type === 'image/jpeg'
    && s.bytes[0] === 0xff && s.bytes[1] === 0xd8 && s.doc.status === 'ready', s && { size: s.size, type: s.doc.content_type, status: s.doc.status });
  ok('  still 3840 x 2160: saved again at its full size, not made smaller in pixels, when that is enough (its text as sharp)',
    seen && seen.w === 3840 && seen.h === 2160, seen);
  // Kept as sharp as it can be: byte for byte the JPEG this browser makes of
  // it at 0.92 or, failing that, 0.85 (never a lower quality that also fits).
  const hi = await page.evaluate(() => window.__ps.jpegsOf('a', [0.92, 0.85]));
  const hiAt = hi.findIndex(j => s && j.sha256 === s.sha);
  ok('  saved again at high quality: byte for byte this browser\'s JPEG of it at 0.92, or at 0.85 when 0.92 is past the limit',
    hiAt === 0 ? hi[0].size <= LIMIT : hiAt === 1 && hi[0].size > LIMIT && hi[1].size <= LIMIT,
    { stored: s && [s.size, s.sha.slice(0, 12)], made: hi.map(j => [j.q, j.size, j.sha256.slice(0, 12)]) });
  ok('  the chip says "made smaller" (why, on hover)', p.chips.length === 1 && p.chips[0].tags.join() === 'made smaller'
    && p.chips[0].tagTitle === 'Made smaller so Mathis can see it', p.chips);
  ok('  and the line says, in plain words, why (not as a refusal)', p.line && !p.line.err && p.line.text === SMALLER, p.line);

  const a0 = asks().length, m0 = sent.length;
  await ask(page, 'What does this sample screenshot show?');
  const q1 = asks().slice(a0)[0];
  ok('the next question carries it (its library id)', q1 && Array.isArray(q1.body.attachments) && q1.body.attachments.length === 1
    && Number(q1.body.attachments[0]) === Number(s && s.doc.id), q1 && q1.body.attachments);
  const pics = picturesSent(m0);
  ok('  and the stand-in model is handed it as a picture (a JPEG), byte for byte the stored file', pics.length === 1 && pics[0].source
    && pics[0].source.media_type === 'image/jpeg' && s && pics[0].source.data === s.b64, pics.map(x => x.source && [x.source.media_type, x.source.data.length]));
  const note = await page.evaluate(() => { const n = [...document.querySelectorAll('#mathis-log .mathis-attached')].pop(); return n ? n.textContent : null; });
  ok('  said under the question: "Attached: Screenshot … (made smaller)"', note === 'Attached: ' + (p.chips[0] || {}).title + ' (made smaller)', note);

  // A small screenshot: exactly as pasted.
  const small = await make(page, 'small', { kind: 'b64', b64: png(0).toString('base64'), name: 'image.png', type: 'image/png' });
  const ps = await pasteOne(page, 'small');
  const ss = await stored(ps.up[0]);
  ok('a small screenshot goes exactly as pasted: a PNG, byte for byte, its size and fingerprint', ps.up.length === 1 && /\.png$/.test(ps.up[0].filename)
    && ps.up[0].contentType === 'image/png' && ss && ss.size === small.size && ss.sha === small.sha256 && ss.bytes.equals(png(0)), ps.up);
  ok('  with no "made smaller" and no line', ps.chips.length === 1 && ps.chips[0].tags.length === 0 && ps.line === null, [ps.chips, ps.line]);
  await clearChips(page);

  // A tall capture (a whole long page), past the limit, and one under it.
  await make(page, 'tall', { kind: 'screen', w: 2000, h: 12000, amp: 120, noise: 0.4, seed: 3, name: 'image.png', type: 'image/png' });
  const pt = await pasteOne(page, 'tall');
  const stl = await stored(pt.up[0]);
  const lt = await look(page, stl);
  ok('a tall capture (2000 x 12000) past the limit: made no taller than 8,000 px, under the limit, in proportion', stl && stl.size <= LIMIT
    && lt && lt.h <= SIDE && lt.w <= SIDE && Math.abs(lt.w / lt.h - 2000 / 12000) < 0.01 && pt.line && pt.line.text === SMALLER, [stl && stl.size, lt, pt.line]);
  await clearChips(page);
  const tl2 = await make(page, 'tall2', { kind: 'screen', w: 1200, h: 9000, name: 'image.png', type: 'image/png' });
  const pt2 = await pasteOne(page, 'tall2');
  const st2 = await stored(pt2.up[0]);
  const l2 = await look(page, st2);
  ok('  one under the byte limit but 9,000 px tall: made to fit too (the model takes no side past 8,000)', tl2.size <= LIMIT && st2
    && st2.size <= LIMIT && l2 && l2.h <= SIDE && l2.h >= SIDE - 2 && st2.doc.content_type === 'image/jpeg', [tl2, l2]);
  // Its size in pixels is read from what is uploaded, after it is made
  // smaller (mathis.js measurePicture(sent)): never "too big to look at".
  ok('  said as any screenshot made smaller is: the chip "made smaller", and that line alone', pt2.chips.length === 1
    && pt2.chips[0].tags.join() === 'made smaller' && pt2.line && !pt2.line.err && pt2.line.text === SMALLER, [pt2.chips, pt2.line]);
  await clearChips(page);

  // A transparent picture: on white, never black.
  const cl = await make(page, 'clear', { kind: 'screen', w: 2400, h: 1600, amp: 255, noise: 0.5, seed: 4, clear: 300, name: 'image.png', type: 'image/png' });
  const pc = await pasteOne(page, 'clear');
  const sc = await stored(pc.up[0]);
  const lc = await look(page, sc, [[20, 20], [150, 150]]);
  ok('a transparent screenshot past the limit: its clear part on white, not black', cl.size > LIMIT && sc && sc.size <= LIMIT && lc && lc.px.length === 2
    && lc.px.every(px => px[0] >= 245 && px[1] >= 245 && px[2] >= 245), lc);
  await clearChips(page);

  // A JPEG turned by its EXIF (a photo copied off a phone): right way up.
  const ex = await make(page, 'exif', { kind: 'screen', w: 3200, h: 2000, amp: 255, noise: 0.9, seed: 5, type: 'image/jpeg', q: 1, exif: 6, name: 'image.jpeg' });
  const pe = await pasteOne(page, 'exif');
  const se = await stored(pe.up[0]);
  // The green bar runs along the top of the stored pixels (its left part,
  // clear of the noise); turned a quarter to the right, it runs down the
  // right-hand side, from the top.
  const le = await look(page, se, [[-10, 100], [10, 100]]);
  ok('(setup) a JPEG past the limit, stored 3200 x 2000 with EXIF "turn right"', ex.size > LIMIT, ex);
  ok('  stored the right way up: upright (2000 by 3200 in proportion), its top bar down the right-hand side', se && se.size <= LIMIT && le
    && le.h > le.w && Math.abs(le.w / le.h - 2000 / 3200) < 0.01
    && le.px[0][1] > 120 && le.px[0][0] < 80 && !(le.px[1][1] > 120 && le.px[1][0] < 80), le);
  await clearChips(page);

  // A moving GIF, and a still one.
  const g2 = gif(1500, 1400, [noiseFrame(1500, 1400, 0, 1), noiseFrame(1500, 1400, 128, 2)]);
  const g1 = gif(2000, 1900, [noiseFrame(2000, 1900, 128, 3)]);
  const mg = await make(page, 'moving', { kind: 'b64', b64: g2.toString('base64'), name: 'image.gif', type: 'image/gif' });
  const pg = await pasteOne(page, 'moving');
  const sg = await stored(pg.up[0]);
  const lg = await look(page, sg, [[700, 700]]);
  ok('(setup) a moving GIF of two frames past the limit', mg.size > LIMIT, mg);
  ok('  made smaller as a JPEG from its first frame (red, not the second\'s blue), and the line says only that frame was kept',
    sg && sg.size <= LIMIT && sg.doc.content_type === 'image/jpeg' && /\.jpg$/.test(sg.doc.filename) && lg && lg.px[0][0] > lg.px[0][2]
      && pg.line && pg.line.text === SMALLER + FIRST_FRAME, [lg, pg.line]);
  await clearChips(page);
  const sg1 = await make(page, 'still', { kind: 'b64', b64: g1.toString('base64'), name: 'image.gif', type: 'image/gif' });
  const pg1 = await pasteOne(page, 'still');
  ok('  a still GIF past the limit: made smaller, nothing said of frames', sg1.size > LIMIT && pg1.line && pg1.line.text === SMALLER, pg1.line);
  await clearChips(page);

  // Pictures that will not decode.
  await make(page, 'junk', { kind: 'junk', size: LIMIT + 50000, name: 'image.png', type: 'image/png' });
  const pj = await pasteOne(page, 'junk');
  ok('a "PNG" past the limit that will not decode: sent as it was (nothing thrown), and the line says it could not be made smaller',
    pj.up.length === 1 && /\.png$/.test(pj.up[0].filename) && pj.up[0].sizeBytes === LIMIT + 50000 && pj.line && pj.line.text.split('\n').pop() === FAILED,
  [pj.up, pj.line]);
  await clearChips(page);
  // One under the limit that will not decode: as it was, and nothing said of making it smaller.
  await make(page, 'junk2', { kind: 'junk', size: 60000, name: 'image.png', type: 'image/png' });
  const pj2 = await pasteOne(page, 'junk2');
  ok('  one UNDER the limit that will not decode: sent as it was, with no line about making it smaller', pj2.up.length === 1
    && /\.png$/.test(pj2.up[0].filename) && pj2.up[0].sizeBytes === 60000 && pj2.line === null && pj2.chips.length === 1
    && pj2.chips[0].tags.length === 0, [pj2.up, pj2.line, pj2.chips]);
  await clearChips(page);
  // Refused after all: never said to have gone.
  READER.failJunk = true;
  try {
    await make(page, 'junk3', { kind: 'junk', size: LIMIT + 50000, name: 'image.png', type: 'image/png' });
    const pj3 = await pasteOne(page, 'junk3');
    const l3 = (pj3.line && pj3.line.text) || '';
    ok('  one past the limit that will not decode and the library cannot read either: the line says it cannot go with a question, '
      + 'and that it could not be made smaller, never that it went', pj3.up.length === 1 && pj3.added === 0 && pj3.line && pj3.line.err
      && /It is kept in your library, but it cannot go with a question\.\n/.test(l3) && l3.split('\n').pop() === NOT_SMALLER
      && !/went as it was/.test(l3), pj3.line);
    await make(page, 'junk25', { kind: 'junk', size: 25 * 1048576, name: 'image.png', type: 'image/png' });
    const pj25 = await pasteOne(page, 'junk25');
    ok('  one past the library\'s 20 MB that will not decode: refused in the library\'s words, then "could not make it smaller", never "went"',
      pj25.up.length === 0 && pj25.added === 0 && pj25.line && pj25.line.err
      && pj25.line.text === 'That file is 25.0 MB. The library takes files of up to 20 MB.\n' + NOT_SMALLER, pj25.line);
    await make(page, 'note25', { kind: 'b64', b64: Buffer.from('Sample note.').toString('base64'), name: 'Sample note.txt', type: 'text/plain' });
    const s25 = starts().length;
    await page.evaluate(() => window.__ps.paste('#mathis-input', ['junk25', 'note25']));
    await until(async () => (await chips(page)).length === 1, 30000);
    await settled(page);
    await sleep(300);
    const lb = await line(page);
    const lines = ((lb && lb.text) || '').split('\n');
    ok('  the same pasted with a file: the note goes on; the screenshot\'s two lines say it was refused and could not be made smaller, never that it went',
      starts().length === s25 + 1 && lb && lb.err && lines.length === 2 && /^\u201cScreenshot .+\.png\u201d: That file is 25\.0 MB\./.test(lines[0])
      && /^\u201cScreenshot .+\.png\u201d: /.test(lines[1]) && lines[1].endsWith(': ' + NOT_SMALLER), lb);
    await clearChips(page);
  } finally { READER.failJunk = false; }
  await make(page, 'heic', { kind: 'b64', b64: Buffer.from('....ftypheic sample').toString('base64'), name: 'image.heic', type: 'image/heic' });
  const sh = starts().length;
  await page.evaluate(() => window.__ps.paste('#mathis-input', ['heic']));
  await sleep(500);
  const lh = await line(page);
  ok('  a HEIC: refused in the library\'s own words, nothing sent', starts().length === sh && lh && lh.err && /HEIC/.test(lh.text), lh);
  ok('no error from the widget on the page', widgetErrors(page).length === 0, widgetErrors(page));
  await ctx.close();
}

async function sectionConsole() {
  const ctx = await newContext();
  const page = await openConsole(ctx, 'pat.s');
  // Bigger than the library takes as it is (20 MB): all noise.
  const b = await make(page, 'b', { kind: 'screen', w: 5120, h: 2880, amp: 255, noise: 0.7, seed: 2, name: 'image.png', type: 'image/png' });
  ok('(setup) a 5120 x 2880 screenshot past the library\'s 20 MB', b.size > 20 * 1048576, b);
  await page.evaluate(() => { window.__ps.rec = 0; window.__ps.jpegs = []; });
  const p = await pasteOne(page, 'b');
  const tried = await page.evaluate(() => { window.__ps.rec = null; return window.__ps.jpegs.splice(0); });
  const up = p.up[0] || {};
  const s = await stored(up);
  const seen = await look(page, s);
  ok('the Mathis page: a big screenshot pasted is made smaller and goes on', p.up.length === 1 && p.added === 1 && /^Screenshot .+\.jpg$/.test(up.filename || ''), p.up);
  ok('  stored under the limit, made smaller in pixels too (still 16:9), within 8,000 px', s && s.size <= LIMIT && seen && seen.w < 5120 && seen.w <= SIDE
    && Math.abs(seen.w / seen.h - 5120 / 2880) < 0.01 && seen.w >= 1600, [s && s.size, seen]);
  ok('  tried in this order: at its full size at 0.92, then at 0.85, and only then smaller in pixels (at 0.85), each smaller than the last',
    tried.length >= 3 && tried.length <= 8 && tried[0].w === 5120 && tried[0].h === 2880 && tried[0].q === 0.92
      && tried[1].w === 5120 && tried[1].h === 2880 && tried[1].q === 0.85
      && tried.slice(2).every((t, i) => t.q === 0.85 && t.w < tried[i + 1].w && t.h < tried[i + 1].h)
      && seen && tried[tried.length - 1].w === seen.w && tried[tried.length - 1].h === seen.h, tried);
  ok('  the chip says "made smaller", not "file only", and the line says why', p.chips.length === 1 && p.chips[0].tags.join() === 'made smaller'
    && p.line && p.line.text === SMALLER && !p.line.err, [p.chips, p.line]);
  if (SHOTS) {
    await page.fill('#mathis-input', 'What is wrong on this sample screen?');
    await shot(page, 'shrink-a-mathis-page');
    await page.fill('#mathis-input', '');
  }
  const m0 = sent.length;
  await ask(page, 'What does this sample screenshot show?');
  const pics = picturesSent(m0);
  ok('  the question hands the stand-in model the picture itself (not "file only", not its text)', pics.length === 1
    && pics[0].source.media_type === 'image/jpeg' && s && pics[0].source.data === s.b64, pics.length);

  // Dropped, picked, and a copied file pasted under its own name: never changed.
  const big = await make(page, 'drop', { kind: 'screen', w: 3840, h: 2160, amp: 40, noise: 0.5, seed: 6, name: 'Sample site photo.png', type: 'image/png' });
  const s0 = starts().length;
  const d = await page.evaluate(() => window.__ps.drop('#mathis-input', ['drop']));
  await sleep(150);
  await settled(page);
  const du = starts().slice(s0);
  const ds = await stored(du[0] && du[0].body);
  ok('a big picture DROPPED is never changed: the original stored byte for byte, under its own name', d.prevented && du.length === 1
    && du[0].body.filename === 'Sample site photo.png' && ds && ds.size === big.size && ds.sha === big.sha256, du.map(c => c.body));
  const di = await chipInfo(page);
  ok('  with no "made smaller", nor any line saying so', di.every(c => c.tags.indexOf('made smaller') < 0)
    && !(((await line(page)) || {}).text || '').includes('made smaller'), [di, await line(page)]);
  await clearChips(page);
  const picked = await make(page, 'pick', { kind: 'screen', w: 3840, h: 2160, amp: 40, noise: 0.5, seed: 7, name: 'Sample yard photo.png', type: 'image/png' });
  const s1 = starts().length;
  await page.evaluate(() => window.__ps.pick('pick'));
  await sleep(150);
  await settled(page);
  const pu = starts().slice(s1);
  const pst = await stored(pu[0] && pu[0].body);
  ok('a big picture PICKED with the paperclip is never changed either', pu.length === 1 && pu[0].body.filename === 'Sample yard photo.png'
    && pst && pst.sha === picked.sha256, pu.map(c => c.body));
  await clearChips(page);
  const copied = await make(page, 'copied', { kind: 'screen', w: 3840, h: 2160, amp: 40, noise: 0.5, seed: 8, name: 'Sample gate photo.png', type: 'image/png' });
  const pc = await pasteOne(page, 'copied');
  const cs = await stored(pc.up[0]);
  ok('a picture copied in a file manager and pasted (its own name): the original, byte for byte', pc.up.length === 1
    && pc.up[0].filename === 'Sample gate photo.png' && cs && cs.sha === copied.sha256 && pc.chips.every(c => c.tags.indexOf('made smaller') < 0), pc.up);
  await clearChips(page);
  // A file of its own under a name a browser also gives a pasted picture
  // (Outlook's image001.png, a download's "image (1).png"), saved days ago:
  // still a file of its own, never changed.
  for (const [k, name, seed] of [['fm1', 'image (1).png', 14], ['fm2', 'image001.png', 15]]) {
    const fm = await make(page, k, { kind: 'screen', w: 3840, h: 2160, amp: 40, noise: 0.5, seed, name, type: 'image/png', lastModified: Date.now() - 3 * 86400000 });
    const pf = await pasteOne(page, k);
    const fs1 = await stored(pf.up[0]);
    ok('a file copied in a file manager named "' + name + '" (saved days ago), past the limit, pasted: the original, byte for byte, as a PNG',
      fm.size > LIMIT && pf.up.length === 1 && /\.png$/.test(pf.up[0].filename) && pf.up[0].contentType === 'image/png' && fs1 && fs1.size === fm.size
      && fs1.sha === fm.sha256 && pf.chips.length === 1 && pf.chips[0].tags.indexOf('made smaller') < 0 && !(((pf.line || {}).text || '').includes('smaller')),
      [fm, pf.up, pf.chips, pf.line]);
    await clearChips(page);
  }
  // Dropped and picked under the name a pasted picture has: never changed either.
  const bigDrop = await make(page, 'dropimg', { kind: 'screen', w: 3840, h: 2160, amp: 40, noise: 0.5, seed: 10, name: 'image.png', type: 'image/png' });
  const s2 = starts().length;
  await page.evaluate(() => window.__ps.drop('#mathis-input', ['dropimg']));
  await sleep(150);
  await settled(page);
  const du2 = starts().slice(s2);
  const ds2 = await stored(du2[0] && du2[0].body);
  ok('a big picture named "image.png" DROPPED: stored under that name, byte for byte, with no "made smaller"', bigDrop.size > LIMIT && du2.length === 1
    && du2[0].body.filename === 'image.png' && ds2 && ds2.size === bigDrop.size && ds2.sha === bigDrop.sha256
    && (await chipInfo(page)).every(c => c.tags.indexOf('made smaller') < 0), [du2.map(c => c.body), bigDrop]);
  await clearChips(page);
  const bigPick = await make(page, 'pickimg', { kind: 'screen', w: 3840, h: 2160, amp: 40, noise: 0.5, seed: 11, name: 'image.png', type: 'image/png' });
  const s3 = starts().length;
  await page.evaluate(() => window.__ps.pick('pickimg'));
  await sleep(150);
  await settled(page);
  const pu2 = starts().slice(s3);
  const ps2 = await stored(pu2[0] && pu2[0].body);
  ok('a big picture named "image.png" PICKED with the paperclip: stored under that name, byte for byte, with no "made smaller"', bigPick.size > LIMIT && pu2.length === 1
    && pu2[0].body.filename === 'image.png' && ps2 && ps2.size === bigPick.size && ps2.sha === bigPick.sha256
    && (await chipInfo(page)).every(c => c.tags.indexOf('made smaller') < 0), [pu2.map(c => c.body), bigPick]);
  await clearChips(page);
  // Past 16.7 million pixels though within 8,000 px a side: never drawn on a
  // canvas bigger than that (phones refuse one).
  const wide = await make(page, 'wide', { kind: 'screen', w: 6000, h: 4000, amp: 255, noise: 0.5, seed: 12, name: 'image.png', type: 'image/png' });
  await page.evaluate(() => { window.__ps.rec = 0; });
  const pw = await pasteOne(page, 'wide');
  const most = await page.evaluate(() => { const r = window.__ps.rec; window.__ps.rec = null; return r; });
  const sw = await stored(pw.up[0]);
  const lw = await look(page, sw);
  ok('a 6000 x 4000 screenshot (24 million pixels) past the limit: no canvas past 16.7 million pixels is asked for, and it is stored within that, in proportion',
    wide.size > LIMIT && most > 0 && most <= CANVAS_CAP && sw && sw.size <= LIMIT && lw && lw.w * lw.h <= CANVAS_CAP
      && Math.abs(lw.w / lw.h - 1.5) < 0.01 && pw.line && pw.line.text === SMALLER, [most, sw && sw.size, lw]);
  await clearChips(page);
  ok('no error from the widget on the page', widgetErrors(page).length === 0, widgetErrors(page));
  await ctx.close();
}

async function sectionLimits() {
  // Three chips on: refused as before, nothing made smaller or sent.
  {
    const ctx = await newContext();
    const page = await openTracker(ctx, 'pat.s');
    for (let i = 1; i <= 3; i++) {
      await page.setInputFiles('#mathis-file', { name: 'sample-note-' + i + '.txt', mimeType: 'text/plain', buffer: Buffer.from('Sample note ' + i + '.') });
      await until(async () => (await chips(page)).length === i, 15000);
      await settled(page);
    }
    await make(page, 'a', { kind: 'screen', w: 3840, h: 2160, amp: 40, noise: 0.5, seed: 1, name: 'image.png', type: 'image/png' });
    const s0 = starts().length;
    const r = await page.evaluate(() => window.__ps.paste('#mathis-input', ['a']));
    await sleep(800);
    const l = await line(page);
    ok('three chips on already: a big screenshot pasted is refused as before ("up to 3"), nothing made smaller or sent', r.prevented
      && starts().length === s0 && l && l.err && l.text === 'You can attach up to 3 documents to one question.' && (await chips(page)).length === 3, l);
    await ctx.close();
  }
  // A paste while one is being made smaller.
  {
    const ctx = await newContext();
    const page = await openTracker(ctx, 'pat.s', { init: () => {
      // Each JPEG the page makes is held until the test lets it go.
      const was = HTMLCanvasElement.prototype.toBlob;
      window.__held = [];
      HTMLCanvasElement.prototype.toBlob = function (cb, type, q) {
        if (type !== 'image/jpeg' || !window.__holdJpeg) return was.call(this, cb, type, q);
        // __bloat: the JPEG let go late is one past the limit, so the panel would try again.
        was.call(this, b => { window.__held.push(() => cb(window.__bloat ? new Blob([new Uint8Array(3932161)], { type: 'image/jpeg' }) : b)); }, type, q);
      };
      window.__letGo = () => { window.__holdJpeg = false; const h = window.__held.splice(0); h.forEach(f => f()); };
    } });
    await make(page, 'a', { kind: 'screen', w: 3840, h: 2160, amp: 40, noise: 0.5, seed: 1, name: 'image.png', type: 'image/png' });
    await make(page, 'small', { kind: 'b64', b64: png(30).toString('base64'), name: 'image.png', type: 'image/png' });
    await page.evaluate(() => { window.__holdJpeg = true; });
    const s0 = starts().length;
    await page.evaluate(() => window.__ps.paste('#mathis-input', ['a']));
    const making = await until(async () => { const l = await line(page); return l && /^Making \u201cScreenshot .+\.png\u201d smaller so Mathis can see it\u2026$/.test(l.text) ? l : null; }, 15000);
    ok('while it is being made smaller the line says so: "Making “Screenshot ….png” smaller so Mathis can see it…"', Boolean(making), await line(page));
    const r2 = await page.evaluate(() => window.__ps.paste('#mathis-input', ['small']));
    const lw = await line(page);
    ok('  a second paste then is not taken, and is said under it, as any paste while a file uploads', r2.prevented && lw
      && /\nStill uploading \u2014 paste it again once the file is attached\.$/.test(lw.text), lw);
    await until(() => page.evaluate(() => window.__held.length > 0), 15000);
    await page.evaluate(() => window.__letGo());
    await settled(page);
    await sleep(300);
    const la = await line(page);
    ok('  once it is on, the line says it was made smaller, and that the second paste was not added; one upload only',
      starts().length === s0 + 1 && (await chips(page)).length === 1 && la && la.text === SMALLER + '\nWhat you pasted while a file was uploading was not added \u2014 paste it again.', la);
    await clearChips(page);
    // A browser that never finishes making the JPEG: after a minute the
    // original goes as it was, and nothing more is made of it after.
    await page.evaluate(() => { window.__held.splice(0); window.__holdJpeg = true; window.__bloat = true; });
    const a = await page.evaluate(() => window.__ps.files.a.size);
    const s1 = starts().length, t1 = Date.now();
    await page.evaluate(() => window.__ps.paste('#mathis-input', ['a']));
    const stuck = await until(async () => { const l = await line(page); return l && /^Making \u201cScreenshot .+\.png\u201d smaller so Mathis can see it\u2026$/.test(l.text)
      && await page.evaluate(() => document.getElementById('mathis-clip').disabled) ? l : null; }, 15000);
    await until(async () => starts().length > s1 && !(await page.evaluate(() => window.Mathis.library.uploading())), 85000);
    await sleep(300);
    const waited = Date.now() - t1;
    const up = starts().slice(s1).map(c => c.body);
    const lg = await line(page);
    ok('  a JPEG that never comes: "Making … smaller…" with the paperclip off, then after about a minute the original goes as it was, and the line says so',
      Boolean(stuck) && up.length === 1 && /^Screenshot .+\.png$/.test(up[0].filename) && up[0].sizeBytes === a && waited >= 55000 && waited < 85000
        && lg && !lg.err && lg.text === FAILED && (await chips(page)).length === 1
        && !(await page.evaluate(() => document.getElementById('mathis-clip').disabled)), [Boolean(stuck), up, waited, lg]);
    const late = await page.evaluate(() => { window.__ps.rec = 0; return window.__held.length; });
    await page.evaluate(() => window.__letGo());
    await sleep(1500);
    const drawn = await page.evaluate(() => { const r = window.__ps.rec; window.__ps.rec = null; window.__bloat = false; return r; });
    ok('  the JPEG that comes late (too big) is let go: nothing more drawn, uploaded or said', late >= 1 && drawn === 0 && starts().length === s1 + 1
      && JSON.stringify(await line(page)) === JSON.stringify(lg) && (await chips(page)).length === 1, [late, drawn, starts().length - s1, await line(page)]);
    ok('no error from the widget on the page', widgetErrors(page).length === 0, widgetErrors(page));
    await ctx.close();
  }
  // A real paste off the system clipboard (Ctrl+V): the picture the
  // browser makes of it is one to make smaller.
  {
    const ctx = await newContext();
    await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: await BASE });
    const page = await openTracker(ctx, 'pat.s');
    const w = await page.evaluate(async () => {
      const c = window.__ps.screen(3840, 2160, 40, 0.5, 13);
      const blob = await window.__ps.blobOf(c, 'image/png');
      c.width = 0; c.height = 0;
      try { await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]); return { ok: true, size: blob.size }; }
      catch (e) { return { ok: false, err: String(e) }; }
    });
    ok('(setup) a 3840 x 2160 screenshot past the limit on the system clipboard', w.ok && w.size > LIMIT, w);
    await page.focus('#mathis-input');
    const s0 = starts().length;
    await page.keyboard.press('Control+V');
    await sleep(300);
    await until(async () => starts().length > s0, 20000);
    await settled(page);
    await sleep(200);
    const up = starts().slice(s0).map(c => c.body);
    const s = await stored(up[0]);
    const ch = await chipInfo(page);
    ok('  pasted with Ctrl+V: made smaller, stored as "Screenshot ….jpg" under the limit, and the chip says so', up.length === 1
      && /^Screenshot \d{4}-\d\d-\d\d \d\d\.\d\d\.\d\d\.jpg$/.test(up[0].filename) && s && s.size <= LIMIT && s.doc.content_type === 'image/jpeg'
      && ch.length === 1 && ch[0].tags.join() === 'made smaller', [up, ch]);
    ok('no error from the widget on the page', widgetErrors(page).length === 0, widgetErrors(page));
    await ctx.close();
  }
  // A phone whose canvas takes no more than 4 million pixels (as phones refuse big ones).
  {
    const ctx = await newContext({ viewport: { width: 390, height: 844 }, phone: true });
    const page = await openTracker(ctx, 'pat.s', { init: () => {
      const g = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (kind, o) {
        if (kind === '2d' && this.width * this.height > 4000000 && window.__smallCanvas) return null;
        return g.call(this, kind, o);
      };
    } });
    await make(page, 'a', { kind: 'screen', w: 3840, h: 2160, amp: 40, noise: 0.5, seed: 1, name: 'image.png', type: 'image/png' });
    await page.evaluate(() => { window.__smallCanvas = true; });
    const p = await pasteOne(page, 'a');
    const s = await stored(p.up[0]);
    const seen = await look(page, s);
    ok('a phone whose canvas refuses big pictures: made smaller until one it takes (within 4 million pixels), under the limit, as a JPEG',
      p.up.length === 1 && s && s.size <= LIMIT && seen && seen.w * seen.h <= 4000000 && seen.w > 1000 && p.line && p.line.text === SMALLER, [seen, p.line]);
    if (SHOTS) await shot(page, 'shrink-c-phone');
    ok('no error from the widget on the page', widgetErrors(page).length === 0, widgetErrors(page));
    await ctx.close();
  }
  // Pasted together with a file: each said on a line of its own.
  {
    const ctx = await newContext();
    const page = await openTracker(ctx, 'pat.s');
    await make(page, 'a', { kind: 'screen', w: 3840, h: 2160, amp: 40, noise: 0.5, seed: 1, name: 'image.png', type: 'image/png' });
    await make(page, 'note', { kind: 'b64', b64: Buffer.from('Sample note.').toString('base64'), name: 'Sample note.txt', type: 'text/plain' });
    const s0 = starts().length;
    await page.evaluate(() => window.__ps.paste('#mathis-input', ['a', 'note']));
    await until(async () => (await chips(page)).length === 2, 30000);
    await settled(page);
    await sleep(300);
    const l = await line(page);
    const up = starts().slice(s0).map(c => c.body.filename);
    ok('a screenshot pasted with a file: both go on, and the line names the screenshot as made smaller (not as a refusal)', up.length === 2
      && /\.jpg$/.test(up[0]) && l && !l.err && l.text === '\u201c' + up[0] + '\u201d: ' + SMALLER, [up, l]);
    if (SHOTS) {
      await page.fill('#mathis-input', 'What is wrong on this sample screen?');
      await shot(page, 'shrink-b-job-page-panel');
    }
    await ctx.close();
  }
}

// ── Run ─────────────────────────────────────────────────────────────────────
(async () => {
  const have = await q(`SELECT to_regclass('mathis_library_docs') AS d`);
  if (!have[0].d) throw new Error('the database has no library tables: apply auth-schema.sql and neon-schema.sql first');
  await setUp();
  browser = await chromium.launch(Object.assign({ executablePath: CHROME, headless: true },
    process.env.CHROME_SINGLE_PROCESS === '1' ? { args: ['--single-process'] } : {}));
  const sections = [
    ['The limits, both sides', sectionFigures],
    ['A job page\'s panel', sectionPanel],
    ['The Mathis page, and files never changed', sectionConsole],
    ['Room, a paste while busy, a phone, several at once', sectionLimits],
  ];
  for (const [name, fn] of sections) {
    if (ONLY && !name.toLowerCase().includes(ONLY)) continue;
    console.log('\n[' + name + ']');
    try { await fn(); }
    catch (e) { ok(name + ': ran to the end', false, (e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : String(e))); release(); }
  }
  ok('nothing was sent off this machine', OFF_BOX.length === 0, OFF_BOX);
  await browser.close();
  server.close();
  await cleanUp();
  await pool.end();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(async e => {
  console.log('  ✗ the run  — ' + (e && e.stack || e));
  try { if (browser) await browser.close(); } catch {}
  try { await cleanUp(); } catch {}
  console.log(`\n${passed} passed, ${failed + 1} failed`);
  process.exit(1);
});
