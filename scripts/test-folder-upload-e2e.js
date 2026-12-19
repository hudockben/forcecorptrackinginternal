#!/usr/bin/env node
'use strict';
/**
 * Uploading a folder end to end, with every real part but one: the page
 * (mathis.html), the widget (mathis.js) and the engine (folder-upload.js) in
 * Chromium, a real folder on disk picked with setInputFiles, and the library
 * handler (api/ai/mathis-library.js) with the real text reader over the real
 * Neon driver, its HTTP hop bridged to a local Postgres test database. The
 * ONE stand-in is the scan reader (lib._deps.docOcr): it answers with fixed
 * text and its calls are counted. Nothing leaves this machine; no AI is
 * called (ANTHROPIC_API_KEY is removed).
 *
 * What it holds the whole to:
 *   - the database's folder tree is the disk's (minus system, hidden and
 *     skipped files); every row has the run's filing; each sha256 is the
 *     disk file's; no `uploading` row is left after a normal run, after
 *     Stop, and after the destination is deleted mid-run;
 *   - the start-insert log: never more than 6 unfinished uploads of a run,
 *     never more than 8 for the login;
 *   - the same folder again: 0 new rows and 0 scan-reader calls;
 *   - Stop, then the same folder again: the rest, no document twice in one
 *     folder;
 *   - a second login without Paving reads none of a Paving run: not through
 *     the listing, ?folder=, ?id= or have;
 *   - a file edited on disk between the check and its send is listed and
 *     never started;
 *   - a folder_create whose connection drops once the folder is made
 *     (Chromium sends it again by itself on a reused connection; on a fresh
 *     one the page sees it, and the listing read after it may fail once)
 *     gives one folder, never an empty second one;
 *   - a bridge fault that commits a start's insert and then throws gives
 *     exactly one row (the retry carries the same uploadRef);
 *   - no request or answer over 4.5 MB;
 *   - measured: one 300-file run, its requests by kind, statements and
 *     database time (local Postgres, not Neon).
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/fct_fu_e2e_test \
 *      PW_CHROMIUM=/opt/pw-browsers/chromium node scripts/test-folder-upload-e2e.js
 *      The database must exist with auth-schema.sql and neon-schema.sql
 *      applied, and its name must hold "test". This file makes and removes
 *      its own company (FUE).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const zlib = require('zlib');
const crypto = require('crypto');
const ROOT = path.resolve(__dirname, '..');
const root = p => path.join(ROOT, p);

delete process.env.ANTHROPIC_API_KEY;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-for-folder-e2e';
process.env.DATABASE_URL = 'postgres://fue2e:test@ep-fue2e-test.us-east-2.aws.neon.tech/neondb';

const OUT = { log: console.log, error: console.error, info: console.info, warn: console.warn };
let passed = 0, failed = 0;
function ok(label, cond, detail) {
  if (cond) { passed++; OUT.log('  \u2713 ' + label); }
  else { failed++; OUT.log('  \u2717 ' + label + (detail !== undefined ? '  \u2014 ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 900) : '')); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');
const MB = 1048576;
const LIMIT = 4.5 * MB;   // the platform's request and answer limit

// Every line the server logs, kept instead of printed.
const LOGS = [];
let capDepth = 0;
async function captured(fn) {
  const keep = (...a) => LOGS.push(a.map(x => (typeof x === 'string' ? x : (x && x.message) || String(x))).join(' '));
  if (capDepth++ === 0) { console.info = keep; console.error = keep; console.warn = keep; }
  try { return await fn(); } finally { if (--capDepth === 0) { console.info = OUT.info; console.error = OUT.error; console.warn = OUT.warn; } }
}

let lib, handler, realNeon, Pool, jwt;
try {
  lib = require(root('api/lib/mathis-library.js'));
  handler = require(root('api/ai/mathis-library.js'));
  realNeon = require('@neondatabase/serverless');
  ({ Pool } = require('pg'));
  jwt = require('jsonwebtoken');
} catch (err) {
  OUT.log('  \u2717 the library and its drivers load  \u2014 ' + (err && err.message));
  OUT.log('\n0 passed, 1 failed');
  process.exit(1);
}

// ── The one stand-in: the scan reader ───────────────────────────────────────
const OCR = { calls: 0 };
lib._deps.docOcr = () => ({
  ocrDocument: async () => {
    OCR.calls++;
    return { pages: [{ page: 1, text: 'Stand-in scan text: a sample site picture with a fence line, a drain inlet and a gravel path along the north edge.' }] };
  },
});

// ── Fixtures (invented) ─────────────────────────────────────────────────────
/** A minimal PDF with a real text layer, one page per string. */
function makePdf(pageTexts) {
  const objs = [];
  objs[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objs[2] = `<< /Type /Pages /Kids [${pageTexts.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] /Count ${pageTexts.length} >>`;
  objs[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
  pageTexts.forEach((t, i) => {
    const lines = t.split('\n').map((ln, j) => `${j ? '0 -16 Td ' : ''}(${ln.replace(/[\\()]/g, m => '\\' + m)}) Tj`).join(' ');
    const content = `BT /F1 11 Tf 72 720 Td ${lines} ET`;
    objs[4 + i * 2] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`;
    objs[5 + i * 2] = `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`;
  });
  let out = '%PDF-1.4\n';
  const offsets = [];
  for (let n = 1; n < objs.length; n++) {
    offsets[n] = Buffer.byteLength(out, 'latin1');
    out += `${n} 0 obj\n${objs[n]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objs.length}\n0000000000 65535 f \n` + offsets.slice(1).map(o => String(o).padStart(10, '0') + ' 00000 n \n').join('');
  out += `trailer\n<< /Size ${objs.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}
const CRC = (() => { const t = []; for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(buf) { let c = 0xffffffff; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
/** A small real PNG (RGB, w × h), its pixels from `seed`. */
function makePng(w, h, seed) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w * 3; x++) raw[y * (w * 3 + 1) + 1 + x] = (x * 7 + y * 13 + seed) & 0xff;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const words = (seed, n) => {
  const W = ['gravel', 'drain', 'inlet', 'fence', 'seed', 'mix', 'turf', 'base', 'course', 'grade', 'slope', 'outfall', 'pipe', 'mulch', 'field', 'line'];
  let s = seed >>> 0, out = [];
  for (let i = 0; i < n; i++) { s = (s * 1103515245 + 12345) >>> 0; out.push(W[(s >>> 16) % W.length]); }
  return out.join(' ');
};
const textFile = (seed, lines = 12) => Buffer.from(`Sample file ${seed}\n` + Array.from({ length: lines }, (x, i) => `Line ${i + 1}: ${words(seed * 31 + i, 9)}.`).join('\n') + '\n', 'utf8');
const PDF_LINE = 'The base course is six inches of crushed stone over a compacted subgrade, graded to drain toward the inlet.';

function writeTree(dir, files) {
  fs.rmSync(dir, { recursive: true, force: true });
  for (const [rel, data] of files) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, data);
  }
  return dir;
}
/** The big text file: about 5 MB, so it goes in three parts. */
function bigText() {
  const line = 'Daily log: crew on site, base course placed, grade checked, drains flushed, nothing out of the ordinary to report today.\n';
  return Buffer.from(line.repeat(Math.ceil(5 * MB / line.length)).slice(0, 5 * MB), 'utf8');
}
const HARBOR = [
  ['Field 1/Grading plan.pdf', makePdf([PDF_LINE + ' Sheet one of the grading plan.', PDF_LINE + ' Sheet two.'])],
  ['Field 1/Detail A.pdf', makePdf([PDF_LINE + ' Detail A: the inlet.'])],
  ['Field 2/Drainage/Outfall.pdf', makePdf([PDF_LINE + ' The outfall and its headwall.'])],
  ['Field 2/Drainage/Old scan.pdf', makePdf(['x'])],                 // too little text: read by the scan reader
  ['Field 2/Seed mix.csv', Buffer.from('species,share\nfescue,60\nbluegrass,30\nryegrass,10\n', 'utf8')],
  ['Specs/Turf spec.txt', textFile(3)],
  ['Specs/Big log.txt', bigText()],
  ['Notes.md', Buffer.from('# Notes\n\n' + textFile(5).toString('utf8'), 'utf8')],
  ['Site photo.png', makePng(64, 48, 9)],                            // a picture: read by the scan reader
  ['.DS_Store', Buffer.alloc(600, 1)],
  ['.drafts/Idea.txt', textFile(7)],
  ['Survey.dwg', Buffer.alloc(5000, 2)],
];
const HARBOR_KEPT = HARBOR.filter(([rel]) => !/^\.|\/\.|\.dwg$/.test(rel)).map(([rel, b]) => ({ rel, sha: sha256(b), size: b.length }));

// ── The bridge, its log, and the server the page talks to ───────────────────
const NET = { reqMax: 0, resMax: 0, dbMax: 0, dbCount: 0, dbMs: 0, kinds: {} };
const BRIDGE = { fault: null, faults: 0, openMax: new Map(), runMax: 0, runOwner: null, inserts: 0 };
const GATE = { fn: null, held: [] };
// INJECT.fn(call) → { status, body } answers in the handler's place;
// INJECT.after(call) true drops the connection once the handler has answered
// (whatever it wrote is committed). SERVE.close: every answer with
// Connection: close (no connection reused).
const INJECT = { fn: null, after: null };
const SERVE = { close: false };
const CALLS = [];
const releaseAll = () => { const h = GATE.held.splice(0); GATE.fn = null; h.forEach(f => f()); };

function kindOf(method, query, body) {
  if (method === 'GET') return 'GET ' + (query.folder ? '?folder' : query.unfinished ? '?unfinished' : query.id && query.part ? '?id&part' : query.id ? '?id' : 'listing');
  if (method === 'PUT') return 'PUT part';
  if (method === 'DELETE') return 'DELETE' + (query.ifUploading ? ' ifUploading' : '');
  return method + ' ' + (body && body.action ? body.action : '?');
}

function mkRes() {
  const res = { statusCode: 200, body: undefined, raw: null, headers: {} };
  res.setHeader = (k, v) => { res.headers[String(k).toLowerCase()] = v; };
  res.status = c => { res.statusCode = c; return res; };
  res.json = b => { res.body = b; return res; };
  res.end = b => { if (b != null) res.raw = Buffer.isBuffer(b) ? b : Buffer.from(String(b)); return res; };
  return res;
}

/** The handler as the platform calls it (the body parsed from JSON). */
async function callHandler(method, query, body, auth) {
  const res = mkRes();
  await captured(() => handler({ method, headers: { authorization: auth || '' }, query, body }, res));
  const payload = res.raw != null ? res.raw : Buffer.from(JSON.stringify(res.body === undefined ? null : res.body));
  NET.resMax = Math.max(NET.resMax, payload.length);
  return { status: res.statusCode, body: res.body, payload };
}
/** The handler from node, for the checks and set-up (as one login). */
async function api(token, method, query, body) {
  const sent = body === undefined ? undefined : JSON.parse(JSON.stringify(body));
  return callHandler(method, query || {}, sent, 'Bearer ' + token);
}

const readRaw = req => new Promise(r => { const ch = []; req.on('data', c => ch.push(c)); req.on('end', () => r(Buffer.concat(ch))); req.on('error', () => r(Buffer.alloc(0))); });

function startServer() {
  const file = (res, body, type) => {
    if (body == null) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(body);
  };
  const src = f => { try { return fs.readFileSync(root(f)); } catch { return null; } };
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    if (p === '/api/ai/mathis-library') {
      const raw = await readRaw(req);
      NET.reqMax = Math.max(NET.reqMax, raw.length);
      const query = Object.fromEntries(u.searchParams.entries());
      let body;
      if (raw.length) { try { body = JSON.parse(raw.toString('utf8')); } catch { body = raw.toString('utf8'); } }
      const kind = kindOf(req.method, query, body);
      NET.kinds[kind] = (NET.kinds[kind] || 0) + 1;
      const call = { method: req.method, query, body: body && typeof body === 'object' ? body : {}, kind, bytes: raw.length };
      CALLS.push(call);
      if (GATE.fn && GATE.fn(call)) await new Promise(r => GATE.held.push(r));
      const inj = INJECT.fn ? INJECT.fn(call) : null;
      if (inj && inj.status) {
        call.status = inj.status;
        call.injected = true;
        res.writeHead(inj.status, Object.assign({ 'Content-Type': 'application/json' }, SERVE.close ? { Connection: 'close' } : {}));
        res.end(JSON.stringify(inj.body));
        return;
      }
      const out = await callHandler(req.method, query, body, String(req.headers.authorization || ''));
      call.status = out.status;
      call.answer = out.body;
      if (INJECT.after && INJECT.after(call)) { call.dropped = true; req.socket.destroy(); return; }
      if (res.destroyed || req.socket.destroyed) return;
      res.writeHead(out.status, Object.assign({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, SERVE.close ? { Connection: 'close' } : {}));
      res.end(out.payload);
      return;
    }
    if (p === '/api/ai/mathis-module') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      const sp = u.searchParams;
      if (sp.get('catalog')) return res.end(JSON.stringify({ fieldOnly: false, divisions: [{ division: 'paving', name: 'Paving', level: 'full', means: 'stand-in', narrows: true }], datasets: [] }));
      if (sp.get('pulse')) return res.end(JSON.stringify({ asOf: new Date().toISOString(), divisions: [] }));
      return res.end(JSON.stringify({ threads: [] }));
    }
    if (p === '/mathis.html') return file(res, src('mathis.html'), 'text/html; charset=utf-8');
    if (p === '/mathis.js') return file(res, src('mathis.js'), 'text/javascript; charset=utf-8');
    if (p === '/folder-upload.js') return file(res, src('folder-upload.js'), 'text/javascript; charset=utf-8');
    if (p === '/mathis-neurons.js') return file(res, src('mathis-neurons.js'), 'text/javascript; charset=utf-8');
    if (p === '/plan-upload.js') return file(res, src('plan-upload.js'), 'text/javascript; charset=utf-8');
    res.writeHead(404); res.end();
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({ server, base: 'http://127.0.0.1:' + server.address().port })));
}

(async () => {
  const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@127.0.0.1:5432/fct_fu_e2e_test';
  const dbName = (URL_.split('/').pop() || '').split('?')[0];
  if (!/test/i.test(dbName)) throw new Error(`refusing to run against "${dbName}": it does not look like a test database`);
  let chromium;
  try { ({ chromium } = require('playwright')); } catch { OUT.log('playwright not installed \u2014 skipping'); process.exit(0); }
  const pool = new Pool({ connectionString: URL_, max: 16 });
  const q = (text, values) => pool.query(text, values).then(r => r.rows);
  const RAW = { rowMode: 'array', types: { getTypeParser: () => v => v } };
  const CO = 'FUE';
  const timed = async (fn) => { const t0 = process.hrtime.bigint(); try { return await fn(); } finally { NET.dbMs += Number(process.hrtime.bigint() - t0) / 1e6; } };

  // The start-insert log: after each committed insert of a document, how
  // many of that login's uploads are unfinished.
  async function afterInsert() {
    BRIDGE.inserts++;
    const rows = await q(`SELECT owner_id, count(*)::int AS n FROM mathis_library_docs WHERE company_code = $1 AND status = 'uploading' GROUP BY owner_id`, [CO]);
    for (const r of rows) {
      BRIDGE.openMax.set(r.owner_id, Math.max(BRIDGE.openMax.get(r.owner_id) || 0, r.n));
      if (r.owner_id === BRIDGE.runOwner) BRIDGE.runMax = Math.max(BRIDGE.runMax, r.n);
    }
  }
  const isDocInsert = t => /INSERT INTO mathis_library_docs\b/i.test(t);
  realNeon.neonConfig.fetchFunction = async (url, init) => {
    const size = Buffer.byteLength(init.body);
    NET.dbMax = Math.max(NET.dbMax, size);
    const batch = JSON.parse(init.body);
    const shape = r => ({ command: r.command, rowCount: r.rowCount, rowAsArray: true, fields: (r.fields || []).map(f => ({ name: f.name, dataTypeID: f.dataTypeID })), rows: r.rows || [] });
    if (Array.isArray(batch.queries)) {
      NET.dbCount += batch.queries.length;
      const tx = await pool.connect();
      let out, st = 200, inserted = false;
      try {
        await tx.query('BEGIN');
        const results = [];
        for (const x of batch.queries) {
          const r = await timed(() => tx.query({ text: x.query, values: x.params, ...RAW }));
          if (isDocInsert(x.query) && r.rowCount > 0) inserted = true;
          results.push(shape(r));
        }
        await tx.query('COMMIT');
        out = JSON.stringify({ results });
      } catch (e) { await tx.query('ROLLBACK').catch(() => {}); st = 400; out = JSON.stringify({ message: e.message, code: e.code }); }
      finally { tx.release(); }
      if (inserted) await afterInsert();
      // A fault after the commit: the row is there, the answer is lost.
      if (inserted && BRIDGE.fault && BRIDGE.fault(batch.queries.map(x => x.query).join('\n'))) {
        BRIDGE.fault = null; BRIDGE.faults++;
        throw new TypeError('fetch failed');
      }
      return new Response(out, { status: st, headers: { 'Content-Type': 'application/json' } });
    }
    NET.dbCount++;
    let body, status = 200, inserted = false;
    try {
      const r = await timed(() => pool.query({ text: batch.query, values: batch.params, ...RAW }));
      if (isDocInsert(batch.query) && r.rowCount > 0) inserted = true;
      body = JSON.stringify(shape(r));
    } catch (e) { status = 400; body = JSON.stringify({ message: e.message, code: e.code }); }
    if (inserted) await afterInsert();
    return new Response(body, { status, headers: { 'Content-Type': 'application/json' } });
  };

  const have = await q(`SELECT to_regclass('mathis_library_docs') AS d, to_regclass('mathis_library_folders') AS f,
      (SELECT count(*)::int FROM information_schema.columns WHERE table_name = 'mathis_library_docs' AND column_name IN ('upload_ref', 'folder_id', 'error_code')) AS cols`);
  if (!have[0].d || !have[0].f || have[0].cols < 3) throw new Error('the database has no library tables (or not this build\u2019s columns): apply auth-schema.sql and neon-schema.sql first');

  async function clearCompany() {
    await q('DELETE FROM mathis_library_docs WHERE company_code = $1', [CO]);
    await q('DELETE FROM mathis_library_folders WHERE company_code = $1', [CO]);
    await q('DELETE FROM users WHERE company_code = $1', [CO]);
    await q('DELETE FROM companies WHERE code = $1', [CO]);
  }
  await clearCompany();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Folder E2E Co', '{turf,paving}')", [CO]);
  const mkUser = async (username, dr, role) => {
    const r = await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
      VALUES ($1, $2, 'x', $3, $4, false) RETURNING id`, [username, CO, role, JSON.stringify(dr)]);
    const id = Number(r[0].id);
    return { id, username, token: jwt.sign({ userId: id, username, companyCode: CO }, process.env.JWT_SECRET) };
  };
  const PAVE = await mkUser('sample.paver', { paving: 'level3' }, 'level3');
  const TURF = await mkUser('sample.turf', { turf: 'level3' }, 'level3');
  BRIDGE.runOwner = PAVE.id;

  const docsOf = () => q(`SELECT id, folder_id, filename, sha256, size_bytes, status, visibility, division, min_level, owner_id, ocr, upload_ref
    FROM mathis_library_docs WHERE company_code = $1 ORDER BY id`, [CO]);
  const foldersOf = () => q('SELECT id, parent_id, name, visibility, division, min_level, owner_id FROM mathis_library_folders WHERE company_code = $1 ORDER BY id', [CO]);
  /** Every document as "folder/…/file" (folder names from the top). */
  async function pathsOf() {
    const fs_ = await foldersOf();
    const byId = new Map(fs_.map(f => [String(f.id), f]));
    const chain = id => { const out = []; for (let f = byId.get(String(id)); f; f = f.parent_id == null ? null : byId.get(String(f.parent_id))) out.unshift(f.name); return out; };
    const docs = await docsOf();
    return { folders: fs_.map(f => chain(f.id).join('/')).sort(), docs: docs.map(d => Object.assign(d, { path: (d.folder_id == null ? [] : chain(d.folder_id)).concat(d.filename).join('/') })) };
  }
  const uploading = async () => Number((await q(`SELECT count(*)::int AS n FROM mathis_library_docs WHERE company_code = $1 AND status = 'uploading'`, [CO]))[0].n);

  const { server, base } = await startServer();
  const launch = { headless: true };
  const exe = process.env.PW_CHROMIUM || process.env.CHROME_EXECUTABLE_PATH;
  if (exe && fs.existsSync(exe)) launch.executablePath = exe;
  if (process.env.CHROME_SINGLE_PROCESS === '1') launch.args = ['--single-process'];
  const browser = await chromium.launch(launch);
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'fu-e2e-'));
  const EXPECTED = /Failed to load resource: (the server responded with a status of (400|403|404|409|413|429|500|502|503)|net::ERR_)/;

  async function open(token) {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const p = await ctx.newPage();
    p.setDefaultTimeout(15000);
    p.errors = [];
    p.on('pageerror', e => p.errors.push('pageerror: ' + e.message));
    p.on('console', m => { if (m.type() === 'error' && !EXPECTED.test(m.text())) p.errors.push('console: ' + m.text()); });
    p.on('dialog', d => d.accept().catch(() => {}));
    await p.addInitScript(tok => {
      localStorage.setItem('fct_token', tok);
      localStorage.setItem('fct_user', JSON.stringify({ username: 'sample.paver' }));
      localStorage.setItem('fct_mathis_scope_hint', 'done');
    }, token);
    await p.goto(base + '/mathis.html');
    await p.waitForFunction(() => window.Mathis && window.Mathis.library && typeof window.Mathis.library.list === 'function');
    await p.click('#openLibrary');
    await p.waitForFunction(() => { const b = document.getElementById('libDirAdd'); return b && !b.hidden; });
    return p;
  }
  const lines = (p, sel) => p.evaluate(s => Array.from(document.querySelectorAll(s + ' > .lib-l, ' + s + ' > .lib-sum-lines > .lib-l')).map(el => el.firstChild ? el.firstChild.textContent : ''), sel);
  const waitDone = (p, ms) => p.waitForFunction(() => { const d = document.getElementById('libRunDone'); return d && !d.hidden && d.textContent.length > 0; }, null, { timeout: ms || 60000 });
  const openFolder = async (p, id) => {
    await p.click('#libList > li[data-key="f:' + id + '"] .lib-main');
    await p.waitForFunction(() => { const h = document.querySelector('#libCrumbs:not([hidden]) .lib-here'); return h && h.textContent.length > 0; });
  };
  /** Choose a folder (or files), Paving level 1 and up; the ready step's lines. */
  async function ready(p, pick, sel = '#libDirFile') {
    const panelOpen = await p.evaluate(() => { const f = document.getElementById('libDirF'); return f && !f.hidden; });
    if (!panelOpen) await p.click('#libDirAdd');
    await p.selectOption('#libTarget', { label: 'Paving' });
    await p.selectOption('#libLevel', 'basic');
    await p.setInputFiles(sel, pick);
    await p.waitForFunction(() => !document.getElementById('libDirReady').hidden);
    return lines(p, '#libDirLines');
  }
  async function go(p, ms) {
    await p.click('#libDirGo');
    await waitDone(p, ms);
    const sum = await lines(p, '#libRunDone');
    return sum;
  }
  const closeSummary = async p => { if (await p.evaluate(() => Boolean(document.getElementById('libRunClose')))) await p.click('#libRunClose'); };
  async function part(name, fn) {
    OUT.log('\n' + name);
    try { await fn(); } catch (err) { ok(name + ': ran to the end', false, err && err.stack ? err.stack.split('\n').slice(0, 5).join(' | ') : String(err)); }
  }

  let harborRoot = null;
  try {
    // ── A normal run ─────────────────────────────────────────────────────
    await part('A folder from disk into the top of the library, Paving level 1 and up', async () => {
      const dir = writeTree(path.join(TMP, 'Harbor Point Fields'), HARBOR);
      const p = await open(PAVE.token);
      const L = await ready(p, dir);
      ok('the ready step: "9 files in 5 folders (5.0 MB) go into the library, in a new folder “Harbor Point Fields”."',
        L[0] === '9 files in 5 folders (5.0 MB) go into the library, in a new folder \u201cHarbor Point Fields\u201d.', L);
      const c0 = CALLS.length, o0 = OCR.calls;
      const sum = await go(p);
      ok('the summary: "Added 9 files from “Harbor Point Fields” to the library (5 new folders)."',
        sum[0] === 'Added 9 files from \u201cHarbor Point Fields\u201d to the library (5 new folders).', sum);
      ok('…"Skipped 2:" (the .dwg and the hidden folder), and the system file left out', sum.includes('Skipped 2:') && sum.includes('Left out 1 system file such as .DS_Store.')
        && JSON.stringify(await p.evaluate(() => Array.from(document.querySelectorAll('#libRunDone .lib-grp')).map(g => g.dataset.reason))) === JSON.stringify(['type', 'hidden']), sum);
      const { folders, docs } = await pathsOf();
      ok('the database\u2019s folder tree is the disk\u2019s (no hidden or empty folder)', JSON.stringify(folders) === JSON.stringify([
        'Harbor Point Fields', 'Harbor Point Fields/Field 1', 'Harbor Point Fields/Field 2', 'Harbor Point Fields/Field 2/Drainage', 'Harbor Point Fields/Specs']), folders);
      const want = HARBOR_KEPT.map(k => 'Harbor Point Fields/' + k.rel).sort();
      ok('every file is where it is on disk, once', JSON.stringify(docs.map(d => d.path).sort()) === JSON.stringify(want), docs.map(d => d.path));
      ok('each sha256 and size is the disk file\u2019s', docs.length === 9 && docs.every(d => {
        const k = HARBOR_KEPT.find(x => 'Harbor Point Fields/' + x.rel === d.path);
        return k && d.sha256 === k.sha && Number(d.size_bytes) === k.size;
      }));
      const fl = await foldersOf();
      ok('every row (folders and documents) has the run\u2019s filing and owner',
        docs.concat(fl).every(r => r.visibility === 'division' && r.division === 'paving' && r.min_level === 'basic' && Number(r.owner_id) === PAVE.id));
      ok('every document read (ready), the two scans by the scan reader', docs.every(d => d.status === 'ready')
        && docs.filter(d => d.ocr === true || d.ocr === 't').map(d => d.filename).sort().join() === 'Old scan.pdf,Site photo.png', docs.map(d => [d.filename, d.status, d.ocr]));
      ok('the scan reader was called twice', OCR.calls - o0 === 2, OCR.calls - o0);
      ok('no uploading row is left', await uploading() === 0);
      const mine = CALLS.slice(c0);
      const starts = mine.filter(c => c.kind === 'POST start');
      ok('9 starts, each with a 32-hex uploadRef and its folder', starts.length === 9 && starts.every(c => /^[0-9a-f]{32}$/.test(c.body.uploadRef) && c.body.folderId != null));
      ok('the big log went in three parts', mine.filter(c => c.kind === 'PUT part').length === 11, mine.filter(c => c.kind === 'PUT part').length);
      ok('the start-insert log: never more than 6 unfinished uploads of this run', BRIDGE.runMax > 0 && BRIDGE.runMax <= 6, BRIDGE.runMax);
      ok('no page errors', p.errors.length === 0, p.errors);
      harborRoot = Number(fl.find(f => f.name === 'Harbor Point Fields' && f.parent_id == null).id);

      // The same folder again.
      await closeSummary(p);
      const before = (await docsOf()).length, o1 = OCR.calls, c1 = CALLS.length;
      const L2 = await ready(p, dir);
      ok('the second time the ready step names the folder already there', /in the folder \u201cHarbor Point Fields\u201d already there\.$/.test(L2[0]), L2[0]);
      const sum2 = await go(p);
      ok('"9 were already in these folders, so they were not added again."', sum2[0] === '9 were already in these folders, so they were not added again.', sum2);
      ok('the same folder again: 0 new rows, 0 scan-reader calls, no start, no folder made',
        (await docsOf()).length === before && OCR.calls === o1 && !CALLS.slice(c1).some(c => c.kind === 'POST start' || c.kind === 'POST folder_create'));
      ok('no page errors', p.errors.length === 0, p.errors);
      await p.context().close();
    });

    // ── A second login without Paving ────────────────────────────────────
    await part('A second login without Paving reads none of it', async () => {
      const docs = await docsOf();
      let r = await api(TURF.token, 'GET', {});
      const s = JSON.stringify(r.body);
      ok('the listing: 200, and none of the run\u2019s folders or files', r.status === 200 && !/Harbor Point Fields|Grading plan|Big log|Site photo/.test(s), s.slice(0, 300));
      r = await api(TURF.token, 'GET', { folder: String(harborRoot) });
      ok('?folder= of the run\u2019s folder: 404, as for a folder that is not there', r.status === 404, r.status + ' ' + JSON.stringify(r.body));
      r = await api(TURF.token, 'GET', { id: String(docs[0].id) });
      ok('?id= of one of its documents: 404', r.status === 404, r.status);
      r = await api(TURF.token, 'POST', {}, { action: 'have', filing: { visibility: 'division', division: 'turf', minLevel: 'basic' },
        items: HARBOR_KEPT.map(k => ({ sha256: k.sha, name: path.basename(k.rel), folderId: null })) });
      ok('have: every file "none", no copy and nothing elsewhere', r.status === 200 && r.body.have.length === 9 && r.body.have.every(h => h.verdict === 'none' && h.copy === null && h.elsewhere === null),
        JSON.stringify(r.body).slice(0, 300));
      r = await api(PAVE.token, 'POST', {}, { action: 'have', filing: { visibility: 'division', division: 'paving', minLevel: 'basic' },
        items: HARBOR_KEPT.map(k => ({ sha256: k.sha, name: path.basename(k.rel), folderId: null })) });
      ok('…while the Paving login finds every one (elsewhere: not in the top)', r.status === 200 && r.body.have.every(h => h.elsewhere && h.elsewhere.id), JSON.stringify(r.body).slice(0, 300));
    });

    // ── Stop, then the same folder again ─────────────────────────────────
    await part('Stop, then the same folder again: the rest, nothing twice', async () => {
      const files = Array.from({ length: 24 }, (x, i) => ['Week ' + (1 + (i % 3)) + '/Day ' + (i + 1) + '.txt', textFile(100 + i)]);
      const dir = writeTree(path.join(TMP, 'Cedar Park Fields'), files);
      const p = await open(PAVE.token);
      await ready(p, dir);
      let n = 0;
      GATE.fn = c => c.kind === 'POST start' && ++n > 6;
      await p.click('#libDirGo');
      await p.waitForFunction(() => /Added [1-9]/.test(document.getElementById('libRunCounts').textContent), null, { timeout: 30000 });
      for (let i = 0; i < 50 && GATE.held.length === 0; i++) await sleep(100);
      await p.click('#libRunStop');
      await sleep(200);
      releaseAll();
      await waitDone(p);
      const sum = await lines(p, '#libRunDone');
      ok('"Stopped." then "Added K of 24 files to “Cedar Park Fields”."', sum[0] === 'Stopped.' && /^Added \d+ of 24 files to \u201cCedar Park Fields\u201d\.$/.test(sum[1]), sum);
      ok('no uploading row is left after Stop (the starts answered after it taken back)', await uploading() === 0);
      const k = (await pathsOf()).docs.filter(d => d.path.startsWith('Cedar Park Fields/')).length;
      ok('some, not all, arrived', k > 0 && k < 24, k);
      await closeSummary(p);
      await ready(p, dir);
      const sum2 = await go(p);
      ok('again: "Added the rest" and "K were already in these folders"', new RegExp('^Added ' + (24 - k) + ' files from \u201cCedar Park Fields\u201d to the library').test(sum2[0])
        && sum2.includes(k + (k === 1 ? ' was' : ' were') + ' already in these folders, so they were not added again.'), sum2);
      const { docs } = await pathsOf();
      const cedar = docs.filter(d => d.path.startsWith('Cedar Park Fields/'));
      const per = new Map();
      for (const d of cedar) per.set(d.folder_id + '|' + d.filename, (per.get(d.folder_id + '|' + d.filename) || 0) + 1);
      ok('all 24 there, none twice in one folder', cedar.length === 24 && [...per.values()].every(v => v === 1)
        && JSON.stringify(cedar.map(d => d.path).sort()) === JSON.stringify(files.map(f => 'Cedar Park Fields/' + f[0]).sort()), cedar.length);
      ok('no uploading row is left', await uploading() === 0);
      ok('no page errors', p.errors.length === 0, p.errors);
      await p.context().close();
    });

    // ── The destination deleted mid-run ──────────────────────────────────
    await part('The destination deleted mid-run', async () => {
      const r = await api(PAVE.token, 'POST', {}, { action: 'folder_create', name: 'Dest Fields', parentId: null, visibility: 'division', division: 'paving', minLevel: 'basic' });
      ok('a folder "Dest Fields" made', r.status === 201 && r.body.folder && r.body.folder.id, JSON.stringify(r.body));
      const destId = Number(r.body.folder.id);
      const dir = writeTree(path.join(TMP, 'loose'), Array.from({ length: 8 }, (x, i) => ['Loose ' + (i + 1) + '.txt', textFile(200 + i)]));
      const p = await open(PAVE.token);
      await openFolder(p, destId);
      const L = await ready(p, fs.readdirSync(dir).map(f => path.join(dir, f)), '#libDirFiles');
      ok('the ready step: "8 files (…) go into “Dest Fields”."', /^8 files \(.+\) go into \u201cDest Fields\u201d\.$/.test(L[0]), L[0]);
      GATE.fn = c => c.kind === 'POST start';
      await p.click('#libDirGo');
      for (let i = 0; i < 100 && GATE.held.length === 0; i++) await sleep(100);
      ok('the first start is on its way', GATE.held.length > 0);
      const d = await api(PAVE.token, 'POST', {}, { action: 'folder_delete', id: destId });
      ok('meanwhile the folder is deleted (it is still empty)', d.status === 200, d.status + ' ' + JSON.stringify(d.body));
      releaseAll();
      await waitDone(p);
      const sum = await lines(p, '#libRunDone');
      ok('the run stops with the library\u2019s sentence', /^The upload stopped: /.test(sum[0]), sum);
      const docs = await docsOf();
      ok('no document of the run, and no uploading row', !docs.some(x => /^Loose \d+\.txt$/.test(x.filename)) && await uploading() === 0);
      ok('no page errors', p.errors.length === 0, p.errors);
      await p.context().close();
    });

    // ── A file edited between the check and its send ─────────────────────
    await part('A file edited on disk between the check and its send', async () => {
      const files = ['a', 'b', 'c', 'd'].map((x, i) => [x + '.txt', textFile(300 + i)]);
      const dir = writeTree(path.join(TMP, 'Elm Street Fields'), files);
      const p = await open(PAVE.token);
      await ready(p, dir);
      GATE.fn = c => c.kind === 'POST have';
      const c0 = CALLS.length;
      await p.click('#libDirGo');
      for (let i = 0; i < 100 && GATE.held.length === 0; i++) await sleep(100);
      ok('the check (have) is on its way: every file read and fingerprinted', GATE.held.length > 0);
      const b = path.join(dir, 'b.txt');
      const old = fs.readFileSync(b);
      fs.writeFileSync(b, Buffer.concat([old.subarray(0, old.length - 6), Buffer.from('EDITED', 'utf8')]));
      const later = new Date(Date.now() + 5000);
      fs.utimesSync(b, later, later);
      releaseAll();
      await waitDone(p);
      const sum = await lines(p, '#libRunDone');
      ok('"Added 3 of …" or "Added 3 files", and b.txt listed under what changed', /^Added 3 /.test(sum[0]) && await p.evaluate(() => {
        const g = Array.from(document.querySelectorAll('#libRunDone .lib-grp')).find(x => x.dataset.reason === 'changed');
        return Boolean(g) && /b\.txt/.test(g.textContent);
      }), sum);
      ok('b.txt was never started', !CALLS.slice(c0).some(c => c.kind === 'POST start' && c.body.filename === 'b.txt'));
      const { docs } = await pathsOf();
      ok('the other three are there; b.txt is not', JSON.stringify(docs.filter(d => d.path.startsWith('Elm Street Fields/')).map(d => d.filename).sort()) === JSON.stringify(['a.txt', 'c.txt', 'd.txt']));
      ok('no uploading row is left', await uploading() === 0);
      ok('no page errors', p.errors.length === 0, p.errors);
      await p.context().close();
    });

    // ── A folder_create whose answer is lost ─────────────────────────────
    // REGRESSION (verify, page 2): on a reused keep-alive connection Chromium
    // sends a POST whose connection dropped once more by itself, unseen by
    // the page: a second, empty folder of the same name, which "upload the
    // same folder again" then filled. On a fresh connection, a listing read
    // that failed once after the loss made the page create blind.
    await part('A folder_create whose connection drops after the folder is made', async () => {
      const dropFirstCreate = name => { let first = true; return c => c.kind === 'POST folder_create' && c.body.name === name && c.status === 201 && first && !(first = false); };
      const named = async name => (await foldersOf()).filter(f => f.name === name);
      const inIt = async f => (await docsOf()).filter(d => String(d.folder_id) === String(f.id)).length;
      const creates = (c0, name) => CALLS.slice(c0).filter(c => c.kind === 'POST folder_create' && c.body.name === name);
      // a) a reused connection: the browser's own resend.
      const dir = writeTree(path.join(TMP, 'Lost Answer'), [['A/One.txt', textFile(81)], ['A/Two.txt', textFile(82)], ['Three.txt', textFile(83)]]);
      const p = await open(PAVE.token);
      await ready(p, dir);
      const c0 = CALLS.length;
      INJECT.after = dropFirstCreate('Lost Answer');
      let sum;
      try { sum = await go(p); } finally { INJECT.after = null; }
      const lost = await named('Lost Answer');
      const sent = creates(c0, 'Lost Answer');
      const subA = lost.length === 1 ? (await foldersOf()).filter(f => f.name === 'A' && String(f.parent_id) === String(lost[0].id)) : [];
      ok('a reused connection (Chromium sends it again by itself): one \u201cLost Answer\u201d folder, all 3 files in it, every try with one createRef',
        lost.length === 1 && subA.length === 1 && await inIt(lost[0]) === 1 && await inIt(subA[0]) === 2 && sent.length >= 2 && sent[0].dropped && new Set(sent.map(c => c.body.createRef)).size === 1
          && /^[0-9a-f]{32}$/.test(sent[0].body.createRef) && /^Added 3 files/.test(sum[0]), { folders: lost.map(f => f.id), sent: sent.map(c => [c.status, c.dropped ? 'DROPPED' : '']), sum });
      await closeSummary(p);
      const d0 = (await docsOf()).length;
      await ready(p, dir);
      const sum2 = await go(p);
      ok('…the same folder again adds nothing', (await docsOf()).length === d0 && /already in these folders/.test(sum2[0]), sum2);
      ok('no uploading row is left', await uploading() === 0);
      await p.context().close();
      // b) fresh connections (the page sees the loss), and the listing read after it failing once.
      SERVE.close = true;
      try {
        const dir2 = writeTree(path.join(TMP, 'Fresh Twice'), [['One.txt', textFile(188)], ['Two.txt', textFile(189)]]);
        const p2 = await open(PAVE.token);
        await ready(p2, dir2);
        let failList = false;
        const drop = dropFirstCreate('Fresh Twice');
        INJECT.after = c => { if (drop(c)) { failList = true; return true; } return false; };
        INJECT.fn = c => { if (failList && c.kind === 'GET listing') { failList = false; return { status: 503, body: { error: 'The library could not be reached just now. Please try again.' } }; } return null; };
        const c1 = CALLS.length;
        let sum3;
        try { sum3 = await go(p2); } finally { INJECT.after = null; INJECT.fn = null; }
        const twice = await named('Fresh Twice');
        ok('fresh connections, the answer lost and the listing read after it failing once: one \u201cFresh Twice\u201d folder, both files in it',
          twice.length === 1 && await inIt(twice[0]) === 2 && CALLS.slice(c1).some(c => c.injected) && /^Added 2 files/.test(sum3[0]),
          { folders: twice.map(f => f.id), calls: CALLS.slice(c1).filter(c => c.kind === 'POST folder_create' || c.kind === 'GET listing').map(c => [c.kind, c.status, c.dropped ? 'DROPPED' : '', c.injected ? 'INJECTED' : '']), sum3 });
        ok('no page errors', p2.errors.length === 0, p2.errors);
        await p2.context().close();
      } finally { SERVE.close = false; }
    });

    // ── A start whose insert commits and whose answer is lost ────────────
    await part('A bridge fault that commits a start\u2019s insert and then throws', async () => {
      const files = ['North', 'South', 'East'].map((x, i) => [x + ' lot.txt', textFile(400 + i)]);
      const dir = writeTree(path.join(TMP, 'Birch Run Fields'), files);
      const p = await open(PAVE.token);
      await ready(p, dir);
      const c0 = CALLS.length, f0 = BRIDGE.faults;
      BRIDGE.fault = () => true;
      const sum = await go(p);
      ok('the fault happened once', BRIDGE.faults - f0 === 1);
      ok('"Added 3 files from “Birch Run Fields” to the library (1 new folder)."', sum[0] === 'Added 3 files from \u201cBirch Run Fields\u201d to the library (1 new folder).', sum);
      const starts = CALLS.slice(c0).filter(c => c.kind === 'POST start');
      const byRef = new Map();
      for (const c of starts) byRef.set(c.body.uploadRef, (byRef.get(c.body.uploadRef) || []).concat(c));
      const again = [...byRef.values()].find(v => v.length > 1);
      ok('the lost start was sent again with the same uploadRef, and answered with the same row', Boolean(again) && again[0].status >= 500
        && again.slice(1).some(c => c.status === 201), [...byRef.values()].map(v => v.map(c => c.status)));
      const { docs } = await pathsOf();
      const birch = docs.filter(d => d.path.startsWith('Birch Run Fields/'));
      ok('exactly one row each', birch.length === 3 && new Set(birch.map(d => d.filename)).size === 3, birch.map(d => d.filename));
      ok('no uploading row is left', await uploading() === 0);
      await p.context().close();
    });

    // ── 300 files, measured ──────────────────────────────────────────────
    await part('300 files in one run, measured', async () => {
      const files = Array.from({ length: 300 }, (x, i) => ['Block ' + String(1 + (i % 10)).padStart(2, '0') + '/Entry ' + String(i + 1).padStart(3, '0') + '.txt', textFile(1000 + i, 6)]);
      const dir = writeTree(path.join(TMP, 'Measure Run'), files);
      const p = await open(PAVE.token);
      const L = await ready(p, dir);
      ok('the ready step: 300 files in 11 folders', /^300 files in 11 folders /.test(L[0]), L[0]);
      const kinds0 = Object.assign({}, NET.kinds), db0 = NET.dbCount, ms0 = NET.dbMs, t0 = Date.now(), c0 = CALLS.length;
      BRIDGE.runMax = 0;
      const sum = await go(p, 300000);
      const wall = Date.now() - t0;
      ok('"Added 300 files from “Measure Run” to the library (11 new folders)."', sum[0] === 'Added 300 files from \u201cMeasure Run\u201d to the library (11 new folders).', sum);
      const { docs } = await pathsOf();
      ok('all 300 where they are on disk', docs.filter(d => d.path.startsWith('Measure Run/')).length === 300);
      ok('never more than 6 unfinished uploads of this run', BRIDGE.runMax > 0 && BRIDGE.runMax <= 6, BRIDGE.runMax);
      ok('no uploading row is left', await uploading() === 0);
      const by = {};
      for (const [k, v] of Object.entries(NET.kinds)) if (v - (kinds0[k] || 0) > 0) by[k] = v - (kinds0[k] || 0);
      const reqs = CALLS.length - c0;
      OUT.log(`    measured: ${reqs} requests ${JSON.stringify(by)}; ${NET.dbCount - db0} statements; ${Math.round(NET.dbMs - ms0)} ms in the database (local Postgres, not Neon); ${Math.round(wall / 1000)} s in all`);
      ok('the requests: 300 starts, 300 parts, 300 finishes, a have every 50 files at most, two listing reads',
        by['POST start'] === 300 && by['PUT part'] === 300 && by['POST finish'] === 300 && by['POST have'] <= 8 && by['GET listing'] === 2, by);
      ok('no page errors', p.errors.length === 0, p.errors);
      await p.context().close();
    });

    // ── Sizes and the login's cap ────────────────────────────────────────
    await part('Sizes and the login\u2019s cap', async () => {
      ok('no request over 4.5 MB (largest ' + (NET.reqMax / MB).toFixed(2) + ' MB)', NET.reqMax > 2 * MB && NET.reqMax < LIMIT, NET.reqMax);
      ok('no answer over 4.5 MB (largest ' + (NET.resMax / MB).toFixed(2) + ' MB)', NET.resMax < LIMIT, NET.resMax);
      ok('the login never above 8 unfinished uploads', Math.max(...BRIDGE.openMax.values()) <= 8, [...BRIDGE.openMax.entries()]);
      ok('no AI key was set', !process.env.ANTHROPIC_API_KEY);
    });
  } finally {
    releaseAll();
    await browser.close().catch(() => {});
    server.close();
    try { await clearCompany(); } catch (e) { OUT.log('  (clean-up: ' + e.message + ')'); }
    await pool.end().catch(() => {});
    fs.rmSync(TMP, { recursive: true, force: true });
  }
  OUT.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch(err => {
  OUT.log('  \u2717 the suite ran to the end  \u2014 ' + (err && err.stack ? err.stack : err));
  OUT.log('\n' + passed + ' passed, ' + (failed + 1) + ' failed');
  process.exit(1);
});
