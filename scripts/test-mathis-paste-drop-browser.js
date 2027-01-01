#!/usr/bin/env node
'use strict';
/**
 * A screenshot pasted into the Mathis chat box, and files dropped on it (the
 * owner, 2026-12-21: "Add screenshot paste", "add drag and drop files too"),
 * in Chromium, against the real library, chat, module and Documents handlers
 * on a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/<db with test in its name> \
 *      PW_CHROMIUM=/opt/pw-browsers/chromium node scripts/test-mathis-paste-drop-browser.js
 *      (schema applied: auth-schema.sql then neon-schema.sql; skips when
 *       playwright or Chromium is missing). ONLY=<words> runs the sections
 *      whose names hold them. SHOTS=<folder> also saves preview pictures, at
 *      twice the pixels, each under a red "PREVIEW — STAND-IN DATA, NOT
 *      DATAWATCH" banner.
 *
 * What it holds the panel (mathis.js) to, on a job page's floating panel
 * (tracker.html) and in the full Mathis page (mathis.html):
 *   - a picture pasted with the box focused goes exactly as the paperclip's
 *     file does: one upload to the person's library, private to them, a chip,
 *     and the next question carries its id (the model is handed the picture
 *     itself); a picture under the clipboard's own name (image.png) is filed
 *     as "Screenshot YYYY-MM-DD HH.MM.SS.png", the local time;
 *   - a file copied and pasted (a PDF) keeps its own name;
 *   - text pasted alone, and text that comes with a picture of itself (cells
 *     from Excel, a passage from Word), pastes as before and nothing is
 *     attached (synthetic events, and real Ctrl+V from the real clipboard);
 *   - files dragged over the open panel draw the drop area over the chat box
 *     (green, dashed, "Drop to attach to your question"), with nothing in the
 *     panel moving; it goes on dragleave and on the drop;
 *   - five files dropped with one chip on: two uploaded, one after another,
 *     and the line says three were not added; nothing else goes up;
 *   - several files where one fails (an empty file, the library answering
 *     503): the failure is said, takes no place, and the next file is tried;
 *     a type the library refuses takes no place either; only the files never
 *     tried are "not added";
 *   - a drag that allows only "move" or only "link" still attaches; a drag
 *     that allows copy is a copy;
 *   - a drag of text (not files) is never the panel's: no drop area, the
 *     text lands in the box; a cancelled drag leaves no drop area behind;
 *   - a picture pasted under a name of its own keeps it; the clipboard's
 *     generic names (image (1).png, blob, Pasted image.png, image.jpeg) are
 *     renamed; a file copied in a file manager (its name as text) attaches;
 *   - a name with spaces after its type ("plan.pdf ") is taken, as the
 *     library takes it (the paperclip, and a drop);
 *   - something pasted while a file uploads: not taken, and the line says so;
 *   - a scan dropped with another file as "file only": once Read again makes
 *     it readable, the line saying why goes with the tag;
 *   - a .tif and a .zip: the library's own sentences (the endpoint's, asked
 *     here), nothing uploaded; the paperclip says the same for a .tif;
 *   - a folder (a real one, dragged through the browser): refused in plain
 *     words that point to the library's "Upload a folder…";
 *   - a drop on the page beside the panel is not the panel's: a job's
 *     Documents tab (documents.js) and the Mathis page's Library drawer still
 *     get their files, and the panel's own drops never reach the page;
 *   - nothing new where the paperclip is not offered: a personal page
 *     (timesheet), a login whose library probe answers 403, before the probe
 *     answers, and while a file uploads — a paste stays the browser's own and
 *     a file let go over the panel never replaces the page;
 *   - a phone, 390 px wide: the drop area inside the box and the screen;
 *   - the widget's refusals by type are the library's, sentence for
 *     sentence (LIB_REFUSED in mathis.js against typeFromName).
 *
 * Harness: a local server serving the repository's own pages and running
 * api/ai/mathis.js (with a stand-in model: the SDK is replaced in-process,
 * and every request off this machine is refused), api/ai/mathis-library.js
 * (its reader of scans replaced), api/ai/mathis-module.js and
 * api/documents.js in-process over the real Neon driver, its HTTP hop bridged
 * to this Postgres. The job page's records come from app_data; its other
 * endpoints are stubbed. The test runs against whatever files sit beside it:
 * copied into a worktree of an older commit, it runs against that commit's
 * widget.
 *
 * Company PASTEDROP; an invented job, files and people. Every row it stores
 * is deleted at the end.
 */

let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
const fs     = require('fs');
const os     = require('os');
const path   = require('path');
const http   = require('http');
const zlib   = require('zlib');
const vm     = require('vm');

const ROOT = path.resolve(__dirname, '..');
const CHROME = [process.env.PW_CHROMIUM, process.env.CHROME_EXECUTABLE_PATH, '/opt/pw-browsers/chromium', '/opt/pw-browsers/chromium-1194/chrome-linux/chrome']
  .find(p => p && fs.existsSync(p));
if (!CHROME) { console.log('no Chrome/Chromium on this box — skipping'); process.exit(0); }

const { Pool } = require('pg');
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'mathis-paste-drop-browser-secret';
process.env.DATABASE_URL = 'postgres://pdrop:test@ep-pdrop-test.us-east-2.aws.neon.tech/neondb';
// The model is stubbed below; this placeholder only gets the handler past its
// "configured?" check. Nothing here reaches the network (global.fetch below).
process.env.ANTHROPIC_API_KEY = 'sk-ant-test-stub';
process.env.S3_ENDPOINT = 'https://acct.r2.cloudflarestorage.com';
process.env.S3_BUCKET = 'fct-test';
process.env.S3_ACCESS_KEY_ID = 'test';
process.env.S3_SECRET_ACCESS_KEY = 'test';

// Nothing leaves this machine: the Neon driver goes through its own
// fetchFunction (below); any other request a handler makes is refused.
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
    await sleep(60);
  }
}

// ── The widget's refusals by type, against the library's ───────────────────
// Read out of the files, so it holds whatever copy of each sits here.
function refusalsDrift() {
  const lib = require(path.join(ROOT, 'api/lib/mathis-library.js'));
  const serverSrc = fs.readFileSync(path.join(ROOT, 'api/lib/mathis-library.js'), 'utf8');
  const at = serverSrc.indexOf('const REFUSED = {');
  const keys = [...serverSrc.slice(at, serverSrc.indexOf('};', at)).matchAll(/^\s+([a-z0-9]+):/gm)].map(m => m[1]);
  const widget = fs.readFileSync(path.join(ROOT, 'mathis.js'), 'utf8');
  const a = widget.indexOf('var LIB_TYPE_WORDS');
  const b = widget.indexOf('function typeRefusal');
  if (a < 0 || b < 0) return { missing: true, keys };
  const e = widget.indexOf('\n  }\n', b) + 4;
  const ctx = { libOffer: { limits: null }, ACCEPT: (/var ACCEPT = '([^']+)'/.exec(widget) || [])[1] };
  vm.runInNewContext(widget.slice(a, e), ctx);
  // Names as people's files have them: spaces (a no-break space too), a tab,
  // a path before them. The library cleans a name first (startUpload:
  // cleanFilename, then typeFromName); a name with nothing left is its own
  // refusal there ("filename is required."), never one by type.
  const names = keys.map(k => 'sample.' + k).concat(['sample.pdf', 'Sample.PNG', 'notes.markdown', 'sample.xyz', 'no-type', 'a.b.TIFF', 'image.png',
    'Sample trailing.pdf ', 'Sample nbsp.pdf\u00a0', 'Sample tab.docx\t', 'C:\\fakepath\\Sample.xlsx', 'Sample  two.png  ', 'sample.zip ', 'Sample. pdf', '   ']);
  const drift = [];
  for (const n of names) {
    const clean = lib._test.cleanFilename(n);
    const want = clean ? (lib._test.typeFromName(clean).error || '') : '';
    const got = ctx.typeRefusal(n);
    if (want !== got) drift.push({ n, want, got });
  }
  return { keys, names, drift };
}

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
  '/api/documents':         handler('api/documents.js'),
};
// The library's reader of scans (a picture is read with the model): a
// stand-in, so no picture leaves this machine.
const LIB = require(path.join(ROOT, 'api/lib/mathis-library.js'));
// st.ocrBusy: the scan reader is busy (as api/lib/doc-ocr.js marks it, reason
// 'unavailable'), so the scan reads no text (a "file only" chip on the Mathis
// page) and the library offers Read again for it (it reads only what it offers).
const OCR_BUSY = 'The scan reader is busy just now. Try again in a few minutes. The original is kept and can still be downloaded.';
LIB._deps.docOcr = () => ({ ocrDocument: async () => {
  if (st.ocrBusy) throw Object.assign(new Error(OCR_BUSY), { reason: 'unavailable', userFacing: true });
  return { pages: [{ page: 1, text: 'Sample screenshot text' }] };
} });

// ── The company ─────────────────────────────────────────────────────────────
const CO = 'PASTEDROP';
const PEOPLE = {
  'pat.l':   { name: 'Pat L.',   role: 'admin',  roles: { turf: 'admin', paving: 'admin' } },
  'field.f': { name: 'Field F.', role: 'level1', roles: { timesheet: 'level1', fuel: 'level1' } },
};
const IDS = {}, TOKENS = {};
const JOB = { id: 'pd1', 'project-name': 'Sample Field 1', 'job-number': '99-001', status: 'In Progress',
  bidItems: [{ id: 'b1', cost_code: '02-200', sub_code: '10', description: 'Sample Base', unit: 'TON', quantity: '100' }] };

async function cleanUp() {
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM document_links WHERE document_id IN (SELECT id FROM project_documents WHERE company_code = $1)', [CO]).catch(() => {});
  await q('DELETE FROM document_audit_log WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM project_documents WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM project_folders WHERE company_code = $1', [CO]).catch(() => {});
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
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Sample Fields Co', '{turf,paving,timesheet,fuel}')", [CO]);
  for (const [username, p] of Object.entries(PEOPLE)) {
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
                         VALUES ($1, $2, 'x', $3, $4, false) RETURNING id`, [username, CO, p.role, JSON.stringify(p.roles)]))[0].id;
    IDS[username] = Number(id);
    TOKENS[username] = jwt.sign({ userId: Number(id), username, name: p.name, companyCode: CO, role: p.role, divisionRoles: p.roles }, process.env.JWT_SECRET);
  }
  const blob = (k, v) => q('INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb)', [`${CO}:${k}`, JSON.stringify(v)]);
  await blob('fct_projects_index', ['pd1']);
  await blob('fct_project_pd1', JOB);
  // Seeded as a page that has run before leaves them, so the page saves nothing on opening.
  await blob('fct_lists', { suppliers: [{ name: 'Sample Supply', state: '', address: '', phone: '', website: '' }], employees: [{ name: 'Pat L.' }],
    equipment: [], _crm_lists_seeded: true });
}
const libDocs = () => q('SELECT id, filename, title, visibility, owner_id, status, content_type FROM mathis_library_docs WHERE company_code = $1 ORDER BY id', [CO]);

// ── Files (invented) ────────────────────────────────────────────────────────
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
// A small real picture: a stand-in screen (a bar and three rows) in the given tint.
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
// A minimal PDF with a text layer.
function pdf(text) {
  const objs = [];
  objs[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objs[2] = '<< /Type /Pages /Kids [4 0 R] /Count 1 >>';
  objs[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
  const content = `BT /F1 11 Tf 72 720 Td (${text.replace(/[\\()]/g, m => '\\' + m)}) Tj ET`;
  objs[4] = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>';
  objs[5] = `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`;
  let out = '%PDF-1.4\n';
  const offsets = [];
  for (let n = 1; n < objs.length; n++) { offsets[n] = Buffer.byteLength(out, 'latin1'); out += `${n} 0 obj\n${objs[n]}\nendobj\n`; }
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objs.length}\n0000000000 65535 f \n` + offsets.slice(1).map(o => String(o).padStart(10, '0') + ' 00000 n \n').join('');
  out += `trailer\n<< /Size ${objs.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}
const F = (name, type, buf) => ({ name, type, b64: Buffer.from(buf).toString('base64') });
const SHOT_PNG = png(0);
const SHOT_B64 = SHOT_PNG.toString('base64');

// ── The server ──────────────────────────────────────────────────────────────
const st = { calls: [], gate: null, held: [], inject: null };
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
  if (p === '/api/fuel-submissions') return { ok: true, entries: [] };
  if (p === '/api/fuel-employees') return { employees: [] };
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
    const call = { method: req.method, path: p, query: Object.fromEntries(u.searchParams), body, user: userOf(req), at: Date.now(), status: null, out: null };
    st.calls.push(call);
    const send = (code, o) => { call.status = code; call.out = o; res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (st.gate && st.gate(call)) await new Promise(r => st.held.push(r));
    const inj = st.inject ? st.inject(call) : null;
    if (inj) return send(inj.status, inj.body);
    const h = HANDLERS[p];
    if (!h && p.startsWith('/api/data/')) return dataApi(req, u, p, send);
    if (!h) return send(200, stub(p));
    res.status = c => { res.statusCode = c; return res; };
    res.json = o => {
      call.status = res.statusCode; call.out = o;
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

// The library's own sentence for a file it will not take: what its
// endpoint answers to an upload of that name.
async function serverRefusal(filename) {
  const res = { statusCode: 200, body: null, setHeader() {}, status(c) { this.statusCode = c; return this; }, json(o) { this.body = o; return this; }, end() { return this; } };
  await HANDLERS['/api/ai/mathis-library']({ method: 'POST', query: {}, headers: { authorization: 'Bearer ' + TOKENS['pat.l'] },
    body: { action: 'start', filename, sizeBytes: 10, sha256: 'a'.repeat(64), visibility: 'private' } }, res);
  return { status: res.statusCode, error: res.body && res.body.error };
}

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
// In every page: build files, paste and drag them, and note every drop and
// every preventDefault of a drag or paste (trusted or not).
const PAGE_KIT = () => {
  window.__pd = {
    drops: 0, docDrops: 0, prevented: [],
    file(f) { const b = atob(f.b64); const u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return new File([u], f.name, { type: f.type }); },
    dt(files, text) {
      const dt = new DataTransfer();
      if (text != null) dt.setData('text/plain', text);
      (files || []).forEach(f => dt.items.add(window.__pd.file(f)));
      return dt;
    },
    paste(sel, files, text) {
      const el = typeof sel === 'string' ? document.querySelector(sel) : sel;
      const dt = window.__pd.dt(files, text);
      const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true, composed: true });
      el.dispatchEvent(ev);
      return { prevented: ev.defaultPrevented, value: el.value === undefined ? null : el.value };
    },
    drag(type, sel, files, related, o) {
      const el = typeof sel === 'string' ? document.querySelector(sel) : sel;
      const dt = window.__pd.dt(files, o && o.text);
      // As a file dragged from Explorer or Finder: copy, move or link (a
      // DataTransfer made here says 'none' and cannot be told otherwise).
      Object.defineProperty(dt, 'effectAllowed', { configurable: true, get: () => (o && o.allowed) || 'all', set() {} });
      const ev = new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true, composed: true,
        relatedTarget: related ? document.querySelector(related) : null });
      el.dispatchEvent(ev);
      return { prevented: ev.defaultPrevented, effect: dt.__effect || 'unset' };
    },
  };
  // What a handler set the drop effect to (a DataTransfer made here reads
  // back 'none' whatever it was told).
  const eff = Object.getOwnPropertyDescriptor(DataTransfer.prototype, 'dropEffect');
  Object.defineProperty(DataTransfer.prototype, 'dropEffect', { configurable: true, enumerable: true,
    get() { return eff.get.call(this); },
    set(v) { this.__effect = String(v); try { eff.set.call(this, v); } catch (e) { /* read-only drag */ } } });
  const was = Event.prototype.preventDefault;
  Event.prototype.preventDefault = function () {
    if (/^(drop|dragover|dragenter|paste)$/.test(this.type)) window.__pd.prevented.push(this.type + (this.isTrusted ? ':trusted' : ''));
    return was.apply(this, arguments);
  };
  document.addEventListener('drop', () => { window.__pd.docDrops++; });
  // What a real drop was, before anything on the page sees it.
  window.addEventListener('drop', e => { if (e.isTrusted) window.__pd.lastEffect = e.dataTransfer.dropEffect; }, true);
};
async function newPage(ctx, user, o = {}) {
  const page = await ctx.newPage();
  page.setDefaultTimeout(12000);
  page.errors = [];
  page.on('pageerror', e => page.errors.push('pageerror: ' + e.message + ' @ ' + String(e.stack || '').split('\n').slice(1, 3).join(' ')));
  page.on('dialog', d => d.accept().catch(() => {}));
  await page.addInitScript(({ token, u, division }) => {
    localStorage.setItem('fct_token', token);
    localStorage.setItem('fct_user', JSON.stringify(u));
    localStorage.setItem('fct_mathis_scope_hint', 'done');
    ['turf', 'paving', 'personal', 'timesheet'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    if (division) localStorage.setItem('fct_division', division);
  }, { token: TOKENS[user], u: userFor(user), division: o.division || null });
  await page.addInitScript(PAGE_KIT);
  return page;
}
const widgetErrors = page => page.errors.filter(e => /mathis\.js/.test(e));
async function openTracker(ctx, user, o = {}) {
  const page = await newPage(ctx, user, { division: 'turf' });
  await page.goto((await BASE) + '/tracker.html');
  await page.waitForFunction(() => window.Mathis && typeof window.Mathis.ask === 'function' && typeof projectsList !== 'undefined'
    && projectsList.some(p => p.id === 'pd1') && !!window.FCTDocuments, null, { timeout: 45000 });
  await sleep(500);
  await page.evaluate(() => { window.__stillHere = 'yes'; });
  if (o.open !== false) {
    await page.evaluate(() => document.getElementById('mathis-launch').click());
    if (o.clip !== false) await page.waitForSelector('#mathis-clip:not([hidden])', { timeout: 10000 });
  }
  return page;
}
async function openConsole(ctx, user, o = {}) {
  const page = await newPage(ctx, user);
  await page.goto((await BASE) + '/mathis.html');
  await page.waitForFunction(() => window.Mathis && typeof window.Mathis.ask === 'function', null, { timeout: 20000 });
  await sleep(400);
  await page.evaluate(() => { window.__stillHere = 'yes'; });
  if (o.clip !== false) await page.waitForSelector('#mathis-clip:not([hidden])', { timeout: 10000 });
  return page;
}
const chips = page => page.evaluate(() => [...document.querySelectorAll('#mathis-attach .mathis-chip > span')].map(c => c.textContent));
const line = page => page.evaluate(() => { const l = document.querySelector('#mathis-attach .mathis-up'); return l ? { text: l.textContent, err: l.classList.contains('err'), role: l.getAttribute('role') } : null; });
// Each line of the line under the box (its text split at \n) starts a line
// of its own as drawn: below the end of the line before it, at the left;
// and the line keeps its breaks (white-space), so this is never only where
// a long line happened to wrap.
const linesDrawnApart = page => page.evaluate(() => {
  const el = document.querySelector('#mathis-attach .mathis-up');
  const tn = el && el.firstChild;
  if (!tn || tn.nodeType !== 3) return false;
  if (!/^(pre-line|pre-wrap|break-spaces)$/.test(getComputedStyle(el).whiteSpace)) return false;
  const text = tn.data;
  const box = (a, b) => { const r = document.createRange(); r.setStart(tn, a); r.setEnd(tn, b); return r.getBoundingClientRect(); };
  const first = box(0, 1);
  let at = text.indexOf('\n');
  if (at < 0) return false;
  for (; at >= 0; at = text.indexOf('\n', at + 1)) {
    const end = box(at - 1, at), start = box(at + 1, at + 2);
    if (!(start.top >= end.bottom - 1 && Math.abs(start.left - first.left) <= 1)) return false;
  }
  return true;
});
const settled = page => page.waitForFunction(() => !(window.Mathis && window.Mathis.library && window.Mathis.library.uploading()), null, { timeout: 20000 });
async function ask(page, text) {
  const took = await page.evaluate(t => window.Mathis.ask(t), text);
  if (!took) throw new Error('the widget did not take the question: ' + text);
  await page.waitForFunction(() => !window.Mathis.busy(), null, { timeout: 20000 });
  await sleep(200);
}
// null when the drop area is not drawn at all (hidden, and so not
// displayed: a hidden attribute that a style overrides would still cover the
// box), else where it is drawn.
const dropShown = page => page.evaluate(() => {
  const d = document.getElementById('mathis-drop');
  if (!d) return null;
  const cs = getComputedStyle(d);
  if (d.hidden && cs.display === 'none') return null;
  const r = d.getBoundingClientRect();
  return { x: r.x, y: r.y, w: r.width, h: r.height, text: d.textContent, border: cs.borderTopStyle + ' ' + cs.borderTopColor, pe: cs.pointerEvents,
    hidden: d.hidden, display: cs.display };
});
const boxRects = page => page.evaluate(() => {
  const r = el => { const b = el.getBoundingClientRect(); return [Math.round(b.x * 10) / 10, Math.round(b.y * 10) / 10, Math.round(b.width * 10) / 10, Math.round(b.height * 10) / 10]; };
  return { input: r(document.getElementById('mathis-input')), foot: r(document.querySelector('#mathis-panel .mathis-foot')),
    log: r(document.getElementById('mathis-log')), panel: r(document.getElementById('mathis-panel')) };
});
// A real drag through the browser (CDP), of files or folders on this disk
// (or of text: o.items). o.mask: what the drag allows (1 copy, 2 link, 16
// move); o.cancel: let go of nothing (Escape), o.onOver run before that.
async function realDrag(page, paths, x, y, o = {}) {
  const cdp = await page.context().newCDPSession(page);
  const data = { items: o.items || [], files: paths, dragOperationsMask: o.mask || 1 };
  await cdp.send('Input.dispatchDragEvent', { type: 'dragEnter', x, y, data });
  await cdp.send('Input.dispatchDragEvent', { type: 'dragOver', x, y, data });
  if (o.onOver) await o.onOver();
  await cdp.send('Input.dispatchDragEvent', { type: o.cancel ? 'dragCancel' : 'drop', x, y, data });
  await cdp.detach().catch(() => {});
}
async function centre(page, sel) {
  const b = await page.locator(sel).first().boundingBox();
  return { x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2) };
}
// Real Ctrl+V of what is put on the real clipboard first.
async function realPaste(page, sel, parts) {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: await BASE });
  const r = await page.evaluate(async parts => {
    try {
      const items = {};
      for (const p of parts) {
        if (p.text != null) items['text/plain'] = new Blob([p.text], { type: 'text/plain' });
        if (p.b64) { const b = atob(p.b64); const u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); items[p.type] = new Blob([u], { type: p.type }); }
      }
      await navigator.clipboard.write([new ClipboardItem(items)]);
      return 'ok';
    } catch (e) { return 'clipboard: ' + e.message; }
  }, parts);
  if (r !== 'ok') return r;
  await page.focus(sel);
  await page.keyboard.press('Control+V');
  await sleep(300);
  return 'ok';
}

// Preview pictures: stand-in data, said so across the top.
// Across the top of the picture: the window's, or the part of it taken.
async function shot(page, name, clip) {
  if (!SHOTS) return;
  await page.evaluate(c => {
    let b = document.getElementById('__pv_banner');
    if (!b) { b = document.createElement('div'); b.id = '__pv_banner'; document.body.appendChild(b); }
    b.textContent = 'PREVIEW \u2014 STAND-IN DATA, NOT DATAWATCH';
    b.style.cssText = 'position:fixed;z-index:2147483647;background:#b91c1c;color:#fff;font:700 13px/1 system-ui,sans-serif;' +
      'letter-spacing:.04em;text-align:center;padding:9px 0;pointer-events:none;box-sizing:border-box;' +
      (c ? 'top:' + c.y + 'px;left:' + c.x + 'px;width:' + c.width + 'px' : 'top:0;left:0;right:0;font-size:15px');
  }, clip || null);
  await page.screenshot({ path: path.join(SHOTS, name + '.png'), clip: clip || undefined });
  await page.evaluate(() => { const b = document.getElementById('__pv_banner'); if (b) b.remove(); });
}

// ── Sections ────────────────────────────────────────────────────────────────
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-drop-'));
const FOLDER = path.join(TMP, 'Sample site photos');
fs.mkdirSync(FOLDER);
fs.writeFileSync(path.join(FOLDER, 'north-gate.png'), png(30));
const LOOSE = path.join(TMP, 'sample-delivery-note.pdf');
fs.writeFileSync(LOOSE, pdf('Sample delivery note, 10 tons.'));
const LOOSE2 = path.join(TMP, 'sample-gate-ticket.pdf');
fs.writeFileSync(LOOSE2, pdf('Sample gate ticket 7.'));
const LOOSE3 = path.join(TMP, 'sample-load-list.pdf');
fs.writeFileSync(LOOSE3, pdf('Sample load list, 4 loads.'));

async function sectionRefusals() {
  const r = refusalsDrift();
  ok('the widget has the library\'s refusals by type (LIB_REFUSED, typeRefusal in mathis.js)', !r.missing, r.missing ? 'not in mathis.js' : '');
  if (r.missing) return;
  ok(`  sentence for sentence, for every type the library refuses (${r.keys.length}), takes, and does not know`, r.drift.length === 0 && r.keys.length >= 20, r.drift);
}

async function sectionPaste() {
  const ctx = await newContext();
  const page = await openTracker(ctx, 'pat.l');
  const s0 = starts().length;

  // 1. A screenshot pasted into the box.
  const r = await page.evaluate(f => window.__pd.paste('#mathis-input', [f]), F('image.png', 'image/png', SHOT_PNG));
  ok('a picture pasted into the chat box is taken (the paste is the panel\'s)', r.prevented && r.value === '', r);
  await until(async () => (await chips(page)).length === 1, 15000);
  await settled(page);
  const c = await chips(page);
  const m = /^Screenshot (\d{4})-(\d\d)-(\d\d) (\d\d)\.(\d\d)\.(\d\d)$/.exec(c[0] || '');
  ok('  it goes on as a chip, titled "Screenshot YYYY-MM-DD HH.MM.SS"', c.length === 1 && Boolean(m), c);
  const near = m && await page.evaluate(p => {
    const t = new Date(+p[1], +p[2] - 1, +p[3], +p[4], +p[5], +p[6]).getTime();
    return Math.abs(Date.now() - t) < 180000;
  }, m);
  ok('  the time in its name is the time here (the browser\'s own zone, ' + TZ + ')', near === true, c);
  const up = starts().slice(s0);
  ok('  uploaded once, as the paperclip uploads: to the library, private, as a PNG named for it', up.length === 1
    && up[0].body.filename === c[0] + '.png' && up[0].body.visibility === 'private' && up[0].body.contentType === 'image/png' && up[0].user === 'pat.l',
  up.map(x => x.body));
  const docs = (await libDocs()).filter(d => d.filename === (c[0] || '') + '.png');
  ok('  the library holds it once, private to its owner', docs.length === 1 && docs[0].visibility === 'private' && Number(docs[0].owner_id) === IDS['pat.l'], docs);
  const l1 = await line(page);
  ok('  and no line is left under the box', l1 === null, l1);

  // 2. It goes with the next question, as the picture itself.
  const a0 = asks().length, m0 = sent.length;
  await ask(page, 'What does this sample screenshot show?');
  const sentAsk = asks().slice(a0)[0];
  ok('the next question carries it (its library id)', sentAsk && Array.isArray(sentAsk.body.attachments)
    && sentAsk.body.attachments.length === 1 && Number(sentAsk.body.attachments[0]) === Number(docs[0] && docs[0].id), sentAsk && sentAsk.body);
  const toModel = sent.slice(m0).map(b => {
    const last = (b.messages || [])[(b.messages || []).length - 1];
    return Array.isArray(last && last.content) ? last.content.filter(x => x && x.type === 'image') : [];
  }).find(x => x.length);
  ok('  and the stand-in model is handed the picture itself, byte for byte', Boolean(toModel) && toModel[0].source
    && toModel[0].source.media_type === 'image/png' && toModel[0].source.data === SHOT_B64, toModel && toModel.map(x => x.source && x.source.media_type));
  const note = await page.evaluate(() => { const n = [...document.querySelectorAll('#mathis-log .mathis-attached')].pop(); return n ? n.textContent : null; });
  ok('  said under the question, and the chip is spent', note === 'Attached: ' + c[0] && (await chips(page)).length === 0, note);

  // 3. Text alone: the browser's own paste.
  const s1 = starts().length;
  const t = await page.evaluate(() => window.__pd.paste('#mathis-input', [], 'Sample words'));
  ok('text pasted alone is left to the browser (not taken), nothing attached', !t.prevented && starts().length === s1 && (await chips(page)).length === 0, t);
  // 4. Text with a picture of itself (cells from Excel, a passage from Word).
  const tp = await page.evaluate(f => window.__pd.paste('#mathis-input', [f], 'Sample A\tSample B\n10\t20'), F('image.png', 'image/png', png(10)));
  await sleep(600);
  ok('text that comes with a picture of itself pastes as text: not taken, nothing uploaded, no chip', !tp.prevented && starts().length === s1
    && (await chips(page)).length === 0 && (await line(page)) === null, tp);
  // The same two from the real clipboard, with a real Ctrl+V.
  await page.fill('#mathis-input', '');
  const rp1 = await realPaste(page, '#mathis-input', [{ text: 'Sample words' }]);
  ok('a real Ctrl+V of text puts the text in the box, nothing attached', rp1 === 'ok' && (await page.inputValue('#mathis-input')) === 'Sample words'
    && starts().length === s1, rp1);
  await page.fill('#mathis-input', '');
  const rp2 = await realPaste(page, '#mathis-input', [{ text: 'Sample A\tSample B' }, { type: 'image/png', b64: png(20).toString('base64') }]);
  await sleep(500);
  ok('a real Ctrl+V of Excel-style cells (text and a picture of them) puts the text in the box, nothing attached', rp2 === 'ok'
    && (await page.inputValue('#mathis-input')) === 'Sample A\tSample B' && starts().length === s1 && (await chips(page)).length === 0, rp2);
  await page.fill('#mathis-input', '');
  // 5. A real Ctrl+V of a picture alone: the browser's own clipboard file.
  const rp3 = await realPaste(page, '#mathis-input', [{ type: 'image/png', b64: png(40).toString('base64') }]);
  await until(async () => (await chips(page)).length === 1, 15000);
  await settled(page);
  const c2 = await chips(page);
  ok('a real Ctrl+V of a screenshot attaches it, renamed from the clipboard\'s "image.png"', rp3 === 'ok' && c2.length === 1
    && /^Screenshot \d{4}-\d\d-\d\d \d\d\.\d\d\.\d\d$/.test(c2[0]) && starts().length === s1 + 1
    && (await page.inputValue('#mathis-input')) === '', [rp3, c2]);
  if (SHOTS) {
    await page.fill('#mathis-input', 'What is wrong on this screen?');
    const b = await page.locator('#mathis-panel').boundingBox();
    await shot(page, 'b-pasted-screenshot-chip', { x: Math.max(0, b.x - 24), y: Math.max(0, b.y - 40), width: b.width + 48, height: b.height + 64 });
    await page.fill('#mathis-input', '');
  }

  // 6. A file copied and pasted keeps its name.
  const s2 = starts().length;
  await page.evaluate(f => window.__pd.paste('#mathis-input', [f], ''), F('Sample scope.pdf', 'application/pdf', pdf('Sample scope of work.')));
  await until(async () => (await chips(page)).length === 2, 15000);
  await settled(page);
  const s2up = starts().slice(s2);
  ok('a PDF pasted (a copied file) goes on under its own name', s2up.length === 1 && s2up[0].body.filename === 'Sample scope.pdf'
    && (await chips(page)).includes('Sample scope'), [s2up.map(x => x.body.filename), await chips(page)]);
  ok('no error from the widget on the page', widgetErrors(page).length === 0, widgetErrors(page));
  await ctx.close();
}

async function sectionDrop() {
  const ctx = await newContext();
  const page = await openTracker(ctx, 'pat.l');
  // One chip on, by the paperclip.
  await page.setInputFiles('#mathis-file', { name: 'sample-start.txt', mimeType: 'text/plain', buffer: Buffer.from('Sample start notes.') });
  await until(async () => (await chips(page)).length === 1, 15000);
  await settled(page);
  const before = await boxRects(page);
  const s0 = starts().length;
  const idle = await dropShown(page);
  ok('before any drag the drop area is not drawn at all (hidden, and not displayed over the box)', idle === null, idle);

  // The drop area.
  const ov = await page.evaluate(f => window.__pd.drag('dragenter', '#mathis-input', [f]), F('a.pdf', 'application/pdf', pdf('a')));
  const o2 = await page.evaluate(f => window.__pd.drag('dragover', '#mathis-log', [f]), F('a.pdf', 'application/pdf', pdf('a')));
  const shown = await dropShown(page);
  const during = await boxRects(page);
  ok('files dragged over the open panel are taken (dragover cancelled, a copy)', ov.prevented && o2.prevented && o2.effect === 'copy', [ov, o2]);
  ok('  the drop area shows over the chat box: "Drop to attach to your question", dashed, the app\'s green', shown
    && /Drop to attach to your question/.test(shown.text) && /dashed rgb\(22, 163, 74\)/.test(shown.border) && shown.pe === 'none', shown);
  const foot = before.foot;
  ok('  inside the box (the foot of the panel), the whole of it', shown && shown.x >= foot[0] - 0.5 && shown.y >= foot[1] - 0.5
    && shown.x + shown.w <= foot[0] + foot[2] + 0.5 && shown.y + shown.h <= foot[1] + foot[3] + 0.5 && shown.w > foot[2] * 0.9, [shown, foot]);
  ok('  and nothing in the panel moves (no layout shift)', JSON.stringify(before) === JSON.stringify(during), [before, during]);
  await page.evaluate(f => window.__pd.drag('dragleave', '#mathis-input', [f], 'body'), F('a.pdf', 'application/pdf', pdf('a')));
  ok('  dragged off the panel, it goes', (await dropShown(page)) === null);
  await page.evaluate(f => window.__pd.drag('dragover', '#mathis-input', [f]), F('a.pdf', 'application/pdf', pdf('a')));
  await page.evaluate(f => window.__pd.drag('dragleave', '#mathis-input', [f], '#mathis-send'), F('a.pdf', 'application/pdf', pdf('a')));
  ok('  moving within the panel keeps it', (await dropShown(page)) !== null);
  if (SHOTS) {
    // A real drag holds the area up with its dragovers; so does this.
    await page.evaluate(f => { window.__keepDrag = setInterval(() => window.__pd.drag('dragover', '#mathis-input', [f]), 120); }, F('a.pdf', 'application/pdf', pdf('a')));
    await sleep(200);
    await shot(page, 'a-drop-area-job-page');
    await page.evaluate(() => clearInterval(window.__keepDrag));
  }

  // Five files with one chip on: two go up, one after another.
  const five = [F('Sample plan A.pdf', 'application/pdf', pdf('Sample plan A')), F('Sample plan B.pdf', 'application/pdf', pdf('Sample plan B')),
    F('Sample notes.txt', 'text/plain', Buffer.from('Sample notes.')), F('Sample photo.png', 'image/png', png(50)), F('Sample list.csv', 'text/csv', Buffer.from('a,b\n1,2\n'))];
  const d5 = await page.evaluate(files => window.__pd.drag('drop', '#mathis-input', files), five);
  ok('five files dropped: the drop is the panel\'s, and never reaches the page', d5.prevented && (await page.evaluate(() => window.__pd.docDrops)) === 0, d5);
  ok('  the drop area goes on the drop', (await dropShown(page)) === null);
  await until(async () => (await chips(page)).length === 3, 20000);
  await settled(page);
  await sleep(300);
  const up5 = starts().slice(s0);
  ok('  only as many as the question has room for go up: two, the first two', up5.map(x => x.body.filename).join('|') === 'Sample plan A.pdf|Sample plan B.pdf', up5.map(x => x.body.filename));
  ok('  one after another, never side by side', up5.length === 2 && (() => {
    const fin = libCalls().filter(c => c.method === 'POST' && c.body && c.body.action === 'finish');
    const f1 = fin.find(c => c.at >= up5[0].at);
    return f1 && f1.at <= up5[1].at;
  })());
  ok('  three chips now', (await chips(page)).join('|') === 'sample-start|Sample plan A|Sample plan B', await chips(page));
  const l5 = await line(page);
  ok('  and the line says, in plain words, how many were not added (red, as a refusal)', l5 && l5.text === '3 files were not added \u2014 up to 3 documents can go with one question.'
    && l5.role === 'status' && l5.err === true, l5);
  await sleep(800);
  ok('  nothing else is uploaded', starts().length === s0 + 2, starts().length - s0);
  if (SHOTS) {
    const b = await page.locator('#mathis-panel').boundingBox();
    await shot(page, 'c-too-many-files-line', { x: Math.max(0, b.x - 24), y: Math.max(0, b.y - 40), width: b.width + 48, height: b.height + 64 });
  }

  // Types the library does not take.
  await ask(page, 'Sample question to send the chips.');
  const tif = await serverRefusal('Sample scan.tif');
  const zip = await serverRefusal('Sample photos.zip');
  ok('(setup) the library refuses a .tif and a .zip in its own words', tif.status === 415 && zip.status === 415 && /TIFF/.test(tif.error) && /Zip/.test(zip.error), [tif, zip]);
  const s1 = starts().length, lib1 = libCalls().length;
  await page.evaluate(files => window.__pd.drag('drop', '#mathis-input', files), [F('Sample scan.tif', 'image/tiff', Buffer.from('II*\0sample')), F('Sample photos.zip', 'application/zip', Buffer.from('PK\x03\x04sample'))]);
  await sleep(600);
  const lz = await line(page);
  ok('a .tif and a .zip dropped: each with the library\'s own sentence, one line each', lz && lz.err
    && lz.text === '\u201cSample scan.tif\u201d: ' + tif.error + '\n\u201cSample photos.zip\u201d: ' + zip.error, lz);
  ok('  drawn one line a file: the second starts a line of its own, at the left', await linesDrawnApart(page), lz);
  ok('  nothing is uploaded or even asked of the library', starts().length === s1 && libCalls().length === lib1, libCalls().slice(lib1).map(c => c.body));
  await page.evaluate(files => window.__pd.drag('drop', '#mathis-input', files), [F('Sample scan.tif', 'image/tiff', Buffer.from('II*\0sample'))]);
  await sleep(400);
  const l1 = await line(page);
  ok('one .tif dropped: the library\'s sentence, as it is', l1 && l1.err && l1.text === tif.error && libCalls().length === lib1, l1);
  await page.evaluate(() => { const l = document.querySelector('#mathis-attach'); if (l) l.textContent = ''; });
  await page.setInputFiles('#mathis-file', { name: 'Sample scan.tif', mimeType: 'image/tiff', buffer: Buffer.from('II*\0sample') });
  await sleep(500);
  const lc = await line(page);
  ok('  the paperclip says the same for the same file, and sends nothing either', lc && lc.err && lc.text === tif.error && libCalls().length === lib1, lc);

  // One PDF dropped: as the paperclip.
  await page.evaluate(files => window.__pd.drag('drop', '#mathis-input', files), [F('Sample spec.pdf', 'application/pdf', pdf('Sample spec.'))]);
  await until(async () => (await chips(page)).length === 1, 15000);
  await settled(page);
  ok('one PDF dropped goes on as a chip, under its name, the line cleared', (await chips(page)).join() === 'Sample spec'
    && starts().slice(s1).map(x => x.body.filename).join() === 'Sample spec.pdf' && (await line(page)) === null, [await chips(page), await line(page)]);

  // A folder, dragged for real.
  const s3 = starts().length;
  const at = await centre(page, '#mathis-input');
  await realDrag(page, [FOLDER], at.x, at.y);
  await sleep(600);
  const lf = await line(page);
  ok('a folder dropped (a real drag) is refused in plain words that point to "Upload a folder…"', lf && lf.err
    && lf.text === '\u201cSample site photos\u201d is a folder. A folder can\u2019t go with a question. To add a whole folder to your library, '
      + 'open the full Mathis page, then Library, and use \u201cUpload a folder\u2026\u201d.' && starts().length === s3, lf);
  await realDrag(page, [FOLDER, LOOSE], at.x, at.y);
  await until(async () => (await chips(page)).length === 2, 15000);
  await settled(page);
  const lf2 = await line(page);
  ok('  a folder and a file together: the file goes on, the folder is said', (await chips(page)).includes('sample-delivery-note')
    && lf2 && /Sample site photos\u201d is a folder/.test(lf2.text) && starts().length === s3 + 1, [await chips(page), lf2]);
  ok('  a real drop on the panel never leaves the page, and is cancelled', (await page.evaluate(() => window.__stillHere)) === 'yes'
    && (await page.evaluate(() => window.__pd.prevented.filter(x => x === 'drop:trusted').length)) >= 2);
  ok('no error from the widget on the page', widgetErrors(page).length === 0, widgetErrors(page));
  await ctx.close();
}

// Names: a picture pasted under a name of its own keeps it, the clipboard's
// generic names are renamed, a file copied in a file manager (its name on
// the clipboard as text too) attaches, and a name with spaces after its
// type is taken, as the library takes it.
async function sectionNames() {
  const ctx = await newContext();
  const page = await openTracker(ctx, 'pat.l');
  const SHOT = /^Screenshot \d{4}-\d\d-\d\d \d\d\.\d\d\.\d\d$/;
  const pasteOne = async (f, text) => {
    const n = (await chips(page)).length, s = starts().length;
    const r = await page.evaluate(([f, t]) => window.__pd.paste('#mathis-input', [f], t), [f, text == null ? null : text]);
    await until(async () => (await chips(page)).length === n + 1, 15000);
    await settled(page);
    const up = starts().slice(s);
    return { r, chip: (await chips(page))[n] || null, filename: up.length === 1 ? up[0].body.filename : up.map(x => x.body.filename) };
  };
  const clearChips = () => page.evaluate(() => { document.querySelectorAll('#mathis-attach .mathis-chip button').forEach(b => b.click()); });

  const own = await pasteOne(F('north-gate.png', 'image/png', png(5)));
  ok('a picture pasted under a name of its own keeps it ("north-gate.png", a copied photo)', own.chip === 'north-gate' && own.filename === 'north-gate.png', own);
  for (const name of ['image (1).png', 'Pasted image.png']) {
    const g = await pasteOne(F(name, 'image/png', png(name.length)));
    ok(`  the clipboard's generic "${name}" is renamed "Screenshot …"`, SHOT.test(g.chip || '') && g.filename === g.chip + '.png', g);
  }
  await clearChips();
  const blob = await pasteOne(F('blob', 'image/png', png(13)));
  ok('  so is "blob" (a PNG), as a .png', SHOT.test(blob.chip || '') && blob.filename === blob.chip + '.png', blob);
  const jpeg = await pasteOne(F('image.jpeg', 'image/jpeg', png(14)));
  ok('  and "image.jpeg" (a JPEG), as a .jpg', SHOT.test(jpeg.chip || '') && jpeg.filename === jpeg.chip + '.jpg', jpeg);
  const copied = await pasteOne(F('Sample copied.pdf', 'application/pdf', pdf('Sample copied file.')), 'Sample copied.pdf');
  ok('a file copied in a file manager (the file, and its name as text) attaches under its name, and no text is pasted', copied.r.prevented
    && copied.chip === 'Sample copied' && copied.filename === 'Sample copied.pdf' && (await page.inputValue('#mathis-input')) === '', copied);
  await clearChips();

  // A name with spaces after its type: the library cleans the name and takes it.
  const s0 = starts().length;
  await page.setInputFiles('#mathis-file', { name: 'Sample trailing.pdf ', mimeType: 'application/pdf', buffer: pdf('Sample trailing.') });
  await until(async () => (await chips(page)).length === 1, 15000);
  await settled(page);
  ok('the paperclip: "Sample trailing.pdf " (a space after the type) is taken, as the library takes it', (await chips(page)).join() === 'Sample trailing'
    && (await line(page)) === null && starts().length === s0 + 1, [await chips(page), await line(page)]);
  await page.evaluate(files => window.__pd.drag('drop', '#mathis-input', files),
    [F('Sample nbsp.pdf\u00a0', 'application/pdf', pdf('Sample nbsp.')), F('Sample tab.txt\t', 'text/plain', Buffer.from('Sample tab.'))]);
  await until(async () => (await chips(page)).length === 3, 20000);
  await settled(page);
  await sleep(300);
  ok('  dropped together, names ending in a no-break space and a tab go on too', (await chips(page)).join('|') === 'Sample trailing|Sample nbsp|Sample tab'
    && (await line(page)) === null && starts().length === s0 + 3, [await chips(page), await line(page)]);
  ok('no error from the widget on the page', widgetErrors(page).length === 0, widgetErrors(page));
  await ctx.close();
}

// Several files at once where one fails or is refused; drags that allow
// only a move or a link; a drag let go of nowhere; a drag of text.
async function sectionBatch() {
  const ctx = await newContext();
  const page = await openTracker(ctx, 'pat.l');
  const T = (name, words) => F(name, 'text/plain', Buffer.from(words));
  const dropAll = files => page.evaluate(files => window.__pd.drag('drop', '#mathis-input', files), files);
  const sentSince = s => starts().slice(s).map(x => x.body.filename).join('|');

  // An empty file first, then three: it is said, takes no place, and the three go on.
  let s0 = starts().length;
  await dropAll([F('Sample empty.txt', 'text/plain', Buffer.alloc(0)), T('Sample g1.txt', 'Sample g1.'), T('Sample g2.txt', 'Sample g2.'), T('Sample g3.txt', 'Sample g3.')]);
  await until(async () => (await chips(page)).length === 3, 20000);
  await settled(page);
  await sleep(300);
  const c1 = await chips(page), l1 = await line(page);
  ok('four files dropped, an empty one first: the other three all go on (the empty one takes no place)', c1.join('|') === 'Sample g1|Sample g2|Sample g3'
    && sentSince(s0) === 'Sample g1.txt|Sample g2.txt|Sample g3.txt', [c1, sentSince(s0)]);
  ok('  and the line says why the empty one did not, and nothing about room', l1 && l1.err && l1.text === '\u201cSample empty.txt\u201d: That file is empty.', l1);

  // The library failing the second of four (503).
  await ask(page, 'Sample question to send the chips.');
  let n = 0;
  st.inject = c => (c.path === '/api/ai/mathis-library' && c.method === 'POST' && c.body && c.body.action === 'start' && ++n === 2
    ? { status: 503, body: {} } : null);
  s0 = starts().length;
  await dropAll([T('Sample h1.txt', 'Sample h1.'), T('Sample h2.txt', 'Sample h2.'), T('Sample h3.txt', 'Sample h3.'), T('Sample h4.txt', 'Sample h4.')]);
  await until(async () => (await chips(page)).length === 3, 20000);
  await settled(page);
  await sleep(300);
  st.inject = null;
  const c2 = await chips(page), l2 = await line(page);
  ok('four files, the library failing the second: the other three go on, the fourth tried in its place', c2.join('|') === 'Sample h1|Sample h3|Sample h4'
    && sentSince(s0) === 'Sample h1.txt|Sample h2.txt|Sample h3.txt|Sample h4.txt', [c2, sentSince(s0)]);
  ok('  and the line says the second failed, and nothing about room', l2 && l2.err
    && l2.text === '\u201cSample h2.txt\u201d: The library could not be reached just now. Please try again.', l2);

  // A type the library refuses takes no place: one chip on, a .tif and three PDFs.
  await ask(page, 'Sample question to send the chips.');
  await page.setInputFiles('#mathis-file', { name: 'Sample first.txt', mimeType: 'text/plain', buffer: Buffer.from('Sample first.') });
  await until(async () => (await chips(page)).length === 1, 15000);
  await settled(page);
  const tif = await serverRefusal('Sample a.tif');
  s0 = starts().length;
  await dropAll([F('Sample a.tif', 'image/tiff', Buffer.from('II*\0sample')), F('Sample b.pdf', 'application/pdf', pdf('Sample b')),
    F('Sample c.pdf', 'application/pdf', pdf('Sample c')), F('Sample d.pdf', 'application/pdf', pdf('Sample d'))]);
  await until(async () => (await chips(page)).length === 3, 20000);
  await settled(page);
  await sleep(300);
  const l3 = await line(page);
  ok('one chip on, a .tif and three PDFs dropped: the .tif takes no place, two PDFs go up', sentSince(s0) === 'Sample b.pdf|Sample c.pdf'
    && (await chips(page)).join('|') === 'Sample first|Sample b|Sample c', [sentSince(s0), await chips(page)]);
  ok('  the line: the library\'s sentence for the .tif, then one file not added', l3 && l3.err && l3.text === '\u201cSample a.tif\u201d: ' + tif.error
    + '\n1 file was not added \u2014 up to 3 documents can go with one question.', l3);

  // Drags that allow only a move, or only a link: they attach too.
  await ask(page, 'Sample question to send the chips.');
  const at = await centre(page, '#mathis-input');
  s0 = starts().length;
  let shownMove = null;
  await realDrag(page, [LOOSE], at.x, at.y, { mask: 16, onOver: async () => { shownMove = await dropShown(page); } });
  await until(async () => (await chips(page)).length === 1, 15000);
  await settled(page);
  ok('a real drag that allows only a move: the drop area shows, and letting go attaches the file', Boolean(shownMove)
    && (await chips(page)).join() === 'sample-delivery-note' && starts().length === s0 + 1 && (await line(page)) === null,
  [shownMove, await chips(page), await line(page)]);
  await realDrag(page, [LOOSE2], at.x, at.y, { mask: 2 });
  await until(async () => (await chips(page)).length === 2, 15000);
  await settled(page);
  ok('  one that allows only a link attaches too', (await chips(page)).includes('sample-gate-ticket') && starts().length === s0 + 2, await chips(page));
  await realDrag(page, [LOOSE3], at.x, at.y, { mask: 17 });
  await until(async () => (await chips(page)).length === 3, 15000);
  await settled(page);
  const eff = await page.evaluate(() => window.__pd.lastEffect);
  ok('  one that allows a copy or a move is a copy (the browser\'s own pick would be a move)', eff === 'copy' && starts().length === s0 + 3, eff);

  // A drag let go of nowhere (Escape): the drop area does not stay over the box.
  await ask(page, 'Sample question to send the chips.');
  let mid = null;
  await realDrag(page, [LOOSE], at.x, at.y, { cancel: true, onOver: async () => { mid = await dropShown(page); } });
  await sleep(100);
  const soon = await dropShown(page);
  await sleep(1400);
  const later = await dropShown(page);
  ok('a real drag over the box, then cancelled (Escape): the drop area showed, and is gone within a second and a half', Boolean(mid) && later === null,
    [mid, soon, later]);

  // Text dragged over the panel is never the panel's.
  const s1 = starts().length;
  const tx = await page.evaluate(() => window.__pd.drag('dragover', '#mathis-input', [], null, { text: 'Sample words' }));
  ok('text (not files) dragged over the box: not taken (not cancelled), no drop area', !tx.prevented && (await dropShown(page)) === null, tx);
  await page.fill('#mathis-input', '');
  await realDrag(page, [], at.x, at.y, { items: [{ mimeType: 'text/plain', data: 'Sample dragged words' }] });
  await sleep(300);
  ok('  a real drag of text let go on the box puts the text in it, as before; nothing is attached', (await page.inputValue('#mathis-input')) === 'Sample dragged words'
    && starts().length === s1 && (await chips(page)).length === 0 && (await dropShown(page)) === null, await page.inputValue('#mathis-input'));
  await page.fill('#mathis-input', '');
  ok('no error from the widget on the page', widgetErrors(page).length === 0, widgetErrors(page));
  await ctx.close();
}

async function sectionBeside() {
  const ctx = await newContext();
  const page = await openTracker(ctx, 'pat.l');
  // The job's Documents tab, a folder open: its own drop zone.
  await page.evaluate(() => { docsProjectId = 'pd1'; });
  await page.click('.tab-btn[data-tab="docs"]');
  const photos = page.locator('#fctdoc-tree [data-folder]', { hasText: 'Photos' }).first();
  await photos.waitFor({ timeout: 15000 });
  await photos.click();
  await page.waitForFunction(() => /Nothing filed here yet/.test((document.getElementById('fctdoc-main') || {}).textContent || ''), null, { timeout: 8000 });
  const lib0 = libCalls().length, docDrops0 = await page.evaluate(() => window.__pd.docDrops);
  const lineBefore = await line(page);

  const d = await page.evaluate(files => window.__pd.drag('drop', '#fctdoc-main', files), [F('Sample ticket.pdf', 'application/pdf', pdf('Sample ticket'))]);
  const dlg = await until(() => page.evaluate(() => {
    const l = document.getElementById('fctdoc-filelist');
    return l && /Sample ticket\.pdf/.test(l.textContent) ? l.textContent : null;
  }), 5000);
  ok('a file dropped on the job\'s Documents tab (beside the panel) still opens its upload, with the file', Boolean(dlg) && d.prevented, [dlg, d]);
  ok('  the panel takes nothing: no upload, no chip, the line as it was', libCalls().length === lib0 && (await chips(page)).length === 0
    && JSON.stringify(await line(page)) === JSON.stringify(lineBefore));
  ok('  and the page saw its own drop', (await page.evaluate(() => window.__pd.docDrops)) === docDrops0 + 1);
  ok('  the drop area never showed', (await dropShown(page)) === null);
  await page.keyboard.press('Escape');
  await page.evaluate(() => { document.querySelectorAll('[data-close]').forEach(b => b.click()); });
  await sleep(300);

  // The same with a real drag.
  const zone = await page.locator('#fctdoc-main').boundingBox();
  await realDrag(page, [LOOSE], Math.round(zone.x + 60), Math.round(zone.y + zone.height / 2));
  const dlg2 = await until(() => page.evaluate(() => {
    const l = document.getElementById('fctdoc-filelist');
    return l && /sample-delivery-note\.pdf/.test(l.textContent) ? l.textContent : null;
  }), 5000);
  ok('  a real drag onto the tab does the same', Boolean(dlg2) && libCalls().length === lib0);
  await page.evaluate(() => { document.querySelectorAll('[data-close]').forEach(b => b.click()); });
  await sleep(300);

  // And a real drop on the panel, over the tab: the panel's alone.
  const at = await centre(page, '#mathis-input');
  const s0 = starts().length;
  await realDrag(page, [LOOSE], at.x, at.y);
  await until(async () => (await chips(page)).length === 1, 15000);
  await settled(page);
  const opened = await page.evaluate(() => Boolean(document.getElementById('fctdoc-filelist')));
  ok('a real drop on the panel, the Documents tab under it: the panel attaches it, and the tab opens no upload', starts().length === s0 + 1
    && (await chips(page)).join() === 'sample-delivery-note' && !opened, [await chips(page), opened]);
  ok('  and the page never saw that drop', (await page.evaluate(() => window.__pd.docDrops)) === docDrops0 + 2);
  ok('no error from the widget on the page', widgetErrors(page).length === 0, widgetErrors(page));
  await ctx.close();
}

async function sectionConsole() {
  const ctx = await newContext();
  const page = await openConsole(ctx, 'pat.l');
  const s0 = starts().length;
  const r = await page.evaluate(f => window.__pd.paste('#mathis-input', [f]), F('image.png', 'image/png', png(60)));
  await until(async () => (await chips(page)).length === 1, 15000);
  await settled(page);
  ok('the Mathis page: a pasted screenshot goes on as a chip, renamed, uploaded once', r.prevented
    && /^Screenshot \d{4}-\d\d-\d\d \d\d\.\d\d\.\d\d$/.test((await chips(page))[0] || '') && starts().length === s0 + 1, [r, await chips(page)]);
  const before = await boxRects(page);
  await page.evaluate(f => window.__pd.drag('dragover', '#mathis-input', [f]), F('a.pdf', 'application/pdf', pdf('a')));
  const shown = await dropShown(page);
  const inp = await page.evaluate(() => { const b = document.getElementById('mathis-input').getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, h: b.height }; });
  ok('  files dragged over it: the drop area over the chat box exactly', shown && Math.abs(shown.x - inp.x) <= 1 && Math.abs(shown.y - inp.y) <= 1
    && Math.abs(shown.w - inp.w) <= 1 && Math.abs(shown.h - inp.h) <= 1, [shown, inp]);
  ok('  nothing moves', JSON.stringify(before) === JSON.stringify(await boxRects(page)));
  if (SHOTS) {
    await page.evaluate(f => { window.__keepDrag = setInterval(() => window.__pd.drag('dragover', '#mathis-input', [f]), 120); }, F('a.pdf', 'application/pdf', pdf('a')));
    await sleep(200);
    await shot(page, 'd-drop-area-mathis-page');
    await page.evaluate(() => clearInterval(window.__keepDrag));
  }
  await page.evaluate(f => window.__pd.drag('dragleave', '#mathis-input', [f], '.bar'), F('a.pdf', 'application/pdf', pdf('a')));
  ok('  and it goes when the drag leaves', (await dropShown(page)) === null);
  const at = await centre(page, '#mathis-input');
  await realDrag(page, [FOLDER], at.x, at.y);
  await sleep(500);
  const lf = await line(page);
  ok('  a folder dropped: "open Library and use “Upload a folder…”"', lf && lf.text === '\u201cSample site photos\u201d is a folder. A folder can\u2019t go with a question. '
    + 'To add a whole folder to your library, open Library and use \u201cUpload a folder\u2026\u201d.', lf);

  // Two files dropped, the first a scan the reader was too busy for: it goes as "file only",
  // and why is still said once the second has gone up after it.
  st.ocrBusy = true;
  const sb = starts().length;
  await page.evaluate(files => window.__pd.drag('drop', '#mathis-input', files),
    [F('Sample blank scan.pdf', 'application/pdf', pdf('')), F('Sample memo.txt', 'text/plain', Buffer.from('Sample memo text.'))]);
  await until(async () => (await chips(page)).length === 3, 20000);
  await settled(page);
  await sleep(300);
  st.ocrBusy = false;
  const fo = await page.evaluate(() => [...document.querySelectorAll('#mathis-attach .mathis-chip')].map(c => c.querySelector('span').textContent + (c.querySelector('.mathis-chip-fo') ? ' [file only]' : '')));
  const lb = await line(page);
  ok('  two files dropped, a blank scan first: both go on, the scan as "file only"', fo.slice(1).join('|') === 'Sample blank scan [file only]|Sample memo'
    && starts().length === sb + 2, fo);
  ok('  and the line still says why the scan went as "file only" (not as a refusal)', lb && !lb.err
    && lb.text === '\u201cSample blank scan.pdf\u201d: ' + OCR_BUSY + ' '
      + 'Mathis can file it onto an order or into Documents, but cannot read it.', lb);
  // Read again makes the scan readable: its tag and the line saying why go together.
  const scan = (await libDocs()).find(d => d.filename === 'Sample blank scan.pdf');
  const rr = await page.evaluate(id => window.Mathis.library.reread(id).then(() => 'ok', e => 'err: ' + e.message), scan ? Number(scan.id) : 0);
  await sleep(300);
  const fo2 = await page.evaluate(() => [...document.querySelectorAll('#mathis-attach .mathis-chip')].map(c => c.querySelector('span').textContent + (c.querySelector('.mathis-chip-fo') ? ' [file only]' : '')));
  const lr = await line(page);
  ok('  Read again makes the scan readable: the "file only" tag goes, and the line saying why goes with it', rr === 'ok'
    && fo2.slice(1).join('|') === 'Sample blank scan|Sample memo' && lr === null, [rr, fo2, lr]);

  // The Library drawer's own drop zone still gets its files.
  await (async q => { if (!(await q.isVisible('#openLibrary')) && await q.isVisible('#openHistory')) { await q.click('#openHistory'); await q.waitForTimeout(250); } await q.click('#openLibrary'); })(page); // the Library: at the chats column's foot, behind the menu button under 900 px
  await page.waitForSelector('#libDirAdd:not([hidden])', { timeout: 10000 });
  await page.click('#libDirAdd');
  await page.waitForSelector('#libDirDrop', { state: 'visible' });
  const s1 = starts().length, c1 = (await chips(page)).length;
  const zone = await page.locator('#libDirDrop').boundingBox();
  await realDrag(page, [FOLDER], Math.round(zone.x + zone.width / 2), Math.round(zone.y + zone.height / 2));
  const ready = await until(() => page.evaluate(() => { const r = document.getElementById('libDirReady'); return r && !r.hidden ? r.textContent : null; }), 10000);
  ok('the Library drawer\'s "Upload a folder…" zone still takes a folder dropped on it (its ready step)', Boolean(ready) && /1 file/.test(ready), ready);
  ok('  and the panel takes none of it: no upload, no chip', starts().length === s1 && (await chips(page)).length === c1);
  const d2 = await page.evaluate(files => window.__pd.drag('drop', '#libDrawer', files), [F('Sample beside.pdf', 'application/pdf', pdf('x'))]);
  await sleep(400);
  ok('  a file let go anywhere in the drawer stays the drawer\'s (cancelled there), never the panel\'s', d2.prevented && starts().length === s1);
  ok('no error from the widget on the page', widgetErrors(page).length === 0, widgetErrors(page));
  await ctx.close();
}

// Nothing new where the paperclip is not offered.
async function nothingNew(page, label, o = {}) {
  const lib0 = libCalls().length;
  const r = await page.evaluate(f => window.__pd.paste('#mathis-input', [f]), F('image.png', 'image/png', png(70)));
  ok(label + ': a pasted picture is left to the browser (not taken), nothing sent', !r.prevented && libCalls().length === lib0, r);
  const t = await page.evaluate(() => window.__pd.paste('#mathis-input', [], 'Sample words'));
  ok('  text too', !t.prevented);
  const ov = await page.evaluate(f => window.__pd.drag('dragover', '#mathis-input', [f]), F('a.pdf', 'application/pdf', pdf('a')));
  ok('  files dragged over the panel: no drop area, the pointer says no (dropEffect none), the browser kept from the file', ov.prevented
    && ov.effect === 'none' && (await dropShown(page)) === null, ov);
  const d = await page.evaluate(f => window.__pd.drag('drop', '#mathis-input', [f]), F('a.pdf', 'application/pdf', pdf('a')));
  await sleep(300);
  ok('  a drop on it is cancelled (the page stays) and does nothing', d.prevented && libCalls().length === lib0 && (await chips(page)).length === 0
    && (await line(page)) === null, d);
  if (o.real) {
    const at = await centre(page, '#mathis-input');
    await realDrag(page, [LOOSE], at.x, at.y);
    await sleep(500);
    // Told "none" over the panel, the browser does not let the file go
    // there at all: no drop, and nothing opened in place of the page.
    ok('  a real drag too: refused over the panel, the page stays, nothing sent', (await page.evaluate(() => window.__stillHere)) === 'yes'
      && (await page.evaluate(() => window.__pd.prevented.includes('dragover:trusted'))) && libCalls().length === lib0,
    await page.evaluate(() => window.__pd.prevented));
  }
}

async function sectionNotOffered() {
  // A personal page: the person's own timesheet.
  {
    const ctx = await newContext();
    const page = await newPage(ctx, 'field.f', { division: 'timesheet' });
    await page.goto((await BASE) + '/timesheet.html');
    await page.waitForFunction(() => window.Mathis && typeof window.Mathis.ask === 'function', null, { timeout: 20000 });
    await sleep(300);
    await page.evaluate(() => { window.__stillHere = 'yes'; });
    await page.evaluate(() => document.getElementById('mathis-launch').click());
    await sleep(300);
    const has = await page.evaluate(() => ({ clip: Boolean(document.getElementById('mathis-clip')), drop: Boolean(document.getElementById('mathis-drop')) }));
    ok('timesheet (a personal page): no paperclip, no drop area', !has.clip && !has.drop, has);
    await nothingNew(page, 'timesheet', { real: true });
    ok('no error from the widget on the page', widgetErrors(page).length === 0, widgetErrors(page));
    await ctx.close();
  }
  // A login with no library: the probe answers 403 (a field login on the Mathis page).
  {
    const ctx = await newContext();
    const page = await openConsole(ctx, 'field.f', { clip: false });
    const probed = await until(() => st.calls.some(c => c.path === '/api/ai/mathis-library' && c.query.probe && c.user === 'field.f' && c.status === 403), 8000);
    await page.focus('#mathis-input');
    ok('(setup) the Mathis page, a field login: the probe answers 403, no paperclip', probed
      && await page.evaluate(() => { const c = document.getElementById('mathis-clip'); return !c || c.hidden; }));
    await nothingNew(page, 'a login with no library', { real: true });
    await ctx.close();
  }
  // The floating panel of a job page, the probe answering 403.
  {
    st.inject = c => (c.path === '/api/ai/mathis-library' && c.user === 'pat.l' && c.method === 'GET' && c.query.probe
      ? { status: 403, body: { error: LIB.NO_LIBRARY } } : null);
    const ctx = await newContext();
    const page = await openTracker(ctx, 'pat.l', { clip: false });
    await until(() => st.calls.some(c => c.path === '/api/ai/mathis-library' && c.query.probe && c.status === 403), 8000);
    await sleep(300);
    st.inject = null;
    await nothingNew(page, 'a job page, the probe answering 403');
    await ctx.close();
  }
  // Before the probe has answered.
  {
    st.gate = c => c.path === '/api/ai/mathis-library' && c.method === 'GET' && c.query.probe;
    const ctx = await newContext();
    const page = await openTracker(ctx, 'pat.l', { clip: false });
    await until(() => st.held.length > 0, 8000);
    await nothingNew(page, 'before the library has answered');
    release();
    await page.waitForSelector('#mathis-clip:not([hidden])', { timeout: 8000 });
    const s0 = starts().length;
    await page.evaluate(f => window.__pd.paste('#mathis-input', [f]), F('image.png', 'image/png', png(80)));
    await until(async () => (await chips(page)).length === 1, 15000);
    ok('  once it has said yes, a paste attaches', starts().length === s0 + 1);
    await ctx.close();
  }
  // While a file uploads: as the paperclip, which is off.
  {
    const ctx = await newContext();
    const page = await openTracker(ctx, 'pat.l');
    st.gate = c => c.path === '/api/ai/mathis-library' && c.method === 'PUT';
    const s0 = starts().length;
    await page.evaluate(f => window.__pd.paste('#mathis-input', [f]), F('image.png', 'image/png', png(90)));
    await until(() => st.held.length > 0, 8000);
    const clipOff = await page.evaluate(() => document.getElementById('mathis-clip').disabled);
    const r = await page.evaluate(f => window.__pd.paste('#mathis-input', [f]), F('image.png', 'image/png', png(100)));
    const lw = await line(page);
    const ov = await page.evaluate(f => window.__pd.drag('dragover', '#mathis-input', [f]), F('a.pdf', 'application/pdf', pdf('a')));
    const shownWhile = await dropShown(page);
    const d = await page.evaluate(f => window.__pd.drag('drop', '#mathis-input', [f]), F('Sample while.pdf', 'application/pdf', pdf('w')));
    await sleep(400);
    ok('while a file uploads (the paperclip off): a second paste, a drag and a drop start nothing', clipOff && starts().length === s0 + 1
      && ov.effect === 'none' && shownWhile === null && d.prevented, [clipOff, starts().length - s0, ov, shownWhile]);
    // The upload goes on to its reading, held there: the next step of its
    // progress still says it.
    release();
    st.gate = c => c.path === '/api/ai/mathis-library' && c.method === 'POST' && c.body && c.body.action === 'finish';
    await until(() => st.held.length > 0, 8000);
    const lr = await line(page);
    release();
    await until(async () => (await chips(page)).length === 1, 15000);
    await settled(page);
    ok('  and the one uploading still goes on', (await chips(page)).length === 1 && starts().length === s0 + 1);
    ok('  the second paste is said at once, under the upload\'s progress: "Still uploading — paste it again once the file is attached."',
      r.prevented && lw && /^Uploading .+\nStill uploading \u2014 paste it again once the file is attached\.$/.test(lw.text), lw);
    ok('  and still under its next step (reading)', lr && /^Reading .+\nStill uploading \u2014 paste it again once the file is attached\.$/.test(lr.text), lr);
    const la = await line(page);
    ok('  and once the upload is over the line says it was not added (red)', la && la.err
      && la.text === 'What you pasted while a file was uploading was not added \u2014 paste it again.', la);
    await ctx.close();
  }
}

async function sectionPhone() {
  const ctx = await newContext({ viewport: { width: 390, height: 844 }, phone: true });
  const page = await openTracker(ctx, 'pat.l');
  const s0 = starts().length;
  await page.evaluate(f => window.__pd.paste('#mathis-input', [f]), F('image.png', 'image/png', png(110)));
  await until(async () => (await chips(page)).length === 1, 15000);
  await settled(page);
  ok('a phone (390 px): a pasted screenshot goes on as a chip', starts().length === s0 + 1);
  const before = await boxRects(page);
  await page.evaluate(f => window.__pd.drag('dragover', '#mathis-input', [f]), F('a.pdf', 'application/pdf', pdf('a')));
  const shown = await dropShown(page);
  const fit = await page.evaluate(() => {
    const vv = window.visualViewport;
    const p = document.getElementById('mathis-panel').getBoundingClientRect();
    const f = document.querySelector('#mathis-panel .mathis-foot');
    return { vw: vv ? vv.width : innerWidth, p: [p.left, p.right], footOver: f.scrollWidth - f.clientWidth };
  });
  ok('  the drop area inside the panel and the screen, the box not widened', shown && shown.x >= fit.p[0] && shown.x + shown.w <= fit.p[1] + 0.5
    && shown.x + shown.w <= fit.vw + 0.5 && fit.footOver <= 0, [shown, fit]);
  ok('  nothing moves', JSON.stringify(before) === JSON.stringify(await boxRects(page)));
  ok('no error from the widget on the page', widgetErrors(page).length === 0, widgetErrors(page));
  await ctx.close();
}

// ── Run ─────────────────────────────────────────────────────────────────────
(async () => {
  const have = await q(`SELECT to_regclass('mathis_library_docs') AS d, to_regclass('project_folders') AS f`);
  if (!have[0].d || !have[0].f) throw new Error('the database has no library or documents tables: apply auth-schema.sql and neon-schema.sql first');
  await setUp();
  browser = await chromium.launch(Object.assign({ executablePath: CHROME, headless: true },
    process.env.CHROME_SINGLE_PROCESS === '1' ? { args: ['--single-process'] } : {}));
  const sections = [
    ['The widget\'s refusals by type', sectionRefusals],
    ['Paste, on a job page', sectionPaste],
    ['Drag and drop, on a job page', sectionDrop],
    ['Names, pasted and dropped', sectionNames],
    ['Several files at once, and other drags', sectionBatch],
    ['A drop beside the panel', sectionBeside],
    ['The Mathis page', sectionConsole],
    ['Where nothing can be attached', sectionNotOffered],
    ['A phone', sectionPhone],
  ];
  for (const [name, fn] of sections) {
    if (ONLY && !name.toLowerCase().includes(ONLY)) continue;
    console.log('\n[' + name + ']');
    try { await fn(); }
    catch (e) { ok(name + ': ran to the end', false, (e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : String(e))); release(); st.inject = null; }
  }
  ok('nothing was sent off this machine', OFF_BOX.length === 0, OFF_BOX);
  await browser.close();
  server.close();
  await cleanUp();
  await pool.end();
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(async e => {
  console.log('  ✗ the run  — ' + (e && e.stack || e));
  try { if (browser) await browser.close(); } catch {}
  try { await cleanUp(); } catch {}
  console.log(`\n${passed} passed, ${failed + 1} failed`);
  process.exit(1);
});
