#!/usr/bin/env node
'use strict';
/**
 * Change cards in the Mathis console (mathis.js, widget m10, on mathis.html)
 * and the division change log, in a real browser, against the real handlers
 * on a real Postgres (PLAN-actions 1.4, 1.7, 1.9, 1.11, 1.13, 1.14, section 4
 * "test-mathis-actions-browser.js").
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-mathis-actions-browser.js
 *      (schema applied: auth-schema.sql then neon-schema.sql; Chromium at
 *       PW_CHROMIUM or /opt/pw-browsers/chromium; skips when playwright or
 *       Chromium is missing). SHOTS=<folder> also saves preview pictures.
 *       ONLY=<words> runs the sections whose names hold them.
 *
 * What it holds the console to:
 *   - a card from the model's proposal (event stream), under the answer's
 *     words: the title, the record's rows field by field, "Also changes",
 *     the time left, a green Confirm and a Cancel; every value is text, never
 *     markup; the console claims 'action' and sends a turn id and its day;
 *   - Confirm writes once, double-clicked; the result says what was done,
 *     who confirmed it, links to the order, and offers Undo with its note;
 *     an open Purchase Orders tab in the same browser shows the new order
 *     within seconds, without a reload, on the 'fct-records' message;
 *   - a conversation opened again draws its cards as they stand now;
 *   - Cancel; a card replaced by a newer one; a card that ran out, on the
 *     server and on this device (no request sent);
 *   - an edit card's before -> after;
 *   - a delete card: red, what goes, what stays, what happens afterwards, a
 *     typed number box, Delete enabled only by the exact number (any case),
 *     the server still checking it; done with Undo, which opens a restore
 *     card under it, and once that lands the delete reads "Undone";
 *   - a level 2 user's result: no Undo, the note saying who can;
 *   - a question before the card: one button per choice, sent as the next
 *     message, through two questions to the card;
 *   - an interrupted confirm: "Confirm again" lands it, once;
 *   - a stale confirm: the reason, and the fresh card under it;
 *   - the JSON retry of a question whose stream gave nothing: the same turn
 *     id, one card, one row;
 *   - the floating panel on a division page: never claims 'action', never
 *     sends a turn id, is offered no change tools, and draws no card even
 *     when one is forced on it (stream or JSON);
 *   - a 390 px phone: nothing runs past the screen, the typed box full width,
 *     Delete and Cancel side by side and big enough to tap; the bar fits;
 *   - the keyboard reaches and works a delete card, the focus going to the
 *     result;
 *   - the division change log (mathis.html "Changes"): a division admin sees
 *     who asked, who confirmed, what changed and when, and saves from open
 *     tabs turned away; text as text; a level 2 login has no Changes button;
 *   - a Procurement row's change card and a supplier contact's, and their
 *     Undo cards, say which row or person they change in what is drawn (a
 *     card of one block is drawn without its heading);
 *   - a card of several rows (m18, G6): the console claims 'multi' and sends
 *     it with the confirm; left part done it says exactly which rows are
 *     still changed, with a Retry undo button that puts them back.
 *
 * Harness: a local server serving the repository's own pages and running
 * api/ai/mathis.js (with a stand-in model: the SDK is replaced in-process and
 * nothing reaches the network), api/ai/mathis-actions.js,
 * api/ai/mathis-module.js, api/purchase-orders.js, api/po-catalog.js,
 * api/procurement.js and api/supplier-contacts.js in-process on this Postgres. The library and documents endpoints are
 * stubbed. The test runs against whatever files sit beside it: copied into a
 * worktree of an older commit, it runs against that commit's page and widget.
 *
 * Company MATHACTB; invented jobs, supplier and people. Every row it stores
 * is deleted at the end.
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

process.env.JWT_SECRET = 'mathis-actions-browser-secret';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://stub/neondb';
// The model is stubbed below; this placeholder only gets the handler past its
// "configured?" check. Nothing here reaches the network.
process.env.ANTHROPIC_API_KEY = 'sk-ant-test-stub';

const pool = new Pool({ connectionString: URL_, max: 8 });
let sqlHook = null;
const makeSql = c => async (strings, ...values) => {
  if (typeof strings === 'string') {
    if (sqlHook) await sqlHook(strings, values[0] || []);
    return c.query(strings, values[0] || []).then(r => r.rows);
  }
  let text = '';
  strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
  if (sqlHook) await sqlHook(text, values);
  return c.query(text, values).then(r => r.rows);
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
};
// The row kinds' pages (PR 3), where this tree has them.
for (const [p, f] of [['/api/procurement', 'api/procurement.js'], ['/api/supplier-contacts', 'api/supplier-contacts.js']]) {
  if (fs.existsSync(path.join(ROOT, f))) HANDLERS[p] = require(path.join(ROOT, f));
}
// A delivery row's label names the card's "today" as the card writes it (M/D,
// no leading zeros): "Delivery 1/2", "Delivery 7/15", "Delivery 12/31". That
// is the device's own day, not New York's: mathis.js sends its localDay() as
// body.today, and actionDay() takes it whenever it is within a day of the
// office's, as it is in every real time zone. So it is read off the page.
const deliveryLabel = page => page.evaluate(() => {
  const d = new Date();
  return 'Delivery ' + (d.getMonth() + 1) + '/' + d.getDate();
});

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 1200) : '')); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
const clone = o => JSON.parse(JSON.stringify(o));

// ── The company ─────────────────────────────────────────────────────────────
const CO = 'MATHACTB';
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
  await q('DELETE FROM supplier_contacts WHERE company_code = $1', [CO]).catch(() => {});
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
    order({ id: 'b114', po_number: 'PO-0114', title: 'Edging stone' }),
    order({ id: 'b115', po_number: 'PO-0115', title: 'Pea gravel' }),
    order({ id: 'b117', po_number: 'PO-0117', title: 'Washed stone', status: 'approved' }),
    order({ id: 'b118', po_number: 'PO-0118', title: 'Fill sand', project_id: 'nf1' }),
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

// ── The proposals ───────────────────────────────────────────────────────────
const HOSTILE = '<img src=x onerror="window.__pwned=1">';
const createInput = (title, extra) => Object.assign({ division: 'turf', job: 'Riverside Complex', cost_code: 'Stone Base', supplier: 'Acme Aggregates',
  title, deliveries: [{ date: '12/22', qty: 40, unit_cost: 31 }] }, extra || {});
const createMsg = title => `make a turf PO to Acme Aggregates for 40 tons of ${title} on Riverside Complex under Stone Base, delivered 12/22 at $31`;
// One model for the whole run: the words typed pick the proposal.
function standIn(words) {
  let m;
  if ((m = /make a turf PO to Acme Aggregates for 40 tons of ([a-z ]+?) on Riverside Complex/i.exec(words))) {
    return { tool: 'propose_purchase_order', input: createInput(m[1].trim()) };
  }
  if (/mark PO-0117 closed/i.test(words)) return { tool: 'propose_purchase_order_change', input: { division: 'turf', po: 'PO-0117', set: { status: 'closed' } } };
  if (/change the title of PO-0118 to Fill sand, washed/i.test(words)) {
    return { tool: 'propose_purchase_order_change', input: { division: 'turf', po: 'PO-0118', set: { title: 'Fill sand, washed' } } };
  }
  if ((m = /delete (PO-01\d\d)/i.exec(words))) return { tool: 'propose_purchase_order_delete', input: { division: 'turf', po: m[1].toUpperCase() } };
  // The two-question create (job, then code), answered by the buttons.
  const sand = { division: 'turf', supplier: 'Acme Aggregates', title: 'sand', deliveries: [{ date: 'today', qty: 40, unit_cost: 12 }] };
  if (/40 tons of sand at \$12 on Northfield/i.test(words)) return { tool: 'propose_purchase_order', input: Object.assign({ job: 'Northfield' }, sand) };
  if ((m = /(Northfield Park – Field \d \(24-10\d\))/.exec(words))) {
    return { tool: 'propose_purchase_order', input: Object.assign({ job: m[1] }, sand) };
  }
  if ((m = /(02-200 \/ 10 Stone Base|03-100 Drainage|Stone Base)/.exec(words))) {
    return { tool: 'propose_purchase_order', input: Object.assign({ job: 'Northfield Park – Field 2 (24-102)', cost_code: m[1] }, sand) };
  }
  return null;
}

// ── The sections ────────────────────────────────────────────────────────────
async function createConfirmAndTabs() {
  const { ctx, page } = await openConsole('alex.r');
  const po = await openPoTab(ctx, 'alex.r');
  await po.evaluate(() => {
    window.__stillHere = 'yes';
    window.__msgs = [];
    const ch = new BroadcastChannel('fct-records');
    ch.onmessage = e => window.__msgs.push(e.data);
  });

  const msg = HOSTILE + ' ' + createMsg('riprap');
  await ask(page, msg);
  const a = asks()[asks().length - 1];
  ok('the console claims change cards, with a turn id and its day', a && Array.isArray(a.body.renders) && a.body.renders.includes('action')
    && /^[A-Za-z0-9_-]{8,64}$/.test(a.body.turnId || '') && TODAY_RE.test(a.body.today || ''), a && a.body);
  ok('  over the event stream', a && a.accept.includes('text/event-stream'), a && a.accept);
  ok('  and the model was offered the create tool', offeredLast().length === 0 || sent.some(b => (b.tools || []).some(t => t.name === 'propose_purchase_order')),
    offeredLast());
  const row = await latest('alex.r');
  const rec = row && row.card && row.card.record;
  const c = await waitCard(page, -1, x => x.status === 'proposed');
  ok('a card is drawn from the proposal, proposed', c && c.status === 'proposed' && /mathis-card/.test(c.cls) && !/danger/.test(c.cls), c && c.cls);
  if (!c || !rec) return;
  ok('  titled "Create purchase order", the division quieter', c.titleB === 'Create purchase order' && /· Turf Management$/.test(c.title), c.title);
  ok(`  the new number ${rec} first, marked new`, c.rows[0] && c.rows[0].k === 'PO #' && c.rows[0].v.includes(rec) && c.rows[0].badge === 'new', c.rows[0]);
  ok('  the job, codes, vendor and the delivery, field by field', c.rows.some(r => r.k === 'Job' && /Riverside Complex \(24-118\)/.test(r.v))
    && c.rows.some(r => /Cost \/ Sub Code/.test(r.k) && /02-200/.test(r.v)) && c.rows.some(r => r.k === 'Vendor' && r.v === 'Acme Aggregates')
    && c.rows.some(r => /^Delivery 12\/22/.test(r.k) && /40/.test(r.v)), c.rows);
  ok('  "Also changes" lists the cost row it raises', c.secs.some(s => s.key === 'also' && /Also changes/.test(s.h) && s.items.some(i => /Daily Tracking/.test(i))), c.secs);
  ok('  the time left, and a green Confirm with a Cancel', /^Expires in (29|30) min$/.test(c.exp || '')
    && btn(c, 'confirm') && !btn(c, 'confirm').disabled && /pri/.test(btn(c, 'confirm').cls) && btn(c, 'cancel') && !btn(c, 'cancel').disabled,
  [c.exp, c.buttons]);
  ok('  under the answer\'s words', c.prev && c.prev.text.includes(ANSWER), c.prev);
  ok('  what was typed, quoted, as text: the markup in it is shown, never run', (c.req || '').includes(HOSTILE) && c.markup === 0
    && !(await page.evaluate(() => window.__pwned)), [c.req, c.markup]);
  const look = await page.evaluate(() => {
    const el = [...document.querySelectorAll('#mathis-log .mathis-card')].pop();
    const b = el.querySelector('[data-k="confirm"]');
    return { bg: getComputedStyle(el).backgroundColor, btn: getComputedStyle(b).backgroundColor, color: getComputedStyle(b).color };
  });
  ok('  white, with the app\'s green Confirm', look.bg === 'rgb(255, 255, 255)' && look.btn === 'rgb(21, 128, 61)' && look.color === 'rgb(255, 255, 255)', look);
  await shot(page, 'a1-create-card', cardLoc(page));

  // Confirm, double-clicked: one request, one order.
  const before = posts('confirm').length;
  const tConfirm = Date.now();
  await page.locator(SEL).last().locator('[data-k="confirm"]').dblclick();
  const d = await waitCard(page, -1, x => x.status === 'done');
  ok('a double-click on Confirm sends one confirm', posts('confirm').length - before === 1, posts('confirm').length - before);
  ok('  and the order is stored once', (await byNumber(rec)).length === 1, (await list('turf')).map(o => o.po_number));
  ok('the card says done, who confirmed it and when', d && d.status === 'done' && /Confirmed by alex\.r at \d{1,2}:\d{2}/.test(d.meta || '') && /Done$/.test(d.meta || ''),
    d && d.meta);
  ok(`  what was done: "Created ${rec} in Turf Management."`, d && (d.res || '').includes(`Created ${rec} in Turf Management.`), d && d.res);
  ok('  a link to the order, in a new tab', d && d.link && /^purchase-orders\.html\?division=turf&po=/.test(d.link.href) && d.link.target === '_blank'
    && d.link.rel === 'noopener', d && d.link);
  ok('  Undo, with its note', d && btn(d, 'undo') && !btn(d, 'undo').disabled && /Offered for 24 hours/.test(d.res || ''), d && d.buttons);
  ok('  no Confirm or Cancel left', d && !btn(d, 'confirm') && !btn(d, 'cancel'));
  const focusRes = await page.evaluate(() => document.activeElement && document.activeElement.classList.contains('mathis-card-res'));
  ok('  the focus moved to the result', focusRes);
  await shot(page, 'a2-done-card', cardLoc(page));

  // The open Purchase Orders tab: the new order, without a reload.
  const stored = (await byNumber(rec))[0] || {};
  const seen = await until(() => po.evaluate(n => typeof purchaseOrders !== 'undefined' && purchaseOrders.some(o => o.po_number === n)
    && document.getElementById('po-body').textContent.includes(n), rec), 10000, 100);
  ok('an open Purchase Orders tab shows the new order within seconds (its own poll is a minute)', seen && Date.now() - tConfirm < 15000, Date.now() - tConfirm);
  ok('  without reloading', (await po.evaluate(() => window.__stillHere)) === 'yes');
  ok('  it re-read the orders after the confirm', st.calls.some(x => x.path === '/api/purchase-orders' && x.method === 'GET' && x.from === '/purchase-orders.html' && x.at >= tConfirm));
  const msgs = await po.evaluate(() => window.__msgs);
  ok('  told on "fct-records": { kind: "po", division: "turf", ids: [the order id] }', msgs.length === 1 && msgs[0].kind === 'po' && msgs[0].division === 'turf'
    && Array.isArray(msgs[0].ids) && msgs[0].ids.length === 1 && msgs[0].ids[0] === String(stored.id), msgs);

  // A conversation opened again: its card, as it stands now, after its answer.
  const thread = await page.evaluate(() => window.Mathis.threadId());
  await fresh(page);
  ok('(setup) a new conversation has no card', (await page.locator(SEL).count()) === 0);
  await page.evaluate(async id => {
    const r = await fetch('/api/ai/mathis-module?id=' + id, { headers: { Authorization: 'Bearer ' + localStorage.getItem('fct_token') } });
    const j = await r.json();
    window.Mathis.openThread(j.thread.id, j.messages);
  }, thread);
  const re = await waitCard(page, -1, x => x.status === 'done', 6000);
  ok('the conversation opened again draws its card, done, with Undo', re && re.count === 1 && re.status === 'done' && btn(re, 'undo'), re && [re.count, re.status]);
  ok('  after the answer that made it', re && re.prev && re.prev.text.includes(ANSWER) && !/\bme\b/.test(re.prev.cls), re && re.prev);
  ok('  and announces nothing again', (await po.evaluate(() => window.__msgs.length)) === 1);
  await noErrors(page, 'console');
  await noErrors(po, 'Purchase Orders tab');
  await ctx.close();
}

async function cancelReplaceExpire() {
  const { ctx, page } = await openConsole('alex.r');
  await ask(page, createMsg('sand'));
  const first = await waitCard(page, -1, x => x.status === 'proposed');
  ok('(setup) a create card', first && first.status === 'proposed');
  await ask(page, createMsg('gravel'));
  const replaced = await waitCard(page, 0, x => x.status === 'superseded', 6000);
  ok('a card replaced by a newer one in the conversation says so, dimmed, with nothing to press',
    replaced && replaced.status === 'superseded' && /Replaced/.test(replaced.meta || '') && /Replaced by a newer card\./.test(replaced.res || '')
      && /\boff\b/.test(replaced.cls) && !btn(replaced, 'confirm') && !btn(replaced, 'cancel'), replaced && [replaced.status, replaced.meta, replaced.res]);
  const newer = await cardInfo(page, -1);
  ok('  the newer card is proposed', newer && newer.status === 'proposed' && newer.count === 2);

  const before = posts('confirm').length;
  await click(page, 'cancel');
  const cx = await waitCard(page, -1, x => x.status === 'cancelled');
  ok('Cancel: the card says cancelled, dimmed, nothing to press', cx && cx.status === 'cancelled' && /Cancelled/.test(cx.meta || '')
    && /Cancelled/.test(cx.res || '') && /\boff\b/.test(cx.cls) && !btn(cx, 'confirm'), cx && [cx.status, cx.res]);
  ok('  nothing was confirmed or stored', posts('confirm').length === before && !(await list('turf')).some(o => o.title === 'gravel'));
  ok('  the server has it cancelled', (await latest('alex.r')).status === 'cancelled');

  // Run out on the server: the confirm is answered expired.
  await ask(page, createMsg('topsoil'));
  const top = await latest('alex.r');
  await q("UPDATE mathis_actions SET expires_at = NOW() - INTERVAL '1 minute' WHERE id = $1", [top.id]);
  await click(page, 'confirm');
  const ex = await waitCard(page, -1, x => x.status === 'expired');
  ok('a card the server has run out: "This card expired. Ask again to get a fresh one."', ex && ex.status === 'expired' && /Expired/.test(ex.meta || '')
    && /This card expired\. Ask again to get a fresh one\./.test(ex.res || '') && !btn(ex, 'confirm'), ex && [ex.status, ex.res]);
  ok('  nothing stored', !(await list('turf')).some(o => o.title === 'topsoil'));

  // Run out on this device: no request at all.
  await ask(page, createMsg('mulch'));
  const n = posts('confirm').length;
  await page.evaluate(() => { const real = Date.now.bind(Date); Date.now = () => real() + 31 * 60000; });
  await click(page, 'confirm');
  const lx = await waitCard(page, -1, x => x.status === 'expired', 3000);
  ok('a card past its time on this device reads expired at the press, and sends nothing', lx && lx.status === 'expired' && posts('confirm').length === n,
    lx && [lx.status, posts('confirm').length - n]);
  await noErrors(page, 'console');
  await ctx.close();
}

async function editAndStale() {
  const { ctx, page } = await openConsole('alex.r');
  await ask(page, 'mark PO-0117 closed');
  const c = await waitCard(page, -1, x => x.status === 'proposed');
  const r = c && c.rows.find(x => x.k === 'Status');
  ok('an edit card: Status, struck-through before -> after', r && r.before === 'Approved' && r.after === 'Closed' && /→/.test(r.v), c && c.rows);
  ok('  only what changes', c && c.rows.length === 1, c && c.rows.map(x => x.k));
  await shot(page, 'a3-edit-card', cardLoc(page));
  await click(page, 'confirm');
  const d = await waitCard(page, -1, x => x.status === 'done');
  ok('  confirmed: done, and PO-0117 is Closed', d && d.status === 'done' && (await byNumber('PO-0117'))[0].status === 'closed', d && d.res);
  ok('  with Undo (a change card)', d && btn(d, 'undo') && /Undo opens a change card/.test(d.res || ''), d && d.res);

  // Stale: the order changes on the page between the card and the confirm.
  await fresh(page);
  await ask(page, 'change the title of PO-0118 to Fill sand, washed');
  const s0 = await waitCard(page, -1, x => x.status === 'proposed');
  ok('(setup) a title card for PO-0118', s0 && s0.rows.some(x => x.k === 'Description' && x.after === 'Fill sand, washed'), s0 && s0.rows);
  const cur = (await byNumber('PO-0118'))[0];
  const pr = await callApi('POST', '/api/purchase-orders?division=turf', { purchaseOrder: Object.assign(clone(cur), { supplier: 'Valley Sand Co' }),
    editedFields: ['supplier'] }, 'sam.t');
  ok('(setup) Sam T. changes PO-0118\'s vendor on the page', pr.statusCode === 200, pr.body);
  await click(page, 'confirm');
  const s1 = await waitCard(page, -2, x => x.status === 'stale');
  ok('the confirm is refused as stale, with the reason', s1 && s1.status === 'stale' && /Not done/.test(s1.meta || '')
    && /PO-0118 changed since this card was made\. Nothing was changed\./.test(s1.res || '') && !btn(s1, 'confirm'), s1 && [s1.status, s1.res]);
  ok('  nothing written', (await byNumber('PO-0118'))[0].title === 'Fill sand');
  const s2 = await cardInfo(page, -1);
  ok('  the fresh card, from the order as it is now, right under it', s2 && s2.count === 2 && s2.status === 'proposed' && s2.prev && s2.prev.status === 'stale',
    s2 && [s2.count, s2.status, s2.prev]);
  await click(page, 'confirm');
  const s3 = await waitCard(page, -1, x => x.status === 'done');
  ok('  which confirms', s3 && s3.status === 'done' && (await byNumber('PO-0118'))[0].title === 'Fill sand, washed', s3 && s3.res);
  await noErrors(page, 'console');
  await ctx.close();
}

async function deleteAndUndo() {
  const { ctx, page } = await openConsole('alex.r');
  const po = await openPoTab(ctx, 'alex.r');
  const copy = (await byNumber('PO-0118'))[0];
  await ask(page, 'delete PO-0118');
  const c = await waitCard(page, -1, x => x.status === 'proposed');
  ok('a delete card: red', c && /\bdanger\b/.test(c.cls) && c.titleB === 'Delete purchase order PO-0118', c && [c.cls, c.title]);
  const look = await page.evaluate(() => {
    const el = [...document.querySelectorAll('#mathis-log .mathis-card')].pop();
    return { bg: getComputedStyle(el).backgroundColor, title: getComputedStyle(el.querySelector('.mathis-card-title b')).color,
      del: getComputedStyle(el.querySelector('[data-k="confirm"]')).backgroundColor };
  });
  ok('  a pale red card, a dark red title, a red Delete', look.bg === 'rgb(253, 242, 242)' && look.title === 'rgb(153, 27, 27)' && look.del === 'rgb(185, 28, 28)', look);
  ok('  what goes with it, and what happens afterwards', c && c.secs.some(s => s.key === 'deleted' && /Deleted with it/.test(s.h) && s.items.length)
    && c.secs.some(s => s.key === 'afterwards' && s.items.some(i => /PO-0118 is retired/.test(i))), c && c.secs);
  ok('  a typed-number box, labelled "Type \u201cPO-0118\u201d to delete" (the number set apart)', c && c.typed && c.typed.label === 'Type \u201cPO-0118\u201d to delete' && c.typed.labelFor === c.typed.id, c && c.typed);
  ok('  Delete starts disabled; Cancel does not', c && btn(c, 'confirm').text === 'Delete' && btn(c, 'confirm').disabled && !btn(c, 'cancel').disabled, c && c.buttons);
  await shot(page, 'a4-delete-card', cardLoc(page));
  const box = page.locator(SEL).last().locator('[data-k="typed"]');
  await box.fill('PO-011');
  ok('  a part of the number leaves it disabled', (await cardInfo(page, -1)).buttons.find(b => b.k === 'confirm').disabled);
  await box.fill('PO-0117');
  ok('  another order\'s number leaves it disabled', (await cardInfo(page, -1)).buttons.find(b => b.k === 'confirm').disabled);
  await box.fill(' po-0118 ');
  ok('  the number, in any case, enables it', !(await cardInfo(page, -1)).buttons.find(b => b.k === 'confirm').disabled);
  // The server checks the number again.
  const row = await latest('alex.r');
  const wrong = await page.evaluate(async ([id, thread]) => {
    const r = await fetch('/api/ai/mathis-actions', { method: 'POST', headers: { 'Content-Type': 'application/json',
      Authorization: 'Bearer ' + localStorage.getItem('fct_token') }, body: JSON.stringify({ op: 'confirm', id, thread, confirmText: 'PO-0117' }) });
    return { status: r.status, body: await r.json() };
  }, [row.id, String(row.thread_id)]);
  ok('the server refuses a confirm with the wrong number: "Type \u201cPO-0118\u201d to delete."', wrong.status === 400 && wrong.body.error === 'Type \u201cPO-0118\u201d to delete.'
    && (await byNumber('PO-0118')).length === 1, wrong);
  await box.press('Enter');
  const d = await waitCard(page, -1, x => x.status === 'done');
  ok('Enter in the box deletes: done', d && d.status === 'done' && /Deleted PO-0118/.test(d.res || '') && (await byNumber('PO-0118')).length === 0, d && d.res);
  ok('  sent with the number typed', posts('confirm').slice(-1)[0].body.confirmText.trim().toLowerCase() === 'po-0118');
  ok('  Undo, opening a restore card', d && btn(d, 'undo') && /Undo opens a restore card/.test(d.res || ''), d && d.res);
  ok('  the open Purchase Orders tab drops it, without a reload', await until(() => po.evaluate(() =>
    typeof purchaseOrders !== 'undefined' && !purchaseOrders.some(o => o.po_number === 'PO-0118')), 10000));

  // A save from a tab that still had PO-0118 open: turned away (for the log).
  const rej = await callApi('POST', '/api/purchase-orders?division=turf', { purchaseOrder: Object.assign(clone(copy), { title: 'Fill sand, screened' }),
    editedFields: ['title'] }, 'sam.t');
  ok('(setup) a stale tab\'s save of PO-0118 is turned away', rej.statusCode === 200 && rej.body.deleted === true, rej.body);

  await click(page, 'undo');
  const u = await waitCard(page, -1, x => x.status === 'proposed');
  ok('Undo draws a restore card right under the delete', u && u.count === 2 && /Restore/.test(u.titleB || '') && u.prev && u.prev.status === 'done'
    && btn(u, 'confirm') && btn(u, 'confirm').text === 'Restore', u && [u.count, u.titleB, u.prev]);
  await click(page, 'confirm');
  const ud = await waitCard(page, -1, x => x.status === 'done');
  ok('  which restores PO-0118', ud && ud.status === 'done' && (await byNumber('PO-0118')).length === 1, ud && ud.res);
  const orig = await waitCard(page, 0, x => /Undone/.test(x.res || ''), 3000);
  ok('  and the delete now reads "Undone: see the card below." with no Undo', orig && /Undone: see the card below\./.test(orig.res || '') && !btn(orig, 'undo'),
    orig && orig.res);
  await noErrors(page, 'console');
  await ctx.close();
}

async function levelTwo() {
  const { ctx, page } = await openConsole('sam.t');
  ok('a level 2 login has no Changes button', await page.evaluate(() => document.getElementById('openLog').hidden === true));
  await ask(page, createMsg('base stone'));
  const c = await waitCard(page, -1, x => x.status === 'proposed');
  ok('(setup) a level 2 user\'s create card', c && c.status === 'proposed', c && c.status);
  await click(page, 'confirm');
  const d = await waitCard(page, -1, x => x.status === 'done');
  const rec = d && ((/Created (PO-\d+)/.exec(d.res || '') || [])[1]);
  ok('done, with no Undo', d && d.status === 'done' && !btn(d, 'undo'), d && d.buttons);
  ok('  and the note says who can', d && new RegExp(`Undo is not available at your level\\. Ask a level 3 user to delete ${rec}\\.`).test(d.res || ''), d && d.res);
  await shot(page, 'a2-done-level2', cardLoc(page));
  // A level taken away between the card and the confirm: refused, and why.
  await ask(page, createMsg('flagstone'));
  await waitCard(page, -1, x => x.status === 'proposed');
  await q('UPDATE users SET division_roles = $1 WHERE id = $2', [JSON.stringify({ turf: 'level1' }), IDS['sam.t']]);
  try {
    await click(page, 'confirm');
    const r = await waitCard(page, -1, x => x.status === 'refused');
    ok('a confirm refused (Sam T. is level 1 now): "Refused", the reason, nothing to press', r && r.status === 'refused' && /Refused/.test(r.meta || '')
      && (r.res || '').length > 10 && !btn(r, 'confirm') && !btn(r, 'again'), r && [r.status, r.res, r.err]);
    ok('  nothing stored', !(await list('turf')).some(o => o.title === 'flagstone'));
  } finally {
    await q('UPDATE users SET division_roles = $1 WHERE id = $2', [JSON.stringify(PEOPLE['sam.t'].roles), IDS['sam.t']]);
  }
  await noErrors(page, 'console');
  await ctx.close();
}

async function questions() {
  const { ctx, page } = await openConsole('alex.r');
  const todayBefore = await deliveryLabel(page);
  await ask(page, 'make a turf PO to Acme Aggregates for 40 tons of sand at $12 on Northfield, delivered today');
  const n1 = await waitCard(page, -1, x => x.status === 'needs');
  ok('a question before the card: its question and one button per job', n1 && /mathis-needs/.test(n1.cls)
    && /"Northfield" matches more than one job\. Which job is this for\?/.test(n1.question || '')
    && n1.buttons.length === 2 && n1.buttons.some(b => b.text === 'Northfield Park – Field 2 (24-102)'), n1 && [n1.question, n1.buttons]);
  ok('  "Or type your answer. Kept for 30 min: …"', n1 && /^Or type your answer\. Kept for (29|30) min: Turf Management · Acme Aggregates · sand\.$/.test(n1.kept || ''), n1 && n1.kept);
  await shot(page, 'a6-needs-card', cardLoc(page));
  const before = asks().length;
  await page.locator(SEL).last().locator('button', { hasText: 'Northfield Park – Field 2 (24-102)' }).click();
  await page.waitForFunction(() => !window.Mathis.busy(), null, { timeout: 20000 });
  await page.waitForTimeout(250);
  const sentMsg = asks().slice(before)[0];
  ok('a choice is sent as the next message, exactly', sentMsg && sentMsg.body.message === 'Northfield Park – Field 2 (24-102)', sentMsg && sentMsg.body.message);
  const n1b = await cardInfo(page, 0);
  ok('  the button stays pressed, and none can be pressed again', n1b && n1b.buttons.every(b => b.disabled)
    && n1b.buttons.find(b => b.text === 'Northfield Park – Field 2 (24-102)').pressed === 'true', n1b && n1b.buttons);
  const n2 = await waitCard(page, -1, x => x.status === 'needs');
  ok('the next question: which code, one button each', n2 && n2.count === 2 && n2.buttons.some(b => /Stone Base/.test(b.text)), n2 && [n2.question, n2.buttons]);
  await page.locator(SEL).last().locator('button', { hasText: 'Stone Base' }).click();
  await page.waitForFunction(() => !window.Mathis.busy(), null, { timeout: 20000 });
  const c = await waitCard(page, -1, x => x.status === 'proposed');
  // The page's day, taken before the ask and after the card, so a run that
  // crosses the device's midnight still has the day it was asked on.
  const todayAfter = await deliveryLabel(page);
  ok('  then the card, on Northfield Park – Field 2 under Stone Base, delivered today', c && c.status === 'proposed'
    && c.rows.some(r => r.k === 'Job' && /Northfield Park – Field 2 \(24-102\)/.test(r.v)) && c.rows.some(r => /Stone Base/.test(r.v))
    && c.rows.some(r => r.k === todayBefore || r.k === todayAfter), c && [todayBefore, todayAfter, c.rows]);
  // While an answer is coming, a choice waits.
  await noErrors(page, 'console');
  await ctx.close();
}

async function interrupted() {
  const { ctx, page } = await openConsole('alex.r');
  await ask(page, createMsg('screenings'));
  const c = await waitCard(page, -1, x => x.status === 'proposed');
  ok('(setup) a create card', c && c.status === 'proposed');
  let fired = 0;
  sqlHook = (text, values) => {
    if (!fired && /INSERT INTO app_data|UPDATE app_data/i.test(text) && (values || []).some(v => String(v).includes(':fct_purchase_orders:turf'))) {
      fired++;
      throw new Error('connection reset (test)');
    }
  };
  await click(page, 'confirm');
  const i1 = await waitCard(page, -1, x => x.status === 'interrupted');
  sqlHook = null;
  ok('a confirm that did not finish: "Not finished", what happened, Confirm again and Cancel', i1 && i1.status === 'interrupted' && /Not finished/.test(i1.meta || '')
    && /Confirm again, or cancel\./.test(i1.res || '') && btn(i1, 'again') && !btn(i1, 'again').disabled && btn(i1, 'cancel'), i1 && [i1.status, i1.res, i1.buttons, fired]);
  ok('  nothing stored yet', !(await list('turf')).some(o => o.title === 'screenings'));
  await click(page, 'again');
  const d = await waitCard(page, -1, x => x.status === 'done');
  ok('Confirm again lands it, once', d && d.status === 'done' && (await list('turf')).filter(o => o.title === 'screenings').length === 1, d && d.res);
  await noErrors(page, 'console');
  await ctx.close();
}

async function stillRunning() {
  const { ctx, page } = await openConsole('alex.r');
  await ask(page, createMsg('cobble edging'));
  const c = await waitCard(page, -1, x => x.status === 'proposed');
  ok('(setup) a create card', c && c.status === 'proposed');
  const thread = await page.evaluate(() => window.Mathis.threadId());
  // The order list's save is held, so the confirm is still running.
  let release = null;
  const gate = new Promise(r => { release = r; });
  let held = 0;
  sqlHook = async (text, values) => {
    if (!held && /INSERT INTO app_data|UPDATE app_data/i.test(text) && (values || []).some(v => String(v).includes(':fct_purchase_orders:turf'))) {
      held++;
      await gate;
    }
  };
  try {
    await click(page, 'confirm');
    const running = await until(async () => held === 1 && (await latest('alex.r')).status === 'executing', 8000);
    ok('(setup) the confirm is running', running);
    const working = await waitCard(page, -1, x => btn(x, 'confirm') && /Working/.test(btn(x, 'confirm').text), 3000);
    ok('the tab that confirmed shows "Working…" on a disabled button, Cancel disabled too', working && btn(working, 'confirm').disabled
      && btn(working, 'cancel').disabled, working && working.buttons);
    // The same conversation, opened in another tab of this browser.
    const other = await newPage(ctx, 'alex.r');
    await other.goto((await BASE) + '/mathis.html');
    await other.waitForFunction(() => window.Mathis && typeof window.Mathis.openThread === 'function', null, { timeout: 10000 });
    await other.evaluate(async id => {
      const r = await fetch('/api/ai/mathis-module?id=' + id, { headers: { Authorization: 'Bearer ' + localStorage.getItem('fct_token') } });
      const j = await r.json();
      window.Mathis.openThread(j.thread.id, j.messages);
    }, thread);
    const b1 = await waitCard(other, -1, x => x.status === 'executing', 6000);
    ok('another tab opening the conversation shows the card working, with nothing to press', b1 && b1.status === 'executing'
      && /Working…/.test(b1.res || '') && /Working…/.test(b1.meta || '') && !btn(b1, 'confirm') && !btn(b1, 'again'), b1 && [b1.status, b1.res, b1.buttons]);
    const g0 = st.calls.filter(x => x.path === '/api/ai/mathis-actions' && x.method === 'GET' && x.query.id).length;
    await sleep(2600);
    const g1 = st.calls.filter(x => x.path === '/api/ai/mathis-actions' && x.method === 'GET' && x.query.id).length;
    ok('  it reads the card again every 2 s while it runs', g1 > g0, [g0, g1]);
    release();
    sqlHook = null;
    const b2 = await waitCard(other, -1, x => x.status === 'done', 8000);
    ok('  and shows it done once it lands, with no reload', b2 && b2.status === 'done' && /Created PO-\d+ in Turf Management\./.test(b2.res || ''), b2 && [b2.status, b2.res]);
    const a2 = await waitCard(page, -1, x => x.status === 'done', 8000);
    ok('the tab that confirmed shows it done too', a2 && a2.status === 'done', a2 && a2.status);
    ok('  one order', (await list('turf')).filter(o => o.title === 'cobble edging').length === 1);
    const g2 = st.calls.filter(x => x.path === '/api/ai/mathis-actions' && x.method === 'GET' && x.query.id).length;
    await sleep(2600);
    ok('  and the reading stops', st.calls.filter(x => x.path === '/api/ai/mathis-actions' && x.method === 'GET' && x.query.id).length === g2);
    await noErrors(other, 'the other tab');
  } finally {
    if (release) release();
    sqlHook = null;
  }
  await noErrors(page, 'console');
  await ctx.close();
}

async function jsonRetry() {
  const { ctx, page } = await openConsole('alex.r');
  const before = asks().length;
  st.dropStream = true;
  await ask(page, createMsg('boulders'));
  const tries = asks().slice(before);
  ok('a stream that gives nothing is asked again for JSON', tries.length === 2 && tries[0].dropped && tries[1].accept.includes('application/json'),
    tries.map(t => [t.accept, t.dropped]));
  ok('  with the same turn id', tries.length === 2 && tries[0].body.turnId && tries[0].body.turnId === tries[1].body.turnId, tries.map(t => t.body.turnId));
  const rows = tries[0] ? (await q('SELECT id FROM mathis_actions WHERE company_code = $1 AND turn_id = $2', [CO, tries[0].body.turnId])) : [];
  ok('  one card made, and one drawn', rows.length === 1 && (await page.locator(SEL).count()) === 1
    && (await cardInfo(page, -1)).status === 'proposed', rows.length);
  // The next question gets a new id.
  await ask(page, 'thanks');
  const next = asks().slice(-1)[0];
  ok('  the next question has a new turn id', next.body.turnId && next.body.turnId !== tries[0].body.turnId);
  await noErrors(page, 'console');
  await ctx.close();
}

async function floatingPanel() {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await newPage(ctx, 'alex.r');
  await page.goto((await BASE) + '/float.html');
  await page.waitForFunction(() => window.Mathis && typeof window.Mathis.ask === 'function', null, { timeout: 10000 });
  const n = (await actionsOf('alex.r')).length;
  const sentBefore = sent.length;
  await ask(page, createMsg('cobbles'));
  const a = asks().slice(-1)[0];
  ok('the floating panel does not claim change cards, and sends no turn id', a && Array.isArray(a.body.renders) && !a.body.renders.includes('action')
    && a.body.turnId === undefined && a.body.today === undefined, a && a.body);
  const offered = sent.slice(sentBefore).flatMap(b => (b.tools || []).map(t => t.name)).filter(x => /^propose_/.test(x));
  ok('  the model is offered no change tools', sent.length > sentBefore && offered.length === 0, offered);
  ok('  and no card is made or drawn', (await actionsOf('alex.r')).length === n && (await page.locator('#mathis-log .mathis-card, #mathis-log .mathis-needs').count()) === 0);
  // A card forced on it, over the stream and as JSON: drawn nowhere.
  const forged = { v: 1, id: 'a'.repeat(32), thread: '1', status: 'proposed', kind: 'po.create', verb: 'create', danger: false,
    title: 'Create purchase order · Turf Management', record: 'PO-0999', division: 'turf', divisionLabel: 'Turf Management', request: 'x',
    createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 1800000).toISOString(), blocks: [{ heading: 'Purchase order', rows: [{ key: 'po_number', label: 'PO #', after: 'PO-0999' }] }],
    sections: [], notes: [], warnings: [], confirm: { label: 'Confirm', typed: null, prompt: null } };
  await page.route('**/api/ai/mathis', route => route.fulfill({ status: 200, contentType: 'text/event-stream',
    body: 'event: text\ndata: {"text":"Here."}\n\nevent: proposal\ndata: ' + JSON.stringify(forged) + '\n\nevent: done\ndata: {"threadId":null}\n\n' }));
  await ask(page, 'anything');
  ok('a proposal event forced on it draws nothing', (await page.locator('#mathis-log .mathis-card').count()) === 0
    && (await page.evaluate(() => document.getElementById('mathis-log').textContent.includes('Here.'))));
  await page.unroute('**/api/ai/mathis');
  await page.route('**/api/ai/mathis', route => route.fulfill({ status: 200, contentType: 'application/json',
    body: JSON.stringify({ ok: true, answer: 'There.', threadId: null, proposals: [forged] }) }));
  await ask(page, 'anything else');
  ok('  nor do proposals in a JSON answer', (await page.locator('#mathis-log .mathis-card').count()) === 0
    && (await page.evaluate(() => document.getElementById('mathis-log').textContent.includes('There.'))));
  await noErrors(page, 'division page');
  await ctx.close();
}

async function phone() {
  const { ctx, page } = await openConsole('alex.r', { viewport: { width: 390, height: 844 }, phone: true });
  // The plain page (m38): under 900 px Changes and the Library are in the
  // chats drawer, behind the bar's menu button.
  const bar = await page.evaluate(() => {
    const b = document.getElementById('openLog');
    return { hidden: b.hidden, inDrawer: Boolean(b.closest('#drawer')), w: innerWidth, sw: document.documentElement.scrollWidth,
      barOver: document.querySelector('.bar').scrollWidth > document.querySelector('.bar').clientWidth + 1 };
  });
  ok('390 px: an admin\'s bar fits, Changes in the chats drawer', !bar.hidden && bar.inDrawer && bar.sw <= bar.w && !bar.barOver, bar);
  await page.click('#openHistory');
  await page.waitForTimeout(300);
  const inSide = await page.evaluate(() => { const r = document.getElementById('openLog').getBoundingClientRect(); return r.width > 0 && r.left >= 0 && r.right <= innerWidth; });
  ok('  the menu button shows it, on screen', inSide);
  await page.keyboard.press('Escape');
  for (const w of [375, 360]) {
    const ctx2 = await browser.newContext({ viewport: { width: w, height: 800 }, isMobile: true, hasTouch: true });
    const p2 = await newPage(ctx2, 'alex.r');
    await p2.goto((await BASE) + '/mathis.html');
    await p2.waitForFunction(() => window.Mathis && typeof window.Mathis.ask === 'function', null, { timeout: 10000 });
    await p2.waitForTimeout(300);
    const m2 = await p2.evaluate(() => ({ w: innerWidth, sw: document.documentElement.scrollWidth,
      log: !document.getElementById('openLog').hidden, lib: !document.getElementById('openLibrary').hidden }));
    if (w === 375) ok('375 px: the admin\'s bar fits too, Library and Changes both there (in the chats drawer)', m2.lib && m2.w === 375 && m2.sw <= 375 && m2.log, m2);
    else console.log(`    (360 px: the bar needs ${m2.sw} px; it needed 377 px before for every login)`);
    await ctx2.close();
  }
  await ask(page, 'delete PO-0114');
  const c = await waitCard(page, -1, x => x.status === 'proposed');
  ok('(setup) a delete card on the phone', c && /danger/.test(c.cls));
  const m = await page.evaluate(() => {
    const el = [...document.querySelectorAll('#mathis-log .mathis-card')].pop();
    const r = x => x.getBoundingClientRect();
    const title = el.querySelector('.mathis-card-title'), meta = el.querySelector('.mathis-card-meta');
    const ti = el.querySelector('.mathis-card-ti'), go = el.querySelector('.mathis-card-go');
    const yes = el.querySelector('[data-k="confirm"]'), no = el.querySelector('[data-k="cancel"]');
    const over = [...el.querySelectorAll('*')].filter(x => r(x).right > r(el).right + 1 || r(x).left < r(el).left - 1).map(x => x.className || x.tagName);
    return { card: r(el), w: innerWidth, sw: document.documentElement.scrollWidth, over, metaBelow: r(meta).top >= r(title).bottom - 1,
      ti: r(ti), go: r(go), yes: r(yes), no: r(no), label: (el.querySelector('.mathis-card-tl') || {}).textContent };
  });
  ok('  the number to type is set apart on the phone too: "Type \u201cPO-0114\u201d to delete"', m.label === 'Type \u201cPO-0114\u201d to delete', m.label);
  ok('  nothing runs past the card or the screen', m.over.length === 0 && m.card.right <= m.w && m.sw <= m.w, [m.over, m.card.right, m.sw]);
  ok('  the time left goes under the title', m.metaBelow);
  ok('  the typed box is the card\'s full width', m.ti.width >= m.go.width - 2, [m.ti.width, m.go.width]);
  ok('  Delete and Cancel side by side, each at least 40 px tall', Math.abs(m.yes.top - m.no.top) < 2 && m.yes.height >= 40 && m.no.height >= 40
    && m.yes.right <= m.no.left + 1, [m.yes, m.no]);
  await shot(page, 'a7-phone-delete', null);
  await click(page, 'cancel');
  await waitCard(page, -1, x => x.status === 'cancelled');
  await noErrors(page, 'phone console');
  await ctx.close();
}

async function keyboard() {
  const { ctx, page } = await openConsole('alex.r');
  await ask(page, 'delete PO-0115');
  const c = await waitCard(page, -1, x => x.status === 'proposed');
  ok('(setup) a delete card', c && /danger/.test(c.cls));
  // From the prompt, Shift+Tab back to the card's typed box.
  await page.focus('#mathis-input');
  let reached = false;
  for (let i = 0; i < 40 && !reached; i++) {
    await page.keyboard.press('Shift+Tab');
    reached = await page.evaluate(() => document.activeElement && document.activeElement.classList.contains('mathis-card-ti'));
  }
  ok('the keyboard reaches the typed box', reached);
  await page.keyboard.type('PO-0115');
  await page.keyboard.press('Tab');
  const onDelete = await page.evaluate(() => {
    const a = document.activeElement;
    const cs = getComputedStyle(a);
    return { k: a.dataset.k, disabled: a.disabled, ring: cs.outlineStyle !== 'none' || cs.boxShadow !== 'none' };
  });
  ok('  Tab goes on to Delete, enabled, with a visible focus', onDelete.k === 'confirm' && !onDelete.disabled && onDelete.ring, onDelete);
  await page.keyboard.press('Enter');
  const d = await waitCard(page, -1, x => x.status === 'done');
  ok('  Enter deletes', d && d.status === 'done' && (await byNumber('PO-0115')).length === 0, d && d.res);
  ok('  and the focus is on the result, not dropped to the page', await page.evaluate(() => document.activeElement && document.activeElement.classList.contains('mathis-card-res')));
  await page.keyboard.press('Tab');
  ok('  from which Tab reaches the link or Undo', await page.evaluate(() => ['link', 'undo'].includes(document.activeElement && document.activeElement.dataset.k)));
  await noErrors(page, 'console');
  await ctx.close();
}

// A Procurement row's change card, and a supplier contact's, name what they
// change in what the console draws, and so do their Undo cards.
const G1_JOB = 'Northfield Park – Field 1';
function g1Model(words) {
  if (/lead time on the Valley Sand row/i.test(words)) return { tool: 'propose_procurement_row_change', input: { job: G1_JOB, row: 'Valley Sand', set: { lead_time_days: 21 } } };
  if (/phone of the dana@northwind/i.test(words)) return { tool: 'propose_supplier_contact_change', input: { supplier: 'Northwind Rebar', contact: 'dana@northwind.example', set: { phone: '555-0101' } } };
  return { text: 'Noted.' };
}
async function rowCardsSayWhich() {
  if (!HANDLERS['/api/procurement'] || !HANDLERS['/api/supplier-contacts']) { ok('(no Procurement in this tree)', true); return; }
  for (const item of [{ id: 'pi-rebar4', description: 'Rebar #4', quantity: 200, unit: 'EA', vendor: 'Northwind Rebar', cost_code: '02-200', sub_code: '10' },
    { id: 'pi-geo', description: 'Geo Fabric', quantity: 10, unit: 'ROLL', vendor: 'Valley Sand Co', cost_code: '02-200', sub_code: '10' }]) {
    const r = await callApi('POST', '/api/procurement?division=turf', { item: Object.assign({ project_id: 'nf1' }, item) });
    ok(`(setup) the ${item.description} row`, r.statusCode < 300, r.body);
  }
  const c = await callApi('POST', '/api/supplier-contacts?division=turf', { supplier_name: 'Northwind Rebar', name: 'Dana Lee', email: 'dana@northwind.example' });
  ok('(setup) the Dana Lee contact', c.statusCode < 300, c.body);
  const was = model;
  model = g1Model;
  try {
    const { ctx, page } = await openConsole('alex.r');
    await ask(page, `set the lead time on the Valley Sand row on ${G1_JOB} to 21`);
    const e = await waitCard(page, -1, x => x.status === 'proposed');
    ok('a Procurement change card picked by its vendor names the row it changes (Geo Fabric) in what is drawn', e && /Geo Fabric/.test(e.text)
      && e.rows.some(r => r.k === 'Material' && r.v === 'Geo Fabric'), e && e.text);
    await click(page, 'confirm');
    const d = await waitCard(page, -1, x => x.status === 'done');
    ok('(setup) confirmed', d && d.status === 'done', d && d.res);
    await click(page, 'undo');
    const u = await waitCard(page, -1, x => x.status === 'proposed' && x.count >= 2);
    ok('  and its Undo card does too', u && /Geo Fabric/.test(u.text) && u.rows.some(r => r.k === 'Material' && r.v === 'Geo Fabric'), u && u.text);
    await click(page, 'cancel');
    await waitCard(page, -1, x => x.status === 'cancelled');
    await fresh(page);
    await ask(page, 'change the phone of the dana@northwind.example contact at Northwind Rebar to 555-0101');
    const k = await waitCard(page, -1, x => x.status === 'proposed');
    ok('a supplier contact\'s change card names the person in what is drawn', k && /Dana Lee/.test(k.text) && k.rows.some(r => r.k === 'Name' && r.v === 'Dana Lee'), k && k.text);
    await click(page, 'confirm');
    await waitCard(page, -1, x => x.status === 'done');
    await click(page, 'undo');
    const ku = await waitCard(page, -1, x => x.status === 'proposed' && x.count >= 2);
    ok('  and its Undo card does too, with the email', ku && /Dana Lee/.test(ku.text) && /dana@northwind\.example/.test(ku.text), ku && ku.text);
    await click(page, 'cancel');
    await noErrors(page, 'console');
    await ctx.close();
  } finally {
    model = was;
  }
}

// G6: a card of several rows (m18 claims 'multi'): the 3rd row refused and
// the 2nd's put-back refused too (both stubbed in the page's handler) leave
// it part done; Retry undo, once the stub is lifted, puts the 2nd back.
const G6_ROWS = ['Turf Nails', 'Seam Tape', 'Infill Sand'];
function g6Model(words) {
  if (/SCA status on the Turf Nails, Seam Tape and Infill Sand rows/i.test(words)) {
    return { tool: 'propose_procurement_row_change', input: { job: G1_JOB, rows: G6_ROWS, set: { sca_status: 'Executed' } } };
  }
  return { text: 'Noted.' };
}
async function severalRows() {
  if (!HANDLERS['/api/procurement']) { ok('(no Procurement in this tree)', true); return; }
  const ids = { 'Turf Nails': 'pi-g6-nails', 'Seam Tape': 'pi-g6-tape', 'Infill Sand': 'pi-g6-sand' };
  for (const d of G6_ROWS) {
    const r = await callApi('POST', '/api/procurement?division=turf', { item: { project_id: 'nf1', id: ids[d], description: d, quantity: 10, unit: 'EA',
      vendor: 'Valley Sand Co', cost_code: '02-200', sub_code: '10' } });
    ok(`(setup) the ${d} row`, r.statusCode < 300, r.body);
  }
  const scas = async () => {
    const r = await callApi('GET', '/api/procurement?division=turf&project_id=nf1');
    const rows = (r.body && r.body.items) || [];
    return G6_ROWS.map(d => (rows.find(x => x.description === d) || {}).sca_status);
  };
  const procPath = require.resolve(path.join(ROOT, 'api/procurement.js'));
  const real = require.cache[procPath].exports;
  const lift = () => { require.cache[procPath].exports = real; };
  const was = model;
  model = g6Model;
  try {
    const { ctx, page } = await openConsole('alex.r');
    const n0 = st.calls.length;
    await ask(page, `set the SCA status on the Turf Nails, Seam Tape and Infill Sand rows on ${G1_JOB} to Executed`);
    const sentAsk = asks().filter(c => st.calls.indexOf(c) >= n0).pop();
    ok('the console claims "multi" (m18)', sentAsk && Array.isArray(sentAsk.body.renders) && sentAsk.body.renders.includes('multi'), sentAsk && sentAsk.body.renders);
    const c = await waitCard(page, -1, x => x.status === 'proposed');
    ok('one card for the three rows: each row named, the all-or-nothing rule', c && /Edit 3 Procurement rows/.test(c.text)
      && G6_ROWS.every(d => c.text.includes(d)) && /All or nothing/.test(c.text), c && c.text);
    const fake = async (req, res) => {
      const id = req.query && req.query.id;
      const f = req.body && req.body.fields;
      if (req.method === 'PATCH' && (id === ids['Infill Sand'] || (id === ids['Seam Tape'] && f && f.sca_status === 'Pending'))) {
        return res.status(403).json({ error: 'Stubbed: the row is locked.' });
      }
      return real(req, res);
    };
    Object.assign(fake, real);
    require.cache[procPath].exports = fake;
    const n1 = st.calls.length;
    await click(page, 'confirm');
    const pd = await waitCard(page, -1, x => x.status === 'partial');
    lift();
    const conf = posts('confirm').filter(x => st.calls.indexOf(x) >= n1).pop();
    ok('the confirm says the console draws several records (caps "multi")', conf && Array.isArray(conf.body.caps) && conf.body.caps.includes('multi'), conf && conf.body);
    ok('part done: the badge, the message, exactly which rows', pd && pd.status === 'partial' && /Part done/.test(pd.meta || '')
      && /Seam Tape could not be put back and is still changed/.test(pd.res || '') && /Still changed: Seam Tape/.test(pd.res || '')
      && /Changed, then put back: Turf Nails/.test(pd.res || '') && /Not changed: Infill Sand/.test(pd.res || ''), pd && { meta: pd.meta, res: pd.res });
    ok('  a Retry undo button, and the message shown once', pd && btn(pd, 'retry') && /Retry undo/.test(btn(pd, 'retry').text) && !btn(pd, 'retry').disabled
      && !(pd.err || '').trim(), pd && { buttons: pd.buttons, err: pd.err });
    ok('  read back: Seam Tape Executed, the others Pending', JSON.stringify(await scas()) === '["Pending","Executed","Pending"]', await scas());
    await shot(page, 'g6-partial', cardLoc(page));
    await click(page, 'retry');
    const done = await waitCard(page, -1, x => x.status === 'refused');
    ok('Retry undo (the stub lifted): Seam Tape put back, nothing of the card changed now, no more Retry', done && done.status === 'refused'
      && /Nothing of this card is changed now/.test(done.res || '') && !btn(done, 'retry'), done && { res: done.res, buttons: done.buttons, err: done.err });
    ok('  read back: all three Pending', JSON.stringify(await scas()) === '["Pending","Pending","Pending"]', await scas());
    const retry = posts('undo').filter(x => st.calls.indexOf(x) >= n1).pop();
    ok('  the Retry undo was the card\'s undo, with caps "multi"', retry && retry.body.id === (conf && conf.body.id) && retry.body.caps.includes('multi'), retry && retry.body);
    await noErrors(page, 'console');
    await ctx.close();
  } finally {
    lift();
    model = was;
  }
}

async function changeLog() {
  const { ctx, page } = await openConsole('alex.r');
  ok('a division admin has a Changes button', await page.evaluate(() => document.getElementById('openLog').hidden === false));
  const n = st.calls.length;
  await page.click('#openLog');
  await page.waitForFunction(() => document.body.classList.contains('changes') && document.querySelectorAll('#logList > li').length > 0, null, { timeout: 8000 });
  const asked = st.calls.slice(n).find(x => x.path === '/api/ai/mathis-actions' && x.query.log === 'division');
  ok('  it reads the division log', asked && asked.query.division === 'turf', asked && asked.query);
  const L = await page.evaluate(() => ({
    expanded: document.getElementById('openLog').getAttribute('aria-expanded'),
    options: [...document.querySelectorAll('#logDivision option')].map(o => o.value),
    items: [...document.querySelectorAll('#logList > li')].map(li => ({ t: li.querySelector('.log-t').textContent,
      m: (li.querySelector('.log-m') || {}).textContent || '', w: li.querySelector('.log-w').textContent, q: (li.querySelector('.log-q') || {}).textContent || '' })),
    rejects: [...document.querySelectorAll('#logRejects > li')].map(li => li.textContent),
    rejHidden: document.getElementById('logRejHead').hidden,
    markup: document.querySelectorAll('#logDrawer img').length,
    focusIn: document.getElementById('logDrawer').contains(document.activeElement),
  }));
  ok('  the divisions it administers', L.options.join() === 'turf,paving,purchase_orders', L.options);
  const created = L.items.find(i => /^Create purchase order/.test(i.t) && /Created PO-\d+ in Turf Management/.test(i.m));
  ok('  a change: what, what was done, who asked and who confirmed, and when', created && /Done/.test(created.t)
    && /^Asked by alex\.r, .+ · Confirmed by alex\.r, .+/.test(created.w), created || L.items.slice(0, 3));
  ok('  the delete, and its restore', L.items.some(i => /Delete purchase order PO-0118/.test(i.t)) && L.items.some(i => /Restore/.test(i.t)), L.items.map(i => i.t));
  ok('  a cancelled card and a stale one say so', L.items.some(i => /Cancelled/.test(i.t)) && L.items.some(i => /changed since this card was made/.test(i.m)),
    L.items.map(i => i.t + ' | ' + i.m));
  ok('  Sam T.\'s level 2 change is in it too', L.items.some(i => /^Asked by sam\.t/.test(i.w)), L.items.map(i => i.w));
  ok('  what was typed, as text', L.items.some(i => i.q.includes(HOSTILE)) && L.markup === 0 && !(await page.evaluate(() => window.__pwned)));
  ok('  saves from open tabs turned away', !L.rejHidden && L.rejects.some(r => /A save from an open tab by sam\.t was turned away: the order had been deleted\./.test(r)), L.rejects);
  ok('  the button says it is open, and the focus is in the drawer', L.expanded === 'true' && L.focusIn, L);
  if (SHOTS) { await page.waitForTimeout(400); await shot(page, 'a8-change-log', null); }
  await page.selectOption('#logDivision', 'paving');
  await page.waitForFunction(() => /No changes from Mathis cards in Paving yet\./.test(document.getElementById('logState').textContent), null, { timeout: 6000 }).catch(() => {});
  ok('  another division with none says so', await page.evaluate(() => /No changes from Mathis cards in Paving yet\./.test(document.getElementById('logState').textContent)
    && document.querySelectorAll('#logList > li').length === 0));
  await page.keyboard.press('Escape');
  ok('  Escape closes it', await page.evaluate(() => !document.body.classList.contains('changes')
    && document.getElementById('openLog').getAttribute('aria-expanded') === 'false'));
  // Changes chosen from the keyboard, at the chats column's foot (on a desk
  // the column stays; the page before: History open, one drawer at a time).
  await page.focus('#openLog');
  await page.keyboard.press('Enter');
  ok('  Enter at the column\'s foot opens it', await until(() => page.evaluate(() => document.body.classList.contains('changes')
    && !document.body.classList.contains('history')), 3000));
  await page.click('#scrim', { position: { x: 5, y: 300 } });
  ok('  a click beside it closes it', await until(() => page.evaluate(() => !document.body.classList.contains('changes')), 3000));
  await noErrors(page, 'console');
  await ctx.close();

  // An older cached widget (no change-log call) under this page: no Changes
  // button, and nothing read from the page itself.
  const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const older = await newPage(ctx2, 'alex.r');
  const widget = fs.readFileSync(path.join(ROOT, 'mathis.js'), 'utf8').replace(/\bchanges: \{/, 'changesNotInThisCopy: {');
  await older.route(/\/mathis\.js(\?.*)?$/, route => route.fulfill({ status: 200, contentType: 'text/javascript', body: widget }));
  const n2 = st.calls.length;
  await older.goto((await BASE) + '/mathis.html');
  await older.waitForFunction(() => window.Mathis && typeof window.Mathis.ask === 'function', null, { timeout: 10000 });
  await older.waitForTimeout(400);
  ok('an older widget without the log call: no Changes button, and the log is not read',
    await older.evaluate(() => document.getElementById('openLog').hidden === true && !document.body.classList.contains('can-log'))
      && !st.calls.slice(n2).some(x => x.path === '/api/ai/mathis-actions'));
  await noErrors(older, 'console under an older widget');
  await ctx2.close();
}

(async () => {
  let launched = false;
  try {
    await setUp();
    browser = await chromium.launch({ headless: true, executablePath: CHROME });
    launched = true;
    model = standIn;
    await section('A card, confirmed once, and an open Purchase Orders tab', createConfirmAndTabs);
    await section('Cancel, replaced, expired', cancelReplaceExpire);
    await section('An edit card, and a stale confirm', editAndStale);
    await section('A delete card, and its Undo', deleteAndUndo);
    await section('A level 2 result', levelTwo);
    await section('A question before the card', questions);
    await section('An interrupted confirm', interrupted);
    await section('A confirm still running', stillRunning);
    await section('The JSON retry', jsonRetry);
    await section('The floating panel', floatingPanel);
    await section('A phone', phone);
    await section('The keyboard', keyboard);
    await section('The division change log', changeLog);
    await section('Procurement and supplier contact cards say which', rowCardsSayWhich);
    await section('A card of several rows: part done, and Retry undo', severalRows);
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
