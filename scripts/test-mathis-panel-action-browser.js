#!/usr/bin/env node
'use strict';
/**
 * The floating panel's change cards (PR 3, G7), in a real browser, against
 * the real chat and change-card handlers on a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-mathis-panel-action-browser.js
 *      (schema applied: auth-schema.sql then neon-schema.sql; Chromium at
 *       PW_CHROMIUM or /opt/pw-browsers/chromium; skips when playwright or
 *       Chromium is missing).
 *
 * The panel (mathis.js, m19) claims 'action' only on a page that lists the
 * records it reads again (window.FCT_RECORDS_LISTENS), sends that list as
 * `listens`, and the server offers the turn only changes of those kinds:
 *   1. tracker.html with the panel: a Procurement request is offered the
 *      tools and the card is drawn in the panel; Confirm lands it, and the
 *      page's Procurement sheet reads the row again at once (FCTProcurement
 *      .refresh, its 15-second poll switched off here), with no reload; and
 *      a second card confirmed while the user types on in the panel's
 *      question box is read again within a second all the same (a box of
 *      the panel is not the page's);
 *   2. a stale copy of tracker.html (the same file with its marker lines
 *      taken out): the panel claims no 'action', sends no list, and no tool
 *      is offered; nor does the panel of the widgets pushed before G7 (the
 *      file preview's m16, b5a1c2e, and the site plan's m17, 103ea23), still
 *      cached under today's tracker.html, which lists what it reads again;
 *   3. fuel.html's panel: a timesheet request is offered no tool (timesheets
 *      are not on that page) and the model is told the change is made in the
 *      Mathis console; a fuel request is offered the fuel tools;
 *   4. the console still claims what it did (action, files, multi), sends no
 *      list and is offered every kind; an m15 console's request is offered
 *      the same;
 *   5. on the code before G7 the panel never claims 'action' (1 fails there);
 *      before the page's focus check left the panel's boxes out, 1's second
 *      card was read again only once the focus left the question box.
 * (6, the m19 pin, is held by test-mathis-module.js, test-mathis-neurons-page.js
 * and test-plan-upload-browser.js.)
 *
 * Harness: a local server serving the repository's own pages and running
 * api/ai/mathis.js (with a stand-in model: the SDK is replaced in-process and
 * nothing reaches the network), api/ai/mathis-actions.js,
 * api/ai/mathis-module.js, api/procurement.js and api/supplier-contacts.js
 * in-process on this Postgres. The pages' other endpoints are stubbed.
 *
 * Company MATHPANELB; an invented job, supplier and people. Every row it
 * stores is deleted at the end.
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

const { Pool } = require('pg');
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'mathis-panel-action-browser-secret';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://stub/neondb';
// The model is stubbed below; this placeholder only gets the handler past its
// "configured?" check. Nothing here reaches the network.
process.env.ANTHROPIC_API_KEY = 'sk-ant-test-stub';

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

// ── The stand-in model ──────────────────────────────────────────────────────
// `model`: (the user's words, the tools offered) -> { tool, input } or { text }.
const sdkPath = require.resolve('@anthropic-ai/sdk');
const sent = [];
let model = null;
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
  if (parts.some(x => x && x.type === 'tool_result')) return { text: 'The card is ready to confirm.', stop: 'end_turn' };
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
  '/api/procurement':       require(path.join(ROOT, 'api/procurement.js')),
  '/api/supplier-contacts': require(path.join(ROOT, 'api/supplier-contacts.js')),
};

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 1200) : '')); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
async function until(fn, timeout = 4000) {
  const end = Date.now() + timeout;
  for (;;) {
    let v;
    try { v = await fn(); } catch { v = false; }
    if (v || Date.now() > end) return v;
    await sleep(50);
  }
}

// ── The company ─────────────────────────────────────────────────────────────
const CO = 'MATHPANELB';
const NF1 = 'Northfield Park – Field 1';
const PROJECT = { id: 'nf1', 'project-name': NF1, 'job-number': '24-101', status: 'In Progress',
  bidItems: [{ id: 'b-stone', cost_code: '02-200', sub_code: '10', description: 'Stone Base', unit: 'TON', quantity: '900' }] };
const PEOPLE = {
  'alex.r':  { name: 'Alex R.', role: 'admin', roles: { turf: 'admin', timesheet: 'level1', fuel: 'level1' } },
  'field.f': { name: 'Field F.', role: 'level1', roles: { timesheet: 'level1', fuel: 'level1' } },
};
const IDS = {}, TOKENS = {};
const TRACKER_LISTENS = ['doc', 'po', 'procurement', 'supplier-contact', 'deadline', 'equipment-hours', 'custom-report', 'report-contact', 'branding'];

async function cleanUp() {
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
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

function fakeRes() {
  return { statusCode: 200, body: null, headers: {}, chunks: [],
    setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; },
    writeHead(c) { this.statusCode = c; return this; }, write(s) { this.chunks.push(String(s)); return true; } };
}
async function callApi(method, url, body, as) {
  const u = new URL(url, 'http://x');
  const res = fakeRes();
  await HANDLERS[u.pathname]({ method, query: Object.fromEntries(u.searchParams), body: body == null ? {} : body,
    headers: { authorization: 'Bearer ' + TOKENS[as || 'alex.r'], 'x-fct-page-rev': '99' } }, res);
  return res;
}
async function rowNamed(description) {
  const r = await callApi('GET', '/api/procurement?division=turf&project_id=nf1');
  return ((r.body && r.body.items) || []).find(x => x.description === description) || null;
}

async function setUp() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Panel Browser Co', '{turf,timesheet,fuel}')", [CO]);
  for (const [username, p] of Object.entries(PEOPLE)) {
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
                         VALUES ($1, $2, 'x', 'level1', $3, false) RETURNING id`, [username, CO, JSON.stringify(p.roles)]))[0].id;
    IDS[username] = id;
    TOKENS[username] = jwt.sign({ userId: id, username, name: p.name, companyCode: CO, role: 'level1', divisionRoles: p.roles }, process.env.JWT_SECRET);
  }
  const blob = (k, v) => q('INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb)', [`${CO}:${k}`, JSON.stringify(v)]);
  await blob('fct_projects_index', ['nf1']);
  await blob('fct_project_nf1', PROJECT);
  await blob('fct_lists', { suppliers: [{ name: 'Northwind Rebar' }], employees: [] });
  const r = await callApi('POST', '/api/procurement?division=turf', { item: { id: 'pi-rebar', project_id: 'nf1', description: 'Rebar #4', quantity: 200, unit: 'EA',
    vendor: 'Northwind Rebar', cost_code: '02-200', sub_code: '10' } });
  if (!(r.body && r.body.item)) throw new Error('seed row failed: ' + JSON.stringify(r.body));
}

// ── The server: the repository's pages, the handlers in-process, stubs ─────
const st = { calls: [] };
const TYPES = { '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };
// A copy of tracker.html cached from before its listener said what it reads
// again: the same file, its FCT_RECORDS_LISTENS lines taken out.
const STALE_TRACKER = () => fs.readFileSync(path.join(ROOT, 'tracker.html'), 'utf8').split('\n')
  .filter(l => !/FCT_RECORDS_LISTENS/.test(l)).join('\n');
// An older widget a division page still has cached (plain mathis.js is
// cached for minutes after a deploy): served in place of today's while set.
function widgetAt(sha) {
  try { return require('child_process').execFileSync('git', ['show', sha + ':mathis.js'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); }
  catch { return null; }
}
function readBody(req) {
  return new Promise(resolve => {
    let s = '';
    req.on('data', d => { s += d; });
    req.on('end', () => resolve(s));
    req.on('error', () => resolve(s));
  });
}
function stub(p, m, qy) {
  const value = k => {
    if (/_projects_index$/.test(k)) return /^fct_projects_index$/.test(k) ? ['nf1'] : [];
    if (/^fct_project_nf1$/.test(k)) return PROJECT;
    if (/_lists$/.test(k)) return { suppliers: [{ name: 'Northwind Rebar', state: '', address: '', phone: '', website: '' }], employees: [], equipment: [], _crm_lists_seeded: true };
    return null;
  };
  if (p === '/api/purchase-orders') return m === 'GET' ? { purchaseOrders: [], updatedAt: '2026-12-01T00:00:00.000Z', retiredNumbers: [] } : { ok: true };
  if (p === '/api/daily-rows') return m === 'GET' ? { rows: [], hasMore: false } : { ok: true };
  if (p === '/api/deadlines') return { deadlines: [] };
  if (p === '/api/data/_batch') {
    const values = {};
    for (const k of (qy.keys || '').split(',')) { const v = value(k); if (v != null) values[k] = v; }
    return { values };
  }
  if (p.startsWith('/api/data/')) return m === 'GET' ? { value: value(p.slice('/api/data/'.length)), updated_at: '2026-12-01T00:00:00.000Z' } : { ok: true };
  if (p === '/api/documents') return { documents: [], folders: [], counts: {} };
  if (p === '/api/fuel-submissions') return { ok: true, entries: [] };
  if (p === '/api/fuel-employees') return { employees: [] };
  return {};
}
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
  if (p.startsWith('/_vercel/')) { res.writeHead(200, { 'Content-Type': 'text/javascript' }); return res.end(''); }
  if (p.startsWith('/api/')) {
    let body = {};
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const raw = await readBody(req);
      try { body = raw ? JSON.parse(raw) : {}; } catch { body = {}; }
    }
    const from = String(req.headers.referer || '').replace(/^https?:\/\/[^/]+/, '').split('?')[0];
    const call = { method: req.method, path: p, query: Object.fromEntries(u.searchParams), body, from, at: Date.now(), status: null };
    st.calls.push(call);
    const h = HANDLERS[p];
    if (!h) {
      if (p === '/api/ai/mathis-library') { res.writeHead(403, { 'Content-Type': 'application/json' }); return res.end('{"error":"No library for this login."}'); }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(stub(p, req.method, call.query)));
    }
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
  if (p === '/tracker-stale.html') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(STALE_TRACKER()); }
  if (p === '/mathis.js' && st.widgetSrc) { res.writeHead(200, { 'Content-Type': 'text/javascript' }); return res.end(st.widgetSrc); }
  const f = path.join(ROOT, decodeURIComponent(p === '/' ? '/index.html' : p));
  if (!f.startsWith(ROOT + path.sep) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream' });
  res.end(fs.readFileSync(f));
});
const BASE = new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));
const asks = () => st.calls.filter(c => c.path === '/api/ai/mathis' && c.method === 'POST');
const offeredAt = i => ((sent[i] || {}).tools || []).map(t => t.name).filter(n => /^propose_/.test(n));
const toldAt = i => {
  const m = sent[i] && sent[i].messages ? sent[i].messages[sent[i].messages.length - 1] : null;
  const c = m && m.content;
  return typeof c === 'string' ? c : Array.isArray(c) ? c.filter(x => x && x.type === 'text').map(x => x.text).join('\n') : '';
};

// ── Browser helpers ─────────────────────────────────────────────────────────
let browser;
async function openPage(file, user, o = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1474, height: 900 } });
  const page = await ctx.newPage();
  page.setDefaultTimeout(10000);
  page.errors = [];
  page.on('pageerror', e => page.errors.push('pageerror: ' + e.message));
  page.on('dialog', d => d.accept().catch(() => {}));
  const p = PEOPLE[user];
  const u = { id: IDS[user], username: user, name: p.name, role: p.role, companyCode: CO, divisionRoles: p.roles, allowedDivisions: Object.keys(p.roles) };
  await page.addInitScript(({ token, u, division, storage, noProcPoll }) => {
    localStorage.setItem('fct_token', token);
    localStorage.setItem('fct_user', JSON.stringify(u));
    localStorage.setItem('fct_mathis_scope_hint', 'done');
    if (division) localStorage.setItem('fct_division', division);
    const scope = '@' + encodeURIComponent(u.companyCode) + '/' + encodeURIComponent(u.username);
    for (const [k, v] of Object.entries(storage || {})) localStorage.setItem(k + scope, v);
    // The Procurement sheet's own 15-second read is switched off, so a read
    // seen after a confirm is the one the 'fct-records' message asked for.
    if (noProcPoll) {
      const was = window.setInterval;
      window.setInterval = function (fn, ms) {
        if (typeof fn === 'function' && fn.name === '_pollProcurementSoon') { window.__droppedPolls = (window.__droppedPolls || 0) + 1; return 0; }
        return was.apply(this, arguments);
      };
    }
  }, { token: TOKENS[user], u, division: o.division || null, storage: o.storage || {}, noProcPoll: Boolean(o.noProcPoll) });
  await page.goto((await BASE) + '/' + file);
  await page.waitForFunction(() => window.Mathis && typeof window.Mathis.ask === 'function', null, { timeout: 25000 });
  if (o.ready) await page.waitForFunction(o.ready, null, { timeout: 25000 });
  await sleep(400);
  return { ctx, page };
}
async function ask(page, text) {
  const took = await page.evaluate(t => window.Mathis.ask(t), text);
  if (!took) throw new Error('the widget did not take the question: ' + text);
  await page.waitForFunction(() => !window.Mathis.busy(), null, { timeout: 20000 });
  await sleep(250);
}
const SEL = '#mathis-log .mathis-card';
async function lastCard(page) {
  return page.evaluate(sel => {
    const els = [...document.querySelectorAll(sel)];
    const el = els[els.length - 1];
    if (!el) return null;
    const panel = document.getElementById('mathis-panel');
    return { count: els.length, status: el.dataset.status, cls: el.className, text: el.textContent,
      inPanel: Boolean(panel && panel.contains(el) && panel.classList.contains('on')),
      rows: [...el.querySelectorAll('.mathis-card-row')].map(r => r.textContent) };
  }, SEL);
}

// ── 1 and 5: tracker.html's panel ───────────────────────────────────────────
async function trackerPanel() {
  console.log('\n[1. tracker.html: a Procurement change from the panel]');
  const { ctx, page } = await openPage('tracker.html', 'alex.r', { division: 'turf', storage: { fct_proc_project_turf: 'nf1' }, noProcPoll: true,
    ready: () => typeof projectsList !== 'undefined' && projectsList.length === 1 });
  await page.click('.tab-btn[data-tab="procurement"]');
  const ready = await until(() => page.evaluate(() => window.FCTProcurement && typeof FCTProcurement.refresh === 'function'
    && typeof _procConfigured !== 'undefined' && _procConfigured && activeTab === 'procurement'), 10000);
  ok('(setup) the Procurement sheet is open on the Turf page, its 15-second read switched off', Boolean(ready)
    && await page.evaluate(() => window.__droppedPolls === 1), await page.evaluate(() => window.__droppedPolls));
  await sleep(600);
  const listens = await page.evaluate(() => window.FCT_RECORDS_LISTENS || null);
  ok(`(setup) the page lists what it reads again: ${JSON.stringify(TRACKER_LISTENS)}`, JSON.stringify(listens) === JSON.stringify(TRACKER_LISTENS), listens);
  await page.evaluate(() => {
    window.__refreshes = [];
    const was = FCTProcurement.refresh;
    FCTProcurement.refresh = function () { window.__refreshes.push(Date.now()); return was.apply(this, arguments); };
  });
  model = (words, offered) => (/SCA/i.test(words) && offered.includes('propose_procurement_row_change')
    ? { tool: 'propose_procurement_row_change', input: { job: NF1, row: 'Rebar #4', set: { sca_status: 'Executed' } } } : { text: 'Noted.' });
  const s0 = sent.length;
  const a0 = asks().length;
  await ask(page, `set the SCA status on the Rebar #4 line on ${NF1} to Executed`);
  const a = asks().slice(a0)[0];
  ok('the panel claims change cards (action, and multi), never files', a && Array.isArray(a.body.renders) && a.body.renders.includes('action')
    && a.body.renders.includes('multi') && !a.body.renders.includes('files'), a && a.body.renders);
  ok('  sends the page\'s list, a turn id and its day', a && JSON.stringify(a.body.listens) === JSON.stringify(TRACKER_LISTENS)
    && /^[A-Za-z0-9_-]{8,64}$/.test(a.body.turnId || '') && /^\d{4}-\d{2}-\d{2}$/.test(a.body.today || ''), a && a.body);
  ok('  and the model is offered the Procurement row change, and nothing of a kind the page does not read again', offeredAt(s0).includes('propose_procurement_row_change')
    && offeredAt(s0).every(n => !/timesheet|fuel|vacation|safety|board|sale_draft|haul|payroll|precode|lunch/.test(n)), offeredAt(s0));
  const c = await until(async () => { const x = await lastCard(page); return x && x.status === 'proposed' ? x : null; }, 8000);
  ok('the card is drawn in the panel, proposed, with the change', c && c.inPanel && /Executed/.test(c.text) && /Pending/.test(c.text), c);
  ok('  nothing written yet', (await rowNamed('Rebar #4')).sca_status === 'Pending');
  if (!c) { await ctx.close(); return; }
  const before = await page.evaluate(() => window.__refreshes.length);
  await page.locator(SEL).last().locator('[data-k="confirm"]').click();
  const done = await until(async () => { const x = await lastCard(page); return x && x.status === 'done' ? x : null; }, 10000);
  const doneAt = Date.now();
  ok('Confirm lands it: the card reads done', Boolean(done), await lastCard(page));
  ok('  the row now reads Executed', (await rowNamed('Rebar #4')).sca_status === 'Executed');
  const reread = await until(() => page.evaluate(n => window.__refreshes.length > n, before), 3000);
  ok('the page\'s Procurement sheet reads the row again at once (its 15-second poll off), with no reload', reread
    && (await page.evaluate(() => window.__refreshes[window.__refreshes.length - 1])) - doneAt < 3000,
    await page.evaluate(() => window.__refreshes));
  ok('  and the page was not reloaded', await page.evaluate(() => Array.isArray(window.__refreshes)));
  // The next card confirmed while the user types on in the panel's question
  // box: a box of the panel is not the page's, so the sheet reads the row
  // again at once all the same (it used to wait for the focus to leave).
  model = (words, offered) => (/SCA/i.test(words) && offered.includes('propose_procurement_row_change')
    ? { tool: 'propose_procurement_row_change', input: { job: NF1, row: 'Rebar #4', set: { sca_status: 'Needed' } } } : { text: 'Noted.' });
  await ask(page, `set the SCA status on the Rebar #4 line on ${NF1} to Needed`);
  const c2 = await until(async () => { const x = await lastCard(page); return x && x.status === 'proposed' && /Needed/.test(x.text) ? x : null; }, 8000);
  ok('(setup) a second card, proposed in the panel', Boolean(c2 && c2.inPanel), await lastCard(page));
  if (c2) {
    await page.focus('#mathis-input');
    await page.keyboard.type('and the Wire Mesh procurement row');
    const before2 = await page.evaluate(() => window.__refreshes.length);
    // Confirm, with no move of the focus (click() moves none): the user types on.
    await page.evaluate(sel => [...document.querySelectorAll(sel)].pop().querySelector('[data-k="confirm"]').click(), SEL);
    const done2 = await until(async () => { const x = await lastCard(page); return x && x.status === 'done' ? x : null; }, 10000);
    const doneAt2 = Date.now();
    ok('Confirm lands the second card while the focus stays in the question box', Boolean(done2) && (await rowNamed('Rebar #4')).sca_status === 'Needed'
      && await page.evaluate(() => document.activeElement && document.activeElement.id === 'mathis-input'
        && document.activeElement.value === 'and the Wire Mesh procurement row'), await lastCard(page));
    const reread2 = await until(() => page.evaluate(n => window.__refreshes.length > n, before2), 1500);
    ok('  and the Procurement sheet reads the row again within a second, the focus still in the panel', Boolean(reread2)
      && (await page.evaluate(() => window.__refreshes[window.__refreshes.length - 1])) - doneAt2 < 1000
      && await page.evaluate(() => document.activeElement && document.activeElement.id === 'mathis-input'),
      [doneAt2, await page.evaluate(() => window.__refreshes)]);
  }
  ok('no page errors', !page.errors.length, page.errors);
  await ctx.close();
}

// ── 2: a stale copy of tracker.html ─────────────────────────────────────────
async function staleTracker() {
  console.log('\n[2. a copy of tracker.html from before its marker lines]');
  const { ctx, page } = await openPage('tracker-stale.html', 'alex.r', { division: 'turf',
    ready: () => typeof projectsList !== 'undefined' && projectsList.length === 1 });
  ok('(setup) the page lists nothing', await page.evaluate(() => window.FCT_RECORDS_LISTENS === undefined));
  model = (words, offered) => (offered.includes('propose_procurement_row_change')
    ? { tool: 'propose_procurement_row_change', input: { job: NF1, row: 'Rebar #4', set: { sca_status: 'Needed' } } } : { text: 'Noted.' });
  const s0 = sent.length;
  const a0 = asks().length;
  const n0 = (await q('SELECT count(*)::int AS n FROM mathis_actions WHERE company_code = $1', [CO]))[0].n;
  await ask(page, `set the SCA status on the Rebar #4 line on ${NF1} to Needed`);
  const a = asks().slice(a0)[0];
  ok('the panel claims no change cards, and sends no list and no turn id', a && Array.isArray(a.body.renders) && !a.body.renders.includes('action')
    && a.body.listens === undefined && a.body.turnId === undefined, a && a.body);
  ok('  no change tool is offered, and the model is told the console makes changes', offeredAt(s0).length === 0 && /This screen cannot prepare changes/.test(toldAt(s0)),
    offeredAt(s0));
  ok('  no card made, none drawn', (await q('SELECT count(*)::int AS n FROM mathis_actions WHERE company_code = $1', [CO]))[0].n === n0
    && (await page.locator(SEL).count()) === 0);
  ok('no page errors', !page.errors.length, page.errors);
  await ctx.close();
}

// ── 2: the widgets pushed before G7, still cached under today's tracker.html
// The file preview's m16 (b5a1c2e) and the site plan's m17 (103ea23) draw
// change cards in the console only: on a page that lists what it reads
// again their panel claims no 'action', sends no list and no turn id, and is
// offered no tool. Read from git: without those commits this fails, it
// never skips.
async function oldWidgetsOnTracker() {
  for (const [sha, name] of [['b5a1c2e', 'm16'], ['103ea23', 'm17']]) {
    console.log(`\n[2. tracker.html with the ${name} widget still cached]`);
    const src = widgetAt(sha);
    ok(`(setup) the ${name} widget (${sha}) to test with`, Boolean(src) && /function rendersNow\(\)/.test(src) && !/function hostListens\(\)/.test(src));
    if (!src) continue;
    st.widgetSrc = src;
    try {
      const { ctx, page } = await openPage('tracker.html', 'alex.r', { division: 'turf',
        ready: () => typeof projectsList !== 'undefined' && projectsList.length === 1 });
      ok('(setup) the page lists what it reads again', await page.evaluate(() => Array.isArray(window.FCT_RECORDS_LISTENS) && window.FCT_RECORDS_LISTENS.includes('procurement')));
      model = (words, offered) => (offered.includes('propose_procurement_row_change')
        ? { tool: 'propose_procurement_row_change', input: { job: NF1, row: 'Rebar #4', set: { sca_status: 'Needed' } } } : { text: 'Noted.' });
      const s0 = sent.length;
      const a0 = asks().length;
      const n0 = (await q('SELECT count(*)::int AS n FROM mathis_actions WHERE company_code = $1', [CO]))[0].n;
      await ask(page, `set the SCA status on the Rebar #4 line on ${NF1} to Needed`);
      const a = asks().slice(a0)[0];
      ok(`the ${name} widget's panel claims no change cards, and sends no list and no turn id`, a && Array.isArray(a.body.renders) && a.body.renders.includes('preview')
        && !a.body.renders.includes('action') && !a.body.renders.includes('multi') && a.body.listens === undefined && a.body.turnId === undefined, a && a.body);
      ok('  no change tool is offered, and the model is told the console makes changes', offeredAt(s0).length === 0 && /This screen cannot prepare changes/.test(toldAt(s0)),
        offeredAt(s0));
      ok('  no card made, none drawn', (await q('SELECT count(*)::int AS n FROM mathis_actions WHERE company_code = $1', [CO]))[0].n === n0
        && (await page.locator(SEL).count()) === 0);
      ok('no page errors', !page.errors.length, page.errors);
      await ctx.close();
    } finally {
      st.widgetSrc = null;
    }
  }
}

// ── 3: fuel.html's panel ────────────────────────────────────────────────────
async function fuelPanel() {
  console.log('\n[3. fuel.html: only fuel changes from its panel]');
  const { ctx, page } = await openPage('fuel.html', 'field.f', { division: 'fuel' });
  ok('(setup) the page lists fuel', JSON.stringify(await page.evaluate(() => window.FCT_RECORDS_LISTENS || null)) === '["fuel"]');
  model = null;
  let s0 = sent.length;
  let a0 = asks().length;
  await ask(page, 'add 8 hours on Northfield for today to my timesheet');
  const a = asks().slice(a0)[0];
  ok('the panel claims change cards and sends ["fuel"]', a && a.body.renders.includes('action') && JSON.stringify(a.body.listens) === '["fuel"]', a && a.body);
  ok('a timesheet request: no change tool offered', sent.length > s0 && offeredAt(s0).length === 0, offeredAt(s0));
  ok('  and the model is told the change is made in the Mathis console or on its own page\'s panel', /made in the Mathis console \(the Mathis page\), or from the Mathis panel on the page that shows it/.test(toldAt(s0))
    && /timesheet entries/.test(toldAt(s0)), toldAt(s0).slice(0, 1200));
  s0 = sent.length;
  a0 = asks().length;
  await ask(page, 'add a fuel entry: truck 412, 38 gallons, today');
  ok('a fuel request: the fuel entry tool, fuel tools only', offeredAt(s0).includes('propose_fuel_entry') && offeredAt(s0).every(n => /fuel/.test(n)), offeredAt(s0));
  ok('no page errors', !page.errors.length, page.errors);
  await ctx.close();
}

// ── 4: the console ──────────────────────────────────────────────────────────
async function consoleStill() {
  console.log('\n[4. the console, and an m15 console]');
  const { ctx, page } = await openPage('mathis.html', 'alex.r');
  model = null;
  let s0 = sent.length;
  let a0 = asks().length;
  await ask(page, `set the SCA status on the Rebar #4 line on ${NF1} to Pending`);
  const a = asks().slice(a0)[0];
  ok('the console claims action, files and multi, and sends no list', a && ['action', 'files', 'multi'].every(k => a.body.renders.includes(k))
    && a.body.listens === undefined, a && a.body);
  const consoleProc = offeredAt(s0);
  ok('  a Procurement request is offered the Procurement tools', consoleProc.includes('propose_procurement_row_change'), consoleProc);
  s0 = sent.length;
  await ask(page, 'add 8 hours on Northfield for today to my timesheet');
  ok('  and a timesheet request the timesheet tool (every kind)', offeredAt(s0).includes('propose_timesheet_entry'), offeredAt(s0));
  // An m15 console's question: the same claims as before m18, no list.
  s0 = sent.length;
  const st15 = await page.evaluate(async ([token, m]) => {
    const r = await fetch('/api/ai/mathis', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ message: m, division: 'all', renders: ['query', 'library', 'open', 'action', 'files'], turnId: 'm15-turn-0001', today: '2026-12-18' }) });
    return r.status;
  }, [TOKENS['alex.r'], `set the SCA status on the Rebar #4 line on ${NF1} to Pending`]);
  ok('an m15 console\'s request is offered the same tools', st15 === 200 && JSON.stringify(offeredAt(s0)) === JSON.stringify(consoleProc), [st15, offeredAt(s0), consoleProc]);
  ok('no page errors', !page.errors.length, page.errors);
  await ctx.close();
}

(async () => {
  try {
    await setUp();
    browser = await chromium.launch({ executablePath: CHROME });
    await trackerPanel();
    await staleTracker();
    await oldWidgetsOnTracker();
    await fuelPanel();
    await consoleStill();
  } catch (err) {
    failed++;
    console.log('  ✗ threw: ' + (err && err.stack || err));
  } finally {
    if (browser) await browser.close().catch(() => {});
    server.close();
    await cleanUp().catch(() => {});
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
