#!/usr/bin/env node
'use strict';
/**
 * docs8 F2: files shared with you, in a real browser, against the real
 * handlers on a real Postgres: "Shared with me" in the Library drawer, the
 * green dot on the Library button and on the Mathis door of divisions.html,
 * a file row's Opened / Not yet, and the tag cards drawn in the console with
 * their people as chips, claimed as 'tags' (which turns docs8 E on).
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-mathis-tags-browser.js
 *      (schema applied: auth-schema.sql then neon-schema.sql; Chromium at
 *       PW_CHROMIUM or /opt/pw-browsers/chromium; skips when playwright or
 *       Chromium is missing). ONLY=<words> runs the sections whose names hold
 *       them. SHOTS=<folder> also saves preview pictures, at twice the pixels,
 *       each under a red "PREVIEW — STAND-IN DATA, NOT DATAWATCH" banner.
 *
 * What it holds the pages to (mathis.html with widget m26, divisions.html):
 *   - claims: the console's questions and caps carry 'tags'; the floating
 *     panel's are exactly as before; the page loads m26, the newest its
 *     comment names, and the four tests that pin it agree;
 *   - T(F)2: a username, a title and a note with markup in them stay text
 *     in Shared with me, in a row's Opened / Not yet and on the card's chips
 *     (no element made from them, no script run);
 *   - Shared with me: only files this login can open now; who shared it,
 *     the note, Open (the reader; seen), Mark as seen, Remove from my list;
 *     green on white, nothing purple;
 *   - T(F)4: the dot equals the list's unseen count after load, after the
 *     tab is shown again, after a tag made in another browser, and after an
 *     answer (the done frame's count, or a read when it carries none); read
 *     again every 10 minutes while the tab shows;
 *   - Remove asks first; Cancel leaves it; Undo puts it back while the file
 *     can be opened, and says the server's words when it cannot;
 *   - Opened / Not yet only on a row of a file this login manages and tagged
 *     people on;
 *   - T(F)6: Confirm of a tag card from the console (caps with 'tags')
 *     tags the people; a tab of the build before (no 'tags') gets "This card
 *     tags people on a file. This Mathis tab is out of date..." with no card
 *     sent back, shown on the card, and is never offered the tag tools;
 *   - divisions.html: the dot on the Mathis door, the same count; a login
 *     with no library (403) gets no dot;
 *   - a field-only login (no library) is never asked for either, on the
 *     Mathis page (a guard: it holds before this change too);
 *   - a cached widget from before (no library.tagged): no list, no dot, no
 *     request, no error.
 *
 * Harness from scripts/test-mathis-made-card-browser.js (the handlers
 * in-process, a stand-in model in place of the SDK, the real database driver
 * over a bridge to this Postgres). Company TAGCARD; invented logins (tb.*),
 * titles and notes; the files are one-page PDFs made here with pdf-lib.
 * Every row it stores is deleted at the end.
 */

let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
const fs     = require('fs');
const path   = require('path');
const http   = require('http');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const CHROME = [process.env.PW_CHROMIUM, '/opt/pw-browsers/chromium', '/opt/pw-browsers/chromium-1194/chrome-linux/chrome']
  .find(p => p && fs.existsSync(p));
if (!CHROME) { console.log('no Chrome/Chromium on this box — skipping'); process.exit(0); }

const { Pool } = require('pg');
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'mathis-tags-browser-secret';
process.env.DATABASE_URL = 'postgresql://stub:stub@stub.invalid/neondb';
// The model is stubbed below; this placeholder only gets the handler past its
// "configured?" check. Nothing here reaches the network.
process.env.ANTHROPIC_API_KEY = 'sk-ant-test-stub';
process.env.S3_ENDPOINT = 'https://acct.r2.cloudflarestorage.com';
process.env.S3_BUCKET = 'fct-test';
process.env.S3_ACCESS_KEY_ID = 'test';
process.env.S3_SECRET_ACCESS_KEY = 'test';
delete process.env.S3_MAX_UPLOAD_BYTES;
// Drafts are made and saved only on the live site (mathis-share.js tracksHere).
delete process.env.VERCEL_ENV;

const pool = new Pool({ connectionString: URL_, max: 10 });
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
// The real driver over a bridge to Postgres, so a transaction is a real one.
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
// Nothing in this test stores a file in the bucket; a request to it fails.
global.fetch = async () => { throw new Error('no network in this test'); };

// ── The stand-in model ──────────────────────────────────────────────────────
// `model`: (the user's words, the tools offered) -> a tool call { tool, input }
// or null. A turn after a tool result is the answer.
const sdkPath = require.resolve('@anthropic-ai/sdk');
const sent = [];
let model = null;
const ANSWER = 'Here it is.';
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
function planTurn(body) {
  const msgs = body.messages || [];
  const last = msgs[msgs.length - 1] || {};
  const parts = Array.isArray(last.content) ? last.content : [{ type: 'text', text: String(last.content || '') }];
  if (parts.some(x => x && x.type === 'tool_result')) return { text: ANSWER, stop: 'end_turn' };
  const all = parts.filter(x => x && x.type === 'text').map(x => x.text).join('\n');
  const at = all.lastIndexOf('QUESTION: ');
  const words = (at >= 0 ? all.slice(at + 10) : all).trim();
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
const HANDLERS = {
  '/api/ai/mathis':          handler('api/ai/mathis.js'),
  '/api/ai/mathis-actions':  handler('api/ai/mathis-actions.js'),
  '/api/ai/mathis-module':   handler('api/ai/mathis-module.js'),
  '/api/ai/mathis-library':  handler('api/ai/mathis-library.js'),
};
const PDFLib = require(path.join(ROOT, 'vendor/pdf-lib.min.js'));
async function makePdf(words) {
  const doc = await PDFLib.PDFDocument.create();
  const pg = doc.addPage([612, 792]);
  const font = await doc.embedFont(PDFLib.StandardFonts.Helvetica);
  pg.drawText(words, { x: 72, y: 700, size: 18, font, color: PDFLib.rgb(0.1, 0.12, 0.15) });
  return Buffer.from(await doc.save());
}

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 1200) : '')); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const J = v => JSON.stringify(v);

// ── The company ─────────────────────────────────────────────────────────────
const CO = 'TAGCARD';
const CANARY_USER = 'tb.<img src=x onerror=window.__pwnU=1>';
const CANARY_TITLE = '<img src=x onerror=window.__pwnT=1> Stand-in spec A';
const CANARY_NOTE = '<b>Look</b> <img src=x onerror=window.__pwnN=1> at page 2, a made-up note';
const PEOPLE = {
  'tb.owner': { name: 'Owner T.', roles: { paving: 'level3', turf: 'level3' } },   // owns the files, manages every Paving file
  // Turf too, so divisions.html shows its grid (one division goes straight in).
  'tb.l3':    { name: 'Level Three T.', roles: { paving: 'level3', turf: 'level1' } }, // the one files are shared with
  'tb.l3b':   { name: 'Level Three B.', roles: { paving: 'level3' } },
  'tb.l2':    { name: 'Level Two T.', roles: { paving: 'level2' } },               // reads "level 1 and up", manages none
  [CANARY_USER]: { name: 'Canary T.', roles: { paving: 'level3' } },
  'tb.field': { name: 'Field T.', roles: { timesheet: 'level1' } },               // field-only: no library
};
const IDS = {}, TOKENS = {}, DOCS = {};
const OLD_TAGS = 'This card tags people on a file. This Mathis tab is out of date: reload the page, then try again.';

async function cleanUp() {
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM mathis_library_tags WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM mathis_tag_changes WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM mathis_action_items WHERE action_id IN (SELECT id FROM mathis_actions WHERE company_code = $1)', [CO]).catch(() => {});
  await q('DELETE FROM mathis_action_log WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM mathis_actions WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM mathis_made_drafts WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM mathis_turn_sources WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM mathis_messages WHERE thread_id IN (SELECT id FROM mathis_threads WHERE company_code = $1)', [CO]);
  await q('DELETE FROM mathis_threads WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_usage WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM mathis_gaps WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM mathis_library_docs WHERE company_code = $1', [CO]);
  await q('UPDATE mathis_library_folders SET parent_id = NULL WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM mathis_library_folders WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM users WHERE company_code = $1', [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}

async function libDoc(owner, o) {
  const bytes = await makePdf('Stand-in file, made up for this test.');
  const r = await q(`INSERT INTO mathis_library_docs (company_code, owner_id, owner_name, visibility, division, min_level, title, filename,
                       content_type, kind, size_bytes, sha256, part_count, status, text_chars)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'application/pdf', 'pdf', $9, $10, 1, 'ready', $11) RETURNING id`,
  [CO, IDS[owner], owner, o.visibility || 'division', o.division === undefined ? 'paving' : o.division, o.minLevel || 'full', o.title, o.filename || 'stand-in.pdf',
    bytes.length, crypto.createHash('sha256').update(bytes).digest('hex'), 40]);
  const id = Number(r[0].id);
  await q('INSERT INTO mathis_library_parts (doc_id, company_code, part_no, bytes) VALUES ($1, $2, 0, $3)', [id, CO, bytes]);
  await q('INSERT INTO mathis_library_chunks (doc_id, company_code, chunk_no, page, body) VALUES ($1, $2, 0, 1, $3)', [id, CO, 'Stand-in text, made up.']);
  return { id, title: o.title };
}
/** A tag row put down by hand (what a confirmed card stores). */
async function plantTag(docId, user, by, o = {}) {
  const r = await q(`INSERT INTO mathis_library_tags (company_code, doc_id, user_id, tagged_by, tagged_by_name, note, seen_at)
                     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
  [CO, docId, IDS[user], IDS[by], by, o.note || null, o.seen ? new Date() : null]);
  return Number(r[0].id);
}
const liveTag = async (docId, user) => (await q('SELECT * FROM mathis_library_tags WHERE doc_id = $1 AND user_id = $2 AND removed_at IS NULL', [docId, IDS[user]]))[0] || null;
/** The library route's own answer, called in-process as `user` (not through the page). */
async function apiGet(user, qs) {
  const u = new URL('/api/ai/mathis-library' + qs, 'http://x');
  const res = { statusCode: 200, body: null, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; } };
  await HANDLERS['/api/ai/mathis-library']({ method: 'GET', url: u.pathname + u.search, query: Object.fromEntries(u.searchParams), body: {},
    headers: { authorization: 'Bearer ' + TOKENS[user] } }, res);
  return res;
}
/** The server's unseen count for a login (?tagged=count). */
const unseenNow = async user => { const r = await apiGet(user, '?tagged=count'); return r.statusCode === 200 && r.body ? r.body.unseen : null; };
/** Every tag change so far, an hour and more ago (the hour's limit on removing is the server's own check). */
async function age() {
  await q("UPDATE mathis_library_tags SET created_at = created_at - interval '2 hours', removed_at = removed_at - interval '2 hours' WHERE company_code = $1 AND removed_at IS NOT NULL", [CO]).catch(() => {});
  await q("UPDATE mathis_library_tags SET created_at = created_at - interval '2 hours' WHERE company_code = $1 AND removed_at IS NULL", [CO]).catch(() => {});
  await q("UPDATE mathis_action_log SET created_at = created_at - interval '2 hours' WHERE company_code = $1", [CO]).catch(() => {});
}

async function setUp() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Sample Yard Co.', '{turf,paving,timesheet}')", [CO]);
  for (const [username, p] of Object.entries(PEOPLE)) {
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
                         VALUES ($1, $2, 'x', 'level1', $3, false) RETURNING id`, [username, CO, JSON.stringify(p.roles)]))[0].id;
    IDS[username] = id;
    TOKENS[username] = jwt.sign({ userId: id, username, name: p.name, companyCode: CO, role: 'level1', divisionRoles: p.roles },
      process.env.JWT_SECRET);
  }
  DOCS.a = await libDoc('tb.owner', { title: CANARY_TITLE, filename: 'stand-in-a.pdf' });
  DOCS.b = await libDoc('tb.owner', { title: 'Stand-in spec B', filename: 'stand-in-b.pdf' });
  DOCS.c = await libDoc('tb.owner', { title: 'Stand-in private C', visibility: 'private', division: null, minLevel: 'basic' });
  DOCS.d = await libDoc('tb.owner', { title: 'Stand-in Spec D' });
  DOCS.e = await libDoc('tb.owner', { title: 'Stand-in memo E', minLevel: 'basic' });
  DOCS.h = await libDoc('tb.owner', { title: 'Stand-in Spec H' });
  // tb.l3's list: A (by the canary login, with the canary note, not opened), B (opened), and C, which tb.l3 cannot open (never listed).
  await plantTag(DOCS.b.id, 'tb.l3', 'tb.owner', { note: 'Sample note, made up', seen: true });
  await plantTag(DOCS.a.id, 'tb.l3', CANARY_USER, { note: CANARY_NOTE });
  await plantTag(DOCS.c.id, 'tb.l3', 'tb.owner');
  // tb.owner tagged the canary login on A (its row's Opened / Not yet); tb.l2 tagged tb.l3 on E, which it reads but does not manage.
  await plantTag(DOCS.a.id, CANARY_USER, 'tb.owner');
  await plantTag(DOCS.e.id, 'tb.l3', 'tb.l2', { seen: true });
  await age();
}

const st = { calls: [] };
const FLOAT_PAGE = '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Turf</title>' +
  '<script>const DIVISION = \'turf\';</script><script src="mathis.js" defer></script></head><body><h1>Turf</h1></body></html>';
const TYPES = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };
function readBody(req) {
  return new Promise(resolve => {
    let s = '';
    req.on('data', d => { s += d; });
    req.on('end', () => resolve(s));
    req.on('error', () => resolve(s));
  });
}
// The site's own headers for its files (vercel.json): the reader's engine
// frame loads pdf.js across origins, as on the site.
const RULES = (JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8')).headers || []).map(h => ({
  re: new RegExp('^' + h.source.split(/(\(\.\*\)|:path\*)/).map(t => (t === '(.*)' || t === ':path*' ? '(.*)'
    : t.replace(/[.*+?^${}()|[\]\\]/g, m => '\\' + m))).join('') + '$'), headers: h.headers }));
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
    const call = { method: req.method, path: p, query: Object.fromEntries(u.searchParams), body, at: Date.now(), status: null, out: null, auth: req.headers.authorization || '' };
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
  const h = { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream' };
  for (const r of RULES) if (r.re.test(p)) for (const x of r.headers) h[x.key] = x.value;
  res.writeHead(200, h);
  res.end(fs.readFileSync(f));
});
const BASE = new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));

const asks = () => st.calls.filter(c => c.path === '/api/ai/mathis' && c.method === 'POST');
const posts = op => st.calls.filter(c => c.path === '/api/ai/mathis-actions' && c.method === 'POST' && c.body && c.body.op === op);
const libCalls = from => st.calls.slice(from).filter(c => c.path === '/api/ai/mathis-library');
// ── Browser helpers ─────────────────────────────────────────────────────────
const EXPECTED = /Failed to load resource: the server responded with a status of (400|403|404|409|429|503)/;
const SHOTS = process.env.SHOTS ? path.resolve(process.env.SHOTS) : null;
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
const POLL_MS = 10 * 60 * 1000;
// The pages ask once for tabs switched back and forth within 5 seconds.
const GAP_MS = 5200;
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
async function newContext() {
  return browser.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: SHOTS ? 2 : 1, acceptDownloads: true });
}
async function newPage(ctx, user, o = {}) {
  const page = await ctx.newPage();
  page.setDefaultTimeout(10000);
  watchErrors(page);
  // Every confirm() the page asks: its words, then OK or Cancel as page.answer says.
  page.dialogs = [];
  page.answer = 'accept';
  page.on('dialog', d => { page.dialogs.push({ type: d.type(), message: d.message() }); (page.answer === 'accept' ? d.accept() : d.dismiss()).catch(() => {}); });
  await page.addInitScript(({ token, u, division }) => {
    if (window.top !== window) return;
    localStorage.setItem('fct_token', token);
    localStorage.setItem('fct_user', JSON.stringify(u));
    localStorage.setItem('fct_mathis_scope_hint', 'done');
    ['turf', 'paving', 'kiewit', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    if (division) localStorage.setItem('fct_division', division);
    // The 10-minute reads: every timer armed for that long, noted, but for
    // the branch's History badge (pollShared, the conversations shared with
    // this login), which is a read of its own for every login.
    const st = window.setTimeout;
    window.__longTimers = [];
    window.setTimeout = function (fn, ms) {
      if (Number(ms) >= 600000 && !(fn && fn.name === 'pollShared')) window.__longTimers.push(Number(ms));
      return st.apply(this, arguments);
    };
  }, { token: TOKENS[user], u: userFor(user), division: o.division || null });
  return page;
}
async function openConsole(user, o = {}) {
  const ctx = o.ctx || await newContext();
  const page = await newPage(ctx, user);
  if (o.widget) await page.route(/\/mathis\.js(\?|$)/, route => route.fulfill({ status: 200, contentType: 'text/javascript', body: o.widget }));
  const from = st.calls.length;
  await page.goto((await BASE) + '/mathis.html');
  await page.waitForFunction(() => window.Mathis && typeof window.Mathis.ask === 'function', null, { timeout: 15000 });
  // The first count read, when the page has Shared with me.
  if (!o.widget && !o.fieldOnly) await until(() => libCalls(from).some(c => c.query.tagged === 'count' && c.status != null), 8000);
  await page.waitForTimeout(300);
  await fresh(page);
  return { ctx, page };
}
async function ask(page, text) {
  const ok_ = await page.evaluate(t => window.Mathis.ask(t), text);
  if (!ok_) throw new Error('the widget did not take the question: ' + text);
  await page.waitForFunction(() => !window.Mathis.busy(), null, { timeout: 30000 });
  await page.waitForTimeout(250);
}
async function settle(page) {
  await page.waitForFunction(() => !window.Mathis.busy(), null, { timeout: 30000 });
  await page.waitForTimeout(250);
}
async function fresh(page) {
  await page.waitForFunction(() => !window.Mathis.busy(), null, { timeout: 20000 });
  await page.evaluate(() => window.Mathis.newThread());
  await page.waitForTimeout(100);
}
async function until(fn, ms = 8000, step = 100) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await sleep(step); }
}
/** Opens the Library drawer and waits for Shared with me to be read. */
async function openDrawer(page) {
  const from = st.calls.length;
  await (async q => { if (!(await q.isVisible('#openLibrary')) && await q.isVisible('#openHistory')) { await q.click('#openHistory'); await q.waitForTimeout(250); } await q.click('#openLibrary'); })(page); // the Library: at the chats column's foot, behind the menu button under 900 px
  await until(() => libCalls(from).some(c => c.query.tagged === '1' && c.status != null), 8000);
  await page.waitForTimeout(300);
}
async function closeDrawer(page) {
  await page.click('#closeLibrary');
  await page.waitForTimeout(150);
}
/** The tab hidden and shown again (as switching tabs does): visibilitychange with the state each time. */
async function tabBack(page) {
  await page.evaluate(() => {
    const set = v => Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => v });
    set('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    set('visible');
    document.dispatchEvent(new Event('visibilitychange'));
  });
}
async function sharedInfo(page) {
  return page.evaluate(() => {
    const box = document.getElementById('libShared');
    const dot = document.getElementById('libDot');
    const pill = document.getElementById('libSharedNew');
    const line = document.getElementById('libSharedLine');
    const items = [...document.querySelectorAll('#libSharedList > li')];
    const shown = el => Boolean(el) && !el.hidden && getComputedStyle(el).display !== 'none';
    return {
      shown: shown(box),
      dot: shown(dot) ? dot.textContent : null,
      dotBg: dot ? getComputedStyle(dot).backgroundColor : null,
      label: document.getElementById('openLibrary').getAttribute('aria-label'),
      pill: shown(pill) ? pill.textContent : null,
      items: items.map(li => {
        const t = li.querySelector('.lib-t');
        return { id: Number(li.dataset.tag), text: li.textContent, title: t && t.firstChild ? t.firstChild.textContent : null,
          meta: (li.querySelector('.lib-m') || {}).textContent || null, note: (li.querySelector('.lib-shared-note') || {}).textContent || null,
          isNew: Boolean(li.querySelector('.lib-shared-new')), parts: [...li.querySelectorAll('button')].map(b => b.dataset.part),
          err: (li.querySelector('.lib-s.err') || {}).textContent || '' };
      }),
      line: line ? line.textContent : '',
      lineErr: Boolean(line && line.classList.contains('err')),
      undo: Boolean(document.getElementById('libSharedUndo')),
      markup: box ? box.querySelectorAll('img,script,iframe,svg,object,embed,b,style,a').length : -1,
      pwned: [window.__pwnU, window.__pwnT, window.__pwnN].some(Boolean),
      focus: document.activeElement ? (document.activeElement.dataset.part || document.activeElement.id || document.activeElement.tagName) : null,
      timers: (window.__longTimers || []).slice(),
    };
  });
}
const itemOf = (info, id) => info && info.items.find(x => x.id === id);
const clickPart = (page, id, part) => page.locator(`#libSharedList li[data-tag="${id}"] button[data-part="${part}"]`).click();
// A change card: as scripts/test-mathis-made-card-browser.js reads it, with the people chips.
const SEL = '#mathis-log .mathis-card:not(.mathis-made), #mathis-log .mathis-needs';
async function cardInfo(page, i = -1) {
  return page.evaluate(([sel, i]) => {
    const els = [...document.querySelectorAll(sel)];
    const el = i < 0 ? els[els.length + i] : els[i];
    if (!el) return null;
    const txt = s => { const x = el.querySelector(s); return x ? x.textContent : null; };
    return {
      count: els.length, status: el.dataset.status, text: el.textContent, title: txt('.mathis-card-title'),
      rows: [...el.querySelectorAll('.mathis-card-row')].map(r => ({ k: (r.querySelector('.mathis-card-k') || {}).textContent, v: (r.querySelector('.mathis-card-v') || {}).textContent })),
      chips: [...el.querySelectorAll('.mathis-tag-chip')].map(c => c.textContent),
      chipMarkup: [...el.querySelectorAll('.mathis-tag-chips')].reduce((n, c) => n + c.querySelectorAll('img,script,b,a').length, 0),
      chipBg: (() => { const c = el.querySelector('.mathis-tag-chip'); return c ? getComputedStyle(c).backgroundColor : null; })(),
      buttons: [...el.querySelectorAll('button')].map(b => ({ k: b.dataset.k, text: b.textContent, disabled: b.disabled })),
      res: txt('.mathis-card-res'), err: txt('.mathis-card-err'),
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
async function click(page, k) { await page.locator(SEL).last().locator(`[data-k="${k}"]`).click(); }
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
    for (const root of document.querySelectorAll(s)) {
      for (const el of [root, ...root.querySelectorAll('*')]) {
        const cs = getComputedStyle(el);
        for (const k of ['color', 'backgroundColor', 'borderLeftColor', 'borderTopColor']) {
          const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?/.exec(cs[k]);
          if (!m || (m[4] != null && Number(m[4]) === 0)) continue;
          const h = hue(Number(m[1]), Number(m[2]), Number(m[3]));
          if (h != null && h >= 250 && h <= 320) out.push(el.className + ' ' + k + ' ' + cs[k]);
        }
      }
    }
    return out;
  }, sel);
}
const BANNER = 'PREVIEW — STAND-IN DATA, NOT DATAWATCH';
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
    await page.screenshot({ path: path.join(SHOTS, name + '.png') });
    await page.evaluate(() => { const b = document.getElementById('__preview_banner'); if (b) b.remove(); });
  } catch (e) { console.log('    (shot ' + name + ' failed: ' + e.message + ')'); }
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

// ── The stand-in's tool calls ───────────────────────────────────────────────
// "tag a and b on <title>": the tag card, the people and the file as typed.
function standIn(words, offered) {
  const m = /^tag (.+?) on (Stand-in .+)$/.exec(words);
  if (m && offered.includes('propose_tag_people')) {
    return { tool: 'propose_tag_people', input: { file: { title: m[2] }, people: m[1].split(/\s*(?:,|\band\b)\s*/).filter(Boolean) } };
  }
  return null;
}
/** The console's widget as a tab from before 'tags' has it: neither its questions nor its caps claim it. */
function oldConsoleWidget() {
  const src = fs.readFileSync(path.join(ROOT, 'mathis.js'), 'utf8');
  return src.replace("'places', 'po-file', 'make', 'tags']);", "'places', 'po-file', 'make']);")
    .replace("payload.caps = inConsole() ? ['files', 'multi', 'places', 'po-file', 'make', 'tags']", "payload.caps = inConsole() ? ['files', 'multi', 'places', 'po-file', 'make']");
}
/** A cached widget from before Shared with me: the library without its tag reads. */
function widgetWithoutTags() {
  return fs.readFileSync(path.join(ROOT, 'mathis.js'), 'utf8') + '\n;(function () { var L = window.Mathis && window.Mathis.library; if (!L) return;'
    + " ['tagged', 'taggedCount', 'tagStatus', 'tagStatuses', 'markSeen', 'untag', 'untagUndo'].forEach(function (k) { delete L[k]; }); })();\n";
}

// ── The sections ────────────────────────────────────────────────────────────
// 'ondemand' (m39): the panel keeps a read it did not ask to see closed under the answer.
// 'markdown' (m41, part 1b): the panel draws the answer's words like a chat.
const PANEL_RENDERS = [
  ['query', 'library', 'open', 'preview', 'ondemand', 'markdown', 'action', 'multi', 'browse', 'plans', 'compare'],
  ['query', 'library', 'open', 'preview', 'ondemand', 'markdown', 'browse', 'plans', 'compare'],
];
async function claims() {
  const html = fs.readFileSync(path.join(ROOT, 'mathis.html'), 'utf8');
  const tag = /<script src="mathis\.js\?v=m(\d+)" defer><\/script>/.exec(html);
  const at = tag ? html.indexOf(tag[0]) : -1;
  const comment = at > 0 ? html.slice(html.lastIndexOf('<!--', at), at) : '';
  const named = (comment.match(/\bm(\d+):/g) || []).map(s => Number(s.slice(1, -1)));
  // m26 (this lane) or a later one (docs8 F3 moved it to m27): the newest the comment names.
  const v = tag ? Number(tag[1]) : 0;
  ok('the page loads the newest widget version its comment names (m26 or later)', tag && v >= 26 && Math.max(...named) === v, [tag && tag[1], named.slice(-3)]);
  const pins = ['scripts/test-mathis-module.js', 'scripts/test-mathis-plain-page-browser.js', 'scripts/test-mathis-preview-widget-browser.js', 'scripts/test-plan-upload-browser.js'];
  const pinRe = n => new RegExp('mathis\\\\?\\.js\\\\?\\?v=m' + n + '\\b|mathis\\.js\\?v=m' + n + '\\b');
  const pinOf = f => { const s = fs.readFileSync(path.join(ROOT, f), 'utf8'); return pinRe(v).test(s) && !pinRe(v - 1).test(s); };
  ok('  …and the four tests that pin it agree (the page\'s version, not the one before)', pins.every(pinOf), pins.filter(f => !pinOf(f)));
  const widget = fs.readFileSync(path.join(ROOT, 'mathis.js'), 'utf8');
  ok('the panel\'s questions claim as before (byte for byte), and its caps', widget.includes("return canAct() ? RENDERS.concat(['action', 'multi', 'browse', 'plans', 'compare']) : RENDERS.concat(['browse', 'plans', 'compare']);")
    && /payload\.caps = inConsole\(\) \? \[[^\]]*'tags'\] : \['multi'\];/.test(widget));

  const { ctx, page } = await openConsole('tb.l3');
  const has = await page.evaluate(() => ['tagged', 'taggedCount', 'tagStatus', 'tagStatuses', 'markSeen', 'untag', 'untagUndo']
    .filter(k => typeof window.Mathis.library[k] === 'function'));
  ok('the widget\'s library has tagged, taggedCount, tagStatus, tagStatuses, markSeen, untag and untagUndo', has.length === 7, has);
  // The tag chips have their own class: the scope row's chip by the prompt (.mathis-chip) looks as before.
  // (The plain page, m38: with nothing chosen the row shows "All divisions",
  // a button, and no chip; a division chosen brings its chip.)
  const scope = await page.evaluate(() => {
    if (!document.querySelector('#mathis-focus .mathis-chip')) window.Mathis.setFocus({ divisions: [{ key: 'turf', name: 'Turf Management' }] });
    const c = document.querySelector('#mathis-focus .mathis-chip');
    if (!c) return null;
    const cs = getComputedStyle(c);
    const out = { display: cs.display, padding: cs.padding, font: cs.font, border: cs.borderTopColor, bg: cs.backgroundColor };
    window.Mathis.setFocus({ divisions: [] });
    return out;
  });
  // Its look comes from the widget's own '.mathis-chip' rule and the page's: the tag chips' rule must not reach it
  // (round 1: it did, and on a 360 px phone the first-visit hint beside it ran off the screen).
  ok('  the scope row\'s chip keeps its own look: a flex chip, not the tag chips\' 13 px pill', Boolean(scope) && /flex/.test(scope.display)
    && !/\b13px\b/.test(scope.font) && scope.border !== 'rgb(187, 247, 208)' && scope.bg !== 'rgb(240, 253, 244)', scope);
  await ask(page, 'what jobs are open?');
  const a = asks()[asks().length - 1];
  ok('the console\'s questions claim \'tags\' (its caps on a card\'s Confirm: below)', a && a.body.renders.includes('tags'), a && a.body.renders);
  const pp = await newPage(ctx, 'tb.l3', { division: 'paving' });
  await pp.goto((await BASE) + '/float.html');
  await pp.waitForFunction(() => window.Mathis && typeof window.Mathis.ask === 'function', null, { timeout: 15000 });
  const n0 = asks().length;
  await pp.evaluate(() => window.Mathis.ask('what jobs are open?'));
  await until(() => asks().length > n0, 8000);
  await settle(pp).catch(() => {});
  const pa = asks()[n0];
  ok('the panel\'s questions carry no \'tags\', exactly as before', pa && PANEL_RENDERS.some(r => J(r) === J(pa.body.renders)), pa && pa.body.renders);
  ok('  and the panel draws no Shared with me and no dot', (await pp.locator('#libShared, #libDot').count()) === 0);
  await noErrors(page, 'the console');
  await noErrors(pp, 'the panel');
  await ctx.close();
}

async function sharedList() {
  const { ctx, page } = await openConsole('tb.l3');
  const server = await unseenNow('tb.l3');
  let s = await sharedInfo(page);
  ok('after load, the Library button\'s dot: 1 (A, not opened; B opened; C, which tb.l3 cannot open, never counted)', s.dot === '1' && server === 1, [s.dot, server]);
  ok('  green (#16a34a) with white figures, and the button says so', s.dotBg === 'rgb(22, 163, 74)' && /^Library, 1 file shared with you not opened yet$/.test(s.label || ''), [s.dotBg, s.label]);
  ok('  the 10-minute read is armed', s.timers.includes(POLL_MS), s.timers);
  await openDrawer(page);
  s = await sharedInfo(page);
  const A = itemOf(s, DOCS.a.id), B = itemOf(s, DOCS.b.id), E = itemOf(s, DOCS.e.id);
  ok('Shared with me, above the folders: A, B and E; not C (cannot open it)', s.shown && A && B && E && !itemOf(s, DOCS.c.id) && s.items.length === 3, s.items.map(x => x.id));
  ok('  above the folder list', await page.evaluate(() => {
    const a = document.getElementById('libShared'), b = document.getElementById('libList');
    return Boolean(a && b && a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
  }));
  ok('T(F)2 the title with markup in it: the same characters, as text', A && A.title === CANARY_TITLE, A && A.title);
  ok('T(F)2 the username with markup in it: "Shared by" it, as text', A && A.meta && A.meta.startsWith('Shared by ' + CANARY_USER), A && A.meta);
  ok('T(F)2 the note with markup in it: in quotes, as text', A && A.note === '\u201c' + CANARY_NOTE + '\u201d', A && A.note);
  ok('T(F)2 no element made from any of them, no script run', s.markup === 0 && !s.pwned, [s.markup, s.pwned]);
  ok('A, not opened: New, with Open, Mark as seen and Remove from my list', A && A.isNew && J(A.parts) === J(['open', 'seen', 'remove']), A && A.parts);
  ok('B, opened: no New, Open and Remove from my list', B && !B.isNew && J(B.parts) === J(['open', 'remove']), B && B.parts);
  ok('the dot equals the list\'s unseen count, and the heading says "1 new"', s.dot === '1' && s.pill === '1 new' && s.items.filter(x => x.isNew).length === 1, [s.dot, s.pill]);
  ok('nothing purple in Shared with me or the dot', (await purples(page, '#libShared, #openLibrary')).length === 0, await purples(page, '#libShared, #openLibrary'));
  await shot(page, 'tags-shared-with-me', page.locator('#libShared'));
  // Mark as seen.
  const from = st.calls.length;
  await clickPart(page, DOCS.a.id, 'seen');
  await until(async () => (await sharedInfo(page)).dot === null, 6000);
  s = await sharedInfo(page);
  const seenPost = libCalls(from).find(c => c.method === 'POST' && c.body && c.body.action === 'tag_seen');
  ok('Mark as seen: posts tag_seen for A; the tag is seen', seenPost && seenPost.body.id === DOCS.a.id && seenPost.status === 200 && (await liveTag(DOCS.a.id, 'tb.l3')).seen_at != null,
    seenPost && [seenPost.body, seenPost.status]);
  ok('  the dot goes, no "new", A no longer New, the button says just Library', s.dot === null && s.pill === null && itemOf(s, DOCS.a.id) && !itemOf(s, DOCS.a.id).isNew && !s.label,
    [s.dot, s.pill, s.label]);
  ok('  the focus stays on A (its Open)', s.focus === 'open', s.focus);
  // Open: the reader, and seen.
  await q('UPDATE mathis_library_tags SET seen_at = NULL WHERE doc_id = $1 AND user_id = $2', [DOCS.a.id, IDS['tb.l3']]);
  await page.waitForTimeout(GAP_MS);
  await tabBack(page);
  await until(async () => { const x = await sharedInfo(page); return x.dot === '1' && itemOf(x, DOCS.a.id) && itemOf(x, DOCS.a.id).isNew; }, 6000);
  ok('(setup) A not opened again, read when the tab is shown again', (await sharedInfo(page)).dot === '1');
  const f2 = st.calls.length;
  await clickPart(page, DOCS.a.id, 'open');
  const opened = await until(() => page.evaluate(() => Boolean(document.querySelector('.mpv-root'))), 8000);
  await until(async () => (await sharedInfo(page)).dot === null, 6000);
  ok('Open: the reader opens on A, and it reads as seen (the dot goes)', opened && (await liveTag(DOCS.a.id, 'tb.l3')).seen_at != null && (await sharedInfo(page)).dot === null,
    [opened, libCalls(f2).map(c => [c.method, c.query, c.body && c.body.action])]);
  await page.keyboard.press('Escape').catch(() => {});
  await until(() => page.evaluate(() => !document.querySelector('.mpv-root')), 4000);
  await page.waitForTimeout(300);
  const back = await sharedInfo(page);
  const backOn = await page.evaluate(() => { const li = document.activeElement && document.activeElement.closest('#libSharedList li[data-tag]'); return li ? Number(li.dataset.tag) : null; });
  ok('  Escape: the reader closes and the focus is back on A\'s Open, in the list drawn again (A no longer New)', back.focus === 'open' && backOn === DOCS.a.id
    && itemOf(back, DOCS.a.id) && !itemOf(back, DOCS.a.id).isNew, [back.focus, backOn, itemOf(back, DOCS.a.id)]);
  await noErrors(page, 'the console');
  await ctx.close();
}

async function dotAgrees() {
  // A not opened again: one new.
  await q('UPDATE mathis_library_tags SET seen_at = NULL WHERE doc_id = $1 AND user_id = $2', [DOCS.a.id, IDS['tb.l3']]);
  const { ctx, page } = await openConsole('tb.l3');
  let s = await sharedInfo(page);
  ok('T(F)4 after load: the dot equals the server\'s count (1)', s.dot === '1' && await unseenNow('tb.l3') === 1, s.dot);
  // A tag made in another browser: tb.owner's console, a tag card, Confirm.
  const other = await openConsole('tb.owner');
  await ask(other.page, 'tag tb.l3 and tb.l3b on Stand-in Spec D');
  const c = await waitCard(other.page, -1, x => x.status === 'proposed');
  ok('T(F)6 a tag card in the console: proposed, with Confirm', c && c.status === 'proposed' && btn(c, 'confirm'), c && [c.status, c.title, c.err]);
  ok('  its people as chips, one a person, as text', c && J(c.chips) === J(['tb.l3', 'tb.l3b']) && c.chipMarkup === 0, c && c.chips);
  ok('  the chips in the green family on white, nothing purple', c && /^rgb\(240, 253, 244\)$/.test(c.chipBg || '') && (await purples(other.page, '#mathis-log .mathis-card')).length === 0,
    c && [c.chipBg, await purples(other.page, '#mathis-log .mathis-card')]);
  await shot(other.page, 'tags-card', cardLoc(other.page));
  const p0 = posts('confirm').length;
  if (c && btn(c, 'confirm')) await click(other.page, 'confirm');
  const done = await waitCard(other.page, -1, x => x.status === 'done');
  const sent = posts('confirm')[p0];
  ok('T(F)6 Confirm, with \'tags\' in its caps: done; both are tagged', done && done.status === 'done' && sent && sent.body.caps.includes('tags')
    && await liveTag(DOCS.d.id, 'tb.l3') && await liveTag(DOCS.d.id, 'tb.l3b'), [done && done.status, done && done.err, sent && sent.body.caps]);
  await noErrors(other.page, 'the owner\'s console');
  await other.ctx.close();
  // tb.l3's tab, shown again: the dot reads the count.
  await page.waitForTimeout(GAP_MS);
  await tabBack(page);
  await until(async () => (await sharedInfo(page)).dot === '2', 6000);
  s = await sharedInfo(page);
  ok('T(F)4 after a tag made in another browser, the tab shown again: 2, the server\'s count', s.dot === '2' && await unseenNow('tb.l3') === 2, s.dot);
  await openDrawer(page);
  s = await sharedInfo(page);
  ok('  the list opened: two New, "2 new", the same as the dot', s.items.filter(x => x.isNew).length === 2 && s.pill === '2 new' && s.dot === '2', [s.pill, s.dot]);
  // With the drawer open: another tag, the tab shown again: the list is read again, and the dot with it.
  DOCS.f = await libDoc('tb.owner', { title: 'Stand-in spec F' });
  await plantTag(DOCS.f.id, 'tb.l3', 'tb.owner');
  await page.waitForTimeout(GAP_MS);
  const fv = st.calls.length;
  await tabBack(page);
  await until(async () => (await sharedInfo(page)).dot === '3', 6000);
  s = await sharedInfo(page);
  ok('T(F)4 the drawer open, the tab shown again: F listed, "3 new", the dot 3', itemOf(s, DOCS.f.id) && s.pill === '3 new' && s.dot === '3'
    && libCalls(fv).some(c => c.query.tagged === '1'), [s.pill, s.dot, s.items.map(x => x.id)]);
  await closeDrawer(page);
  // An answer: the done frame's count draws the dot, with no read of its own.
  DOCS.g = await libDoc('tb.owner', { title: 'Stand-in spec G' });
  await plantTag(DOCS.g.id, 'tb.l3', 'tb.owner');
  const fa = st.calls.length;
  await ask(page, 'what jobs are open?');
  await until(async () => (await sharedInfo(page)).dot === '4', 4000);
  const doneFrame = asks()[asks().length - 1];
  ok('T(F)4 after an answer: the done frame\'s count (4) draws the dot, no count read of its own', (await sharedInfo(page)).dot === '4'
    && !libCalls(fa).some(c => c.query.tagged), [(await sharedInfo(page)).dot, libCalls(fa).map(c => c.query)]);
  // All of them opened elsewhere: the answer carries no count, so the page reads it.
  await q('UPDATE mathis_library_tags SET seen_at = NOW() WHERE user_id = $1 AND removed_at IS NULL', [IDS['tb.l3']]);
  const fb = st.calls.length;
  await ask(page, 'what jobs are open?');
  await until(async () => (await sharedInfo(page)).dot === null, 6000);
  ok('  an answer that carries none (nothing new now): the page reads the count, and the dot goes', (await sharedInfo(page)).dot === null
    && libCalls(fb).some(c => c.query.tagged === 'count'), libCalls(fb).map(c => c.query));
  ok('(the done frame) was a real turn', doneFrame && doneFrame.status === 200, doneFrame && doneFrame.status);
  await noErrors(page, 'the console');
  await ctx.close();
}

async function removeUndo() {
  await age();
  const { ctx, page } = await openConsole('tb.l3');
  await openDrawer(page);
  const B = DOCS.b.id;
  ok('(setup) B on the list', Boolean(itemOf(await sharedInfo(page), B)));
  // Cancel.
  page.answer = 'dismiss';
  const d0 = page.dialogs.length, c0 = st.calls.length;
  await clickPart(page, B, 'remove');
  await page.waitForTimeout(400);
  let s = await sharedInfo(page);
  ok('Remove from my list asks first, naming the file', page.dialogs.length === d0 + 1 && page.dialogs[d0].type === 'confirm'
    && page.dialogs[d0].message.includes('Stand-in spec B') && /Remove/.test(page.dialogs[d0].message), page.dialogs.slice(d0));
  ok('  Cancel: nothing sent, still tagged, still listed', !libCalls(c0).some(c => c.method === 'POST') && await liveTag(B, 'tb.l3') && itemOf(s, B),
    libCalls(c0).map(c => c.body));
  // OK.
  page.answer = 'accept';
  const c1 = st.calls.length;
  await clickPart(page, B, 'remove');
  await until(async () => !itemOf(await sharedInfo(page), B), 6000);
  s = await sharedInfo(page);
  const un = libCalls(c1).find(c => c.method === 'POST' && c.body && c.body.action === 'untag');
  const gone = (await q('SELECT removed_at, removed_by FROM mathis_library_tags WHERE doc_id = $1 AND user_id = $2 ORDER BY id DESC LIMIT 1', [B, IDS['tb.l3']]))[0];
  ok('  OK: untag for B; the tag taken off by tb.l3; B leaves the list', un && un.body.id === B && un.status === 200 && gone.removed_at && Number(gone.removed_by) === IDS['tb.l3'] && !itemOf(s, B),
    un && [un.body, un.status, gone]);
  ok('  a one-line "Removed … Undo"', s.line.startsWith('Removed \u201cStand-in spec B\u201d from your list.') && s.undo, s.line);
  ok('  the focus moves on (the next entry, or Undo)', ['remove', 'libSharedUndo'].includes(s.focus), s.focus);
  ok('  B is still in the drawer\'s files, as before (only the list changed)', await page.evaluate(id => Boolean(document.querySelector(`#libList li[data-key="d:${id}"]`)), B));
  // Undo.
  const c2 = st.calls.length;
  await page.click('#libSharedUndo');
  await until(async () => Boolean(itemOf(await sharedInfo(page), B)), 6000);
  s = await sharedInfo(page);
  const uu = libCalls(c2).find(c => c.method === 'POST' && c.body && c.body.action === 'untag_undo');
  ok('Undo: untag_undo for B; the tag is back, B listed again', uu && uu.status === 200 && await liveTag(B, 'tb.l3') && itemOf(s, B), uu && [uu.body, uu.status]);
  ok('  "Back on your list"', /^Back on your list: \u201cStand-in spec B\u201d\.$/.test(s.line) && !s.lineErr, s.line);
  // Removed again, then the file narrowed so tb.l3 cannot open it: Undo refused, in the server's words.
  await age();
  await clickPart(page, B, 'remove');
  await until(async () => (await sharedInfo(page)).undo, 6000);
  await q("UPDATE mathis_library_docs SET visibility = 'private', division = NULL WHERE id = $1", [B]);
  const c3 = st.calls.length;
  await page.click('#libSharedUndo');
  await until(async () => (await sharedInfo(page)).lineErr, 6000);
  s = await sharedInfo(page);
  const ur = libCalls(c3).find(c => c.method === 'POST' && c.body && c.body.action === 'untag_undo');
  ok('Undo once the file cannot be opened: refused, the server\'s words shown, nothing put back', ur && ur.status === 404 && s.lineErr
    && s.line === (ur.out && ur.out.error) && !await liveTag(B, 'tb.l3') && !itemOf(s, B), [ur && ur.status, ur && ur.out, s.line]);
  await q("UPDATE mathis_library_docs SET visibility = 'division', division = 'paving' WHERE id = $1", [B]);
  await shot(page, 'tags-removed', page.locator('#libShared'));
  await noErrors(page, 'the console');
  await ctx.close();
}

async function status() {
  // The owner: tagged the canary login on A (not opened) and tb.l3 on D (opened), and manages both.
  await q('UPDATE mathis_library_tags SET seen_at = NOW() WHERE doc_id = $1 AND user_id = $2', [DOCS.d.id, IDS['tb.l3']]);
  await q('UPDATE mathis_library_tags SET seen_at = NULL WHERE doc_id = $1 AND user_id = $2', [DOCS.d.id, IDS['tb.l3b']]);
  const rowStatus = (page, id) => page.evaluate(id => {
    const li = document.querySelector(`#libList li[data-key="d:${id}"]`);
    if (!li) return { none: true };
    const b = li.querySelector('.lib-tagst');
    return { shown: Boolean(b) && !b.hidden, text: b ? b.textContent : '', on: b ? [...b.querySelectorAll('.on')].map(x => x.textContent) : [],
      markup: b ? b.querySelectorAll('img,script,a').length : -1, pwned: Boolean(window.__pwnU) };
  }, id);
  const { ctx, page } = await openConsole('tb.owner');
  const f0 = st.calls.length;
  await openDrawer(page);
  await until(() => libCalls(f0).some(c => c.query.tags === 'mine' && c.status != null), 6000);
  await page.waitForTimeout(300);
  const a = await rowStatus(page, DOCS.a.id);
  const d = await rowStatus(page, DOCS.d.id);
  ok('the owner\'s row for A: Tagged, the canary login, Not yet (as text, no element made, no script run)', a.shown && a.text === `Tagged: ${CANARY_USER} \u2014 Not yet` && a.markup === 0 && !a.pwned, a);
  ok('  its row for D: tb.l3 Opened (in green), tb.l3b Not yet; no time', d.shown && d.text === 'Tagged: tb.l3 \u2014 Opened \u00b7 tb.l3b \u2014 Not yet' && J(d.on) === J(['Opened'])
    && !/\d{1,2}:\d{2}|ago|today/.test(d.text), d);
  ok('  one read for every row (?tags=mine), not one a row', libCalls(f0).filter(c => c.query.tags != null).length === 1, libCalls(f0).map(c => c.query));
  const e = await rowStatus(page, DOCS.e.id);
  ok('  a file it manages but tagged nobody on (E): no line', !e.none && !e.shown, e);
  ok('  nothing purple on the rows', (await purples(page, '#libList .lib-tagst')).length === 0);
  await shot(page, 'tags-status', page.locator(`#libList li[data-key="d:${DOCS.d.id}"]`));
  await noErrors(page, 'the owner\'s console');
  await ctx.close();
  // tb.l2 tagged tb.l3 on E, which it reads but does not manage: no line, and the server sent no names.
  const l2 = await openConsole('tb.l2');
  const f1 = st.calls.length;
  await openDrawer(l2.page);
  await until(() => libCalls(f1).some(c => c.query.tags === 'mine' && c.status != null), 6000);
  const e2 = await rowStatus(l2.page, DOCS.e.id);
  const mine = libCalls(f1).find(c => c.query.tags === 'mine');
  ok('a tagger who does not manage the file (tb.l2 on E): no line, and ?tags=mine answers no files', !e2.none && !e2.shown && mine && J(mine.out) === J({ files: [] }), [e2, mine && mine.out]);
  await noErrors(l2.page, 'tb.l2\'s console');
  await l2.ctx.close();
  // tb.l3 tagged nobody: no line on any row.
  const l3 = await openConsole('tb.l3');
  await openDrawer(l3.page);
  ok('a login that tagged nobody: no line on any row', (await l3.page.evaluate(() => [...document.querySelectorAll('#libList .lib-tagst')].filter(b => !b.hidden).length)) === 0);
  await l3.ctx.close();
}

async function olderTab() {
  await age();
  const { ctx, page } = await openConsole('tb.owner');
  await ask(page, 'tag tb.l3b on Stand-in Spec H');
  const c = await waitCard(page, -1, x => x.status === 'proposed');
  ok('(setup) a tag card made in a current tab', c && c.status === 'proposed', c && [c.status, c.err]);
  if (!c || c.status !== 'proposed') { await ctx.close(); return; }
  const row = (await q("SELECT id FROM mathis_actions WHERE company_code = $1 AND kind = 'tag.add' AND status = 'proposed' ORDER BY created_at DESC LIMIT 1", [CO]))[0];
  const old = oldConsoleWidget();
  ok('(setup) a console that does not claim \'tags\'', old !== fs.readFileSync(path.join(ROOT, 'mathis.js'), 'utf8') && !/'make', 'tags'/.test(old));
  const pb = await newPage(ctx, 'tb.owner');
  const kept = await page.evaluate(() => JSON.stringify(Object.fromEntries(Object.entries(sessionStorage))));
  await pb.addInitScript(k => { const o = JSON.parse(k); Object.keys(o).forEach(x => sessionStorage.setItem(x, o[x])); }, kept);
  await pb.route(/\/mathis\.js(\?|$)/, route => route.fulfill({ status: 200, contentType: 'text/javascript', body: old }));
  await pb.goto((await BASE) + '/mathis.html');
  await pb.waitForFunction(() => window.Mathis && typeof window.Mathis.ask === 'function', null, { timeout: 15000 });
  const cb = await waitCard(pb, -1, x => x.status === 'proposed');
  ok('the older tab shows the card (the conversation reopened)', cb && cb.status === 'proposed', cb && cb.status);
  if (!cb) { await ctx.close(); return; }
  const p0 = posts('confirm').length;
  await click(pb, 'confirm');
  await until(() => posts('confirm').length > p0 && posts('confirm')[p0].status != null);
  const sentC = posts('confirm')[p0];
  const e = await waitCard(pb, -1, x => Boolean(x.err));
  ok('T(F)6 its Confirm: the words, and no card sent back', sentC && sentC.status === 409 && sentC.out && sentC.out.error === OLD_TAGS && !('card' in sentC.out),
    sentC && [sentC.status, sentC.out]);
  ok('  shown on the card', e && e.err === OLD_TAGS, e && e.err);
  ok('  nothing tagged: the card still waits', (await q('SELECT status FROM mathis_actions WHERE id = $1', [row.id]))[0].status === 'proposed' && !await liveTag(DOCS.h.id, 'tb.l3b'));
  await shot(pb, 'tags-older-tab', cardLoc(pb));
  // Its own tag question: never offered the tag tools, no card.
  await fresh(pb);
  const s0 = sent.length;
  const n0 = await pb.locator(SEL).count();
  await ask(pb, 'tag tb.l3b on Stand-in Spec H');
  const offered = sent.slice(s0).flatMap(x => (x.tools || []).map(t => t.name));
  ok('the older tab\'s own tag question: no tag tool offered, no card', !offered.some(n => /tag/.test(n)) && (await pb.locator(SEL).count()) === n0, offered.filter(n => /tag/.test(n)));
  await noErrors(pb, 'the older tab');
  await noErrors(page, 'the console');
  await ctx.close();
}

async function divisionsDot() {
  await q('UPDATE mathis_library_tags SET seen_at = NULL WHERE user_id = $1 AND removed_at IS NULL', [IDS['tb.l3']]);
  const n = await unseenNow('tb.l3');
  const ctx = await newContext();
  const dotInfo = page => page.evaluate(() => {
    const e = document.getElementById('mathisEntry');
    const d = document.getElementById('mathisTagDot');
    return { entry: Boolean(e) && getComputedStyle(e).display !== 'none', dot: d && !d.hidden ? d.textContent : null,
      bg: d ? getComputedStyle(d).backgroundColor : null, label: e ? e.getAttribute('aria-label') : null, timers: (window.__longTimers || []).slice() };
  });
  const page = await newPage(ctx, 'tb.l3');
  const f0 = st.calls.length;
  await page.goto((await BASE) + '/divisions.html');
  await until(() => libCalls(f0).some(c => c.query.tagged === 'count' && c.status != null), 8000);
  await until(async () => (await dotInfo(page)).dot != null, 4000);
  let s = await dotInfo(page);
  ok('divisions.html: the Mathis door shows, with the green dot: the server\'s count', s.entry && n > 0 && s.dot === String(n) && s.bg === 'rgb(22, 163, 74)', [s, n]);
  ok('  the door says it too; the 10-minute read is armed', /shared with you not opened yet/.test(s.label || '') && s.timers.includes(POLL_MS), [s.label, s.timers]);
  ok('  only the count is asked (?tagged=count), never the list', libCalls(f0).every(c => c.query.tagged === 'count'), libCalls(f0).map(c => c.query));
  ok('  nothing purple on the door', (await purples(page, '#mathisEntry')).length === 0, await purples(page, '#mathisEntry'));
  await shot(page, 'tags-divisions-dot', page.locator('#mathisEntry'));
  // A tag made meanwhile: the tab shown again reads it.
  DOCS.k = await libDoc('tb.owner', { title: 'Stand-in spec K' });
  await plantTag(DOCS.k.id, 'tb.l3', 'tb.owner');
  await page.waitForTimeout(GAP_MS);
  await tabBack(page);
  await until(async () => (await dotInfo(page)).dot === String(n + 1), 6000);
  ok('  the tab shown again: the new count', (await dotInfo(page)).dot === String(n + 1), (await dotInfo(page)).dot);
  // No library any more (403 on the count): the dot it showed goes.
  await page.route(/\/api\/ai\/mathis-library\?tagged=count/, route => route.fulfill({ status: 403, contentType: 'application/json', body: '{"error":"no library"}' }));
  await page.waitForTimeout(GAP_MS);
  await tabBack(page);
  await until(async () => (await dotInfo(page)).dot === null, 6000);
  ok('  then no library (403), the tab shown again: the dot it showed goes', (await dotInfo(page)).dot === null, await dotInfo(page));
  await page.unroute(/\/api\/ai\/mathis-library\?tagged=count/);
  // Everything opened: no dot.
  await q('UPDATE mathis_library_tags SET seen_at = NOW() WHERE user_id = $1 AND removed_at IS NULL', [IDS['tb.l3']]);
  await page.waitForTimeout(GAP_MS);
  await tabBack(page);
  await until(async () => (await dotInfo(page)).dot === null, 6000);
  ok('  nothing new: no dot, and the door says just its name', (await dotInfo(page)).dot === null && !/shared with you/.test((await dotInfo(page)).label || ''));
  // A login with no library: the count answers 403, and no dot is drawn.
  await q('UPDATE mathis_library_tags SET seen_at = NULL WHERE user_id = $1 AND removed_at IS NULL', [IDS['tb.l3']]);
  const p2 = await newPage(ctx, 'tb.l3');
  await p2.route(/\/api\/ai\/mathis-library\?tagged=count/, route => route.fulfill({ status: 403, contentType: 'application/json', body: '{"error":"no library"}' }));
  await p2.goto((await BASE) + '/divisions.html');
  await p2.waitForTimeout(1200);
  const s2 = await dotInfo(p2);
  ok('  no library (403): the door, and no dot', s2.entry && s2.dot === null, s2);
  await noErrors(page, 'divisions.html');
  await noErrors(p2, 'divisions.html (403)');
  await ctx.close();
}

async function chipsSearchAnswer() {
  await age();
  // A name with markup in it, as the server could send it in a card's chips: drawn as text.
  DOCS.m = await libDoc('tb.owner', { title: 'Stand-in Spec M' });
  const { ctx, page } = await openConsole('tb.owner');
  await ask(page, 'tag tb.l3b on Stand-in Spec M');
  const c = await waitCard(page, -1, x => x.status === 'proposed');
  ok('(setup) a tag card for tb.l3b', c && c.status === 'proposed' && btn(c, 'confirm'), c && [c.status, c.err]);
  await page.route(/\/api\/ai\/mathis-actions(\?|$)/, async route => {
    const req = route.request();
    if (req.method() !== 'POST' || !/"op":"confirm"/.test(req.postData() || '')) return route.continue();
    const res = await route.fetch();
    const j = await res.json();
    for (const b of (j.card && j.card.blocks) || []) for (const r of b.rows || []) if (r.key === 'people') { r.chips = [CANARY_USER, 'tb.l3b']; r.after = CANARY_USER + ' and tb.l3b'; }
    return route.fulfill({ response: res, json: j });
  });
  if (c && btn(c, 'confirm')) await click(page, 'confirm');
  const done = await waitCard(page, -1, x => x.status === 'done');
  const pw = await page.evaluate(() => Boolean(window.__pwnU));
  ok('a done card whose chips carry a username with markup in it: the same characters, as text, no element made, no script run', done && done.status === 'done'
    && J(done.chips) === J([CANARY_USER, 'tb.l3b']) && done.chipMarkup === 0 && !pw, done && [done.status, done.chips, done.chipMarkup, pw]);
  await page.unroute(/\/api\/ai\/mathis-actions(\?|$)/);
  await noErrors(page, 'the owner\'s console');
  await ctx.close();

  // tb.l3: A not opened.
  await q('UPDATE mathis_library_tags SET seen_at = NULL WHERE doc_id = $1 AND user_id = $2', [DOCS.a.id, IDS['tb.l3']]);
  const l3 = await openConsole('tb.l3');
  await openDrawer(l3.page);
  let s = await sharedInfo(l3.page);
  ok('(setup) Shared with me shows, A New', s.shown && itemOf(s, DOCS.a.id) && itemOf(s, DOCS.a.id).isNew, s.items.map(x => [x.id, x.isNew]));
  // A search in the drawer: its results in place of the folder, and Shared with me steps aside with it.
  await l3.page.fill('#libQ', 'Stand-in');
  await until(() => l3.page.evaluate(() => document.getElementById('libDrawer').classList.contains('finding')), 6000);
  s = await sharedInfo(l3.page);
  ok('a search in the Library: Shared with me is not shown while it is', !s.shown, s.shown);
  await l3.page.fill('#libQ', '');
  await until(() => l3.page.evaluate(() => !document.getElementById('libDrawer').classList.contains('finding')), 6000);
  s = await sharedInfo(l3.page);
  ok('  cleared: Shared with me shows again', s.shown, s.shown);
  // Everything opened elsewhere, the drawer open: an answer (with no count in it) brings the list in line with the dot.
  await q('UPDATE mathis_library_tags SET seen_at = NOW() WHERE user_id = $1 AND removed_at IS NULL', [IDS['tb.l3']]);
  await l3.page.waitForTimeout(GAP_MS);
  await ask(l3.page, 'what jobs are open?');
  await until(async () => { const x = await sharedInfo(l3.page); return x.dot === null && x.items.length && !x.items.some(i => i.isNew); }, 6000);
  s = await sharedInfo(l3.page);
  ok('the drawer open, all opened elsewhere, then an answer: no dot, and the list says the same (nothing New, no "new")', s.dot === null && s.pill === null
    && s.items.length > 0 && !s.items.some(i => i.isNew), [s.dot, s.pill, s.items.map(x => [x.id, x.isNew])]);
  await noErrors(l3.page, 'the console');
  await l3.ctx.close();
}

async function olderServer() {
  // A server from before Shared with me: ?tagged=count answers the whole listing, not a count.
  await q('UPDATE mathis_library_tags SET seen_at = NULL WHERE doc_id = $1 AND user_id = $2', [DOCS.a.id, IDS['tb.l3']]);
  const LISTING = JSON.stringify({ documents: [], folders: [] });
  const ctx = await newContext();
  const page = await newPage(ctx, 'tb.l3');
  let counts = 0;
  await page.route(/\/api\/ai\/mathis-library\?tagged=count/, route => { counts++; return route.fulfill({ status: 200, contentType: 'application/json', body: LISTING }); });
  await page.goto((await BASE) + '/mathis.html');
  await page.waitForFunction(() => window.Mathis && typeof window.Mathis.ask === 'function', null, { timeout: 15000 });
  await until(() => counts > 0, 8000);
  await page.waitForTimeout(500);
  let s = await sharedInfo(page);
  ok('mathis.html, an answer that is not a count: no dot, and the next read is an hour away (not 10 minutes)', s.dot === null && counts === 1 && s.timers.includes(60 * 60 * 1000), [s.dot, counts, s.timers]);
  await page.waitForTimeout(GAP_MS);
  await tabBack(page);
  await page.waitForTimeout(800);
  ok('  the tab shown again within the hour: not asked again', counts === 1, counts);
  await noErrors(page, 'the console');
  const dv = await newPage(ctx, 'tb.l3');
  let dcounts = 0;
  await dv.route(/\/api\/ai\/mathis-library\?tagged=count/, route => { dcounts++; return route.fulfill({ status: 200, contentType: 'application/json', body: LISTING }); });
  await dv.goto((await BASE) + '/divisions.html');
  await until(() => dcounts > 0, 8000);
  await dv.waitForTimeout(500);
  const timers = await dv.evaluate(() => (window.__longTimers || []).slice());
  ok('divisions.html, the same: no dot, the next read an hour away', (await dv.evaluate(() => { const d = document.getElementById('mathisTagDot'); return Boolean(d) && d.hidden; }))
    && dcounts === 1 && timers.includes(60 * 60 * 1000), [dcounts, timers]);
  await dv.waitForTimeout(GAP_MS);
  await tabBack(dv);
  await dv.waitForTimeout(800);
  ok('  the tab shown again within the hour: not asked again', dcounts === 1, dcounts);
  await noErrors(dv, 'divisions.html');
  await ctx.close();
}

async function fieldOnly() {
  const f0 = st.calls.length;
  const { ctx, page } = await openConsole('tb.field', { fieldOnly: true });
  await until(() => st.calls.slice(f0).some(c => c.path === '/api/ai/mathis-module' && /catalog/.test(J(c.query)) && c.status != null), 8000);
  await page.waitForTimeout(1500);
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.waitForTimeout(500);
  const s = await sharedInfo(page);
  // (The page's own ?probe=1, from before, asks whether there is a library at all.) Only this login's requests:
  // a page of an earlier section, closed, can still have one on its way.
  const own = libCalls(f0).filter(c => c.auth === 'Bearer ' + TOKENS['tb.field']);
  ok('a field-only login (no library): Shared with me is never asked, for the list or the count; no dot, no list',
    own.length > 0 && !own.some(c => c.query.tagged != null || c.query.tags != null) && s.dot === null && !s.shown,
    [libCalls(f0).map(c => [c.query, c.auth === 'Bearer ' + TOKENS['tb.field']]), s.dot, s.shown]);
  ok('  and no 10-minute read armed', !s.timers.includes(POLL_MS), s.timers);
  await noErrors(page, 'the console');
  await ctx.close();
}

async function olderWidget() {
  const f0 = st.calls.length;
  const { ctx, page } = await openConsole('tb.l3', { widget: widgetWithoutTags() });
  await (async q => { if (!(await q.isVisible('#openLibrary')) && await q.isVisible('#openHistory')) { await q.click('#openHistory'); await q.waitForTimeout(250); } await q.click('#openLibrary'); })(page); // the Library: at the chats column's foot, behind the menu button under 900 px
  await until(() => page.evaluate(() => document.querySelectorAll('#libList li').length > 0), 8000);
  const s = await sharedInfo(page);
  ok('a cached widget with no library.tagged: the drawer\'s files as before, no Shared with me, no dot', !s.shown && s.dot === null
    && (await page.locator('#libList li').count()) > 0, [s.shown, s.dot]);
  ok('  and no tag request at all', !libCalls(f0).some(c => c.query.tagged != null || c.query.tags != null), libCalls(f0).map(c => c.query));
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
    await section('Claims', claims);
    await section('Shared with me, its text', sharedList);
    await section('The dot agrees with the list', dotAgrees);
    await section('Remove, Cancel and Undo', removeUndo);
    await section('Opened or Not yet', status);
    await section('An older tab', olderTab);
    await section('The door on divisions.html', divisionsDot);
    await section('Chips, a search, and an answer with the drawer open', chipsSearchAnswer);
    await section('An older server', olderServer);
    await section('A field-only login', fieldOnly);
    await section('An older widget', olderWidget);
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
