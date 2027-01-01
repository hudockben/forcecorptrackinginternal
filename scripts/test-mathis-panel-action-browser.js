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
 * (6, the widget's pin, m20 now, is held by test-mathis-module.js, test-mathis-plain-page-browser.js
 * and test-plan-upload-browser.js.)
 *   7. the floating panel (m20) is min(900px, the window less 120px) tall
 *      (it was 560px); a change card that lands is brought all into view
 *      where the log has the room, the answer's words written in above it
 *      after it in view too; else its title goes to the top of the log,
 *      with its Confirm and Cancel held in view at the log's foot (laptop
 *      windows of 1366x768, 1366x657 and 1536x730; a fuel entry's card at
 *      1920x969 and on 390x844 and 375x667 phones), and kept there as the
 *      reader reads on into the card, but never shown under a card of which
 *      only the top peeks in; a reader scrolled up to an earlier answer is
 *      not moved as the card, the words or the end of the answer arrive,
 *      and the card waits at the foot; nor is one who turns the mouse wheel
 *      up after the card has landed, with the question back in view. The
 *      m19 widget fails them (the panel 560px, the card drawn at the foot
 *      before its rows were in it, the log sent to the foot under a reader
 *      scrolled up); the first m20 failed 10 (the 760px cap, the buttons
 *      under the fold, the wheel).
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
// How long the stand-in takes to start its reply (7: a reader scrolls up
// while it thinks).
let modelDelay = 0;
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
      return new Promise(r => setTimeout(r, modelDelay))
        .then(() => ({ [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve(gen.next()) }) }));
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
// 'lists' (build 6), 'crm' (build 7), 'cs-template' and 'scale' (build 8):
// the page reads its lists, its CRM, its construction templates and its
// Scale of Economy again once a change to them is recorded; nothing records
// one yet (Mathis's list, CRM, template and scale changes come later).
const TRACKER_LISTENS = ['doc', 'po', 'procurement', 'supplier-contact', 'deadline', 'equipment-hours', 'custom-report', 'report-contact', 'branding', 'lists', 'crm', 'cs-template', 'scale',
  // 'job' (PR 4 G2): a job record Mathis changed reads the jobs again.
  'job',
  // 'conschedule' (PR 4 G6): a Construction Schedule Mathis changed reads the open one again.
  'conschedule',
  // 'daily' (PR 6 G3): a daily entry changed elsewhere reads the job's daily rows again.
  'daily',
  // 'trucking' (PR 6 G5): a trucking ticket changed elsewhere reads the Trucking tab's list again.
  'trucking',
  // 'inventory' (PR 6 G7): an inventory entry changed elsewhere reads the Infill Inventory tab's list again.
  'inventory',
  // 'fin-settings' (PR 4 G5): the bonus figures Mathis changed are read again by the Financials tab.
  'fin-settings'];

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
  const ctx = await browser.newContext(o.phone ? { viewport: o.viewport, deviceScaleFactor: 2, isMobile: true, hasTouch: true }
    : { viewport: o.viewport || { width: 1474, height: 900 } });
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

// ── 7: the floating panel's height, and a change card that lands ──────────
// The log's own box: where its padding ends, and where the last card is in it.
async function logView(page) {
  return page.evaluate(sel => {
    const log = document.getElementById('mathis-log');
    const els = [...document.querySelectorAll(sel)];
    const el = els[els.length - 1];
    const lr = log.getBoundingClientRect(), cs = getComputedStyle(log);
    const top = lr.top + parseFloat(cs.paddingTop), bottom = lr.bottom - parseFloat(cs.paddingBottom);
    const v = { count: els.length, room: Math.round(bottom - top), scrollTop: Math.round(log.scrollTop), scrolls: log.scrollHeight > log.clientHeight + 40 };
    if (!el) return v;
    const cr = el.getBoundingClientRect();
    const ans = [...log.querySelectorAll('.mathis-msg.it')].filter(m => /The card is ready to confirm/.test(m.textContent)).pop();
    const ar = ans ? ans.getBoundingClientRect() : null;
    return Object.assign(v, { status: el.dataset.status, cardH: Math.round(cr.height),
      // from the top of the log's room (inside its padding) to the card's top;
      // from the card's foot to the room's; the buttons anywhere in the log's view
      above: Math.round(cr.top - top), below: Math.round(bottom - cr.bottom),
      answerInView: Boolean(ar && ar.top >= top - 1 && ar.bottom <= bottom + 1),
      // in the log's view, and what a tap at their middle lands on
      buttons: [...el.querySelectorAll('[data-k="confirm"],[data-k="cancel"]')].length === 2
        && [...el.querySelectorAll('[data-k="confirm"],[data-k="cancel"]')].every(b => {
          const r = b.getBoundingClientRect();
          const hit = r.height > 0 ? document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) : null;
          return r.height > 0 && r.top >= lr.top && r.bottom <= lr.bottom && Boolean(hit) && (hit === b || b.contains(hit));
        }) });
  }, SEL);
}
async function panelFits() {
  console.log('\n[7. the floating panel: its height, and a change card that lands in view]');
  const { ctx, page } = await openPage('tracker.html', 'alex.r', { division: 'turf', storage: { fct_proc_project_turf: 'nf1' },
    ready: () => typeof projectsList !== 'undefined' && projectsList.length === 1 });
  await page.click('#mathis-launch');
  const opened = await until(() => page.evaluate(() => document.getElementById('mathis-panel').classList.contains('on')), 3000);
  ok('(setup) the launcher opens the floating panel', Boolean(opened));
  const geom = () => page.evaluate(() => {
    const r = document.getElementById('mathis-panel').getBoundingClientRect();
    return { h: Math.round(r.height), top: Math.round(r.top), bottom: Math.round(r.bottom), vh: innerHeight };
  });
  // Taller where the window has the room (m20; it was 560px), up to 900px,
  // never past the window: its height less 120px (the launcher's corner and
  // a margin).
  for (const [w, h, want] of [[1920, 1080, 900], [1474, 900, 780], [1366, 768, 648], [1280, 600, 480], [1024, 480, 360], [390, 844, 724]]) {
    await page.setViewportSize({ width: w, height: h });
    await sleep(200);
    const g = await geom();
    ok(`at ${w}x${h} the panel is ${want}px tall, all of it in the window with room above`, g.h === want && g.top >= 30 && g.bottom <= h - 70, g);
  }

  await page.setViewportSize({ width: 1474, height: 900 });
  await sleep(200);
  // Earlier answers, so the log scrolls.
  const LONG = 'Here is what is on order for that job, line by line, with what has come in so far. '.repeat(14);
  model = () => ({ text: LONG });
  for (let i = 1; i <= 3; i++) await ask(page, `what is on order for ${NF1}, part ${i}`);
  model = (words, offered) => (/SCA/i.test(words) && offered.includes('propose_procurement_row_change')
    ? { tool: 'propose_procurement_row_change', input: { job: NF1, row: 'Rebar #4', set: { sca_status: 'Executed' } } } : { text: 'Noted.' });
  const change = `set the SCA status on the Rebar #4 line on ${NF1} to Executed`;
  await ask(page, change);
  const v = await logView(page);
  let count = 1;
  ok('(setup) the log scrolls, and the card drawn in it fits the log\'s room', v.count === 1 && v.status === 'proposed' && v.scrolls && v.cardH <= v.room, v);
  ok('a change card that lands is brought all into view, its foot not under the edge of the log', v.above >= -1 && v.below >= -1, v);
  ok('  and the answer\'s words, written in above it after it landed, are in view with it', v.answerInView, v);

  // A 768px laptop: the card is a little taller than the room, so its title
  // goes to the top of the log, and its Confirm is in view under it.
  await page.setViewportSize({ width: 1366, height: 768 });
  await sleep(200);
  await ask(page, change);
  const m = await logView(page);
  ok('(setup) on a 1366x768 laptop the next card is taller than the log has room for', m.count === 2 && m.status === 'proposed' && m.cardH > m.room, m);
  ok('  it lands with its title at the top of the log, and its Confirm and Cancel in view under it', Math.abs(m.above) <= 2 && m.buttons, m);
  // The real windows of laptops (the screen less the browser's own bars):
  // the card is much taller than the log, its title at the top, and its
  // Confirm and Cancel held at the foot of the log, the rest of the card
  // under them.
  {
    let n = 2;
    for (const [w, h] of [[1536, 730], [1366, 657]]) {
      await page.setViewportSize({ width: w, height: h });
      await sleep(200);
      await ask(page, change);
      n++;
      const l = await logView(page);
      ok(`at ${w}x${h} (a laptop's window) the card is taller than the log, lands with its title at the top, and its Confirm and Cancel are in view`,
        l.count === n && l.status === 'proposed' && l.cardH > l.room && Math.abs(l.above) <= 2 && l.buttons, l);
    }
    // Scrolled on a little into the card (its foot still well under the
    // log's), the buttons stay; scrolled back to the conversation above it,
    // with only its title showing, there are no buttons on their own.
    await page.evaluate(() => { const log = document.getElementById('mathis-log'); log.scrollTop += 60; });
    await sleep(150);
    const l2 = await logView(page);
    ok('  read on a little into the card, its Confirm and Cancel stay in view', l2.below < -60 && l2.buttons, l2);
    const peek = await page.evaluate(sel => {
      const log = document.getElementById('mathis-log'), el = [...document.querySelectorAll(sel)].pop();
      const lr = log.getBoundingClientRect(), cr = el.getBoundingClientRect();
      log.scrollTop -= Math.round(lr.bottom - cr.top) - 40;
      return Math.round(lr.bottom - el.getBoundingClientRect().top);
    }, SEL);
    await sleep(150);
    const l3 = await logView(page);
    ok('  only its top showing at the foot of the log: no Confirm or Cancel there', peek > 20 && peek < 60 && !l3.buttons, [peek, l3]);
    count = n;
  }

  // A short window: the title at the top, the rest a scroll away.
  await page.setViewportSize({ width: 1280, height: 420 });
  await sleep(200);
  await ask(page, change);
  const t = await logView(page);
  count++;
  ok('(setup) at 1280x420 the next card is taller than the log has room for', t.count === count && t.status === 'proposed' && t.cardH > t.room, t);
  ok('a card taller than the log lands with its title at the top of the log, the rest a scroll away', Math.abs(t.above) <= 2, t);

  // A reader who scrolls up to an earlier answer while the answer comes.
  await page.setViewportSize({ width: 1474, height: 900 });
  await sleep(200);
  modelDelay = 1200;
  try {
    const took = await page.evaluate(q => window.Mathis.ask(q), change);
    await sleep(300);
    const up = await page.evaluate(() => { const log = document.getElementById('mathis-log'); log.scrollTop = 40; return Math.round(log.scrollTop); });
    await page.waitForFunction(() => !window.Mathis.busy(), null, { timeout: 20000 });
    await sleep(400);
    const u = await logView(page);
    count++;
    ok('a reader scrolled up to an earlier answer is left there: no jump as the card lands, as the words come, or as the answer ends',
      took && up === 40 && u.count === count && u.status === 'proposed' && u.scrollTop === up, [up, u]);
  } finally { modelDelay = 0; }
  await page.evaluate(() => { const log = document.getElementById('mathis-log'); log.scrollTop = log.scrollHeight; });
  await sleep(100);
  const f = await logView(page);
  ok('  the card waits for them at the foot of the conversation', f.count === count && f.status === 'proposed' && f.below >= -1 && f.above >= -1, f);

  // A reader who scrolls up with the mouse wheel once the card has landed
  // (the question back in view), while the answer's words still come.
  await page.setViewportSize({ width: 1366, height: 768 });
  await sleep(200);
  modelDelay = 1200;
  try {
    for (const by of [300, 600]) {
      await page.evaluate(() => { const log = document.getElementById('mathis-log'); log.scrollTop = log.scrollHeight; });
      await sleep(100);
      const took = await page.evaluate(q => window.Mathis.ask(q), change);
      count++;
      const landed = await until(() => page.evaluate(n => document.querySelectorAll('#mathis-log .mathis-card').length === n, count), 8000);
      await sleep(150);
      const box = await page.evaluate(() => { const r = document.getElementById('mathis-log').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
      await page.mouse.move(box.x, box.y);
      await page.mouse.wheel(0, -by);
      await sleep(250);
      const at = await page.evaluate(() => Math.round(document.getElementById('mathis-log').scrollTop));
      const still = await page.evaluate(() => window.Mathis.busy());
      await page.waitForFunction(() => !window.Mathis.busy(), null, { timeout: 20000 });
      await sleep(400);
      const end = await page.evaluate(() => Math.round(document.getElementById('mathis-log').scrollTop));
      ok(`a reader who wheels up ${by}px after the card has landed is left there as the words come and the answer ends`,
        took && landed && still && Math.abs(end - at) <= 2, { by, at, end, still });
    }
  } finally { modelDelay = 0; }
  ok('no page errors', !page.errors.length, page.errors);
  await ctx.close();

  // A card of many fields (a fuel entry, on fuel.html's panel): on a 1080p
  // monitor's window and on phones, its Confirm and Cancel are in view as it
  // lands.
  for (const [w, h, phone] of [[1920, 969, false], [390, 844, true], [375, 667, true]]) {
    const o = await openPage('fuel.html', 'field.f', { division: 'fuel', viewport: { width: w, height: h }, phone });
    await o.page.evaluate(() => document.getElementById('mathis-launch').click());
    await sleep(300);
    model = (words, offered) => (/fuel entry/i.test(words) && offered.includes('propose_fuel_entry')
      ? { tool: 'propose_fuel_entry', input: { truck_number: 412, gallons: 38, fuel_type: 'diesel', fuel_card: 'Wex', mileage: 120345, fueling_site: 'Sheetz', city: 'Washington', state: 'PA' } }
      : { text: LONG });
    await ask(o.page, 'what did I fuel last week');
    await ask(o.page, 'add a fuel entry: truck 412, 38 gallons of diesel on the Wex card at Sheetz in Washington PA, 120345 miles');
    const v = await logView(o.page);
    ok(`fuel.html at ${w}x${h}${phone ? ' (a phone)' : ''}: a fuel entry card taller than the log lands with its title at the top and its Confirm and Cancel in view`,
      v.count === 1 && v.status === 'proposed' && v.cardH > v.room && Math.abs(v.above) <= 2 && v.buttons, v);
    ok('  no page errors', !o.page.errors.length, o.page.errors);
    await o.ctx.close();
  }
  model = null;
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
    await panelFits();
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
