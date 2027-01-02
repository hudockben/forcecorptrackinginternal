#!/usr/bin/env node
'use strict';
/**
 * docs8 F1: the console draws a file Mathis made as a card (Preview,
 * Download, Save…) and its save card, claimed as 'make', in a real browser,
 * against the real handlers on a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-mathis-made-card-browser.js
 *      (schema applied: auth-schema.sql then neon-schema.sql; Chromium at
 *       PW_CHROMIUM or /opt/pw-browsers/chromium; skips when playwright or
 *       Chromium is missing). ONLY=<words> runs the sections whose names hold
 *       them. SHOTS=<folder> also saves preview pictures, at twice the pixels,
 *       each under a red "PREVIEW — STAND-IN DATA, NOT DATAWATCH" banner.
 *
 * What it holds the console to (mathis.html, widget m26):
 *   - claims: the console's questions carry 'make' and its caps 'make'; the
 *     floating panel's are byte for byte as before; the page loads the
 *     widget version its comment names last (m26), and the four tests that
 *     pin it agree;
 *   - T(F)2: a draft's title and file name with markup in them stay text on
 *     the card (no element made from them, no script run);
 *   - the card: the format, title, file name, size, pages, what it was made
 *     from, and Preview, Download and Save…, in green on white, nothing
 *     purple, no dollar amount;
 *   - T(F)3: Preview opens the sandboxed reader on the draft (?draft=N, then
 *     &part=k), "not saved yet"; Download saves the bytes whose SHA-256 the
 *     draft's head gives; one byte of a part changed (or one dropped) is
 *     refused in words and nothing is saved; a draft that is gone says so;
 *   - Save…: a draft titled "Paving, level 1 and up for PO-0118" saved
 *     through the button sends "Save the file you made" with its number
 *     (saveDraft), never its title; the card asks the folder with buttons
 *     and offers Only me; Confirm (its caps carry 'make') saves it; its Undo
 *     is the red, typed card;
 *   - T(F)6: a tab of the build before (no 'make' claim): no made card for
 *     its own make question; Confirm and Cancel (of an interrupted card) get
 *     "This card saves a file Mathis made. This Mathis tab is out of date..."
 *     with no card sent back, and Undo the same words; each shown on the card.
 *
 * Harness copied from scripts/test-mathis-po-files-browser.js (the handlers
 * in-process, a stand-in model in place of the SDK), with the real database
 * driver over a bridge to this Postgres (scripts/test-mathis-make-turn.js's),
 * and the PDF renderer replaced by a one-page PDF made here with pdf-lib.
 * Company MADECARD; invented logins, folders and titles. Every row it stores
 * is deleted at the end.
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

process.env.JWT_SECRET = 'mathis-made-card-browser-secret';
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
// The PDF renderer's stand-in: a real one-page PDF, made here (no Chromium on
// the server side of this test).
const PDFLib = require(path.join(ROOT, 'vendor/pdf-lib.min.js'));
let PDF_BYTES = null;
async function makePdf() {
  const doc = await PDFLib.PDFDocument.create();
  const pg = doc.addPage([612, 792]);
  const font = await doc.embedFont(PDFLib.StandardFonts.Helvetica);
  pg.drawText('Stand-in file, made up for this test.', { x: 72, y: 700, size: 18, font, color: PDFLib.rgb(0.1, 0.12, 0.15) });
  pg.drawRectangle({ x: 72, y: 600, width: 300, height: 60, color: PDFLib.rgb(0.13, 0.77, 0.37) });
  return Buffer.from(await doc.save());
}
let dm = null;
try { dm = require(path.join(ROOT, 'api/lib/doc-make.js')); } catch (e) { console.log('    (no api/lib/doc-make.js: ' + e.message + ')'); }

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 1200) : '')); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const J = v => JSON.stringify(v);

// ── The company ─────────────────────────────────────────────────────────────
const CO = 'MADECARD';
const PEOPLE = {
  // Holds Paving too, so a title naming Paving and a level could be misread as a sharing request.
  'mc.lee': { name: 'Lee M.', roles: { turf: 'level2', paving: 'level2' } },
};
const IDS = {}, TOKENS = {}, FOLDERS = {};

async function cleanUp() {
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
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

async function setUp() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Sample Yard Co.', '{turf,paving}')", [CO]);
  for (const [username, p] of Object.entries(PEOPLE)) {
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
                         VALUES ($1, $2, 'x', 'level1', $3, false) RETURNING id`, [username, CO, JSON.stringify(p.roles)]))[0].id;
    IDS[username] = id;
    TOKENS[username] = jwt.sign({ userId: id, username, name: p.name, companyCode: CO, role: 'level1', divisionRoles: p.roles },
      process.env.JWT_SECRET);
  }
  FOLDERS.a = Number((await q(`INSERT INTO mathis_library_folders (company_code, parent_id, owner_id, owner_name, name, visibility, division, min_level)
    VALUES ($1, NULL, $2, $3, 'Stand-in folder A', 'private', NULL, 'basic') RETURNING id`, [CO, IDS['mc.lee'], 'mc.lee']))[0].id);
}

// ── The server: the repository's pages, and the handlers in-process ────────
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
    const call = { method: req.method, path: p, query: Object.fromEntries(u.searchParams), body, at: Date.now(), status: null, out: null };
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
  page.on('dialog', d => d.accept().catch(() => {}));
  await page.addInitScript(({ token, u, division }) => {
    // Not in the reader's sandboxed frames (no storage there).
    if (window.top !== window) return;
    localStorage.setItem('fct_token', token);
    localStorage.setItem('fct_user', JSON.stringify(u));
    localStorage.setItem('fct_mathis_scope_hint', 'done');
    ['turf', 'paving', 'kiewit', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    if (division) localStorage.setItem('fct_division', division);
  }, { token: TOKENS[user], u: userFor(user), division: o.division || null });
  return page;
}
async function openConsole(user, o = {}) {
  const ctx = o.ctx || await newContext();
  const page = await newPage(ctx, user);
  await page.goto((await BASE) + '/mathis.html');
  await page.waitForFunction(() => window.Mathis && typeof window.Mathis.ask === 'function', null, { timeout: 15000 });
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
// The made card (drawMade): what it says and holds.
const MADE = '#mathis-log .mathis-made';
async function madeInfo(page, i = -1) {
  return page.evaluate(([sel, i]) => {
    const els = [...document.querySelectorAll(sel)];
    const el = i < 0 ? els[els.length + i] : els[i];
    if (!el) return { count: els.length, none: true };
    const txt = s => { const x = el.querySelector(s); return x ? x.textContent : null; };
    const save = el.querySelector('[data-k="save"]');
    return {
      count: els.length, draft: el.getAttribute('data-draft'), text: el.textContent,
      fmt: txt('.mathis-made-fmt'), title: txt('.mathis-card-title b'), meta: txt('.mathis-made-meta'),
      from: [...el.querySelectorAll('.mathis-made-from li')].map(l => l.textContent), counts: txt('.mathis-made-counts'),
      keep: txt('.mathis-made-keep'), line: (() => { const m = el.querySelector('.mathis-open-msg'); return m && !m.hidden ? m.textContent : ''; })(),
      lineErr: Boolean(el.querySelector('.mathis-open-msg.err')),
      buttons: [...el.querySelectorAll('button')].map(b => ({ k: b.dataset.k, text: b.textContent, disabled: b.disabled })),
      // Elements no title or file name may make.
      markup: el.querySelectorAll('img,script,iframe,svg,object,embed,a,style').length,
      titleKids: (() => { const b = el.querySelector('.mathis-card-title b'); return b ? b.children.length : -1; })(),
      saveBg: save ? getComputedStyle(save).backgroundColor : null,
      bg: getComputedStyle(el).backgroundColor,
    };
  }, [MADE, i]);
}
// A change card (row card, needs card): as scripts/test-mathis-po-files-browser.js reads it.
const SEL = '#mathis-log .mathis-card:not(.mathis-made), #mathis-log .mathis-needs';
async function cardInfo(page, i = -1) {
  return page.evaluate(([sel, i]) => {
    const els = [...document.querySelectorAll(sel)];
    const el = i < 0 ? els[els.length + i] : els[i];
    if (!el) return null;
    const one = s => el.querySelector(s);
    const txt = s => { const x = one(s); return x ? x.textContent : null; };
    return {
      count: els.length, status: el.dataset.status, cls: el.className, text: el.textContent,
      title: txt('.mathis-card-title'), question: txt('.mathis-needs-q'),
      rows: [...el.querySelectorAll('.mathis-card-row')].map(r => ({ k: (r.querySelector('.mathis-card-k') || {}).textContent, v: (r.querySelector('.mathis-card-v') || {}).textContent })),
      buttons: [...el.querySelectorAll('button')].map(b => ({ k: b.dataset.k, text: b.textContent, disabled: b.disabled })),
      ack: Boolean(one('.mathis-card-ack input[type="checkbox"]')),
      typed: Boolean(one('.mathis-card-ti')),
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
const madeLoc = page => page.locator(MADE).last();
async function click(page, k, i = -1) {
  const n = await page.locator(SEL).count();
  const idx = i < 0 ? n + i : i;
  await page.locator(SEL).nth(idx).locator(`[data-k="${k}"]`).click();
}
const clickMade = (page, k) => madeLoc(page).locator(`[data-k="${k}"]`).click();
const rowOf = (c, label) => c && c.rows.find(r => r.k === label);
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
    if (!root) return ['nothing at ' + s];
    for (const el of [root, ...root.querySelectorAll('*')]) {
      const cs = getComputedStyle(el);
      for (const k of ['color', 'backgroundColor', 'borderLeftColor', 'borderTopColor']) {
        const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?/.exec(cs[k]);
        if (!m || (m[4] != null && Number(m[4]) === 0)) continue;
        const h = hue(Number(m[1]), Number(m[2]), Number(m[3]));
        if (h != null && h >= 250 && h <= 320) out.push(el.className + ' ' + k + ' ' + cs[k]);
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
const noMoney = t => !/\$\s?\d/.test(t || '');
const draftRow = id => q('SELECT * FROM mathis_made_drafts WHERE id = $1', [id]).then(r => r[0] || null);
const sha = b => crypto.createHash('sha256').update(b).digest('hex');

// ── The stand-in's tool calls ───────────────────────────────────────────────
// Words only (no records read): a paragraph with no figure, so the file
// passes the maker's own check on the model's words.
function standIn(words, offered) {
  let m;
  if ((m = /^make a PDF titled "(.+)"$/i.exec(words)) && offered.includes('make_document')) {
    return { tool: 'make_document', input: { format: 'pdf', title: m[1], kind: 'memo',
      blocks: [{ type: 'paragraph', text: 'A stand-in note, made up for this test.' }] } };
  }
  // The save card: the folder left to its buttons (a folder named without a name).
  if (words === 'Save the file you made' && offered.includes('propose_save_document')) {
    return { tool: 'propose_save_document', input: { folder: 'my library' } };
  }
  if ((m = /^folder #\d+$/.exec(words)) && offered.includes('propose_save_document')) {
    return { tool: 'propose_save_document', input: { folder: m[0] } };
  }
  return null;
}
const MAKE_Q = t => `make a PDF titled "${t}"`;
/** Asks for a file and waits for its card: the draft's number, or null. */
async function makeOne(page, title) {
  await ask(page, MAKE_Q(title));
  const c = await until(async () => { const x = await madeInfo(page); return x.none ? null : x; }, 8000);
  return c ? Number(c.draft) : null;
}

// ── The sections ────────────────────────────────────────────────────────────
// 'ondemand' (m39): the panel keeps a read it did not ask to see closed under the answer.
// 'markdown' (m41, part 1b): the panel draws the answer's words like a chat.
const PANEL_RENDERS = [
  ['query', 'library', 'open', 'preview', 'ondemand', 'markdown', 'action', 'multi', 'browse', 'plans', 'compare'],
  ['query', 'library', 'open', 'preview', 'ondemand', 'markdown', 'browse', 'plans', 'compare'],
];
async function claims() {
  // Static: the page's version, the tests that pin it, and the panel's claims as at the start.
  const html = fs.readFileSync(path.join(ROOT, 'mathis.html'), 'utf8');
  const tag = /<script src="mathis\.js\?v=m(\d+)" defer><\/script>/.exec(html);
  const at = tag ? html.indexOf(tag[0]) : -1;
  const comment = at > 0 ? html.slice(html.lastIndexOf('<!--', at), at) : '';
  const named = (comment.match(/\bm(\d+):/g) || []).map(s => Number(s.slice(1, -1)));
  // m26 (this lane, after the branch's m24 and m25) or a later one: the newest the comment names.
  const v = tag ? Number(tag[1]) : 0;
  ok('the page loads the newest widget version its comment names (m26 or later)', tag && v >= 26 && named.length > 0
    && Math.max(...named) === v, [tag && tag[1], named.slice(-4)]);
  const pins = ['scripts/test-mathis-module.js', 'scripts/test-mathis-plain-page-browser.js', 'scripts/test-mathis-preview-widget-browser.js', 'scripts/test-plan-upload-browser.js'];
  const pinRe = n => new RegExp('mathis\\\\?\\.js\\\\?\\?v=m' + n + '\\b|mathis\\.js\\?v=m' + n + '\\b');
  const pinOf = f => { const s = fs.readFileSync(path.join(ROOT, f), 'utf8'); return pinRe(v).test(s) && !pinRe(v - 1).test(s); };
  ok('  …and the four tests that pin it agree (the page\'s version, not the one before)', pins.every(pinOf), pins.filter(f => !pinOf(f)));
  const widget = fs.readFileSync(path.join(ROOT, 'mathis.js'), 'utf8');
  ok('the panel\'s questions claim as at the start (byte for byte)',
    widget.includes("return canAct() ? RENDERS.concat(['action', 'multi', 'browse', 'plans', 'compare']) : RENDERS.concat(['browse', 'plans', 'compare']);"));
  ok('  …and its caps', /payload\.caps = inConsole\(\) \? \[[^\]]*'make'[^\]]*\] : \['multi'\];/.test(widget));

  const { ctx, page } = await openConsole('mc.lee');
  await ask(page, 'what jobs are open?');
  const a = asks()[asks().length - 1];
  ok('the console\'s questions claim \'make\'', a && Array.isArray(a.body.renders) && a.body.renders.includes('make'), a && a.body.renders);
  // The floating panel on a page: its claims as before.
  const pp = await newPage(ctx, 'mc.lee', { division: 'turf' });
  await pp.goto((await BASE) + '/float.html');
  await pp.waitForFunction(() => window.Mathis && typeof window.Mathis.ask === 'function', null, { timeout: 15000 });
  const n0 = asks().length;
  await pp.evaluate(() => window.Mathis.ask('what jobs are open?'));
  await until(() => asks().length > n0, 8000);
  await settle(pp).catch(() => {});
  const pa = asks()[n0];
  ok('the panel\'s questions carry no \'make\', exactly as before', pa && PANEL_RENDERS.some(r => J(r) === J(pa.body.renders)), pa && pa.body.renders);
  await noErrors(page, 'the console');
  await noErrors(pp, 'the panel');
  await ctx.close();
}

async function cardText() {
  const { ctx, page } = await openConsole('mc.lee');
  const CANARY = '<img src=x onerror=window.__pwned=true> <b>Stand-in</b> yard note';
  const FILE_CANARY = '<img src=x onerror=window.__pwned2=true>.pdf';
  // The file name the server writes has no markup (doc-make.js fileNameOf):
  // the answer is changed on its way to the page, so the card gets one.
  await page.route(/\/api\/ai\/mathis(\?|$)/, async route => {
    const r = await route.fetch();
    const text = await r.text();
    const swap = (m, head) => head + '"filename":' + J(FILE_CANARY);
    const body = /event: made\ndata: [^\n]*?"filename":"/.test(text)
      ? text.replace(/(event: made\ndata: [^\n]*?)"filename":"[^"]*"/, swap)
      : text.replace(/("made":\[\{[^\]]*?)"filename":"[^"]*"/, swap);
    const headers = Object.fromEntries(Object.entries(r.headers()).filter(([k]) => !/^(content-length|transfer-encoding|content-encoding)$/i.test(k)));
    return route.fulfill({ status: r.status(), headers, body });
  });
  const id = await makeOne(page, CANARY);
  await page.unroute(/\/api\/ai\/mathis(\?|$)/);
  const c = await madeInfo(page);
  ok('T(F)2 a file made: one card under the answer', id > 0 && c.count === 1, c);
  ok('T(F)2 its title with markup in it is text, exactly as made', c.title === CANARY && c.titleKids === 0, [c.title, c.titleKids]);
  ok('T(F)2 its file name with markup in it is text', (c.meta || '').includes(FILE_CANARY), c.meta);
  ok('T(F)2 no element made from either, and no script run', c.markup === 0
    && await page.evaluate(() => window.__pwned === undefined && window.__pwned2 === undefined), [c.markup]);
  const row = id ? await draftRow(id) : null;
  ok('the card: PDF, the size and "1 page"', c.fmt === 'PDF' && row && (c.meta || '').includes('1 page') && /\d+(\.\d+)? (B|KB)/.test(c.meta || ''), c.meta);
  ok('  what it was made from ("Made from your words only")', c.from.includes('Made from your words only'), c.from);
  ok('  not saved yet, only its maker can open it', /^Not saved yet\. Only you can open it, until .+\.$/.test(c.keep || ''), c.keep);
  ok('  Preview, Download and Save…', J(c.buttons.map(b => b.k)) === J(['preview', 'download', 'save'])
    && J(c.buttons.map(b => b.text)) === J(['Preview', 'Download', 'Save\u2026']), c.buttons);
  ok('  white, Save… in green (#16a34a), nothing purple', c.bg === 'rgb(255, 255, 255)' && c.saveBg === 'rgb(22, 163, 74)'
    && (await purples(page, MADE)).length === 0, [c.bg, c.saveBg, await purples(page, MADE)]);
  ok('  no dollar amount on it', noMoney(c.text), c.text);
  await shot(page, 'made-card', madeLoc(page));
  // A draft that is gone: one sentence, nothing saved.
  await q('DELETE FROM mathis_made_drafts WHERE id = $1', [id]);
  let got = false;
  page.once('download', () => { got = true; });
  await clickMade(page, 'download');
  const gone = await until(async () => { const x = await madeInfo(page); return x.lineErr && x.line ? x : null; }, 6000);
  ok('a draft that is gone: "This file can no longer be opened here…", and nothing saved',
    gone && gone.line === MADE_GONE && !got,
    gone || await madeInfo(page));
  await noErrors(page, 'the console');
  await ctx.close();
}

async function previewDownload() {
  const { ctx, page } = await openConsole('mc.lee');
  const id = await makeOne(page, 'Stand-in yard note');
  const row = id ? await draftRow(id) : null;
  ok('(setup) a draft and its card', Boolean(row), id);
  if (!row) { await ctx.close(); return; }
  // Preview: the sandboxed reader, on the draft.
  const l0 = st.calls.length;
  await clickMade(page, 'preview');
  await page.waitForSelector('.mpv-root', { timeout: 10000 }).catch(() => {});
  const shown = await until(() => page.evaluate(() => {
    const i = document.querySelector('.mpv-page img, .mpv-page canvas');
    return i ? true : null;
  }), 12000);
  const reader = await page.evaluate(() => {
    const r = document.querySelector('.mpv-root');
    const f = document.querySelector('iframe.mpv-engine');
    return r ? { sub: (document.querySelector('.mpv-sub') || {}).textContent || '', title: (document.querySelector('.mpv-title') || {}).textContent || '',
      sandbox: f ? f.getAttribute('sandbox') : null, srcdoc: f ? Boolean(f.getAttribute('srcdoc')) : null, src: f ? f.getAttribute('src') : null } : null;
  });
  const lc = libCalls(l0);
  ok('T(F)3 Preview opens the reader on the draft', Boolean(reader), reader);
  ok('  its engine a sandboxed srcdoc frame (scripts only)', reader && reader.sandbox === 'allow-scripts' && reader.srcdoc === true && !reader.src, reader);
  ok('  the page drawn', Boolean(shown));
  ok('  "not saved yet", never "from the library"', reader && /not saved yet/.test(reader.sub) && !/from the library/.test(reader.sub), reader && reader.sub);
  ok('  read as the draft (?draft=N, then &part=0), never as a library file', lc.some(c => c.query.draft === String(id) && c.query.part == null)
    && lc.some(c => c.query.draft === String(id) && c.query.part === '0') && !lc.some(c => c.query.id != null), lc.map(c => c.query));
  await shot(page, 'made-preview', null);
  await page.click('.mpv-root .mpv-x').catch(() => {});
  await page.waitForFunction(() => !document.querySelector('.mpv-root'), null, { timeout: 5000 }).catch(() => {});

  // Download: the bytes whose SHA-256 the head gives.
  const dl = page.waitForEvent('download', { timeout: 8000 }).catch(() => null);
  await clickMade(page, 'download');
  const got = await dl;
  const bytes = got ? fs.readFileSync(await got.path()) : null;
  ok('T(F)3 Download saves the draft\'s bytes: its size and SHA-256', bytes && bytes.length === Number(row.size_bytes) && sha(bytes) === row.sha256,
    bytes ? [bytes.length, Number(row.size_bytes), sha(bytes) === row.sha256] : 'no download');
  ok('  under its file name', got && got.suggestedFilename() === row.filename, got && got.suggestedFilename());

  // A deliberate break: one byte of the part changed on its way.
  const PART = /\/api\/ai\/mathis-library\?.*part=0/;
  const broken = how => async route => {
    const r = await route.fetch();
    const j = await r.json();
    const b = Buffer.from(j.data, 'base64');
    j.data = (how === 'drop' ? b.subarray(0, b.length - 1) : Buffer.from(b.map((x, i) => (i === 40 ? x ^ 0x01 : x)))).toString('base64');
    return route.fulfill({ response: r, body: JSON.stringify(j) });
  };
  for (const [how, words] of [['swap', 'The download arrived damaged. Try again.'], ['drop', 'The download arrived incomplete. Try again.']]) {
    await page.route(PART, broken(how));
    let saved = false;
    const onDl = () => { saved = true; };
    page.on('download', onDl);
    await clickMade(page, 'download');
    const said = await until(async () => { const x = await madeInfo(page); return x.lineErr && x.line ? x.line : null; }, 6000);
    await sleep(600);
    page.off('download', onDl);
    await page.unroute(PART);
    ok(`T(F)3 one byte of a part ${how === 'swap' ? 'changed' : 'dropped'}: refused, "${words}", and nothing saved`, said === words && !saved, [said, saved]);
  }
  await shot(page, 'made-download-refused', madeLoc(page));
  await noErrors(page, 'the console');
  await ctx.close();
}

const MADE_GONE = 'This file can no longer be opened here. If you saved it, it is in your library; files Mathis makes are kept 24 hours unless saved: ask Mathis to make it again.';
const TITLE = 'Paving, level 1 and up for PO-0118';
const SAVE_ASK = 'Save the file you made';
/** A draft, Save…, the folder pressed: the proposed save card. */
async function saveCard(page, title) {
  const id = await makeOne(page, title);
  const n0 = asks().length;
  await clickMade(page, 'save');
  await settle(page);
  const sentSave = asks()[n0];
  const offeredSave = (sent[sent.length - 1] && sent[sent.length - 1].tools || []).map(t => t.name).filter(n => /^propose_/.test(n));
  const needs = await waitCard(page, -1, x => /mathis-needs/.test(x.cls));
  await click(page, 'choice-0');
  await settle(page);
  const card = await waitCard(page, -1, x => x.status === 'proposed');
  return { id, sentSave, offeredSave, needs, card };
}

async function saveThrough() {
  const { ctx, page } = await openConsole('mc.lee');
  const s = await saveCard(page, TITLE);
  ok('(setup) a draft titled "Paving, level 1 and up for PO-0118"', s.id > 0, s.id);
  const b = s.sentSave && s.sentSave.body;
  ok('Save… asks "Save the file you made", with the draft\'s number (saveDraft)', b && b.message === SAVE_ASK && Number(b.saveDraft) === s.id, b && [b.message, b.saveDraft]);
  ok('  never its title: no "Paving", "level 1" or "PO-0118" in the request', b && !/Paving|level 1|PO-0118/i.test(J(b)), b);
  ok('  the save tool alone is offered on that turn', J(s.offeredSave) === J(['propose_save_document']), s.offeredSave);
  ok('the card asks the folder with buttons', s.needs && /mathis-needs/.test(s.needs.cls) && s.needs.question === 'Which library folder?'
    && s.needs.buttons.some(x => x.text === 'Stand-in folder A'), s.needs);
  const c = s.card;
  ok('then the save card: Only me, in the folder pressed', c && c.status === 'proposed' && rowOf(c, 'Who can read it') && rowOf(c, 'Who can read it').v === 'Only me'
    && rowOf(c, 'Where') && /Stand-in folder A/.test(rowOf(c, 'Where').v), c && c.rows);
  ok('  its file named by its title, and no tick box (no one else reads it)', c && rowOf(c, 'File') && rowOf(c, 'File').v.startsWith(TITLE) && !c.ack, c && [c.rows, c.ack]);
  ok('  no dollar amount on it', c && noMoney(c.text), c && c.text);
  await shot(page, 'made-save-card', cardLoc(page));
  if (!c || c.status !== 'proposed') { await ctx.close(); return; }
  const p0 = posts('confirm').length;
  await click(page, 'confirm');
  const d = await waitCard(page, -1, x => x.status === 'done');
  const sentC = posts('confirm')[p0];
  ok('T(F)6 Confirm\'s caps carry \'make\'; the card is done', sentC && Array.isArray(sentC.body.caps) && sentC.body.caps.includes('make') && d && d.status === 'done',
    [sentC && sentC.body.caps, sentC && sentC.status, d && d.status, d && d.err]);
  ok(`  "Saved "${TITLE}" in your library: Only me."`, d && (d.res || '').includes(`Saved "${TITLE}" in your library: Only me.`), d && d.res);
  const doc = (await q('SELECT * FROM mathis_library_docs WHERE company_code = $1 AND owner_id = $2 AND title = $3', [CO, IDS['mc.lee'], TITLE]))[0];
  ok('  the file is in the library: private, in the folder, its made keys kept; the draft gone', doc && doc.visibility === 'private'
    && Number(doc.folder_id) === FOLDERS.a && doc.made_keys != null && !(await draftRow(s.id)), doc && [doc.visibility, doc.folder_id]);
  await shot(page, 'made-save-done', cardLoc(page));
  // Its Undo: the red, typed card.
  await click(page, 'undo');
  const u = await waitCard(page, -1, x => x.status === 'proposed' && x.typed);
  const red = u && u.typed ? await cardLoc(page).locator('[data-k="confirm"]').evaluate(el => getComputedStyle(el).backgroundColor).catch(() => null) : null;
  ok('its Undo: a red card of its own, the title typed to confirm', u && u.typed && btn(u, 'confirm') && red === 'rgb(185, 28, 28)', u && [u.title, u.buttons, red]);
  await click(page, 'cancel');
  await noErrors(page, 'the console');
  await ctx.close();
}

/* Saved: the made card says so (SV-F1-1), and Save… with a file attached is refused (FM6). */
async function savedState() {
  const { ctx, page } = await openConsole('mc.lee');
  const s = await saveCard(page, 'Stand-in saved note');
  ok('(setup) the save card for a made file', s.card && s.card.status === 'proposed', s.card && [s.card.status, s.card.err]);
  if (!s.card || s.card.status !== 'proposed') { await ctx.close(); return; }
  const before = await madeInfo(page);
  await click(page, 'confirm');
  const d = await waitCard(page, -1, x => x.status === 'done');
  const doc = (await q('SELECT * FROM mathis_library_docs WHERE company_code = $1 AND owner_id = $2 AND title = $3', [CO, IDS['mc.lee'], 'Stand-in saved note']))[0];
  ok('(setup) confirmed: done, and the file is in the library', d && d.status === 'done' && Boolean(doc), d && [d.status, d.err]);
  if (!doc) { await ctx.close(); return; }
  const m = (await until(async () => { const x = await madeInfo(page); return /^Saved/.test(x.keep || '') ? x : null; }, 6000)) || await madeInfo(page);
  ok('its made card, "Not saved yet" before, now says "Saved in your library: Only me."', /^Not saved yet/.test(before.keep || '')
    && m.keep === 'Saved in your library: Only me.', [before.keep, m.keep]);
  ok('  Save… is gone; Preview and Download stay', J(m.buttons.map(b => b.k)) === J(['preview', 'download']), m.buttons);
  const l0 = st.calls.length;
  const dl = page.waitForEvent('download', { timeout: 8000 }).catch(() => null);
  await clickMade(page, 'download');
  const got = await dl;
  const bytes = got ? fs.readFileSync(await got.path()) : null;
  const lc = libCalls(l0);
  const m2 = await madeInfo(page);
  ok('  Download saves the library copy (its size and SHA-256), read by its id, never as the draft', bytes && bytes.length === Number(doc.size_bytes)
    && sha(bytes) === doc.sha256 && lc.some(c => c.query.id === String(doc.id)) && !lc.some(c => c.query.draft != null),
    [bytes && bytes.length, Number(doc.size_bytes), lc.map(c => c.query), m2.line]);
  ok('  and says nothing about the file being gone', !m2.lineErr && !/no longer be opened/.test(m2.text), m2.line);
  const l1 = st.calls.length;
  await clickMade(page, 'preview');
  await page.waitForSelector('.mpv-root', { timeout: 10000 }).catch(() => {});
  const sub = await page.evaluate(() => (document.querySelector('.mpv-root') ? ((document.querySelector('.mpv-sub') || {}).textContent || '') : null));
  const lc1 = libCalls(l1);
  ok('  Preview opens the reader on the library copy, not "not saved yet"', sub != null && !/not saved yet/.test(sub)
    && lc1.some(c => c.query.id === String(doc.id)) && !lc1.some(c => c.query.draft != null), [sub, lc1.map(c => c.query)]);
  await page.click('.mpv-root .mpv-x').catch(() => {});
  await page.waitForFunction(() => !document.querySelector('.mpv-root'), null, { timeout: 5000 }).catch(() => {});
  await shot(page, 'made-saved', madeLoc(page));

  // FM6: Save… with a file attached to the next question.
  const id2 = await makeOne(page, 'Stand-in chip note');
  const attached = await page.evaluate(async id => {
    const r = await fetch('/api/ai/mathis-library?id=' + id, { headers: { Authorization: 'Bearer ' + localStorage.getItem('fct_token') } });
    const j = await r.json();
    return Boolean(j.document) && window.Mathis.library.attach(j.document);
  }, doc.id);
  ok('(setup) a second made file, and a library file attached to the next question', id2 > 0 && attached === true, [id2, attached]);
  const n0 = asks().length;
  await clickMade(page, 'save');
  await sleep(800);
  const m3 = await madeInfo(page);
  ok('Save… with a file attached: refused in words, and no question sent', m3.lineErr
    && m3.line === 'Send or remove the attached files first, then press Save\u2026 again.' && asks().length === n0, [m3.line, asks().length - n0]);
  await noErrors(page, 'the console');
  await ctx.close();
}

const OLD_MAKE = 'This card saves a file Mathis made. This Mathis tab is out of date: reload the page, then try again.';
async function olderTab() {
  const { ctx, page } = await openConsole('mc.lee');
  const s = await saveCard(page, 'Stand-in tab note');
  ok('(setup) a save card made in a current tab', s.card && s.card.status === 'proposed', s.card && [s.card.status, s.card.err]);
  if (!s.card || s.card.status !== 'proposed') { await ctx.close(); return; }
  const row = (await q("SELECT id, status FROM mathis_actions WHERE company_code = $1 AND kind = 'library.save' AND status = 'proposed' ORDER BY created_at DESC LIMIT 1", [CO]))[0];
  // The build before: the same console, claiming 'make' neither on its questions nor in its caps.
  const src = fs.readFileSync(path.join(ROOT, 'mathis.js'), 'utf8');
  // (docs8 F2's 'tags', after it, which a tab from before 'make' never claimed either.)
  const old = src.replace("'places', 'po-file', 'make', 'tags']);", "'places', 'po-file']);")
    .replace("payload.caps = inConsole() ? ['files', 'multi', 'places', 'po-file', 'make', 'tags']", "payload.caps = inConsole() ? ['files', 'multi', 'places', 'po-file']");
  ok('(setup) a console that does not claim \'make\'', old !== src && !/'po-file', 'make'/.test(old));
  const pb = await newPage(ctx, 'mc.lee');
  const kept = await page.evaluate(() => JSON.stringify(Object.fromEntries(Object.entries(sessionStorage))));
  await pb.addInitScript(k => { const o = JSON.parse(k); Object.keys(o).forEach(x => sessionStorage.setItem(x, o[x])); }, kept);
  await pb.route(/\/mathis\.js(\?|$)/, route => route.fulfill({ status: 200, contentType: 'text/javascript', body: old }));
  await pb.goto((await BASE) + '/mathis.html');
  await pb.waitForFunction(() => window.Mathis && typeof window.Mathis.ask === 'function', null, { timeout: 15000 });
  const cb = await waitCard(pb, -1, x => x.status === 'proposed');
  ok('the older tab shows the save card (the conversation reopened), and no made card (F1-1)', cb && cb.status === 'proposed'
    && (await pb.locator(MADE).count()) === 0, cb && [cb.status, cb.title]);
  if (!cb) { await ctx.close(); return; }
  // Confirm.
  const p0 = posts('confirm').length;
  await click(pb, 'confirm');
  await until(() => posts('confirm').length > p0 && posts('confirm')[p0].status != null);
  const sentC = posts('confirm')[p0];
  const e = await waitCard(pb, -1, x => Boolean(x.err));
  ok('T(F)6 its Confirm: the words, and no card sent back', sentC && sentC.status === 409 && sentC.out && sentC.out.error === OLD_MAKE && !('card' in sentC.out),
    sentC && [sentC.status, sentC.out]);
  ok('  shown on the card', e && e.err === OLD_MAKE, e && e.err);
  ok('  nothing saved: the card still waits', (await q('SELECT status FROM mathis_actions WHERE id = $1', [row.id]))[0].status === 'proposed');
  await shot(pb, 'made-older-tab', cardLoc(pb));
  // Cancel of an interrupted card (a Confirm that did not finish).
  await q("UPDATE mathis_actions SET status = 'interrupted' WHERE id = $1", [row.id]);
  await pb.reload();
  await pb.waitForFunction(() => window.Mathis && typeof window.Mathis.ask === 'function', null, { timeout: 15000 });
  const ci = await waitCard(pb, -1, x => x.status === 'interrupted');
  ok('(setup) the older tab shows it interrupted, with Cancel', ci && ci.status === 'interrupted' && btn(ci, 'cancel'), ci && [ci.status, ci.buttons]);
  const c0 = posts('cancel').length;
  await click(pb, 'cancel');
  await until(() => posts('cancel').length > c0 && posts('cancel')[c0].status != null);
  const sentX = posts('cancel')[c0];
  const ex = await waitCard(pb, -1, x => Boolean(x.err));
  ok('T(F)6 its Cancel of the interrupted card: the words, and no card sent back', sentX && sentX.status === 409 && sentX.out && sentX.out.error === OLD_MAKE && !('card' in sentX.out),
    sentX && [sentX.status, sentX.out]);
  ok('  shown on the card; still interrupted', ex && ex.err === OLD_MAKE && (await q('SELECT status FROM mathis_actions WHERE id = $1', [row.id]))[0].status === 'interrupted', ex && ex.err);
  // Undo of a done card: confirmed in the current tab first.
  await q("UPDATE mathis_actions SET status = 'proposed' WHERE id = $1", [row.id]);
  await page.reload();
  await page.waitForFunction(() => window.Mathis && typeof window.Mathis.ask === 'function', null, { timeout: 15000 });
  await waitCard(page, -1, x => x.status === 'proposed');
  await click(page, 'confirm');
  const done = await waitCard(page, -1, x => x.status === 'done');
  ok('(setup) confirmed in the current tab: done', done && done.status === 'done', done && [done.status, done.err]);
  await pb.reload();
  await pb.waitForFunction(() => window.Mathis && typeof window.Mathis.ask === 'function', null, { timeout: 15000 });
  const cd = await waitCard(pb, -1, x => x.status === 'done' && Boolean(btn(x, 'undo')));
  ok('(setup) the older tab shows it done, with Undo', cd && btn(cd, 'undo'), cd && [cd.status, cd.buttons]);
  const u0 = posts('undo').length;
  if (cd && btn(cd, 'undo')) await click(pb, 'undo');
  await until(() => posts('undo').length > u0 && posts('undo')[u0].status != null);
  const sentU = posts('undo')[u0];
  const eu = await waitCard(pb, -1, x => Boolean(x.err));
  ok('T(F)6 its Undo: refused with the same words, shown on the card', sentU && sentU.status === 409 && sentU.out && sentU.out.error === OLD_MAKE
    && eu && eu.err === OLD_MAKE, [sentU && sentU.status, sentU && sentU.out && sentU.out.error, eu && eu.err]);
  ok('  nothing undone: the file stays, no trash card made', (await q("SELECT count(*)::int AS n FROM mathis_actions WHERE company_code = $1 AND kind = 'library.trash' AND thread_id = (SELECT thread_id FROM mathis_actions WHERE id = $2)", [CO, row.id]))[0].n === 0
    && (await q('SELECT count(*)::int AS n FROM mathis_library_docs WHERE company_code = $1 AND title = $2 AND deleted_at IS NULL', [CO, 'Stand-in tab note']))[0].n === 1);
  // The older tab's own make question: no card, no tool; the reload line.
  await fresh(pb);
  const s0 = sent.length;
  await ask(pb, MAKE_Q('Stand-in old tab file'));
  const offeredOld = sent.slice(s0).flatMap(x => (x.tools || []).map(t => t.name));
  const told = J(sent.slice(s0).map(x => x.messages));
  ok('the older tab\'s own make question: no make_document, no made card, and the reload line', !offeredOld.includes('make_document')
    && (await pb.locator(MADE).count()) === 0 && told.includes('from before Mathis could make files here'), [offeredOld.filter(n => /make/.test(n))]);
  await noErrors(pb, 'the older tab');
  await noErrors(page, 'the console');
  await ctx.close();
}

(async () => {
  let launched = false;
  try {
    if (!dm || !dm._deps) throw new Error('api/lib/doc-make.js has no _deps to stand in for the PDF renderer');
    PDF_BYTES = await makePdf();
    dm._deps.render = async () => ({ ok: true, buffer: PDF_BYTES, pageCount: 1 });
    await setUp();
    browser = await chromium.launch({ headless: true, executablePath: CHROME });
    launched = true;
    model = standIn;
    await section('Claims', claims);
    await section('The card, its text', cardText);
    await section('Preview and Download', previewDownload);
    await section('Save through the button', saveThrough);
    await section('An older tab', olderTab);
    await section('Saved', savedState);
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
