#!/usr/bin/env node
'use strict';
/**
 * Open tabs and the Mathis console's change cards, in a real browser, against
 * the real handlers on a real Postgres: what a page already open shows when a
 * card changes the records under it, and the console's own edges.
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-mathis-actions-tabs-browser.js
 *      (schema applied: auth-schema.sql then neon-schema.sql; Chromium at
 *       PW_CHROMIUM or /opt/pw-browsers/chromium; skips when playwright or
 *       Chromium is missing). ONLY=<words> runs the sections whose names hold them.
 *
 *  1. A done card's "Open in Purchase Orders" link, from a console opened
 *     from Turf (fct_division 'turf'): it lands on Purchase Orders, not the
 *     division picker, with the order open, on its page of the list, on the
 *     screen, and fct_division left alone; a login without the system still
 *     goes to the picker.
 *  2. A Purchase Orders tab typing in an order the console deletes: its save
 *     is answered "deleted" and the order leaves the list and the screen at
 *     once — one request, one toast — not at the next minute's poll.
 *  3. A delivery the console deletes, edited in a tab on another device: the
 *     save's answer names it (dropped.lines) and the tab says so.
 *  4. tracker.html open while the console deletes orders on its job: its save
 *     of a deleted order is answered with it dropped, and the page says so and
 *     lets it go; a write of a cost row removed with its order says "removed
 *     with PO-…", not "un-approved in payroll". The same code on all four job
 *     pages.
 *  5. A device whose clock runs 35 minutes fast can confirm a fresh card.
 *  6. A conversation opened again draws the card a stale confirm made right
 *     under the stale card, as it was drawn live.
 *  7. An order booking one job under two sub codes, one invoice shared out on
 *     one day: the console deletes one code's delivery while a Purchase
 *     Orders tab types in the other's — the cursor stays, the keystroke
 *     lands, and the toast names who deleted which delivery without saying a
 *     kept change was lost.
 *  8. The same on tracker.html: the message names the delivery's date,
 *     invoice and sub code, from the save's answer.
 *  9. A delivery the console moves between the job's codes (its cost row
 *     re-coded in place): a job page's copy of the row follows once it reads
 *     the orders, and a Daily Tracking edit from a copy that has not keeps the
 *     row's codes (the server keeps them, and the page takes them).
 *
 * Harness (as scripts/test-mathis-actions-browser.js): a local server serving
 * the repository's own pages and running the handlers in-process, with a
 * stand-in model (the SDK replaced in-process; nothing reaches the network).
 * Company MATHTABS; invented jobs, supplier and people; every row it stores is
 * deleted at the end.
 */

let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
const fs     = require('fs');
const path   = require('path');
const http   = require('http');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const CHROME = [process.env.PW_CHROMIUM, '/opt/pw-browsers/chromium', '/opt/pw-browsers/chromium-1194/chrome-linux/chrome']
  .find(p => p && fs.existsSync(p));
if (!CHROME) { console.log('no Chrome/Chromium on this box — skipping'); process.exit(0); }
if (!fs.existsSync(path.join(ROOT, 'api/ai/mathis-actions.js'))) {
  console.log('  ✗ api/ai/mathis-actions.js is not in this tree: no change cards to test');
  console.log('\n0 passed, 1 failed');
  process.exit(1);
}

const { Pool } = require('pg');
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'mathis-actions-tabs-secret';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://stub/neondb';
// The model is stubbed below; this placeholder only gets the handler past its
// "configured?" check. Nothing here reaches the network.
process.env.ANTHROPIC_API_KEY = 'sk-ant-test-stub';

const pool = new Pool({ connectionString: URL_, max: 8 });
let sqlHook = null;
const makeSql = c => {
  const run = async (text, values) => { if (sqlHook) await sqlHook(text, values); return c.query(text, values).then(r => r.rows); };
  const f = (strings, ...values) => {
    let text = "", vals = values;
    if (typeof strings === "string") { text = strings; vals = values[0] || []; }
    else strings.forEach((s, i) => { text += s + (i < values.length ? "$" + (i + 1) : ""); });
    let p = null; const go = () => (p = p || run(text, vals));
    return { text, values: vals, then(a, b) { return go().then(a, b); }, catch(b) { return go().catch(b); }, finally(x) { return go().finally(x); } };
  };
  f.transaction = async (arr) => {
    const list = typeof arr === "function" ? arr(f) : arr;
    const cl = await c.connect();
    try { await cl.query("BEGIN"); const out = []; for (const x of list) out.push((await cl.query(x.text, x.values)).rows); await cl.query("COMMIT"); return out; }
    catch (e) { await cl.query("ROLLBACK").catch(() => {}); throw e; } finally { cl.release(); }
  };
  return f;
};
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') return { neon: () => makeSql(pool) };
  return origLoad.apply(this, arguments);
};

// ── The stand-in model ──────────────────────────────────────────────────────
// Each section sets `model`: (the user's words, the tools offered) -> a tool
// call { tool, input } or { text }. A turn after a tool result is the answer.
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
  // What the user typed: after the server's preamble, "QUESTION: …".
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
const HANDLERS = {
  '/api/ai/mathis':         require(path.join(ROOT, 'api/ai/mathis.js')),
  '/api/ai/mathis-actions': require(path.join(ROOT, 'api/ai/mathis-actions.js')),
  '/api/ai/mathis-module':  require(path.join(ROOT, 'api/ai/mathis-module.js')),
  '/api/purchase-orders':   require(path.join(ROOT, 'api/purchase-orders.js')),
  '/api/po-catalog':        require(path.join(ROOT, 'api/po-catalog.js')),
  '/api/daily-rows':        require(path.join(ROOT, 'api/daily-rows.js')),
};

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l + (/\(info\)/.test(l) && d !== undefined ? '  :: ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 1500) : '')); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 1200) : '')); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
const clone = o => JSON.parse(JSON.stringify(o));

// ── The company ─────────────────────────────────────────────────────────────
const CO = 'MATHTABS';
const TODAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const PEOPLE = {
  'alex.r': { name: 'Alex R.', roles: { turf: 'admin', paving: 'admin', purchase_orders: 'admin' } },
  'sam.t':  { name: 'Sam T.',  roles: { turf: 'level2' } },
};
const IDS = {}, TOKENS = {};

async function cleanUp() {
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM po_deliveries WHERE company_code = $1', [CO]);
  await q('DELETE FROM purchase_orders WHERE company_code = $1', [CO]);
  await q('DELETE FROM daily_tracking WHERE company_code = $1', [CO]);
  await q('DELETE FROM record_tombstones WHERE company_code = $1', [CO]);
  await q('DELETE FROM record_tombstone_rejects WHERE company_code = $1', [CO]);
  await q('DELETE FROM procurement_items WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM mathis_action_items WHERE action_id IN (SELECT id FROM mathis_actions WHERE company_code = $1)', [CO]);
  await q('DELETE FROM mathis_action_log WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_actions WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_messages WHERE thread_id IN (SELECT id FROM mathis_threads WHERE company_code = $1)', [CO]);
  await q('DELETE FROM mathis_threads WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_usage WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM mathis_gaps WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM users WHERE company_code = $1', [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}

function order(o) {
  return Object.assign({ id: 'b' + Math.random().toString(36).slice(2, 10), po_number: '', title: '', supplier: 'Acme Aggregates', status: 'pending',
    date_created: '2026-12-01', project_id: 'rv', cost_code: '02-200', sub_code: '10', notes: '', lines: [] }, o);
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
async function list(division) {
  const r = await q('SELECT value FROM app_data WHERE key = $1', [`${CO}:fct_purchase_orders:${division}`]);
  return r.length && Array.isArray(r[0].value) ? r[0].value : [];
}
const byNumber = async n => (await list('turf')).filter(o => o.po_number === n);
const actionsOf = user => q('SELECT id, status, kind, turn_id, thread_id, card, undo_of FROM mathis_actions WHERE company_code = $1 AND user_id = $2 ORDER BY created_at, id', [CO, IDS[user]]);
const latest = async user => (await q('SELECT id, status, kind, turn_id, thread_id, card FROM mathis_actions WHERE company_code = $1 AND user_id = $2 ORDER BY created_at DESC, id DESC LIMIT 1', [CO, IDS[user]]))[0] || null;

async function setUp() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Actions Browser Co', '{turf,paving,purchase_orders}')", [CO]);
  for (const [username, p] of Object.entries(PEOPLE)) {
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
                         VALUES ($1, $2, 'x', 'level1', $3, false) RETURNING id`, [username, CO, JSON.stringify(p.roles)]))[0].id;
    IDS[username] = id;
    TOKENS[username] = jwt.sign({ userId: id, username, name: p.name, companyCode: CO, role: 'level1', divisionRoles: p.roles },
      process.env.JWT_SECRET);
  }
  const blob = (k, v) => q('INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb)', [`${CO}:${k}`, JSON.stringify(v)]);
  await blob('fct_projects_index', ['nf1', 'nf2', 'rv']);
  const bid = [{ cost_code: '02-200', sub_code: '10', description: 'Stone Base' }, { cost_code: '03-100', sub_code: '', description: 'Drainage' }];
  await blob('fct_project_nf1', { id: 'nf1', 'project-name': 'Northfield Park – Field 1', 'job-number': '24-101', bidItems: bid });
  await blob('fct_project_nf2', { id: 'nf2', 'project-name': 'Northfield Park – Field 2', 'job-number': '24-102', bidItems: bid });
  await blob('fct_project_rv', { id: 'rv', 'project-name': 'Riverside Complex', 'job-number': '24-118', bidItems: [bid[0]] });
  await blob('fct_lists', { suppliers: [{ name: 'Acme Aggregates' }, { name: 'Valley Sand Co' }], employees: [{ name: 'Alex R.' }, { name: 'Sam T.' }] });
  const seed = [
    order({ id: 'tb114', po_number: 'PO-0114', title: 'Edging stone', date_created: '2026-10-01' }),
    order({ id: 'tb115', po_number: 'PO-0115', title: 'Pea gravel' }),
    order({ id: 'tb117', po_number: 'PO-0117', title: 'Washed stone', status: 'approved' }),
    order({ id: 'tb118', po_number: 'PO-0118', title: 'Fill sand', project_id: 'nf1' }),
  ];
  for (const po of seed) {
    const r = await callApi('POST', '/api/purchase-orders?division=turf', { purchaseOrder: po });
    if (r.statusCode !== 200) throw new Error('seed ' + po.po_number + ' failed: ' + r.statusCode + ' ' + JSON.stringify(r.body));
  }
}

// ── The server: the repository's pages, and the handlers in-process ────────
const st = { calls: [], dropStream: false };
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
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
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
    if (!h && p.startsWith("/api/data/")) return dataApi(req, u, p, body, send);
    if (!h) {
      if (p === '/api/ai/mathis-library') return send(403, { error: 'No library for this login.' });
      if (p === '/api/documents') return send(200, req.method === 'GET' ? { counts: {}, documents: [] } : {});
      return send(200, {});
    }
    const vreq = { method: req.method, url: req.url, query: call.query, body, headers: req.headers };
    // A stream that gives nothing: the handler runs (the card is made), and
    // what it wrote never reaches the page.
    if (p === '/api/ai/mathis' && st.dropStream && call.accept.includes('text/event-stream')) {
      st.dropStream = false;
      const fr = fakeRes();
      try { await h(vreq, fr); } catch (e) { console.log('    (handler threw)', e.message); }
      call.dropped = true;
      call.status = 200;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      return res.end();
    }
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
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream' });
  res.end(fs.readFileSync(f));
});
const BASE = new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));

const asks = () => st.calls.filter(c => c.path === '/api/ai/mathis' && c.method === 'POST');
const posts = op => st.calls.filter(c => c.path === '/api/ai/mathis-actions' && c.method === 'POST' && c.body && c.body.op === op);
const offeredLast = () => ((sent[sent.length - 1] || {}).tools || []).map(t => t.name).filter(n => /^propose_/.test(n));

// ── Browser helpers ─────────────────────────────────────────────────────────
const EXPECTED = /Failed to load resource: the server responded with a status of (400|403|404|409|429|503)/;
let browser;
function userFor(name) {
  const p = PEOPLE[name];
  return { id: IDS[name], username: name, name: p.name, role: 'level1', companyCode: CO, divisionRoles: p.roles,
    allowedDivisions: Object.keys(p.roles) };
}
async function newPage(ctx, user, o = {}) {
  const page = await ctx.newPage();
  page.setDefaultTimeout(8000);
  page.errors = [];
  page.on('pageerror', e => page.errors.push('pageerror: ' + e.message));
  page.on('console', m => { if (m.type() === 'error' && !EXPECTED.test(m.text())) page.errors.push('console: ' + m.text()); });
  page.on('dialog', d => d.accept().catch(() => {}));
  await page.addInitScript(({ token, u, division }) => {
    localStorage.setItem('fct_token', token);
    localStorage.setItem('fct_user', JSON.stringify(u));
    localStorage.setItem('fct_mathis_scope_hint', 'done');
    if (division) localStorage.setItem('fct_division', division);
  }, { token: TOKENS[user], u: userFor(user), division: o.division || null });
  return page;
}
async function openConsole(user, o = {}) {
  const ctx = o.ctx || await browser.newContext(Object.assign({ viewport: o.viewport || { width: 1280, height: 900 }, deviceScaleFactor: 1 },
    o.phone ? { isMobile: true, hasTouch: true } : {}));
  const page = await newPage(ctx, user);
  await page.goto((await BASE) + (o.path || '/mathis.html'));
  await page.waitForFunction(() => window.Mathis && typeof window.Mathis.ask === 'function', null, { timeout: 10000 });
  await page.waitForTimeout(300);
  return { ctx, page };
}
async function openPoTab(ctx, user) {
  const page = await newPage(ctx, user, { division: 'purchase_orders' });
  await page.goto((await BASE) + '/purchase-orders.html');
  await page.waitForFunction(() => typeof purchaseOrders !== 'undefined' && purchaseOrders.length >= 4
    && document.querySelectorAll('#po-body tr.po-head').length >= 4, null, { timeout: 30000 });
  await page.waitForTimeout(400);
  return page;
}
async function ask(page, text, o = {}) {
  const ok_ = await page.evaluate(t => window.Mathis.ask(t), text);
  if (!ok_) throw new Error('the widget did not take the question: ' + text);
  await page.waitForFunction(() => !window.Mathis.busy(), null, { timeout: o.timeout || 20000 });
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
    const a = one('.mathis-card-res a');
    const sib = x => x ? { cls: x.className, text: x.textContent, status: x.dataset ? x.dataset.status || null : null } : null;
    // A card drawn with its answer sits in the answer's figures box, under the words.
    const box = el.parentElement && el.parentElement.classList.contains('mathis-figs') ? el.parentElement : null;
    const before = el.previousElementSibling || (box ? box.previousElementSibling : null);
    return {
      count: els.length,
      status: el.dataset.status, cls: el.className, text: el.textContent,
      title: txt('.mathis-card-title'), titleB: txt('.mathis-card-title b'), meta: txt('.mathis-card-meta'), req: txt('.mathis-card-req'),
      rows: [...el.querySelectorAll('.mathis-card-row')].map(r => ({
        k: r.querySelector('.mathis-card-k').textContent, v: r.querySelector('.mathis-card-v').textContent,
        before: r.querySelector('s') ? r.querySelector('s').textContent : null,
        after: r.querySelector('.chg') ? r.querySelector('.chg').textContent : null,
        badge: r.querySelector('.mathis-card-new') ? r.querySelector('.mathis-card-new').textContent : null })),
      secs: [...el.querySelectorAll('.mathis-card-sec')].map(s => ({ key: s.dataset.key, h: s.querySelector('.h').textContent,
        items: [...s.querySelectorAll('li')].map(l => l.textContent) })),
      buttons: [...el.querySelectorAll('button')].map(b => ({ k: b.dataset.k, text: b.textContent, disabled: b.disabled, cls: b.className,
        pressed: b.getAttribute('aria-pressed') })),
      res: txt('.mathis-card-res'), err: txt('.mathis-card-err'), exp: txt('.mathis-card-exp'), kept: txt('.mathis-needs-k'),
      question: txt('.mathis-needs-q'),
      link: a ? { href: a.getAttribute('href'), target: a.target, rel: a.rel, text: a.textContent } : null,
      typed: one('.mathis-card-ti') ? { id: one('.mathis-card-ti').id, label: txt('.mathis-card-tl'),
        labelFor: one('.mathis-card-tl') ? one('.mathis-card-tl').htmlFor : null } : null,
      prev: sib(before), next: sib(el.nextElementSibling),
      markup: el.querySelectorAll('img,script,iframe').length,
    };
  }, [SEL, i]);
}
const btn = (info, k) => info && info.buttons.find(b => b.k === k);
async function waitCard(page, i, test, ms = 12000) {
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
const SHOTS = process.env.SHOTS ? path.resolve(process.env.SHOTS) : null;
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
async function shot(page, name, locator) {
  if (!SHOTS) return;
  try {
    if (locator) await locator.screenshot({ path: path.join(SHOTS, name + '.png') });
    else await page.screenshot({ path: path.join(SHOTS, name + '.png') });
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


// ── The stand-in model: the words typed pick the proposal ──────────────────
const mkMsg = (title, job) => `make a turf PO to Acme Aggregates for 40 tons of ${title} on ${job || 'Riverside Complex'} under Stone Base, delivered 12/22 at $31`;
function standIn(words) {
  let m;
  if ((m = /make a turf PO to Acme Aggregates for 40 tons of ([a-z ]+?) on (Riverside Complex|Northfield Park – Field 1) under Stone Base, delivered 12\/22 at \$31/i.exec(words))) {
    return { tool: 'propose_purchase_order', input: { division: 'turf', job: m[2], cost_code: 'Stone Base', supplier: 'Acme Aggregates',
      title: m[1].trim(), deliveries: [{ date: '12/22', qty: 40, unit_cost: 31 }] } };
  }
  if ((m = /change the title of (PO-\d+) to ([^\n]+?)\s*$/i.exec(words))) {
    return { tool: 'propose_purchase_order_change', input: { division: 'turf', po: m[1].toUpperCase(), set: { title: m[2] } } };
  }
  if ((m = /delete the (\d\d\/\d\d \d+) delivery from (PO-\d+)/i.exec(words))) {
    return { tool: 'propose_delivery_delete', input: { division: 'turf', po: m[2].toUpperCase(), delivery: m[1] } };
  }
  if ((m = /delete the (\d\d\/\d\d [A-Za-z]+) delivery from (PO-\d+)/i.exec(words))) {
    return { tool: 'propose_delivery_delete', input: { division: 'turf', po: m[2].toUpperCase(), delivery: m[1] } };
  }
  if ((m = /move the (\d\d\/\d\d [A-Za-z]+) delivery on (PO-\d+) to (Stone Base|Drainage)/i.exec(words))) {
    return { tool: 'propose_purchase_order_change', input: { division: 'turf', po: m[2].toUpperCase(),
      deliveries: { edit: [{ delivery: m[1], cost_code: m[3] }] } } };
  }
  if ((m = /delete the (\d\d\/\d\d) delivery from (PO-\d+)/i.exec(words))) {
    return { tool: 'propose_delivery_delete', input: { division: 'turf', po: m[2].toUpperCase(), delivery: m[1] } };
  }
  if ((m = /delete (PO-\d+)/i.exec(words))) return { tool: 'propose_purchase_order_delete', input: { division: 'turf', po: m[1].toUpperCase() } };
  return null;
}

// The job pages read their records through /api/data (stubbed here from app_data).
async function dataApi(req, u, p, body, send) {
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

// More orders: fourteen from November (PO-0114, from October, falls on page 2
// of the list; the December ones stay on page 1), one
// with a delivery and its cost row on Northfield Park – Field 1, one with two
// deliveries, and one to edit on the job page.
async function moreOrders() {
  const mk = o => Object.assign({ supplier: 'Acme Aggregates', status: 'pending', date_created: '2026-12-01', project_id: 'rv',
    cost_code: '02-200', sub_code: '10', notes: '', lines: [] }, o);
  const L = (id, date, qty, uc) => ({ id, date, qty: String(qty), unit_cost: String(uc), tax_pct: '', invoice_num: '', employee: '' });
  const list = [];
  for (let i = 0; i < 14; i++) list.push(mk({ id: 'tn' + i, po_number: 'PO-02' + String(i).padStart(2, '0'), title: 'Cones ' + i, date_created: '2026-11-0' + (1 + (i % 9)) }));
  list.push(mk({ id: 'tb116', po_number: 'PO-0116', title: 'Rip rap', lines: [L('tl116a', '2026-12-05', 8, 30), L('tl116b', '2026-12-09', 6, 30)] }));
  list.push(mk({ id: 'tb120', po_number: 'PO-0120', title: 'Topsoil', project_id: 'nf1', lines: [L('tl120a', '2026-12-10', 10, 25)] }));
  list.push(mk({ id: 'tb121', po_number: 'PO-0121', title: 'Sod staples', project_id: 'nf1' }));
  for (const po of list) {
    const r = await callApi('POST', '/api/purchase-orders?division=turf', { purchaseOrder: po });
    if (r.statusCode !== 200) throw new Error('seed ' + po.po_number + ' failed: ' + r.statusCode + ' ' + JSON.stringify(r.body));
  }
}

// A page the browser opened (a link's new tab): its script errors noted as newPage's are.
function watchErrors(page) {
  if (page.errors) return;
  page.errors = [];
  page.on('pageerror', e => page.errors.push('pageerror: ' + e.message));
  page.on('console', m => { if (m.type() === 'error' && !EXPECTED.test(m.text())) page.errors.push('console: ' + m.text()); });
}
async function confirmTyped(page, number) {
  await page.locator(SEL).last().locator('[data-k="typed"]').fill(number);
  await click(page, 'confirm');
  return waitCard(page, -1, x => x.status === 'done' || x.status === 'refused' || x.status === 'stale');
}
const poCalls = (from, method) => st.calls.filter(c => c.path === '/api/purchase-orders' && c.method === method && c.from === from);
async function watchToasts(po) {
  const seen = [];
  await po.exposeFunction('__toastSeen', t => seen.push(t));
  await po.evaluate(() => {
    const t = document.getElementById('toast');
    new MutationObserver(() => { if (t.className.includes('show')) window.__toastSeen(t.textContent); })
      .observe(t, { attributes: true, childList: true, characterData: true, subtree: true });
  });
  return seen;
}
async function openTracker(ctx) {
  const tr = await newPage(ctx, 'alex.r', { division: 'turf' });
  await tr.addInitScript(() => { ['turf', 'paving', 'kiewit', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1')); });
  await tr.goto((await BASE) + '/tracker.html');
  await tr.waitForFunction(() => typeof projectsList !== 'undefined' && projectsList.some(p => p.id === 'nf1')
    && typeof _poLoadOk !== 'undefined' && _poLoadOk && purchaseOrders.some(o => o.po_number === 'PO-0121')
    && purchaseOrders.some(o => o.po_number === 'PO-0120'), null, { timeout: 45000 });
  await sleep(1500);
  return tr;
}

// ── 1. The result card's link opens the order, from a console opened from Turf ──
async function resultLink() {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await newPage(ctx, 'alex.r', { division: 'turf' });
  await page.goto((await BASE) + '/mathis.html');
  await page.waitForFunction(() => window.Mathis && typeof window.Mathis.ask === 'function', null, { timeout: 10000 });
  await page.waitForTimeout(300);
  await ask(page, mkMsg('crusher run'));
  await waitCard(page, -1, x => x.status === 'proposed');
  await click(page, 'confirm');
  const d = await waitCard(page, -1, x => x.status === 'done');
  const made = (await list('turf')).find(o => o.title === 'crusher run');
  ok('(setup) a create confirmed from a console opened from Turf, with its link', Boolean(d && d.link && made), d && [d.status, d.link]);
  if (!made) { await ctx.close(); return; }
  ctx.on('page', watchErrors);
  const [tab] = await Promise.all([ctx.waitForEvent('page'), page.locator(SEL).last().locator('[data-k="link"]').click()]);
  ctx.off('page', watchErrors);
  await tab.waitForLoadState('load').catch(() => {});
  const got = await tab.waitForFunction(id => typeof purchaseOrders !== 'undefined' && purchaseOrders.some(p => p.id === id)
    && document.querySelector('tr.po-head[data-po-row="' + id + '"]'), made.id, { timeout: 20000 }).then(() => true, () => false);
  ok('the link opens the Purchase Orders page, not the division picker', got && /\/purchase-orders\.html\?/.test(tab.url()), tab.url());
  const shown = got ? await tab.evaluate(id => {
    const row = document.querySelector('tr.po-head[data-po-row="' + id + '"]');
    const r = row.getBoundingClientRect();
    return { expanded: expanded.has(id), lines: Boolean(document.querySelector('tr[data-po-row="' + id + '"]:not(.po-head)')),
      inView: r.top >= 0 && r.bottom <= innerHeight, division: filters.division, select: document.getElementById('f-division').value,
      stored: localStorage.getItem('fct_division') };
  }, made.id) : null;
  ok('  the order is open (its deliveries shown) and on the screen', shown && shown.expanded && shown.lines && shown.inView, shown);
  ok('  the list shows its division (Turf), the filter saying so', shown && shown.division === 'turf' && shown.select === 'turf', shown);
  ok('  and nothing is written to fct_division: the other tabs reload into Turf as before', shown && shown.stored === 'turf', shown);
  await noErrors(tab, 'Purchase Orders opened by the link');

  // An older order, on page 2 of the list.
  const t2 = await newPage(ctx, 'alex.r', { division: 'turf' });
  await t2.goto((await BASE) + '/purchase-orders.html?division=turf&po=tb114');
  const g2 = await t2.waitForFunction(() => typeof purchaseOrders !== 'undefined' && purchaseOrders.length > 12
    && document.querySelector('tr.po-head[data-po-row="tb114"]'), null, { timeout: 20000 }).then(() => true, () => false);
  const s2 = g2 ? await t2.evaluate(() => {
    const r = document.querySelector('tr.po-head[data-po-row="tb114"]').getBoundingClientRect();
    return { page, expanded: expanded.has('tb114'), inView: r.top >= 0 && r.bottom <= innerHeight };
  }) : null;
  ok('an order on page 2 of the list: that page is shown, the order open and on the screen', s2 && s2.page === 1 && s2.expanded && s2.inView, s2);
  await noErrors(t2, 'Purchase Orders, page 2');

  // An order no list holds: said, nothing else changed.
  const t3 = await newPage(ctx, 'alex.r', { division: 'turf' });
  await t3.goto((await BASE) + '/purchase-orders.html?division=turf&po=no-such-order');
  await t3.waitForFunction(() => typeof purchaseOrders !== 'undefined' && purchaseOrders.length > 3, null, { timeout: 20000 }).catch(() => {});
  await sleep(500);
  const s3 = await t3.evaluate(() => ({ said: (document.getElementById('toast') || {}).textContent || '',
    whole: typeof filters !== 'undefined' && filters.division === '' && page === 0, at: location.pathname })).catch(e => ({ said: '', err: e.message }));
  ok('an order not on any list: said in a toast, the list left whole', /not on any list/i.test(s3.said) && s3.whole, s3);
  await ctx.close();

  // A login without the Purchase Orders system still goes to the picker.
  const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const p2 = await newPage(ctx2, 'sam.t', { division: 'turf' });
  const went = [];
  p2.on('framenavigated', f => { if (f === p2.mainFrame()) went.push(f.url().replace(/^https?:\/\/[^/]+/, '')); });
  await p2.goto((await BASE) + '/purchase-orders.html?division=turf&po=' + made.id);
  await until(() => !/purchase-orders\.html/.test(p2.url()), 8000);
  await sleep(500);
  ok('a login that does not hold the Purchase Orders system is still sent to the division picker (which passes it on to its own page)',
    went.some(u => /^\/divisions\.html/.test(u)) && !/purchase-orders\.html/.test(p2.url()), went);
  await ctx2.close();
}

// ── 2. A Purchase Orders tab typing in an order Mathis deletes ─────────────
async function poTabTyping() {
  const { ctx, page } = await openConsole('alex.r');
  const po = await openPoTab(ctx, 'alex.r');
  const toasts = await watchToasts(po);
  const id = 'tb117';
  const input = po.locator(`tr.po-head[data-po-row="${id}"] input[placeholder="Material / description"]`);
  await input.click();
  await input.type(' 3/4', { delay: 40 });
  await sleep(1200);
  ok('(setup) the first save landed', (await list('turf')).some(o => o.id === id && /3\/4/.test(o.title)));
  await ask(page, 'delete PO-0117');
  const dc = await confirmTyped(page, 'PO-0117');
  ok('(setup) PO-0117 deleted from the console', dc && dc.status === 'done', dc && [dc.status, dc.res, dc.err]);
  // Back in the tab, the cursor still in the box: the user types on.
  await input.focus().catch(() => {});
  const t0 = Date.now();
  await input.type(' clean', { delay: 60 });
  const gone = await until(() => po.evaluate(i => !purchaseOrders.some(o => o.id === i)
    && !document.querySelector(`[data-po-row="${i}"]`), id), 4000);
  ok('once a save is answered "deleted", the order leaves the list and the screen at once (no wait for the minute poll)', gone,
    await po.evaluate(i => ({ inList: purchaseOrders.some(o => o.id === i), onScreen: Boolean(document.querySelector(`[data-po-row="${i}"]`)) }), id));
  // Typing on goes nowhere: the box went with the order.
  await po.keyboard.type(' stone', { delay: 60 });
  await sleep(1500);
  const sent = poCalls('/purchase-orders.html', 'POST').filter(c => c.at >= t0);
  ok('  one save of it was sent and answered deleted, and no more', sent.length === 1 && sent[0].status === 200 && sent[0].out && sent[0].out.deleted,
    sent.map(c => [c.status, c.out && c.out.deleted]));
  const red = toasts.filter(t => /PO-0117 was deleted/.test(t));
  ok('  one toast says who deleted it and that the change was not kept', red.length === 1 && /by alex\.r/.test(red[0]) && /not kept/.test(red[0]), toasts);
  ok('  the order is not back on the server', !(await list('turf')).some(o => o.id === id));
  ok('  nothing is owed for it', await po.evaluate(i => !(i in _saveTimers) && !_unsaved.has(i), id));
  await noErrors(po, 'Purchase Orders tab');
  await ctx.close();
}

// ── 3. A delivery Mathis deletes, edited in a Purchase Orders tab on another device ──
async function deliveryDropped() {
  const { ctx, page } = await openConsole('alex.r');
  const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 900 } });   // no broadcast reaches it
  const po = await openPoTab(ctx2, 'alex.r');
  const toasts = await watchToasts(po);
  ok('(setup) the tab holds PO-0116 with two deliveries', await po.evaluate(() => (purchaseOrders.find(o => o.id === 'tb116') || { lines: [] }).lines.length === 2));
  await ask(page, 'delete the 12/05 delivery from PO-0116');
  await waitCard(page, -1, x => x.status === 'proposed', 8000);
  const dd = await confirmTyped(page, 'PO-0116');
  ok('(setup) the delivery deleted from the console', dd && dd.status === 'done', dd && [dd.status, dd.res, dd.err]);
  const t0 = Date.now();
  await po.evaluate(() => setLineField('tb116', 'tl116a', 'qty', '9'));
  await sleep(2500);
  const sent = poCalls('/purchase-orders.html', 'POST').filter(c => c.at >= t0);
  ok('its save is answered with the delivery named as dropped', sent.length === 1 && sent[0].out && sent[0].out.dropped
    && sent[0].out.dropped.lines.some(l => l.lineId === 'tl116a' && l.deletedBy === 'alex.r'), sent.map(c => [c.status, c.out && c.out.dropped]));
  ok('  the tab says who deleted the 12/5 delivery, and that the change to it was not kept',
    toasts.some(t => /alex\.r deleted the 12\/5 delivery on PO-0116/.test(t) && /your change to it was not kept/.test(t)), toasts);
  ok('  the delivery is off the tab', await po.evaluate(() => !(purchaseOrders.find(o => o.id === 'tb116') || { lines: [] }).lines.some(l => l.id === 'tl116a')));
  ok('  and not back on the server', !((await list('turf')).find(o => o.id === 'tb116') || { lines: [] }).lines.some(l => l.id === 'tl116a'));
  await noErrors(po, 'Purchase Orders tab, other device');
  await ctx2.close();
  await ctx.close();
}

// ── 4. tracker.html open while Mathis deletes an order on its job ─────────
async function trackerTab() {
  const { ctx, page } = await openConsole('alex.r');
  // Another device: no word of the console's changes reaches it but its own saves' answers.
  const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const tr = await openTracker(ctx2);
  const rowId = ((await list('turf')).find(o => o.id === 'tb120').lines[0] || {}).po_row_id;
  ok('(setup) the tab holds PO-0120 and its cost row', Boolean(rowId) && await tr.evaluate(r => (getProj('nf1').dailyRows || []).some(x => String(x.id) === String(r)), rowId));
  await ask(page, 'delete PO-0121');
  const d1 = await confirmTyped(page, 'PO-0121');
  ok('(setup) PO-0121 deleted from the console', d1 && d1.status === 'done', d1 && [d1.status, d1.res]);
  // The tab, not yet polled, edits PO-0121's title.
  const t1 = Date.now();
  const had = await tr.evaluate(() => { const p = purchaseOrders.find(o => o.po_number === 'PO-0121'); if (!p) return false;
    p.title = 'Sod staples, 8 in'; _poNoteEdit(p.id, 'title'); savePurchaseOrders(); return true; });
  ok('(setup) the tab still held PO-0121 and the user edited its title', had);
  const told = await until(() => tr.evaluate(() => {
    const b = document.getElementById('save-error-banner');
    return b && b.style.display !== 'none' ? (document.getElementById('save-error-msg') || b).textContent : '';
  }), 5000);
  const puts = st.calls.filter(c => c.path === '/api/purchase-orders' && c.method === 'PUT' && c.at >= t1);
  ok('(setup) its whole-list save is answered 200 with PO-0121 dropped', puts.length >= 1 && puts[0].status === 200
    && puts[0].out.dropped && puts[0].out.dropped.orders.some(o => o.po_number === 'PO-0121'), puts.map(c => [c.status, c.out && c.out.dropped]));
  ok('the user is told PO-0121 was deleted, by whom, and that their change was not kept',
    /PO-0121 was deleted by alex\.r/.test(told) && /not kept/.test(told), told);
  ok('  PO-0121 is off the tab now, not at the next poll', await tr.evaluate(() => !purchaseOrders.some(o => o.po_number === 'PO-0121')));
  ok('  and not back on the server', !(await list('turf')).some(o => o.id === 'tb121'));
  const n1 = st.calls.filter(c => c.path === '/api/purchase-orders' && c.method === 'PUT' && c.at >= t1).length;
  await tr.evaluate(() => savePurchaseOrders());
  await sleep(1500);
  const next = st.calls.filter(c => c.path === '/api/purchase-orders' && c.method === 'PUT' && c.at >= t1).slice(n1);
  ok('  its next save no longer carries it', next.length === 1 && !JSON.parse(JSON.stringify(next[0].body.purchaseOrders || [])).some(o => o.id === 'tb121'),
    next.map(c => (c.body.purchaseOrders || []).map(o => o.po_number)));

  // Mathis deletes PO-0120 (its cost row goes); the tab writes that row.
  await ask(page, 'delete PO-0120');
  const d2 = await confirmTyped(page, 'PO-0120');
  ok('(setup) PO-0120 deleted from the console, its cost row with it', d2 && d2.status === 'done'
    && !(await q('SELECT 1 FROM daily_tracking WHERE company_code = $1 AND row_id = $2', [CO, rowId])).length, d2 && [d2.status, d2.res]);
  const t2 = Date.now();
  await tr.evaluate(r => { const row = (getProj('nf1').dailyRows || []).find(x => String(x.id) === String(r));
    row.quantity = 12; row.units_purchased = 12; _drPutNow(row.id, Object.assign({}, row, { _projectId: 'nf1' })); }, rowId);
  const ind = await until(() => tr.evaluate(() => { const el = document.getElementById('dr-save-indicator');
    return el && /error/.test(el.className) ? el.textContent.trim() : ''; }), 5000);
  const dr = st.calls.filter(c => c.path === '/api/daily-rows' && c.method === 'PUT' && c.at >= t2);
  ok('(setup) the write of the removed cost row is 409, removed with PO-0120', dr.length === 1 && dr[0].status === 409 && dr[0].out.removedWith === 'po', dr.map(c => [c.status, c.out]));
  ok('the job page says the row was removed with PO-0120, not "un-approved in payroll"',
    /removed with PO-0120/.test(ind) && !/payroll/i.test(ind), ind);
  ok('  and the row is not re-created', !(await q('SELECT 1 FROM daily_tracking WHERE company_code = $1 AND row_id = $2', [CO, rowId])).length);
  await noErrors(tr, 'tracker');
  await ctx2.close();
  await ctx.close();
}

// The same code on every job page (the four share the purchase-order store).
function jobPagesAlike() {
  const pages = ['tracker.html', 'paving.html', 'kiewit-pinetree.html', 'kiewit-mansio.html'];
  const grab = (src, name) => { const at = src.indexOf('\nfunction ' + name + '('); if (at < 0) return null;
    const end = src.indexOf('\n}\n', at); return src.slice(at, end + 3); };
  const srcs = pages.map(f => fs.readFileSync(path.join(ROOT, f), 'utf8'));
  const take = srcs.map(s => grab(s, '_poTakeDropped'));
  ok('every job page lets a dropped order or delivery go and says so (_poTakeDropped, the same on all four)',
    take.every(Boolean) && take.every(t => t === take[0]), pages.filter((f, i) => !take[i]));
  ok('  each page\'s save reads `dropped` from its answer', srcs.every(s => /if \(j\.dropped && typeof _poTakeDropped === 'function'\) _poTakeDropped\(j\.dropped\);/.test(s)));
  ok('  each page shows a removed cost row\'s own reason (removedWith po)', srcs.every(s => /j && j\.removedWith === 'po' && j\.error/.test(s)));
  for (const name of ['_poDroppedLineText', '_poDroppedRowName', '_poRowsFollowOrder', '_drPoJobOf', '_drTakeKeptCodes']) {
    const got = srcs.map(s => grab(s, name));
    ok(`  ${name} is the same on all four`, got.every(Boolean) && got.every(t => t === got[0]), pages.filter((f, i) => !got[i]));
  }
  ok('  each page sends its copy of the order\'s codes with a raised row\'s write, and replays it so (poJob)',
    srcs.every(s => /const poJob = _drPoJobOf\(rowId\);/.test(s) && /entry\.poJob \? \{ poJob: entry\.poJob \} : \{\}/.test(s)));
  ok('  and its write flushed as the page closes carries it too',
    srcs.every(s => { const f = grab(s, '_drFlushPending'); return Boolean(f) && /const poJob = _drPoJobOf\(rowId\);/.test(f) && /\.\.\.\(poJob \? \{ poJob \} : \{\}\)/.test(f); }));
}

// ── 7–9. An order booking one job under two sub codes ──────────────────────
// Northfield Park – Field 1 under Stone Base (the order's own code) and
// Drainage (a second row): one invoice, KC-200, shared out on 12/8.
async function seedTwoCodes(id, num, lines) {
  const L = (lid, qty, split) => Object.assign({ id: lid, invoice_num: 'KC-200', date: '2026-12-08', qty: String(qty), unit_cost: '31', tax_pct: '', tax: '', employee: '' },
    split ? { split } : {});
  const po = order({ id, po_number: num, title: 'Drain stone', status: 'approved', project_id: 'nf1', cost_code: '02-200', sub_code: '10',
    splits: [{ id: id + 'd', project_id: 'nf1', cost_code: '03-100', sub_code: '' }],
    lines: lines.map(([lid, qty, onDrain]) => L(lid, qty, onDrain ? id + 'd' : '')) });
  const r = await callApi('POST', '/api/purchase-orders?division=turf', { purchaseOrder: po });
  if (r.statusCode !== 200) throw new Error('seed ' + num + ' failed: ' + r.statusCode + ' ' + JSON.stringify(r.body));
  return r.body.purchaseOrder;
}
async function consoleDo(words, number) {
  const { ctx, page } = await openConsole('alex.r');
  await ask(page, words);
  const c = await waitCard(page, -1, x => x.status === 'proposed' || x.status === 'needs');
  let d = null;
  if (c && c.status === 'proposed') {
    if (c.typed) d = await confirmTyped(page, number);
    else { await click(page, 'confirm'); d = await waitCard(page, -1, x => x.status === 'done' || x.status === 'refused' || x.status === 'stale'); }
  }
  await ctx.close();
  return d;
}
async function openTrackerOn(ctx, num) {
  // As openTracker, waiting for this order (section 4 deletes PO-0120 and PO-0121).
  const tr = await newPage(ctx, 'alex.r', { division: 'turf' });
  await tr.addInitScript(() => { ['turf', 'paving', 'kiewit', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1')); });
  await tr.goto((await BASE) + '/tracker.html');
  await tr.waitForFunction(n => typeof projectsList !== 'undefined' && projectsList.some(p => p.id === 'nf1')
    && typeof _poLoadOk !== 'undefined' && _poLoadOk && purchaseOrders.some(o => o.po_number === n), num, { timeout: 45000 });
  await sleep(1500);
  await tr.evaluate(() => { const b = document.querySelector('.tab-btn[data-tab="po"]'); if (b) b.click(); });
  await sleep(400);
  return tr;
}
const bannerOf = tr => until(() => tr.evaluate(() => { const b = document.getElementById('save-error-banner');
  return b && b.style.display !== 'none' ? (document.getElementById('save-error-msg') || b).textContent.trim() : ''; }), 8000);

async function poTabTwoCodes() {
  await seedTwoCodes('tb400', 'PO-0400', [['f400', 20, false], ['c400', 12, true]]);
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 950 } });
  const po = await openPoTab(ctx, 'alex.r');
  const toasts = await watchToasts(po);
  await po.waitForFunction(() => purchaseOrders.some(o => o.id === 'tb400'), null, { timeout: 15000 });
  await po.evaluate(() => { if (!expanded.has('tb400')) toggleLines('tb400'); });
  await sleep(500);
  const dd = await consoleDo('delete the 12/08 12 delivery from PO-0400', 'PO-0400');
  ok('(setup) the Drainage delivery deleted from the console; Stone Base stays', dd && dd.status === 'done'
    && (await byNumber('PO-0400'))[0].lines.map(l => l.id).join() === 'f400', dd && [dd.status, dd.res]);
  // The user types in the Stone Base delivery's quantity; the save goes and is answered with Drainage dropped.
  const sel = `#po-body input[oninput*="'f400','qty'"]`;
  await po.click(sel, { clickCount: 3 });
  await po.keyboard.type('2');
  await until(() => toasts.some(t => /PO-0400/.test(t)), 6000);
  await sleep(300);
  const mid = await po.evaluate(s => { const a = document.activeElement; return Boolean(a && a.matches && a.matches(s)); }, sel);
  await po.keyboard.type('5');
  await sleep(2000);
  const box = await po.evaluate(s => { const i = document.querySelector(s); return i ? i.value : null; }, sel);
  const f = ((await byNumber('PO-0400'))[0].lines || []).find(l => l.id === 'f400');
  const t = toasts.find(x => /PO-0400/.test(x)) || '';
  ok('the cursor stays in the Stone Base quantity box when the Drainage delivery is let go', mid, toasts);
  ok('  the next keystroke lands: the box reads 25, and 25 is stored', box === '25' && f && String(f.qty) === '25', { box, stored: f && f.qty });
  ok('  the Drainage delivery is off the screen', await po.evaluate(() => !document.querySelector('[data-po-line="c400"]')
    && !(purchaseOrders.find(o => o.id === 'tb400') || { lines: [] }).lines.some(l => l.id === 'c400')));
  ok('the toast names who deleted which delivery: "alex.r deleted the 12/8 Drainage delivery (KC-200) on PO-0400"',
    /alex\.r deleted the 12\/8 Drainage delivery \(KC-200\) on PO-0400/.test(t), toasts);
  ok('  and does not say the user\'s change was not kept (it was to Stone Base, and it was kept)', t && !/not kept/.test(t), toasts);
  await po.evaluate(() => document.activeElement && document.activeElement.blur());
  await sleep(300);
  await noErrors(po, 'Purchase Orders tab, two codes');
  await ctx.close();
}

async function trackerTwoCodes() {
  await seedTwoCodes('tb410', 'PO-0410', [['f410', 20, false], ['c410', 12, true]]);
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 950 } });
  const tr = await openTrackerOn(ctx, 'PO-0410');
  const dd = await consoleDo('delete the 12/08 12 delivery from PO-0410', 'PO-0410');
  ok('(setup) the Drainage delivery of PO-0410 deleted from the console', dd && dd.status === 'done', dd && [dd.status, dd.res]);
  const t1 = Date.now();
  await tr.evaluate(() => { const p = purchaseOrders.find(o => o.id === 'tb410'); p.lines.find(x => x.id === 'f410').qty = '22';
    _poNoteLineEdit(p.id, 'f410', 'qty'); savePurchaseOrders(); });
  const told = await bannerOf(tr);
  const puts = st.calls.filter(c => c.path === '/api/purchase-orders' && c.method === 'PUT' && c.at >= t1);
  const dl = puts.map(c => c.out && c.out.dropped && c.out.dropped.lines).filter(Boolean)[0] || [];
  ok('(setup) the save is answered with the Drainage delivery dropped, its date, invoice and row named',
    dl.length === 1 && dl[0].lineId === 'c410' && dl[0].date === '2026-12-08' && dl[0].invoice_num === 'KC-200' && dl[0].cost_code === '03-100' && dl[0].edited === false,
    puts.map(c => [c.status, c.out && c.out.dropped]));
  ok('the job page names who deleted which delivery: "alex.r deleted the 12/8 Drainage delivery (KC-200) on PO-0410"',
    /alex\.r deleted the 12\/8 Drainage delivery \(KC-200\) on PO-0410/.test(told), told);
  ok('  and does not say the user\'s change was not kept (their change to Stone Base was kept)', told && !/not kept/.test(told), told);
  ok('  their change was kept', String(((await byNumber('PO-0410'))[0].lines.find(l => l.id === 'f410') || {}).qty) === '22');
  await noErrors(tr, 'tracker, two codes');
  await ctx.close();
}

async function trackerRecode() {
  // Moved from the console between the job's two codes: its cost row is
  // re-coded in place. A job page that held the row as it was then edits it
  // in Daily Tracking.
  await seedTwoCodes('tb420', 'PO-0420', [['c420', 12, true]]);
  await seedTwoCodes('tb421', 'PO-0421', [['c421', 9, true]]);
  const rowOf = async (num, lid) => ((await byNumber(num))[0].lines.find(l => l.id === lid) || {}).po_row_id;
  const r420 = await rowOf('PO-0420', 'c420'), r421 = await rowOf('PO-0421', 'c421');
  const codes = async id => { const r = (await q('SELECT cost_code, sub_code, quantity FROM daily_tracking WHERE company_code = $1 AND row_id = $2', [CO, id]))[0];
    return r ? [r.cost_code || '', r.sub_code || '', Number(r.quantity)] : null; };
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 950 } });
  const tr = await openTrackerOn(ctx, 'PO-0421');
  await tr.waitForFunction(ids => ids.every(id => (getProj('nf1').dailyRows || []).some(x => String(x.id) === String(id))), [r420, r421], { timeout: 20000 });
  for (const num of ['PO-0420', 'PO-0421']) {
    const d = await consoleDo(`move the 12/08 Drainage delivery on ${num} to Stone Base`, num);
    ok(`(setup) ${num}'s delivery moved to Stone Base from the console`, d && d.status === 'done', d && [d.status, d.res]);
  }
  ok('(setup) their rows are re-coded to 02-200 / 10 on the server', JSON.stringify((await codes(r420)).slice(0, 2)) === '["02-200","10"]'
    && JSON.stringify((await codes(r421)).slice(0, 2)) === '["02-200","10"]', [await codes(r420), await codes(r421)]);
  // PO-0421: the edit before any read of the orders — the server keeps the codes, and says so.
  const t0 = Date.now();
  await tr.evaluate(r => { const row = getProj('nf1').dailyRows.find(x => String(x.id) === String(r)); row.quantity = 8;
    _drPutNow(row.id, Object.assign({}, row, { _projectId: 'nf1' })); }, r421);
  await until(async () => (await codes(r421))[2] === 8, 6000);
  await sleep(500);
  const put = st.calls.filter(c => c.path === '/api/daily-rows' && c.method === 'PUT' && c.at >= t0)[0];
  ok('an edit from a copy that has not read the move: the row keeps Stone Base', JSON.stringify(await codes(r421)) === '["02-200","10",8]',
    [await codes(r421), put && put.body && put.body.poJob]);
  ok('  the page sent its copy of the order\'s codes for the row, and was told which were kept', put && put.body.poJob && put.body.poJob.cost_code === '03-100'
    && put.out && put.out.codesKept && put.out.codesKept.cost_code === '02-200', put && [put.body.poJob, put.out]);
  const local2 = await until(() => tr.evaluate(r => { const x = getProj('nf1').dailyRows.find(y => String(y.id) === String(r));
    return x && x.cost_code === '02-200' ? [x.cost_code, x.sub_code] : null; }, r421), 4000);
  ok('  and its copy of the row takes them', JSON.stringify(local2) === '["02-200","10"]', local2);
  // PO-0420: the page reads the list again (as its poll does), then the edit.
  await tr.evaluate(() => _poReread());
  await sleep(1500);
  const local = await tr.evaluate(r => { const x = getProj('nf1').dailyRows.find(y => String(y.id) === String(r)); return x && [x.cost_code || '', x.sub_code || '']; }, r420);
  ok('after reading the orders again, the page\'s copy of the row follows the re-code', JSON.stringify(local) === '["02-200","10"]', local);
  await tr.evaluate(r => { const row = getProj('nf1').dailyRows.find(x => String(x.id) === String(r)); row.quantity = 11;
    _drPutNow(row.id, Object.assign({}, row, { _projectId: 'nf1' })); }, r420);
  await until(async () => (await codes(r420))[2] === 11, 6000);
  ok('  a Daily Tracking edit of it keeps the row under Stone Base', JSON.stringify(await codes(r420)) === '["02-200","10",11]', await codes(r420));
  await noErrors(tr, 'tracker, re-coded rows');
  await ctx.close();
}

// ── 5. A device whose clock runs 35 minutes fast ──────────────────────────
async function clockFast() {
  const { ctx, page } = await openConsole('alex.r');
  await page.evaluate(() => {
    const real = Date.now.bind(Date); const off = 35 * 60000; const D = Date;
    Date.now = () => real() + off;
    window.Date = class extends D { constructor(...a) { if (a.length) super(...a); else super(real() + off); } static now() { return real() + off; } };
  });
  await ask(page, mkMsg('pavers'));
  const c = await waitCard(page, -1, x => x.status === 'proposed' || x.status === 'expired', 6000);
  ok('a fresh card on that device shows its real time left', c && c.status === 'proposed' && /Expires in (29|30|31) min/.test(c.exp || ''), c && [c.status, c.exp]);
  const n = posts('confirm').length;
  if (c && btn(c, 'confirm')) await click(page, 'confirm');
  const after = await waitCard(page, -1, x => x.status === 'done' || x.status === 'expired', 6000);
  ok('  and its Confirm is sent and lands', posts('confirm').length === n + 1 && after && after.status === 'done',
    { sent: posts('confirm').length - n, status: after && after.status, res: after && after.res });
  await noErrors(page, 'console, clock fast');
  await ctx.close();
}

// ── 6. A conversation opened again after a stale confirm ──────────────────
async function reopenAfterStale() {
  const { ctx, page } = await openConsole('alex.r');
  await ask(page, 'change the title of PO-0118 to Fill sand, screened');
  await waitCard(page, -1, x => x.status === 'proposed');
  const cur = (await byNumber('PO-0118'))[0];
  await callApi('POST', '/api/purchase-orders?division=turf', { purchaseOrder: Object.assign(clone(cur), { supplier: 'Valley Sand Co' }), editedFields: ['supplier'] }, 'sam.t');
  await click(page, 'confirm');
  await waitCard(page, -2, x => x.status === 'stale');
  await waitCard(page, -1, x => x.status === 'proposed');
  await ask(page, 'thanks, what else is open on Riverside Complex?');
  const walk = () => page.evaluate(() => {
    const out = [];
    const go = el => { for (const c of el.children) {
      if (c.matches('.mathis-card')) out.push('CARD:' + c.dataset.status);
      else if (c.classList.contains('mathis-msg')) { out.push(c.classList.contains('me') ? 'ME:' + c.textContent.slice(0, 6) : 'AI'); go(c); }
      else go(c);
    } };
    go(document.getElementById('mathis-log'));
    return out;
  });
  const live = await walk();
  const thread = await page.evaluate(() => window.Mathis.threadId());
  await fresh(page);
  await page.evaluate(async id => {
    const r = await fetch('/api/ai/mathis-module?id=' + id, { headers: { Authorization: 'Bearer ' + localStorage.getItem('fct_token') } });
    const j = await r.json();
    window.Mathis.openThread(j.thread.id, j.messages);
  }, thread);
  await until(async () => (await walk()).filter(x => /^CARD/.test(x)).length >= 2, 6000);
  const seq = await walk();
  const iStale = seq.indexOf('CARD:stale'), iNext = seq.indexOf('CARD:proposed'), iMe2 = seq.findIndex(x => /^ME:thanks/.test(x));
  ok('(setup) live: the fresh card right under the stale one', live.indexOf('CARD:proposed') === live.indexOf('CARD:stale') + 1, live);
  ok('opened again: the fresh card is drawn right under the stale card, before the next question',
    iStale >= 0 && iNext === iStale + 1 && iMe2 > iNext, seq);
  await noErrors(page, 'console, reopened');
  await ctx.close();
}

(async () => {
  let launched = false;
  try {
    await setUp();
    await moreOrders();
    browser = await chromium.launch({ headless: true, executablePath: CHROME });
    launched = true;
    model = standIn;
    await section('1. The result link opens the order', resultLink);
    await section('2. A Purchase Orders tab typing in an order Mathis deletes', poTabTyping);
    await section('3. A delivery Mathis deletes, edited on another device', deliveryDropped);
    await section('4. A job page open while Mathis deletes its orders', trackerTab);
    await section('4b. The job pages share it', async () => jobPagesAlike());
    await section('5. A device whose clock runs fast', clockFast);
    await section('6. A conversation opened again after a stale confirm', reopenAfterStale);
    await section('7. A two-code order: the Purchase Orders tab typing while a delivery is let go', poTabTwoCodes);
    await section('8. A two-code order: the job page told which delivery went', trackerTwoCodes);
    await section('9. A delivery moved between a job\'s codes: the job page\'s rows', trackerRecode);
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
