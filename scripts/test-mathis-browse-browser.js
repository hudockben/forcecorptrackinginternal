#!/usr/bin/env node
'use strict';
/**
 * Mathis browses and finds folders and files by name — the chat half, in a
 * real browser, against the real handlers on a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/<a db named *test*> node scripts/test-mathis-browse-browser.js
 *      (schema applied: auth-schema.sql then neon-schema.sql; Chromium at
 *       PW_CHROMIUM or /opt/pw-browsers/chromium; skips when playwright or
 *       Chromium is missing). SHOTS=<folder> also saves preview pictures, at
 *       twice the pixels, each under a red "PREVIEW — STAND-IN DATA, NOT
 *       DATAWATCH" banner.
 *
 * The owner's words: "get mathis to browse the folder & file tree, doesnt
 * make sense it can read text but not find the folder or file".
 *
 * What it holds the pages to:
 *   - the console (mathis.html) and the floating panel of a job page both
 *     claim 'browse', and are offered browse_files and find_files;
 *   - asked what is in a folder, the stand-in model lists it and the folder's
 *     subfolders and files are drawn under the reply, with the folder's path;
 *     asked for a folder or a file by name, what was found is drawn with each
 *     one's path, type, size, page count, who uploaded it and when;
 *   - a library file opens the library's way (Preview, Download: the
 *     library's own parts), a job file the Documents tab's way (Preview,
 *     Open: /api/document-download), and only what this login may open is
 *     ever drawn;
 *   - a library search lists a scan with no text found by its title;
 *   - every name is text (a name holding markup stays text), nothing is
 *     purple, and nothing is drawn but what was asked;
 *   - an older widget (the base commit's) sent a 'browse' list draws nothing
 *     for it, shows the answer, and throws nothing, and never asks to open a
 *     folder in the list;
 *   - the owner's "Open in the list": a folder row (a library folder, a job's
 *     Documents folder, a job, a division's place, General / Non-Job) is a
 *     button; tapped, it opens right there, under the row, and tapped again it
 *     folds. The page asks GET /api/ai/mathis-browse with the item's id and
 *     nothing else; no question goes to Mathis and no model is asked. A cut
 *     listing ends in "Show more", which loads the next part in place, asked
 *     for by the sealed `after` its listing gave, so a photo trashed between
 *     the two presses passes no live one over and draws none twice; the last
 *     part a division can list says so where "Show more" was. Files
 *     in an opened folder open as the list's files do (library: Preview,
 *     Download; job: Preview, Open through /api/document-download). An id
 *     gone since the list was drawn says so and stays folded; a library that
 *     cannot be read at all just now says that, never "isn't available". By keyboard
 *     (a visible green ring), in the console and the floating panel, at a
 *     desk's 1366x768 and a phone's 390x844; never purple. A conversation
 *     reopened from History redraws as before: its words only;
 *   - the owner's "Only if nothing found": a library search whose passages
 *     matched draws no found-by-name list, and the model is not told of one;
 *     one where nothing matched still lists the files named so.
 *
 * Harness as scripts/test-mathis-files-browser.js: a local server serving the
 * repository's own pages and running api/ai/mathis.js (a stand-in model; the
 * SDK is replaced in-process and nothing reaches the network),
 * api/ai/mathis-module.js, api/ai/mathis-library.js, api/ai/mathis-browse.js,
 * api/documents.js and api/document-download.js in-process on this Postgres; object storage is an
 * in-memory S3. Company BRWBR; invented jobs, folders, files and people.
 */

let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
const fs     = require('fs');
const path   = require('path');
const http   = require('http');
const crypto = require('crypto');
const Module = require('module');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const CHROME = [process.env.PW_CHROMIUM, '/opt/pw-browsers/chromium', '/opt/pw-browsers/chromium-1194/chrome-linux/chrome']
  .find(p => p && fs.existsSync(p));
if (!CHROME) { console.log('no Chrome/Chromium on this box — skipping'); process.exit(0); }

const { Pool } = require('pg');
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'mathis-browse-browser-secret';
process.env.DATABASE_URL = 'postgresql://stub/neondb';
// The model is stubbed below; this placeholder only gets the handler past its
// "configured?" check. Nothing here reaches the network.
process.env.ANTHROPIC_API_KEY = 'sk-ant-test-stub';
process.env.S3_ENDPOINT = 'https://acct.r2.cloudflarestorage.com';
process.env.S3_BUCKET = 'fct-test';
process.env.S3_ACCESS_KEY_ID = 'test';
process.env.S3_SECRET_ACCESS_KEY = 'test';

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
const S3 = new Map();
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
  if (method === 'HEAD') { const o = S3.get(key); return o ? s3Res(200, { 'content-length': o.body.length, 'content-type': o.type }) : s3Res(404); }
  if (method === 'GET') { const o = S3.get(key); return o ? s3Res(200, { 'content-length': o.body.length }, o.body) : s3Res(404, {}, 'NoSuchKey'); }
  return s3Res(400);
};

// ── The stand-in model ──────────────────────────────────────────────────────
const sdkPath = require.resolve('@anthropic-ai/sdk');
const sent = [];
let model = null;
const ANSWER = 'Here is what I found.';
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
  return { text: (t && t.text) || 'I cannot list folders here.', stop: 'end_turn' };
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
const HANDLERS = {
  '/api/ai/mathis':          handler('api/ai/mathis.js'),
  '/api/ai/mathis-module':   handler('api/ai/mathis-module.js'),
  '/api/ai/mathis-library':  handler('api/ai/mathis-library.js'),
  '/api/ai/mathis-browse':   handler('api/ai/mathis-browse.js'),
  '/api/documents':          handler('api/documents.js'),
  '/api/document-download':  handler('api/document-download.js'),
};

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  \u2713 ' + l); }
  else   { failed++; console.log('  \u2717 ' + l + (d !== undefined && d !== '' ? '  \u2014 ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 1200) : '')); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);

// ── The company ─────────────────────────────────────────────────────────────
const CO = 'BRWBR';
const PEOPLE = {
  'sam.t': { name: 'Sam T.', roles: { turf: 'level3' } },
  'lee.k': { name: 'Lee K.', roles: { turf: 'level1' } },
};
const IDS = {}, TOKENS = {};
const LIB = {}, V = {};

async function cleanUp() {
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM document_links WHERE document_id IN (SELECT id FROM project_documents WHERE company_code = $1)', [CO]);
  await q('DELETE FROM document_audit_log WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM project_documents WHERE company_code = $1', [CO]);
  await q('DELETE FROM project_folders WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_messages WHERE thread_id IN (SELECT id FROM mathis_threads WHERE company_code = $1)', [CO]);
  await q('DELETE FROM mathis_threads WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_usage WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM mathis_gaps WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM mathis_library_docs WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_library_folders WHERE company_code = $1', [CO]);
  await q('DELETE FROM users WHERE company_code = $1', [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}

const PDF = (text, size) => {
  const base = Buffer.from(`%PDF-1.4\n% ${text}\n`);
  return Buffer.concat([base, Buffer.alloc(Math.max(0, size - base.length - 6), 0x30), Buffer.from('\n%%EOF')]);
};
let at = Date.parse('2026-12-01T15:00:00Z');
async function libFolder(owner, name, parent, o = {}) {
  return Number((await q(`INSERT INTO mathis_library_folders (company_code, parent_id, owner_id, owner_name, name, visibility, division, min_level)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [CO, parent || null, IDS[owner], PEOPLE[owner].name, name, o.visibility || 'company', o.division || null, o.minLevel || 'basic']))[0].id);
}
async function libDoc(owner, o) {
  const bytes = o.bytes;
  at += 3600000;
  const r = await q(`INSERT INTO mathis_library_docs (company_code, owner_id, owner_name, visibility, division, min_level, title, filename,
                       content_type, kind, size_bytes, sha256, part_count, status, text_chars, pages, folder_id, created_at, updated_at)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 1, $13, $14, $15, $16, $17, $17) RETURNING id`,
  [CO, IDS[owner], PEOPLE[owner].name, o.visibility || 'company', o.division || null, o.minLevel || 'basic', o.title || o.filename, o.filename,
    o.ct, o.kind, bytes.length, crypto.createHash('sha256').update(bytes).digest('hex'), o.status || 'ready', o.text ? o.text.length : 0,
    o.pages == null ? null : o.pages, o.folder || null, new Date(at).toISOString()]);
  const id = Number(r[0].id);
  await q('INSERT INTO mathis_library_parts (doc_id, company_code, part_no, bytes) VALUES ($1, $2, 0, $3)', [id, CO, bytes]);
  if (o.text) await q('INSERT INTO mathis_library_chunks (doc_id, company_code, chunk_no, page, body) VALUES ($1, $2, 0, 1, $3)', [id, CO, o.text]);
  return id;
}
let vSeq = 0;
async function vFolder(project, name, parent, o = {}) {
  const id = `bf-${++vSeq}-${crypto.randomBytes(3).toString('hex')}`;
  await q(`INSERT INTO project_folders (id, company_code, division, project_id, parent_id, name, kind, sort_order)
           VALUES ($1, $2, 'turf', $3, $4, $5, $6, $7)`, [id, CO, project, parent || null, name, o.kind || 'user', o.sort || 0]);
  return id;
}
async function vDoc(project, filename, folder, o = {}) {
  const id = `bd-${++vSeq}-${crypto.randomBytes(3).toString('hex')}`;
  const key = `${CO}/turf/${id}/${filename}`;
  at += 3600000;
  const bytes = o.bytes || PDF(filename, o.size || 120000);
  await q(`INSERT INTO project_documents (id, company_code, division, project_id, filename, content_type, size_bytes, storage_key, uploaded_by, uploaded_at)
           VALUES ($1, $2, 'turf', $3, $4, $5, $6, $7, $8, $9)`,
    [id, CO, project, filename, o.ct || 'application/pdf', bytes.length, key, o.by || 'sam.t', new Date(at).toISOString()]);
  if (folder) await q("INSERT INTO document_links (document_id, company_code, link_type, target_id) VALUES ($1, $2, 'folder', $3)", [id, CO, folder]);
  S3.set(key, { body: bytes, type: o.ct || 'application/pdf' });
  return id;
}
const HOSTILE = 'Survey <img src=x onerror="window.__pwned=1"> notes';

async function setUp() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Browse Browser Co', '{turf}')", [CO]);
  for (const [username, p] of Object.entries(PEOPLE)) {
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
                         VALUES ($1, $2, 'x', 'level1', $3, false) RETURNING id`, [username, CO, JSON.stringify(p.roles)]))[0].id;
    IDS[username] = id;
    TOKENS[username] = jwt.sign({ userId: id, username, name: p.name, companyCode: CO, role: 'level1', divisionRoles: p.roles }, process.env.JWT_SECRET);
  }
  const blob = (k, v) => q('INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb)', [`${CO}:${k}`, JSON.stringify(v)]);
  await blob('fct_projects_index', ['nf1']);
  await blob('fct_project_nf1', { id: 'nf1', 'project-name': 'Northfield Park', 'job-number': '24-101', bidItems: [] });

  // The library (invented): Specs > Turf specs and Archive; Quotes; Sam's private folder.
  LIB.specs  = await libFolder('sam.t', 'Specs');
  LIB.turf   = await libFolder('sam.t', 'Turf specs', LIB.specs, { visibility: 'division', division: 'turf' });
  LIB.arch   = await libFolder('sam.t', 'Archive', LIB.specs);
  LIB.quotes = await libFolder('sam.t', 'Quotes');
  LIB.priv   = await libFolder('sam.t', 'Sam private zq9', null, { visibility: 'private' });
  LIB.spec   = await libDoc('sam.t', { filename: 'Turf spec section 32 18 23.pdf', title: 'Turf spec section 32 18 23', ct: 'application/pdf', kind: 'pdf',
    bytes: PDF('turf spec', 2411520), text: 'Section 32 18 23: synthetic turf.', pages: 14, folder: LIB.specs });
  LIB.notes  = await libDoc('lee.k', { filename: 'Infill notes.txt', title: 'Infill notes', ct: 'text/plain', kind: 'txt',
    bytes: Buffer.from('Infill at 6 lb per square foot, brushed in two lifts.\n'), text: 'Infill at 6 lb per square foot, brushed in two lifts.', pages: 1, folder: LIB.specs });
  LIB.quote  = await libDoc('sam.t', { filename: 'Quote Acme 2026.pdf', title: 'Quote Acme 2026', ct: 'application/pdf', kind: 'pdf',
    bytes: PDF('quote', 180000), text: 'Acme quote.', pages: 2, folder: LIB.quotes });
  LIB.scan   = await libDoc('lee.k', { filename: 'county-permit.pdf', title: 'Permit scan', ct: 'application/pdf', kind: 'pdf',
    bytes: PDF('scan', 400000), status: 'no_text', pages: 3 });
  LIB.hostile = await libDoc('sam.t', { filename: 'survey.txt', title: HOSTILE, ct: 'text/plain', kind: 'txt', bytes: Buffer.from('survey\n'), text: 'survey', folder: LIB.quotes });
  LIB.secret = await libDoc('sam.t', { filename: 'zq9 private spec.txt', title: 'Private spec zq9', ct: 'text/plain', kind: 'txt',
    bytes: Buffer.from('private\n'), text: 'private', visibility: 'private', folder: LIB.priv });

  // The Documents tab of Northfield Park: Specs > Turf spec sheets.
  V.specs  = await vFolder('nf1', 'Specs', null, { kind: 'fixed', sort: 1 });
  V.sheets = await vFolder('nf1', 'Turf spec sheets', V.specs);
  V.quotes = await vFolder('nf1', 'Quotes', null, { kind: 'fixed', sort: 2 });
  V.pdf    = await vDoc('nf1', 'Turf spec section 32 18 23.pdf', V.sheets, { size: 2411520, by: 'sam.t' });
  V.txt    = await vDoc('nf1', 'Turf spec notes.txt', V.specs, { ct: 'text/plain', bytes: Buffer.from('Turf spec notes: groom weekly.\n'), by: 'lee.k' });

  // For the review's fixes: a photo folder longer than one listing, a file
  // named exactly "Spec", the General / Non-Job files, and seven drawings
  // with no text, all named alike.
  V.photos = await vFolder('nf1', 'Daily photos', null, { sort: 3 });
  V.imgs = [];
  for (let i = 1; i <= 5; i++) V.imgs.push(await vDoc('nf1', `IMG_000${i}.jpg`, V.photos, { ct: 'image/jpeg', size: 812000, by: 'lee.k' }));
  V.exact  = await vDoc('nf1', 'Spec.pdf', V.quotes, { by: 'lee.k' });
  V.office = await vFolder(null, 'Office', null, { kind: 'fixed' });
  LIB.grading = await libFolder('sam.t', 'Grading plans');
  for (let i = 0; i < 7; i++) {
    await libDoc('lee.k', { filename: `gradeplan-${i}.pdf`, title: `Gradeplan sheet ${i}`, ct: 'application/pdf', kind: 'pdf',
      bytes: PDF('gradeplan', 90000), status: 'no_text', pages: 1, folder: LIB.grading });
  }

  // For "Open in the list": a file in each of Specs' subfolders, a library
  // folder that goes before it is tapped, and a job folder of 55 photos (one
  // server listing is 50).
  LIB.chart  = await libDoc('sam.t', { filename: 'Infill depth chart.txt', title: 'Infill depth chart', ct: 'text/plain', kind: 'txt',
    bytes: Buffer.from('Infill depth: 2.25 in at the goal mouths.\n'), text: 'Infill depth: 2.25 in at the goal mouths.', pages: 1, folder: LIB.turf });
  LIB.oldTab = await libDoc('lee.k', { filename: 'Old bid tab 2019.pdf', title: 'Old bid tab 2019', ct: 'application/pdf', kind: 'pdf',
    bytes: PDF('old bid tab', 64000), text: 'Bid tab, 2019.', pages: 1, folder: LIB.arch });
  LIB.gone   = await libFolder('sam.t', 'Old drawings zq5');
  V.site = await vFolder('nf1', 'Site photos', null, { sort: 4 });
  V.siteImgs = [];
  for (let i = 1; i <= 55; i++) V.siteImgs.push(await vDoc('nf1', `SITE_${String(i).padStart(4, '0')}.jpg`, V.site, { ct: 'image/jpeg', size: 4000, by: 'lee.k' }));
}

// ── The server: the repository's pages, and the handlers in-process ────────
const st = { calls: [] };
// A job page's head: on a phone it is laid out at the phone's width, as the
// real pages are (their own viewport tag).
const floatPage = src => '<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Turf</title>' +
  `<script>const DIVISION = 'turf';</script><script src="${src}" defer></script></head><body style="font-family:system-ui;background:#0f1115;color:#e0e0e0">` +
  '<h1 style="margin:24px">Turf Management</h1></body></html>';
const TYPES = { '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };
let OLD_WIDGET = null;
try { OLD_WIDGET = execFileSync('git', ['show', 'b6773748:mathis.js'], { cwd: ROOT, maxBuffer: 64 * 1024 * 1024 }).toString('utf8'); } catch { OLD_WIDGET = null; }
function readBody(req) {
  return new Promise(resolve => {
    let s = '';
    req.on('data', d => { s += d; });
    req.on('end', () => resolve(s));
    req.on('error', () => resolve(s));
  });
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
    // The older widget's page: its question is sent as if it claimed 'browse',
    // so the server sends it a list it does not know how to draw.
    if (from === '/old.html' && p === '/api/ai/mathis' && Array.isArray(body.renders)) body.renders = body.renders.concat(['browse']);
    const call = { method: req.method, path: p, query: Object.fromEntries(u.searchParams), body, from, at: Date.now(), status: null, out: null };
    st.calls.push(call);
    const send = (code, o) => { call.status = code; call.out = o; res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    const h = HANDLERS[p];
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
  if (p === '/float.html') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(floatPage('mathis.js')); }
  if (p === '/old.html') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(floatPage('/old/mathis.js')); }
  if (p === '/old/mathis.js') { res.writeHead(OLD_WIDGET ? 200 : 404, { 'Content-Type': 'text/javascript' }); return res.end(OLD_WIDGET || ''); }
  const f = path.join(ROOT, decodeURIComponent(p === '/' ? '/index.html' : p));
  if (!f.startsWith(ROOT + path.sep) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream' });
  res.end(fs.readFileSync(f));
});
const BASE = new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));
const asks = () => st.calls.filter(c => c.path === '/api/ai/mathis' && c.method === 'POST');

// ── Browser helpers ─────────────────────────────────────────────────────────
const EXPECTED = /Failed to load resource: the server responded with a status of (400|403|404|409|429|503)/;
const SHOTS = process.env.SHOTS ? path.resolve(process.env.SHOTS) : null;
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
const SAVED = [];
let browser;
function userFor(name) {
  const p = PEOPLE[name];
  return { id: IDS[name], username: name, name: p.name, role: 'level1', companyCode: CO, divisionRoles: p.roles, allowedDivisions: Object.keys(p.roles) };
}
function watchErrors(page) {
  page.errors = [];
  page.on('pageerror', e => page.errors.push('pageerror: ' + e.message));
  page.on('console', m => { if (m.type() === 'error' && !EXPECTED.test(m.text())) page.errors.push('console: ' + m.text()); });
}
// The pages' clock stands in December 2026, the month of the fixture's
// uploads, so "uploaded by you, Dec N" is a date of the year on screen on any
// real date (browseDate adds the year only to another year's date). Only the
// page's clock is fixed: the server, the database and the cards' 30 minutes
// keep real time.
const PAGE_NOW = new Date('2026-12-15T15:00:00Z');
async function newContext(o = {}) {
  const ctx = await browser.newContext(Object.assign({ viewport: o.viewport || { width: 1440, height: 1000 }, deviceScaleFactor: SHOTS ? 2 : 1 },
    o.phone ? { isMobile: true, hasTouch: true } : {}, o.timezoneId ? { timezoneId: o.timezoneId } : {}));
  await ctx.clock.install({ time: o.pageNow || PAGE_NOW });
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
async function fresh(page) {
  await page.waitForFunction(() => !window.Mathis.busy(), null, { timeout: 20000 });
  await page.evaluate(() => window.Mathis.newThread());
  await page.waitForTimeout(100);
}
async function openConsole(user, o = {}) {
  const ctx = o.ctx || await newContext(o);
  const page = await newPage(ctx, user);
  await page.goto((await BASE) + '/mathis.html');
  await page.waitForFunction(() => window.Mathis && typeof window.Mathis.ask === 'function', null, { timeout: 15000 });
  await page.waitForTimeout(300);
  await fresh(page);
  return { ctx, page };
}
async function openFloat(user, pathName = '/float.html', o = {}) {
  const ctx = o.ctx || await newContext(o);
  const page = await newPage(ctx, user, { division: 'turf' });
  await page.goto((await BASE) + pathName);
  await page.waitForFunction(() => window.Mathis && typeof window.Mathis.ask === 'function', null, { timeout: 15000 });
  await page.waitForTimeout(200);
  return { ctx, page };
}
async function ask(page, text) {
  const ok_ = await page.evaluate(t => window.Mathis.ask(t), text);
  if (!ok_) throw new Error('the widget did not take the question: ' + text);
  await page.waitForFunction(() => !window.Mathis.busy(), null, { timeout: 20000 });
  await page.waitForTimeout(300);
}
// The last list drawn under a reply, as the user sees it.
function figure(page, sel = '.mathis-browse') {
  return page.evaluate(s => {
    const els = [...document.querySelectorAll('#mathis-log ' + s)];
    const el = els[els.length - 1];
    if (!el) return null;
    const cap = el.querySelector('.mathis-q-cap');
    return {
      count: els.length,
      cap: cap ? (cap.querySelector('b') || {}).textContent : null,
      capNote: cap && cap.querySelector('.mathis-note') ? cap.querySelector('.mathis-note').textContent : null,
      text: el.textContent,
      rows: [...el.querySelectorAll('li')].map(li => ({
        cls: li.className,
        t: (li.querySelector('.mathis-src-t') || {}).textContent || '',
        note: (li.querySelector('.mathis-note') || {}).textContent || '',
        buttons: [...li.querySelectorAll('button')].map(b => b.textContent),
      })),
      markup: el.querySelectorAll('img,script,iframe').length,
      notes: [...el.querySelectorAll(':scope > .mathis-note')].map(n => n.textContent),
    };
  }, sel);
}
// Every colour drawn in the list: none purple.
function purples(page, sel) {
  return page.evaluate(s => {
    const hue = (r, g, b) => {
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
      if (d < 30) return null;
      let h;
      if (mx === r) h = ((g - b) / d) % 6; else if (mx === g) h = (b - r) / d + 2; else h = (r - g) / d + 4;
      return (h * 60 + 360) % 360;
    };
    const out = [];
    const root = [...document.querySelectorAll(s)].pop();
    if (!root) return ['no list'];
    for (const el of [root, ...root.querySelectorAll('*')]) {
      const cs = getComputedStyle(el);
      for (const k of ['color', 'backgroundColor', 'borderLeftColor', 'borderTopColor', 'outlineColor']) {
        const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?/.exec(cs[k]);
        if (!m || (m[4] != null && Number(m[4]) === 0)) continue;
        const h = hue(Number(m[1]), Number(m[2]), Number(m[3]));
        if (h != null && h >= 255 && h <= 330) out.push(`${el.className || el.tagName} ${k} ${cs[k]}`);
      }
    }
    return out;
  }, sel);
}
const BANNER = 'PREVIEW \u2014 STAND-IN DATA, NOT DATAWATCH';
async function shot(page, name, locator) {
  if (!SHOTS) return;
  try {
    if (locator) await locator.evaluate(el => el.scrollIntoView({ block: 'center' }));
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
    const file = path.join(SHOTS, name + '.png');
    await page.screenshot({ path: file });
    SAVED.push(file);
    await page.evaluate(() => { const b = document.getElementById('__preview_banner'); if (b) b.remove(); });
  } catch (e) { console.log('    (shot ' + name + ' failed: ' + e.message + ')'); }
}
async function noErrors(page, what) { ok(`${what}: no script errors`, page.errors.length === 0, page.errors); }
async function section(name, fn) {
  console.log('\n\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550 ' + name + ' \u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550');
  try { await fn(); }
  catch (e) { ok(name + ' ran to the end', false, (e.stack || e.message).split('\n').slice(0, 6).join(' | ')); }
}

// ── "Open in the list": helpers ─────────────────────────────────────────────
const reEsc = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// A folder row's button in the last list drawn (or a nested one, by name).
function opener(page, name, nth = 0, sel = '#mathis-log .mathis-browse') {
  return page.locator(sel).last().locator('button.mathis-browse-open')
    .filter({ has: page.locator('.mathis-src-t', { hasText: new RegExp('^' + reEsc(name) + '$') }) }).nth(nth);
}
// Until no row of the list is still loading.
async function settle(page) {
  await page.waitForFunction(() => !document.querySelector('#mathis-log .mathis-browse [aria-busy]'), null, { timeout: 10000 }).catch(() => {});
  await page.waitForTimeout(150);
}
async function settleMore(page) { await settle(page); }
// What a folder row opened, as the user sees it.
function opened(page, name, nth = 0, sel = '#mathis-log .mathis-browse') {
  return page.evaluate(({ name, nth, sel }) => {
    const root = [...document.querySelectorAll(sel)].pop();
    if (!root) return null;
    const btn = [...root.querySelectorAll('button.mathis-browse-open')].filter(b => (b.querySelector('.mathis-src-t') || {}).textContent === name)[nth];
    if (!btn) return { missing: true };
    const li = btn.parentElement;
    const sub = [...li.children].find(c => c.classList.contains('mathis-browse-sub')) || null;
    const ol = sub && sub.querySelector(':scope > ol');
    const msg = li.querySelector(':scope > .mathis-browse-msg');
    return {
      expanded: btn.getAttribute('aria-expanded'), controls: btn.getAttribute('aria-controls'),
      isOpen: li.classList.contains('is-open'), subId: sub ? sub.id : null,
      controlsSub: Boolean(sub && btn.getAttribute('aria-controls') === sub.id && document.getElementById(sub.id) === sub),
      rows: ol ? [...ol.children].map(r => ({
        kind: r.getAttribute('data-kind'), cls: r.className,
        t: (r.querySelector('.mathis-src-t') || {}).textContent || '',
        note: (r.querySelector('.mathis-note') || {}).textContent || '',
        opener: Boolean(r.querySelector(':scope > button.mathis-browse-open')),
        buttons: [...r.querySelectorAll(':scope > .mathis-acts > button, :scope > button.mathis-browse-morebtn')].map(b => b.textContent),
      })) : [],
      empty: sub && !ol ? (sub.querySelector('.mathis-note') || {}).textContent : null,
      msg: msg ? msg.textContent : null,
    };
  }, { name, nth, sel });
}
// The words of the last tool result the stand-in model was sent.
function toolResultText() {
  for (let i = sent.length - 1; i >= 0; i--) {
    const msgs = sent[i].messages || [];
    const last = msgs[msgs.length - 1];
    const parts = last && Array.isArray(last.content) ? last.content : [];
    const tr = parts.filter(x => x && x.type === 'tool_result');
    if (tr.length) return JSON.stringify(tr);
  }
  return '';
}
// The focused element: what it is, and the ring drawn round it.
function focusRing(page) {
  return page.evaluate(() => {
    const e = document.activeElement;
    if (!e) return null;
    const cs = getComputedStyle(e);
    return { cls: e.className, t: (e.querySelector && e.querySelector('.mathis-src-t') || {}).textContent || e.textContent,
      visible: e.matches(':focus-visible'), style: cs.outlineStyle, width: cs.outlineWidth, color: cs.outlineColor };
  });
}
// Rows of the last list that reach past the conversation's own width, and
// whether the page scrolls sideways.
function overflow(page) {
  return page.evaluate(() => {
    const log = document.getElementById('mathis-log');
    const root = [...document.querySelectorAll('#mathis-log .mathis-browse')].pop();
    if (!log || !root) return ['no list'];
    const lr = log.getBoundingClientRect();
    const out = [...root.querySelectorAll('li, button')].filter(el => {
      const r = el.getBoundingClientRect();
      return r.width && (r.right > lr.right + 1 || r.left < lr.left - 1);
    }).map(el => el.className + ' ' + Math.round(el.getBoundingClientRect().right) + '>' + Math.round(lr.right));
    if (document.documentElement.scrollWidth > window.innerWidth + 1) out.push('page scrolls sideways ' + document.documentElement.scrollWidth);
    return out;
  });
}
const browseCalls = from => st.calls.slice(from).filter(c => c.path === '/api/ai/mathis-browse');

// The call the model was last handed for a listing's next part (more_with):
// the stand-in asks for "the next ones" with it, as it is told to.
function lastMoreWith() {
  for (let i = sent.length - 1; i >= 0; i--) {
    for (const m of (sent[i].messages || []).slice().reverse()) {
      for (const tr of (Array.isArray(m.content) ? m.content : []).filter(x => x && x.type === 'tool_result')) {
        for (const b of Array.isArray(tr.content) ? tr.content : []) {
          let f = null;
          try { f = JSON.parse(b && b.text); } catch { f = null; }
          if (f && typeof f.more_with === 'string') return JSON.parse(f.more_with.replace(/^browse_files /, ''));
        }
      }
    }
  }
  return null;
}
// The stand-in's choices: the words asked pick the tool.
function plan(words, offered) {
  const w = words.toLowerCase();
  if (/next daily photos/.test(w)) return { tool: 'browse_files', input: lastMoreWith() || { where: 'job_documents', folder_id: V.photos, limit: 3 } };
  if (/daily photos/.test(w)) return { tool: 'browse_files', input: { where: 'job_documents', folder_id: V.photos, limit: 3 } };
  if (/turf places/.test(w)) return { tool: 'browse_files', input: { where: 'job_documents', division: 'turf' } };
  if (/gradeplan/.test(w)) return { tool: 'search_library', input: { query: 'gradeplan' } };
  if (/quote acme/.test(w)) return { tool: 'search_library', input: { query: 'quote' } };
  if (/the spec file/.test(w)) return { tool: 'find_files', input: { name: 'spec', what: 'files', limit: 3 } };
  if (/what.?s in the library/.test(w)) return { tool: 'browse_files', input: { where: 'library' } };
  if (/in the specs folder/.test(w) && /northfield/.test(w)) return { tool: 'browse_files', input: { where: 'job_documents', folder_id: V.specs } };
  if (/in the specs folder/.test(w)) return { tool: 'browse_files', input: { where: 'library', folder_id: String(LIB.specs) } };
  if (/quotes folder/.test(w)) return { tool: 'find_files', input: { name: 'quotes', what: 'folders' } };
  if (/turf spec/.test(w)) return { tool: 'find_files', input: { name: 'turf spec' } };
  if (/survey/.test(w)) return { tool: 'find_files', input: { name: 'survey', where: 'library' } };
  if (/private/.test(w)) return { tool: 'find_files', input: { name: 'private spec' } };
  if (/permit/.test(w)) return { tool: 'search_library', input: { query: 'permit' } };
  return null;
}

// ═════════════════════════════════════════════════════════════════════════
// The same upload (1 December 2026) seen in January 2027 carries its year.
async function lastYearUpload() {
  const { ctx, page } = await openConsole('sam.t', { pageNow: new Date('2027-01-05T15:00:00Z'), timezoneId: 'America/New_York' });
  model = plan;
  await ask(page, "What's in the Specs folder?");
  const f = await figure(page);
  const spec = f && f.rows.find(r => r.t === 'Turf spec section 32 18 23');
  ok('a file uploaded last year: "uploaded by you, Dec 1, 2026"', spec && /^PDF \u00b7 2\.3 MB \u00b7 14 pages \u00b7 uploaded by you, Dec 1, 2026$/.test(spec.note), spec);
  await noErrors(page, 'console in January');
  await ctx.close();
}

async function consoleBrowse() {
  const { ctx, page } = await openConsole('sam.t');
  model = plan;
  const a0 = asks().length;
  await ask(page, "What's in the Specs folder?");
  const a = asks().slice(a0)[0];
  ok('the console claims \'browse\' with every question', a && Array.isArray(a.body.renders) && a.body.renders.includes('browse'), a && a.body.renders);
  const offered = (sent[sent.length - 2] && sent[sent.length - 2].tools || []).map(t => t.name);
  ok('  and is offered browse_files and find_files', offered.includes('browse_files') && offered.includes('find_files'), offered);
  const f = await figure(page);
  ok('the folder\'s contents are drawn under the reply: "Library", its path Library \u203a Specs',
    f && f.count === 1 && f.cap === 'Library' && f.capNote === 'Library \u203a Specs', f);
  ok('  its subfolders first, each marked a folder, then its files', f && flat(f.rows.map(r => r.t)) === flat(['Archive', 'Turf specs', 'Infill notes', 'Turf spec section 32 18 23'])
    && f.rows.slice(0, 2).every(r => /mathis-browse-folder/.test(r.cls) && r.note === 'Folder'), f && f.rows);
  const spec = f && f.rows.find(r => r.t === 'Turf spec section 32 18 23');
  ok('  a file: its type, size, page count, who uploaded it and when', spec && /^PDF \u00b7 2\.3 MB \u00b7 14 pages \u00b7 uploaded by you, Dec \d+$/.test(spec.note), spec);
  ok('  a library file opens the library\'s way: Preview and Download', spec && flat(spec.buttons) === flat(['Preview', 'Download']), spec);
  const notes = f && f.rows.find(r => r.t === 'Infill notes');
  ok('  another\'s file says who uploaded it', notes && /Text \u00b7 \d+ B \u00b7 1 page \u00b7 uploaded by Lee K\./.test(notes.note), notes);
  const answer = await page.evaluate(() => { const els = [...document.querySelectorAll('#mathis-log .mathis-msg.ai, #mathis-log .mathis-msg.bot, #mathis-log .mathis-msg')]; return els.map(e => e.textContent).join('|'); });
  ok('  under the answer', answer.includes(ANSWER), answer.slice(0, 300));
  ok('  nothing purple in it', (await purples(page, '#mathis-log .mathis-browse')).length === 0, await purples(page, '#mathis-log .mathis-browse'));
  await shot(page, 'console-folder-listing', page.locator('#mathis-log .mathis-browse').last());

  // Download: the library's own parts.
  const d0 = st.calls.length;
  const dl = page.waitForEvent('download', { timeout: 8000 }).catch(() => null);
  await page.locator('#mathis-log .mathis-browse').last().locator('li', { hasText: 'Turf spec section 32 18 23' }).locator('button', { hasText: 'Download' }).click();
  const got = await dl;
  const libCalls = st.calls.slice(d0).filter(c => c.path === '/api/ai/mathis-library');
  ok('Download fetches the file from the library, as the library\'s own Download does', libCalls.some(c => c.query.id === String(LIB.spec) && c.query.part === '0') && Boolean(got),
    libCalls.map(c => c.query));
  // Preview: the reader, on the library copy.
  await page.locator('#mathis-log .mathis-browse').last().locator('li', { hasText: 'Infill notes' }).locator('button', { hasText: 'Preview' }).click();
  await page.waitForSelector('.mpv-root', { timeout: 8000 }).catch(() => {});
  await page.waitForFunction(() => /Infill at 6 lb/.test((document.querySelector('.mpv-root') || {}).textContent || ''), null, { timeout: 8000 }).catch(() => {});
  const pv = await page.evaluate(() => { const r = document.querySelector('.mpv-root'); return r ? r.textContent : null; });
  ok('Preview opens the reader on the library copy', pv && /Infill at 6 lb per square foot/.test(pv), pv && pv.slice(0, 300));
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.mpv-root'), null, { timeout: 6000 }).catch(() => {});

  // Find a folder by name.
  await ask(page, 'Find the quotes folder');
  const g = await figure(page);
  ok('folders found by name, in both trees: "Named like \u201cquotes\u201d", each folder and where it is', g && g.cap === 'Named like \u201cquotes\u201d'
    && g.capNote === '2 folders' && flat(g.rows.map(r => [r.t, r.note])) === flat([['Quotes', 'Folder \u00b7 in Library'],
      ['Quotes', 'Folder \u00b7 in Turf Management \u203a Northfield Park']]), g);
  // Find a file by name: the library's and the job's.
  await ask(page, 'Where is the turf spec?');
  const h = await figure(page);
  const lib = h && h.rows.find(r => r.t === 'Turf spec section 32 18 23');
  const job = h && h.rows.find(r => r.t === 'Turf spec section 32 18 23.pdf');
  ok('files found by name: the library\'s and the job\'s, each with its path', lib && job && /in Library \u203a Specs$/.test(lib.note)
    && /in Turf Management \u203a Northfield Park \u203a Specs \u203a Turf spec sheets$/.test(job.note), h);
  ok('  the folders named so too', h && h.rows.some(r => r.t === 'Turf specs' && r.note === 'Folder \u00b7 in Library \u203a Specs')
    && h.rows.some(r => r.t === 'Turf spec sheets' && r.note === 'Folder \u00b7 in Turf Management \u203a Northfield Park \u203a Specs'), h && h.rows);
  ok('  a job file opens the Documents tab\'s way: Preview and Open', job && flat(job.buttons) === flat(['Preview', 'Open']), job);
  // sam.t uploaded it: "you", as on the library's files in the same list.
  ok('  and was uploaded by "you", as the library\'s own files in the same list say', job && /uploaded by you/.test(job.note) && !/sam\.t/.test(job.note)
    && lib && /uploaded by you/.test(lib.note), [job, lib]);
  ok('  nothing purple in it', (await purples(page, '#mathis-log .mathis-browse')).length === 0, await purples(page, '#mathis-log .mathis-browse'));
  await shot(page, 'console-find-by-name', page.locator('#mathis-log .mathis-browse').last());
  const o0 = st.calls.length;
  const popup = ctx.waitForEvent('page', { timeout: 8000 }).catch(() => null);
  await page.locator('#mathis-log .mathis-browse').last().locator('li', { hasText: 'Turf spec section 32 18 23.pdf' }).locator('button', { hasText: 'Open' }).click();
  const tab = await popup;
  await sleep(600);
  const dlc = st.calls.slice(o0).find(c => c.path === '/api/document-download');
  ok('Open asks /api/document-download for that file, as the Documents tab does', dlc && dlc.query.division === 'turf' && dlc.query.id === V.pdf && dlc.status === 200,
    dlc ? [dlc.query, dlc.status] : st.calls.slice(o0).map(c => c.path));
  ok('  in a tab of its own', Boolean(tab));
  if (tab) await tab.close().catch(() => {});

  // A job's folder.
  await ask(page, "What's in the Specs folder on Northfield?");
  const j = await figure(page);
  ok('a job\'s folder: "Job documents", path Turf Management \u203a Northfield Park \u203a Specs', j && j.cap === 'Job documents'
    && j.capNote === 'Turf Management \u203a Northfield Park \u203a Specs' && flat(j.rows.map(r => r.t)) === flat(['Turf spec sheets', 'Turf spec notes.txt']), j);

  // A name holding markup stays text.
  await ask(page, 'Find the survey');
  const s = await figure(page);
  ok('a name holding markup is shown as text, never run', s && s.rows.some(r => r.t === HOSTILE) && s.markup === 0
    && await page.evaluate(() => typeof window.__pwned === 'undefined'), s);

  // A scan with no text, found by a library search by its title.
  await ask(page, 'Find the permit');
  const lf = await figure(page, '.mathis-src');
  ok('a library search lists a scan with no text found by its title, with Download', lf && /Named like \u201cpermit\u201d/.test(lf.text)
    && lf.rows.some(r => r.t === 'Permit scan' && /no text read from it/.test(r.note) && r.buttons.includes('Download'))
    && !/Nothing in the library that you can open matched/.test(lf.text), lf);
  const permitNames = await page.evaluate(() => { const l = [...document.querySelectorAll('#mathis-log .mathis-src')].pop(); return l ? l.querySelectorAll('.mathis-names-cap').length : -1; });
  ok('  no passage matched "permit", so the files named so are listed (Only if nothing found)', permitNames === 1, permitNames);
  ok('  and the model was told of them', /by title or file name/i.test(toolResultText()), toolResultText().slice(0, 400));
  await noErrors(page, 'console');
  await ctx.close();
}

// The review's fixes, as the user sees them.
async function reviewFixes() {
  const { ctx, page } = await openConsole('sam.t');
  model = plan;
  // A folder longer than one listing: cut, said so, and the next ones listed when asked.
  await ask(page, "What's in the daily photos folder on Northfield?");
  const a = await figure(page);
  const aFiles = a ? a.rows.filter(r => /mathis-browse-file/.test(r.cls)) : [];
  ok('a folder cut at 3 of its 5 files: three listed, then a "Show more" row (no "ask for the next ones" note)',
    a && a.rows.length === 4 && aFiles.length === 3 && /mathis-browse-more/.test(a.rows[3].cls) && flat(a.rows[3].buttons) === flat(['Show more'])
      && a.notes.length === 0 && !/narrower folder|Ask for the next ones/.test(a.text), a);
  await shot(page, 'console-show-more', page.locator('#mathis-log .mathis-browse').last());
  // "Show more": the next part, in place, with no question to Mathis.
  const m0 = st.calls.length, k0 = asks().length, s0 = sent.length;
  await page.locator('#mathis-log .mathis-browse').last().locator('button.mathis-browse-morebtn').click();
  await settleMore(page);
  const a2 = await figure(page);
  const mc = st.calls.slice(m0).filter(c => c.path === '/api/ai/mathis-browse');
  const a2Files = a2 ? a2.rows.filter(r => /mathis-browse-file/.test(r.cls)) : [];
  ok('Show more loads the other two in place, under the three, and its row goes',
    a2 && a2.count === a.count && a2Files.length === 5 && !a2.rows.some(r => /mathis-browse-more/.test(r.cls))
      && flat(a2Files.slice(0, 3).map(r => r.t)) === flat(aFiles.map(r => r.t))
      && flat(a2Files.map(r => r.t).sort()) === flat(['IMG_0001.jpg', 'IMG_0002.jpg', 'IMG_0003.jpg', 'IMG_0004.jpg', 'IMG_0005.jpg']), a2);
  ok('  the page asked /api/ai/mathis-browse for the folder from just after where it was cut (the digest\'s sealed after), and nothing else (200)',
    mc.length === 1 && mc[0].method === 'GET' && flat(Object.keys(mc[0].query)) === flat(['where', 'folder', 'after'])
      && mc[0].query.where === 'job_documents' && mc[0].query.folder === V.photos && /^[A-Za-z0-9_-]{20,}$/.test(mc[0].query.after)
      && !/IMG|jpg|photos/i.test(mc[0].query.after) && mc[0].status === 200, mc.map(c => [c.query, c.status]));
  ok('  no question went to Mathis and no model was asked', asks().length === k0 && sent.length === s0, [asks().length - k0, sent.length - s0]);
  ok('  each loaded photo opens as the list\'s do (Preview, Open)', a2Files.slice(3).every(r => flat(r.buttons) === flat(['Preview', 'Open'])), a2Files.slice(3));
  const foc = await page.evaluate(() => { const e = document.activeElement; const li = e && e.closest('li'); return li ? (li.querySelector('.mathis-src-t') || {}).textContent : (e && e.tagName); });
  ok('  the focus goes on to the first photo loaded, not back to the top', a2Files[3] && foc === a2Files[3].t, foc);
  await ask(page, 'Show the next daily photos');
  const b = await figure(page);
  ok('  asked for the next ones, Mathis still lists the last two, "These follow the first 3.", with no Show more', b && b.rows.length === 2 && flat(b.notes) === flat(['These follow the first 3.'])
    && flat(aFiles.concat(b.rows).map(r => r.t).sort()) === flat(['IMG_0001.jpg', 'IMG_0002.jpg', 'IMG_0003.jpg', 'IMG_0004.jpg', 'IMG_0005.jpg']), b);
  // The General / Non-Job files, named as the Documents tab names them.
  await ask(page, 'Turf places');
  const c = await figure(page);
  const gen = c && c.rows[0];
  ok('the division\'s places: "General / Non-Job" first, as the Documents tab says', gen && gen.t === 'General / Non-Job' && gen.note === 'Files filed under no job'
    && !/General \(no job\)/.test(c.text) && c.rows.some(r => r.t === 'Northfield Park'), c);
  await shot(page, 'console-division-places', page.locator('#mathis-log .mathis-browse').last());
  // A find by name: the closest name first, whichever tree it is in.
  await ask(page, 'Find the spec file');
  const d = await figure(page);
  ok('"spec", three files: the job file named exactly "Spec" first, then the closest in both trees, "closest matches first"',
    d && d.rows.length === 3 && d.rows[0].t === 'Spec.pdf' && flat(d.notes) === flat(['Showing the closest matches first. Ask with more of the name to narrow it.']), d);
  await shot(page, 'console-find-closest-first', page.locator('#mathis-log .mathis-browse').last());
  // A library search whose names list was cut says so.
  await ask(page, 'Find the gradeplan');
  const e = await figure(page, '.mathis-src');
  ok('a library search with seven files named alike: "The first 5 files by title or file name \u00b7 more are named like this"',
    e && /The first 5 files by title or file name \u00b7 more are named like this/.test(e.text) && e.rows.filter(r => /^Gradeplan sheet/.test(r.t)).length === 5, e);
  ok('  nothing purple in any of it', (await purples(page, '#mathis-log .mathis-src')).length === 0, await purples(page, '#mathis-log .mathis-src'));
  await shot(page, 'console-names-more', page.locator('#mathis-log .mathis-src').last());
  await noErrors(page, 'console (review fixes)');
  await ctx.close();
}

async function whoSeesWhat() {
  const { ctx, page } = await openConsole('lee.k');
  model = plan;
  await ask(page, "What's in the library?");
  const f = await figure(page);
  ok('a Turf level 1: the top of the library, without Sam\'s private folder', f && f.rows.some(r => r.t === 'Specs') && f.rows.some(r => r.t === 'Quotes')
    && !/zq9/.test(f.text), f);
  await ask(page, 'Find the private spec');
  const g = await figure(page);
  ok('  finding Sam\'s private file by name: nothing drawn names it', g && !/zq9|Sam private/.test(g.text) && /Nothing you can open is named like/.test(g.text) && !g.rows.length, g);
  const html = await page.content();
  ok('  and nothing on the page names it or its folder', !/zq9|Sam private/.test(html));
  await noErrors(page, 'console (level 1)');
  await ctx.close();
}

async function floatingPanel() {
  const { ctx, page } = await openFloat('sam.t');
  model = plan;
  const a0 = asks().length;
  await ask(page, 'Where is the turf spec?');
  const a = asks().slice(a0)[0];
  ok('the floating panel claims \'browse\'', a && Array.isArray(a.body.renders) && a.body.renders.includes('browse'), a && a.body.renders);
  const f = await figure(page);
  const job = f && f.rows.find(r => r.t === 'Turf spec section 32 18 23.pdf');
  const lib = f && f.rows.find(r => r.t === 'Turf spec section 32 18 23');
  ok('  the files found by name are drawn under the reply in the panel, with their paths', f && job && lib
    && /in Library \u203a Specs$/.test(lib.note) && /Northfield Park \u203a Specs \u203a Turf spec sheets$/.test(job.note), f);
  ok('  each opens its own way (library: Preview, Download; job: Preview, Open)', lib && flat(lib.buttons) === flat(['Preview', 'Download'])
    && job && flat(job.buttons) === flat(['Preview', 'Open']), [lib, job]);
  ok('  nothing purple in it', (await purples(page, '#mathis-log .mathis-browse')).length === 0, await purples(page, '#mathis-log .mathis-browse'));
  await shot(page, 'panel-find-by-name', page.locator('#mathis-log .mathis-browse').last());
  // Preview of a job's text file: the reader, through /api/document-download.
  const p0 = st.calls.length;
  await ask(page, "What's in the Specs folder on Northfield?");
  const g = await figure(page);
  ok('a job\'s folder in the panel: its subfolder and file', g && g.cap === 'Job documents' && flat(g.rows.map(r => r.t)) === flat(['Turf spec sheets', 'Turf spec notes.txt']), g);
  await shot(page, 'panel-folder-listing', page.locator('#mathis-log .mathis-browse').last());
  await page.locator('#mathis-log .mathis-browse').last().locator('li', { hasText: 'Turf spec notes.txt' }).locator('button', { hasText: 'Preview' }).click();
  await page.waitForSelector('.mpv-root', { timeout: 8000 }).catch(() => {});
  await page.waitForFunction(() => /groom weekly/.test((document.querySelector('.mpv-root') || {}).textContent || ''), null, { timeout: 8000 }).catch(() => {});
  const pv = await page.evaluate(() => { const r = document.querySelector('.mpv-root'); return r ? r.textContent : null; });
  const dlc = st.calls.slice(p0).find(c => c.path === '/api/document-download' && c.query.id === V.txt);
  ok('  Preview of a job file opens the reader through /api/document-download', pv && /groom weekly/.test(pv) && dlc && dlc.status === 200, [pv && pv.slice(0, 200), dlc && dlc.query]);
  await page.keyboard.press('Escape');
  await noErrors(page, 'floating panel');
  await ctx.close();
}

async function olderWidget() {
  if (!OLD_WIDGET) { ok('(the base commit\'s widget could be read)', false, 'git show failed'); return; }
  ok('(the base commit\'s widget does not know \'browse\')', !/renderBrowse/.test(OLD_WIDGET));
  const { ctx, page } = await openFloat('sam.t', '/old.html');
  model = plan;
  const a0 = asks().length;
  await ask(page, 'Where is the turf spec?');
  const a = asks().slice(a0)[0];
  const sentList = a && a.out == null;   // SSE: the list went as a figures event
  ok('an older widget sent a folder list (it claims nothing new; the server is made to send one here)', a && a.status === 200, a && a.status);
  const shown = await page.evaluate(() => ({
    lists: document.querySelectorAll('#mathis-log .mathis-browse').length,
    text: document.getElementById('mathis-log') ? document.getElementById('mathis-log').textContent : '',
  }));
  ok('  draws nothing for it, and shows the answer', shown.lists === 0 && shown.text.includes(ANSWER) && !/Turf spec section 32 18 23/.test(shown.text), [shown, sentList]);
  const oldTaps = await page.evaluate(() => document.querySelectorAll('.mathis-browse-open, .mathis-browse-morebtn').length);
  ok('  it has no folder to tap, and never asks the new server path', oldTaps === 0 && !st.calls.some(c => c.path === '/api/ai/mathis-browse' && c.from === '/old.html'), oldTaps);
  await noErrors(page, 'older widget');
  await ctx.close();
}

// The owner's "Open in the list", in the console at a desk's 1366x768.
async function openInPlace() {
  const ctx = await newContext({ viewport: { width: 1366, height: 768 } });
  const { page } = await openConsole('sam.t', { ctx });
  model = plan;
  await ask(page, "What's in the Specs folder?");
  const top = await page.evaluate(() => {
    const l = [...document.querySelectorAll('#mathis-log .mathis-browse')].pop();
    return [...l.querySelectorAll(':scope > ol > li')].map(li => {
      const b = li.querySelector(':scope > button.mathis-browse-open');
      return [li.getAttribute('data-kind'), Boolean(b), b ? b.getAttribute('aria-expanded') : null, b ? b.type : null];
    });
  });
  ok('each folder row of the list is a button (aria-expanded false); a file row is not',
    flat(top) === flat([['folder', true, 'false', 'button'], ['folder', true, 'false', 'button'], ['file', false, null, null], ['file', false, null, null]]), top);

  // A library folder, tapped: opens right there.
  let c0 = st.calls.length;
  const k0 = asks().length, s0 = sent.length;
  await opener(page, 'Turf specs').click();
  await settle(page);
  const o1 = await opened(page, 'Turf specs');
  const bc = browseCalls(c0);
  ok('tapped, "Turf specs" opens right there, under its row: its file, and the row says it is open',
    o1 && o1.isOpen && o1.expanded === 'true' && o1.controlsSub && flat(o1.rows.map(r => [r.kind, r.t])) === flat([['file', 'Infill depth chart']]), o1);
  ok('  the page asked /api/ai/mathis-browse with the folder\'s id and nothing else (a GET, 200)', bc.length === 1 && bc[0].method === 'GET'
    && flat(bc[0].query) === flat({ where: 'library', folder: String(LIB.turf) }) && bc[0].status === 200, bc.map(c => [c.method, c.query, c.status]));
  ok('  no question went to Mathis and no model was asked', asks().length === k0 && sent.length === s0, [asks().length - k0, sent.length - s0]);
  const chart = o1 && o1.rows[0];
  ok('  the library file in it: its type, size and who uploaded it, and the library\'s Preview and Download',
    chart && /^Text \u00b7 \d+ B \u00b7 1 page \u00b7 uploaded by you, Dec \d+$/.test(chart.note) && flat(chart.buttons) === flat(['Preview', 'Download']), chart);
  ok('  nothing purple in it', (await purples(page, '#mathis-log .mathis-browse')).length === 0, await purples(page, '#mathis-log .mathis-browse'));
  await shot(page, 'console-folder-open-in-place', page.locator('#mathis-log .mathis-browse').last());

  // Its file opens as the list's files do.
  const sub = () => page.locator('#mathis-log .mathis-browse').last().locator('.mathis-browse-sub').first();
  let d0 = st.calls.length;
  const dl = page.waitForEvent('download', { timeout: 8000 }).catch(() => null);
  await sub().locator('li', { hasText: 'Infill depth chart' }).locator('button', { hasText: 'Download' }).click();
  const got = await dl;
  const lc = st.calls.slice(d0).filter(c => c.path === '/api/ai/mathis-library');
  ok('  its Download fetches the file from the library, as the library\'s own Download does',
    Boolean(got) && lc.some(c => c.query.id === String(LIB.chart) && c.query.part === '0' && c.status === 200), lc.map(c => [c.query, c.status]));
  await sub().locator('li', { hasText: 'Infill depth chart' }).locator('button', { hasText: 'Preview' }).click();
  await page.waitForFunction(() => /goal mouths/.test((document.querySelector('.mpv-root') || {}).textContent || ''), null, { timeout: 8000 }).catch(() => {});
  const pv = await page.evaluate(() => { const r = document.querySelector('.mpv-root'); return r ? r.textContent : null; });
  ok('  its Preview opens the reader on the library copy', pv && /Infill depth: 2\.25 in at the goal mouths/.test(pv), pv && pv.slice(0, 200));
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.mpv-root'), null, { timeout: 6000 }).catch(() => {});

  // Tapped again, it folds.
  c0 = st.calls.length;
  await opener(page, 'Turf specs').click();
  await settle(page);
  const o2 = await opened(page, 'Turf specs');
  ok('tapped again, it folds: nothing under it, aria-expanded false, nothing asked',
    o2 && !o2.isOpen && o2.expanded === 'false' && !o2.subId && !o2.controls && o2.rows.length === 0 && browseCalls(c0).length === 0, o2);
  const f2 = await figure(page);
  ok('  and the list is as it was drawn', f2 && flat(f2.rows.map(r => r.t)) === flat(['Archive', 'Turf specs', 'Infill notes', 'Turf spec section 32 18 23']), f2 && f2.rows);

  // By keyboard: Shift+Tab to "Archive", Enter opens it, a visible ring.
  await opener(page, 'Turf specs').focus();
  await page.keyboard.press('Shift+Tab');
  const r1 = await focusRing(page);
  ok('by keyboard: Shift+Tab reaches "Archive", a button with a visible green ring (#15803d on the white console)',
    r1 && /mathis-browse-open/.test(r1.cls) && r1.t === 'Archive' && r1.visible && r1.style === 'solid' && r1.color === 'rgb(21, 128, 61)', r1);
  c0 = st.calls.length;
  await page.keyboard.press('Enter');
  await settle(page);
  const o3 = await opened(page, 'Archive');
  ok('  Enter opens it in place', o3 && o3.isOpen && o3.expanded === 'true' && flat(o3.rows.map(r => r.t)) === flat(['Old bid tab 2019'])
    && browseCalls(c0).length === 1, o3);
  ok('  another\'s file in it says who uploaded it, and opens the library\'s way',
    o3 && o3.rows[0] && /^PDF \u00b7 .* \u00b7 1 page \u00b7 uploaded by Lee K\., Dec \d+$/.test(o3.rows[0].note) && flat(o3.rows[0].buttons) === flat(['Preview', 'Download']), o3 && o3.rows);
  await page.keyboard.press('Tab');
  const r2 = await focusRing(page);
  ok('  Tab goes on into what it opened (the file\'s Preview), before the next folder', r2 && r2.t === 'Preview', r2);
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Space');
  await settle(page);
  const o4 = await opened(page, 'Archive');
  const r3 = await focusRing(page);
  ok('  Space folds it, and the focus stays on its row', o4 && !o4.isOpen && o4.expanded === 'false' && !o4.subId && r3 && r3.t === 'Archive', [o4, r3]);

  // A job's folder: its files open the Documents tab's way.
  await ask(page, "What's in the Specs folder on Northfield?");
  c0 = st.calls.length;
  await opener(page, 'Turf spec sheets').click();
  await settle(page);
  const o5 = await opened(page, 'Turf spec sheets');
  const jc = browseCalls(c0);
  ok('a job\'s Documents folder opens in place: its file, Preview and Open', o5 && o5.isOpen
    && flat(o5.rows.map(r => [r.t, r.buttons])) === flat([['Turf spec section 32 18 23.pdf', ['Preview', 'Open']]]), o5);
  ok('  asked by the folder\'s id alone', jc.length === 1 && flat(jc[0].query) === flat({ where: 'job_documents', folder: V.sheets }) && jc[0].status === 200, jc.map(c => c.query));
  const o0 = st.calls.length;
  const popup = ctx.waitForEvent('page', { timeout: 8000 }).catch(() => null);
  await page.locator('#mathis-log .mathis-browse').last().locator('.mathis-browse-sub li', { hasText: 'Turf spec section 32 18 23.pdf' })
    .locator('button', { hasText: 'Open' }).click();
  const tab = await popup;
  await sleep(600);
  const dlc = st.calls.slice(o0).find(c => c.path === '/api/document-download');
  ok('  its Open asks /api/document-download for that file, as the Documents tab does, in a tab of its own',
    dlc && dlc.query.division === 'turf' && dlc.query.id === V.pdf && dlc.status === 200 && Boolean(tab), dlc ? [dlc.query, dlc.status] : 'no call');
  if (tab) await tab.close().catch(() => {});

  // A division's places: a job, a folder in it, "Show more", General / Non-Job.
  await ask(page, 'Turf places');
  c0 = st.calls.length;
  await opener(page, 'Northfield Park').click();
  await settle(page);
  const o6 = await opened(page, 'Northfield Park');
  const pc = browseCalls(c0);
  ok('a job, tapped: its Documents folders open under it, each a button of its own', o6 && o6.isOpen
    && ['Specs', 'Quotes', 'Daily photos', 'Site photos'].every(n => o6.rows.some(r => r.t === n && r.kind === 'folder' && r.opener)), o6 && o6.rows);
  ok('  asked by the division and the job\'s id alone', pc.length === 1 && flat(pc[0].query) === flat({ where: 'job_documents', division: 'turf', job: 'nf1' })
    && pc[0].status === 200, pc.map(c => c.query));
  c0 = st.calls.length;
  await opener(page, 'Site photos').click();
  await settle(page);
  const o7 = await opened(page, 'Site photos');
  const fileRows = o7 && o7.rows.filter(r => r.kind === 'file');
  ok('  a folder in it opens one step further in: 50 of its 55 photos, then a "Show more" row', o7 && o7.isOpen && fileRows.length === 50
    && o7.rows[o7.rows.length - 1].kind === 'more' && flat(o7.rows[o7.rows.length - 1].buttons) === flat(['Show more']), o7 && [o7.rows.length, o7.rows.slice(-2)]);
  await shot(page, 'console-show-more-in-opened-folder', page.locator('#mathis-log .mathis-browse').last().locator('li.mathis-browse-more').last());
  // Someone trashes the newest of the 50 shown before Show more is pressed:
  // the next part still starts just after the last one shown.
  const shown7 = fileRows.map(r => r.t);
  const gone7 = V.siteImgs[V.siteImgs.length - 1];
  await q('UPDATE project_documents SET deleted_at = now(), deleted_by = $2 WHERE id = $1', [gone7, 'lee.k']);
  const m0 = st.calls.length;
  await page.locator('#mathis-log .mathis-browse').last().locator('li.mathis-browse-more button').click();
  await settle(page);
  await q('UPDATE project_documents SET deleted_at = NULL, deleted_by = NULL WHERE id = $1', [gone7]);
  const o8 = await opened(page, 'Site photos');
  const all8 = o8 ? o8.rows.filter(r => r.kind === 'file').map(r => r.t) : [];
  const mc = browseCalls(m0);
  ok('  Show more loads the other 5 in place, and its row goes', all8.length === 55 && new Set(all8).size === 55
    && all8.every(n => /^SITE_\d{4}\.jpg$/.test(n)) && !o8.rows.some(r => r.kind === 'more'), [all8.length, o8 && o8.rows.slice(-2)]);
  ok('  the newest photo was trashed between the two: still the 5 oldest come, so no live photo is passed over and none is drawn twice',
    shown7.length === 50 && shown7[0] === 'SITE_0055.jpg' && flat(all8.slice(50)) === flat(['SITE_0005.jpg', 'SITE_0004.jpg', 'SITE_0003.jpg', 'SITE_0002.jpg', 'SITE_0001.jpg']),
    all8.slice(48));
  ok('  asked by the folder\'s id and the sealed after its listing gave', mc.length === 1 && flat(Object.keys(mc[0].query)) === flat(['where', 'folder', 'after'])
    && mc[0].query.folder === V.site && /^[A-Za-z0-9_-]{20,}$/.test(mc[0].query.after) && !/SITE|jpg/i.test(mc[0].query.after)
    && mc[0].status === 200, mc.map(c => c.query));
  const foc = await focusRing(page);
  ok('  the focus goes on to the first photo loaded', foc && foc.t === 'Preview' && await page.evaluate(() => {
    const li = document.activeElement.closest('li');
    const ol = li && li.parentElement;
    return Boolean(ol && [...ol.children].indexOf(li) === 50);
  }), foc);
  c0 = st.calls.length;
  await opener(page, 'General / Non-Job').click();
  await settle(page);
  const o9 = await opened(page, 'General / Non-Job');
  const gc = browseCalls(c0);
  ok('General / Non-Job, tapped: the files and folders filed under no job', o9 && o9.isOpen && flat(o9.rows.map(r => [r.kind, r.t, r.opener])) === flat([['folder', 'Office', true]]), o9);
  ok('  asked by the division alone, and "general"', gc.length === 1 && flat(gc[0].query) === flat({ where: 'job_documents', division: 'turf', general: '1' }), gc.map(c => c.query));
  c0 = st.calls.length;
  await opener(page, 'Office').click();
  await settle(page);
  const o10 = await opened(page, 'Office');
  ok('  an empty folder says so: "Nothing here that you can open."', o10 && o10.isOpen && o10.empty === 'Nothing here that you can open.', o10);
  ok('nothing purple in any of it', (await purples(page, '#mathis-log .mathis-browse')).length === 0, await purples(page, '#mathis-log .mathis-browse'));
  ok('nothing in it reaches past the conversation\'s width', (await overflow(page)).length === 0, await overflow(page));

  // A folder gone since the list was drawn: said so, and it stays folded.
  await ask(page, "What's in the library?");
  await q('DELETE FROM mathis_library_folders WHERE id = $1', [LIB.gone]);
  c0 = st.calls.length;
  await opener(page, 'Old drawings zq5').click();
  await settle(page);
  const o11 = await opened(page, 'Old drawings zq5');
  const xc = browseCalls(c0);
  const NOT_HERE = HANDLERS['/api/ai/mathis-browse'] && HANDLERS['/api/ai/mathis-browse'].NOT_HERE;
  ok('a folder removed since the list was drawn: the server\'s one sentence, under the row, and it stays folded',
    o11 && !o11.isOpen && o11.expanded === 'false' && !o11.subId && o11.msg === NOT_HERE && xc.length === 1 && xc[0].status === 404, [o11, xc.map(c => c.status)]);
  ok('  no question went to Mathis for any of it, and no model was asked', asks().length === k0 + 3 && sent.length === s0 + 6, [asks().length - k0, sent.length - s0]);

  // The whole library cannot be read just now (more folders than it reads at
  // once): the library's own sentence under the row, never "isn't available".
  await ask(page, "What's in the library?");
  await q(`INSERT INTO mathis_library_folders (company_code, parent_id, owner_id, owner_name, name, visibility, division, min_level)
           SELECT $1, NULL, $2, 'Bulk', 'Bulk zq8 ' || g, 'company', NULL, 'sales' FROM generate_series(1, 20001) g`, [CO, IDS['sam.t']]);
  let o12 = null, yc = [];
  try {
    c0 = st.calls.length;
    await opener(page, 'Quotes').click();
    await settle(page);
    o12 = await opened(page, 'Quotes');
    yc = browseCalls(c0);
  } finally {
    await q("DELETE FROM mathis_library_folders WHERE company_code = $1 AND name LIKE 'Bulk zq8 %'", [CO]);
  }
  ok('a library with more folders than it reads at once: the library\'s own sentence under the row (503), not "isn\'t available", and it stays folded',
    o12 && !o12.isOpen && o12.expanded === 'false' && /more folders than it can read at once/.test(o12.msg || '') && o12.msg !== NOT_HERE
      && yc.length === 1 && yc[0].status === 503, [o12, yc.map(c => c.status)]);
  await shot(page, 'console-library-unavailable', page.locator('#mathis-log .mathis-browse').last());
  c0 = st.calls.length;
  await opener(page, 'Quotes').click();
  await settle(page);
  const o13 = await opened(page, 'Quotes');
  ok('  back under the limit, tapped again, it opens', o13 && o13.isOpen && o13.rows.some(r => r.t === 'Quote Acme 2026'), o13);

  // A division with more jobs than the server reads: the last part that can
  // be listed says so where "Show more" was, never a "Show more" that lists
  // nothing. (The server's half is scripts/test-mathis-browse-sql.js; here
  // the page draws two parts the server is stood in for.)
  await ask(page, 'Turf places');
  const part = (places, extra) => JSON.stringify({ digest: Object.assign({ kind: 'browse', mode: 'list', notice: 'n', where: 'job_documents',
    at: { tree: 'job_documents', division: 'turf', divisionName: 'Turf', job: null, general: false, folder: null, path: ['Turf'] },
    places: places.map(n => ({ type: 'job', division: 'turf', divisionName: 'Turf', id: 'cap-' + n, name: 'Capped job ' + n })),
    folders: [], files: [], truncated: { places: true, folders: false, files: false } }, extra) });
  const asked = [];
  await page.route('**/api/ai/mathis-browse?**', route => {
    const u = new URL(route.request().url());
    asked.push(Object.fromEntries(u.searchParams));
    return route.fulfill({ status: 200, contentType: 'application/json',
      body: u.searchParams.get('after') ? part([3], { offset: 2, capped: 5000 }) : part([1, 2], { next: { where: 'job_documents', division: 'turf', limit: 50, after: 'c2VhbGVkLXN0YW5kLWlu' } }) });
  });
  try {
    await opener(page, 'Northfield Park').click();
    await settle(page);
    await page.locator('#mathis-log .mathis-browse').last().locator('li.mathis-browse-more button').click();
    await settle(page);
  } finally {
    await page.unroute('**/api/ai/mathis-browse?**');
  }
  const o14 = await opened(page, 'Northfield Park');
  const last14 = o14 && o14.rows[o14.rows.length - 1];
  ok('the last part a division can list: its job, then the sentence where Show more was, and no Show more',
    o14 && flat(o14.rows.filter(r => r.kind === 'place').map(r => r.t)) === flat(['Capped job 1', 'Capped job 2', 'Capped job 3'])
      && last14 && last14.kind === 'more' && last14.buttons.length === 0
      && last14.note === 'Only the 5000 jobs here changed most recently can be listed. Ask Mathis for any other job by its name.'
      && asked.length === 2 && asked[1].after === 'c2VhbGVkLXN0YW5kLWlu' && asked[1].division === 'turf', [o14 && o14.rows, asked]);
  await shot(page, 'console-places-capped', page.locator('#mathis-log .mathis-browse').last().locator('.mathis-browse-sub').first());
  ok('  nothing purple in it', (await purples(page, '#mathis-log .mathis-browse')).length === 0, await purples(page, '#mathis-log .mathis-browse'));

  // "Only if nothing found": passages matched, so no list of names.
  await ask(page, 'Find the quote acme');
  const qa = await page.evaluate(() => {
    const l = [...document.querySelectorAll('#mathis-log .mathis-src')].pop();
    return l ? { names: l.querySelectorAll('.mathis-names-cap').length, text: l.textContent } : null;
  });
  ok('a library search whose passages matched: the passage, and no list of files by name (Only if nothing found)',
    qa && qa.names === 0 && /Quote Acme 2026/.test(qa.text) && !/by title or file name/.test(qa.text), qa);
  ok('  and the model was told of none', !/by title or file name|"names"/i.test(toolResultText()), toolResultText().slice(0, 600));

  // A conversation reopened from History: its words, as before.
  const tid = await page.evaluate(() => window.Mathis.threadId());
  await page.evaluate(() => window.Mathis.newThread());
  await page.waitForTimeout(200);
  c0 = st.calls.length;
  // The chats: a column on a desk, behind the menu button on a narrow screen.
  if (await page.isVisible('#openHistory')) await page.click('#openHistory');
  await page.locator(`li[data-id="${tid}"] .t-open`).click();
  await page.waitForFunction(() => /Data from earlier answers/.test((document.getElementById('mathis-log') || {}).textContent || ''), null, { timeout: 8000 }).catch(() => {});
  const re = await page.evaluate(() => {
    const log = document.getElementById('mathis-log');
    return { lists: log.querySelectorAll('.mathis-browse, .mathis-browse-open, .mathis-browse-sub').length, text: log.textContent };
  });
  ok('reopened from History: the words of each turn and the note that tables are not kept, as before; no list, nothing asked',
    re.lists === 0 && /Data from earlier answers isn\u2019t kept/.test(re.text) && re.text.includes("What's in the Specs folder?") && re.text.includes(ANSWER)
      && browseCalls(c0).length === 0, [re.lists, re.text.slice(0, 300)]);
  await noErrors(page, 'console (open in the list)');
  await ctx.close();
}

// The same in the floating panel, at a desk and on a phone, and the console on a phone.
async function openInPlaceElsewhere() {
  {
    const { ctx, page } = await openFloat('sam.t', '/float.html', { viewport: { width: 1366, height: 768 } });
    model = plan;
    await ask(page, 'Find the quotes folder');
    const c0 = st.calls.length, k0 = asks().length;
    await opener(page, 'Quotes', 1).click();
    await settle(page);
    const o = await opened(page, 'Quotes', 1);
    const bc = browseCalls(c0);
    ok('the floating panel at 1366x768: a job folder found by name opens in place, its file with Preview and Open',
      o && o.isOpen && o.rows.some(r => r.t === 'Spec.pdf' && flat(r.buttons) === flat(['Preview', 'Open'])), o);
    ok('  asked by its id alone, and no question went to Mathis', bc.length === 1 && flat(bc[0].query) === flat({ where: 'job_documents', folder: V.quotes })
      && asks().length === k0, bc.map(c => c.query));
    await page.keyboard.press('Shift+Tab');
    const r = await focusRing(page);
    ok('  by keyboard, the library\'s "Quotes" above it, with a visible green ring (#22c55e on the dark panel)',
      r && /mathis-browse-open/.test(r.cls) && r.t === 'Quotes' && r.visible && r.style === 'solid' && r.color === 'rgb(34, 197, 94)', r);
    await page.keyboard.press('Enter');
    await settle(page);
    const lo = await opened(page, 'Quotes', 0);
    ok('  Enter opens it: the library\'s Quotes, its files with Preview and Download', lo && lo.isOpen
      && lo.rows.some(x => x.t === 'Quote Acme 2026' && flat(x.buttons) === flat(['Preview', 'Download'])), lo);
    ok('  nothing purple in the panel\'s list', (await purples(page, '#mathis-log .mathis-browse')).length === 0, await purples(page, '#mathis-log .mathis-browse'));
    ok('  nothing reaches past the panel', (await overflow(page)).length === 0, await overflow(page));
    await shot(page, 'panel-desk-folder-open-in-place', page.locator('#mathis-log .mathis-browse').last());
    await noErrors(page, 'floating panel (open in the list)');
    await ctx.close();
  }
  {
    const { ctx, page } = await openFloat('sam.t', '/float.html', { viewport: { width: 390, height: 844 }, phone: true });
    model = plan;
    await ask(page, "What's in the Specs folder on Northfield?");
    const c0 = st.calls.length;
    await opener(page, 'Turf spec sheets').tap();
    await settle(page);
    const o = await opened(page, 'Turf spec sheets');
    ok('the floating panel on a phone (390x844): tapped, the folder opens in place, its file with Preview and Open',
      o && o.isOpen && flat(o.rows.map(r => [r.t, r.buttons])) === flat([['Turf spec section 32 18 23.pdf', ['Preview', 'Open']]]) && browseCalls(c0).length === 1, o);
    const h = await opener(page, 'Turf spec sheets').evaluate(b => b.getBoundingClientRect().height);
    ok('  the row is a finger\'s height (40px or more)', h >= 40, h);
    ok('  nothing reaches past the panel, and the page does not scroll sideways', (await overflow(page)).length === 0, await overflow(page));
    ok('  nothing purple in it', (await purples(page, '#mathis-log .mathis-browse')).length === 0, await purples(page, '#mathis-log .mathis-browse'));
    await shot(page, 'panel-phone-folder-open-in-place', page.locator('#mathis-log .mathis-browse').last());
    await opener(page, 'Turf spec sheets').tap();
    await settle(page);
    const o2 = await opened(page, 'Turf spec sheets');
    ok('  tapped again, it folds', o2 && !o2.isOpen && o2.expanded === 'false' && !o2.subId, o2);
    await noErrors(page, 'floating panel on a phone');
    await ctx.close();
  }
  {
    const ctx = await newContext({ viewport: { width: 390, height: 844 }, phone: true });
    const { page } = await openConsole('sam.t', { ctx });
    model = plan;
    await ask(page, "What's in the Specs folder?");
    await opener(page, 'Archive').tap();
    await settle(page);
    const o = await opened(page, 'Archive');
    ok('the console on a phone (390x844): tapped, "Archive" opens in place', o && o.isOpen && flat(o.rows.map(r => r.t)) === flat(['Old bid tab 2019']), o);
    ok('  nothing reaches past the conversation, and the page does not scroll sideways', (await overflow(page)).length === 0, await overflow(page));
    ok('  nothing purple in it', (await purples(page, '#mathis-log .mathis-browse')).length === 0, await purples(page, '#mathis-log .mathis-browse'));
    await shot(page, 'console-phone-folder-open-in-place', page.locator('#mathis-log .mathis-browse').last());
    await opener(page, 'Archive').tap();
    await settle(page);
    const o2 = await opened(page, 'Archive');
    ok('  tapped again, it folds', o2 && !o2.isOpen && o2.expanded === 'false', o2);
    await noErrors(page, 'console on a phone');
    await ctx.close();
  }
}

const flat = o => JSON.stringify(o);

(async () => {
  try {
    await setUp();
    browser = await chromium.launch({ executablePath: CHROME, args: process.env.CHROME_SINGLE_PROCESS === '1' ? ['--single-process'] : [] });
    await section('The console: a folder, a find by name, files that open', consoleBrowse);
    await section('The console: a file from last year', lastYearUpload);
    await section('Who sees what', whoSeesWhat);
    await section('The review\'s fixes', reviewFixes);
    await section('The floating panel', floatingPanel);
    await section('Open in the list: the console', openInPlace);
    await section('Open in the list: the floating panel, and phones', openInPlaceElsewhere);
    await section('An older widget', olderWidget);
  } catch (err) {
    failed++;
    console.log('\nCRASH', err && err.stack);
  } finally {
    try { if (browser) await browser.close(); } catch { /* closed */ }
    try { await cleanUp(); } catch (e) { console.log('cleanup failed', e.message); }
    await pool.end();
    server.close();
  }
  if (SAVED.length) console.log('\nPreview pictures (stand-in data):\n  ' + SAVED.join('\n  '));
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
