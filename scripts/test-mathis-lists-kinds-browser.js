#!/usr/bin/env node
'use strict';
/**
 * Mathis's pick-list and supplier cards (PR 5 G6) beside a page that is open
 * on the same lists, in a real browser, over the real handlers and a real
 * Postgres: the Mathis console (mathis.html) and tracker.html (build 8, this
 * checkout) in one browser, the console driven by a stand-in model (the SDK
 * replaced in-process; nothing reaches the network).
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-mathis-lists-kinds-browser.js
 *      (Chromium at PW_CHROMIUM or /opt/pw-browsers/chromium; skips when
 *       playwright is missing). ONLY=<words> runs the sections whose names
 *       hold them; SHOTS=<dir> saves pictures of the cards, over stand-in data.
 *
 *  1. T8, Manage Lists: the page holds a change to one employee's rate (its
 *     request not yet answered) while Mathis's change to another employee
 *     lands: both stored; the page shows Mathis's value once the console's
 *     message reaches it, its own change still shown and then saved.
 *  2. T8, the Suppliers tab: the page holds a change to one supplier's phone
 *     while Mathis adds a supplier: both stored, the page lists the new one.
 *  3. Mathis deletes a supplier (typed) while the page's change to it is on
 *     its way: the page's change is answered Deleted, it says so, and the
 *     supplier stays deleted.
 *  4. Mathis changes a machine's cost while the page's delete of it is on its
 *     way: the delete is answered Conflict, the page says so and shows the
 *     machine again with Mathis's cost.
 *  5. Who is offered the tools: the console at admin; not a level 2; not a
 *     floating panel on a page that reads no lists again (one cached from
 *     before its listener), and the same panel on tracker.html (which reads
 *     the lists again) is.
 *
 * Company MATHLISTSB; invented names; every row it stores is deleted at the end.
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

process.env.JWT_SECRET = 'mathis-lists-browser-secret';
process.env.DATABASE_URL = 'postgresql://stub/neondb';
// The model is stubbed below; this placeholder only gets the handler past its
// "configured?" check. Nothing here reaches the network.
process.env.ANTHROPIC_API_KEY = 'sk-ant-test-stub';

const pool = new Pool({ connectionString: URL_, max: 8 });
const makeSql = c => {
  const run = (text, values) => c.query(text, values).then(r => r.rows);
  const f = (strings, ...values) => {
    let text = '', vals = values;
    if (typeof strings === 'string') { text = strings; vals = values[0] || []; }
    else strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
    let p = null; const go = () => (p = p || run(text, vals));
    return { text, values: vals, then(a, b) { return go().then(a, b); }, catch(b) { return go().catch(b); }, finally(x) { return go().finally(x); } };
  };
  f.transaction = async (arr) => {
    const list = typeof arr === 'function' ? arr(f) : arr;
    const cl = await c.connect();
    try { await cl.query('BEGIN'); const out = []; for (const x of list) out.push((await cl.query(x.text, x.values)).rows); await cl.query('COMMIT'); return out; }
    catch (e) { await cl.query('ROLLBACK').catch(() => {}); throw e; } finally { cl.release(); }
  };
  return f;
};
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') return { neon: () => makeSql(pool) };
  return origLoad.apply(this, arguments);
};

// ── The stand-in model ──────────────────────────────────────────────────────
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

// The words typed pick the proposal.
function standIn(words) {
  let m;
  if ((m = /^set (.+?)'s prevailing rate to (\d+)/i.exec(words))) return { tool: 'propose_list_entry_change', input: { division: 'turf', list: 'employees', entry: m[1], set: { prevailing_rate: Number(m[2]) } } };
  if ((m = /^set (.+?)'s unit cost on the equipment list to (\d+)/i.exec(words))) return { tool: 'propose_list_entry_change', input: { division: 'turf', list: 'equipment', entry: m[1], set: { unit_cost: Number(m[2]) } } };
  if ((m = /^add (.+?) as a Turf supplier, state ([A-Z]{2})/i.exec(words))) return { tool: 'propose_supplier', input: { division: 'turf', name: m[1], state: m[2] } };
  if ((m = /^delete the supplier (.+?)\s*$/i.exec(words))) return { tool: 'propose_supplier_delete', input: { division: 'turf', supplier: m[1] } };
  if ((m = /^add (.+?) to the Turf field types/i.exec(words))) return { tool: 'propose_list_entry', input: { division: 'turf', list: 'field_types', name: m[1] } };
  return null;
}

const jwt = require('jsonwebtoken');
const HANDLERS = {
  '/api/ai/mathis':          require(path.join(ROOT, 'api/ai/mathis.js')),
  '/api/ai/mathis-actions':  require(path.join(ROOT, 'api/ai/mathis-actions.js')),
  '/api/ai/mathis-module':   require(path.join(ROOT, 'api/ai/mathis-module.js')),
  '/api/supplier-contacts':  require(path.join(ROOT, 'api/supplier-contacts.js')),
  '/api/procurement':        require(path.join(ROOT, 'api/procurement.js')),
};
const DATA = require(path.join(ROOT, 'api/data/[key].js'));

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l + (/\(info\)/.test(l) && d !== undefined ? '  :: ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 1500) : '')); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 1200) : '')); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
const J = v => JSON.stringify(v);
async function until(fn, ms = 8000, step = 100) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await sleep(step); }
}

// ── The company ─────────────────────────────────────────────────────────────
const CO = 'MATHLISTSB';
const DIVS = ['turf', 'paving', 'kiewit', 'mansio'];
const PEOPLE = {
  'lee.a':  { name: 'Lee A.',  roles: { turf: 'admin', paving: 'admin' } },
  'kim.l2': { name: 'Kim L.',  roles: { turf: 'level2' } },
};
const IDS = {}, TOKENS = {};
const JOB = 'g6bjob';
const LISTS = () => ({
  employees: [{ name: 'Ann Bell', job_class: 'Laborer', non_prevailing_rate: 30, prevailing_rate: 50 },
              { name: 'Bo Kent', job_class: 'Operator', non_prevailing_rate: 35, prevailing_rate: 52 }],
  equipment: [{ name: 'Loader 9', unit_cost: 60 }, { name: 'Roller 4', unit_cost: 40 }],
  suppliers: [{ name: 'Acme Supply', state: 'PA', address: '1 Mill Rd', phone: '555-0100', website: 'acme.test' },
              { name: 'Bolt Bros', state: 'OH', address: '9 Dock St', phone: '555-0200', website: 'bolt.test' }],
  field_types: ['Soccer'], job_classes: ['Laborer', 'Operator'], infill_types: [], cost_codes: [{ value: '100', description: 'Base' }],
  // Made already, as on any live Turf company after its first level 3 or
  // admin page load: otherwise the page adds the sports to Project Field
  // Types first (tracker.html _seedProjectFieldTypes), and those writes
  // would be taken for the page's own change below.
  project_field_types: [],
  _crm_lists_seeded: true,
});

async function cleanUp() {
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM record_tombstones WHERE company_code = $1', [CO]);
  await q('DELETE FROM record_tombstone_rejects WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM supplier_contacts WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM procurement_items WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM employees WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM equipment_list WHERE company_code = $1', [CO]).catch(() => {});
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
const putKey = (key, value) => q(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [CO + ':' + key, J(value)]);
const getKey = async key => { const r = await q('SELECT value FROM app_data WHERE key = $1', [CO + ':' + key]); return r.length ? r[0].value : undefined; };
const stored = async () => (await getKey('fct_lists')) || {};
const sup = (v, name) => (v.suppliers || []).find(s => s && s.name === name);
const emp = (v, name) => (v.employees || []).find(s => s && s.name === name);

async function setUp() {
  await cleanUp();
  await q('INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, $2, $3)', [CO, 'Fieldline Lists Browser Co', DIVS]);
  for (const [username, p] of Object.entries(PEOPLE)) {
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
                         VALUES ($1, $2, 'x', 'level1', $3, false) RETURNING id`, [username, CO, J(p.roles)]))[0].id;
    IDS[username] = id;
    TOKENS[username] = jwt.sign({ userId: id, username, name: p.name, companyCode: CO, role: 'level1', divisionRoles: p.roles }, process.env.JWT_SECRET);
  }
}
async function seed() {
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM record_tombstones WHERE company_code = $1', [CO]);
  await putKey('fct_project_' + JOB, { id: JOB, 'project-name': 'Mill Park Field', status: 'In Progress', bidItems: [] });
  await putKey('fct_projects_index', { ids: [JOB], _ts: 1000 });
  await putKey('fct_lists', LISTS());
}

// ── The server: the repository's pages, and the handlers in-process ────────
const TYPES = { '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };
// A floating panel on a page that lists what it reads again (`listens`), or
// one cached from before its listener (no list at all).
const floatPage = listens => '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Turf</title>'
  + `<script>const DIVISION = 'turf';${listens ? `window.FCT_RECORDS_LISTENS = ${J(listens)};` : ''}</script>`
  + '<script src="/mathis.js" defer></script></head><body><h1>Turf</h1></body></html>';
function readBody(req) {
  return new Promise(resolve => {
    let s = '';
    req.on('data', d => { s += d; });
    req.on('end', () => resolve(s));
    req.on('error', () => resolve(s));
  });
}
const STUBS = {
  '/api/daily-rows': m => (m === 'GET' ? { rows: [], hasMore: false } : { ok: true }),
  '/api/purchase-orders': m => (m === 'GET' ? { purchaseOrders: [], updatedAt: null } : { ok: true }),
  '/api/deadlines': m => (m === 'GET' ? { deadlines: [] } : { ok: true }),
  '/api/job-overtime': () => ({ jobs: {} }),
  '/api/projects': m => (m === 'GET' ? { projects: [] } : { ok: true }),
  '/api/documents': m => (m === 'GET' ? { counts: {}, documents: [] } : {}),
};
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
  if (p.startsWith('/api/')) {
    let body = {};
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const raw = await readBody(req);
      try { body = raw ? JSON.parse(raw) : {}; } catch { body = {}; }
    }
    const query = Object.fromEntries(u.searchParams);
    let h = HANDLERS[p];
    if (!h && p.startsWith('/api/data/')) { h = DATA; query.key = decodeURIComponent(p.slice('/api/data/'.length)); }
    if (!h) {
      const s = STUBS[p];
      res.writeHead(p === '/api/ai/mathis-library' ? 403 : 200, { 'Content-Type': 'application/json' });
      return res.end(J(p === '/api/ai/mathis-library' ? { error: 'No library for this login.' } : s ? s(req.method) : {}));
    }
    const vreq = { method: req.method, url: req.url, query, body, headers: req.headers };
    res.status = c => { res.statusCode = c; return res; };
    res.json = o => {
      if (!res.headersSent) res.setHeader('Content-Type', 'application/json');
      res.end(J(o));
      return res;
    };
    try { await h(vreq, res); }
    catch (e) {
      console.log('    (handler threw)', p, e.message);
      if (!res.headersSent) { res.statusCode = 500; res.end('{"error":"threw"}'); }
    }
    if (!res.writableEnded) res.end();
    return;
  }
  if (p === '/float-old.html') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(floatPage(null)); }
  if (p === '/float-po.html') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(floatPage(['po'])); }
  const f = path.join(ROOT, decodeURIComponent(p === '/' ? '/index.html' : p));
  if (!f.startsWith(ROOT + path.sep) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream' });
  res.end(fs.readFileSync(f));
});
const BASE = new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));

// ── Browser helpers ─────────────────────────────────────────────────────────
const EXPECTED = /Failed to load resource: the server responded with a status of (400|403|404|409|429|503)/;
let browser;
function userFor(name) {
  const p = PEOPLE[name];
  return { id: IDS[name], username: name, name: p.name, role: 'level1', companyCode: CO, divisionRoles: p.roles,
    allowedDivisions: Object.keys(p.roles), isPlatformAdmin: false };
}
async function newPage(ctx, user, o = {}) {
  const page = await ctx.newPage();
  page.setDefaultTimeout(10000);
  page.errors = [];
  page.on('pageerror', e => page.errors.push('pageerror: ' + e.message));
  page.on('console', m => { if (m.type() === 'error' && !EXPECTED.test(m.text())) page.errors.push('console: ' + m.text()); });
  page.on('dialog', d => d.accept().catch(() => {}));
  await page.addInitScript(({ token, u, division }) => {
    localStorage.setItem('fct_token', token);
    localStorage.setItem('fct_user', JSON.stringify(u));
    localStorage.setItem('fct_mathis_scope_hint', 'done');
    if (division) localStorage.setItem('fct_division', division);
    ['turf', 'paving', 'kiewit', 'mansio', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
  }, { token: TOKENS[user], u: userFor(user), division: o.division || null });
  return page;
}
async function openConsole(ctx, user) {
  const page = await newPage(ctx, user);
  await page.goto((await BASE) + '/mathis.html');
  await page.waitForFunction(() => window.Mathis && typeof window.Mathis.ask === 'function', null, { timeout: 15000 });
  await page.waitForTimeout(300);
  return page;
}
// tracker.html, its list writes logged and, on tab.hold(), kept waiting
// until released (route.continue: the real handler answers them then).
async function openTracker(ctx, user) {
  const page = await newPage(ctx, user, { division: 'turf' });
  const tab = { page, log: [], held: null };
  await page.addInitScript(() => {
    // The minute timers (polls, the retry timer) are left to the test.
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 60000 ? 0 : every(fn, ms, ...rest));
  });
  await page.route('**/api/data/**', async route => {
    const rq = route.request();
    const key = decodeURIComponent(new URL(rq.url()).pathname.slice('/api/data/'.length));
    const e = { m: rq.method(), key, body: rq.postData() || '' };
    tab.log.push(e);
    if (key === 'fct_lists' && e.m !== 'GET' && tab.held) await tab.held.promise;
    try {
      const resp = await route.fetch();
      e.status = resp.status();
      e.answer = await resp.json().catch(() => null);
      await route.fulfill({ response: resp });
    } catch (err) { e.status = 0; e.err = err.message; await route.abort().catch(() => {}); }
  });
  tab.hold = () => { let release; const promise = new Promise(r => { release = r; }); tab.held = { promise, release: () => { tab.held = null; release(); } }; };
  await page.goto((await BASE) + '/tracker.html');
  await page.waitForFunction(() => typeof _projectsLoaded !== 'undefined' && _projectsLoaded
    && typeof _listsLoaded !== 'undefined' && _listsLoaded, null, { timeout: 45000 });
  await quiet(tab);
  return tab;
}
async function quiet(tab, ms = 800) {
  let last = -1;
  await until(async () => {
    const n = tab.log.length, open = tab.log.some(e => e.status === undefined && !(tab.held && e.key === 'fct_lists' && e.m !== 'GET'));
    const done = n === last && !open; last = n; if (!done) await sleep(ms); return done;
  }, 60000);
}
const listWrites = tab => tab.log.filter(e => e.key === 'fct_lists' && e.m !== 'GET');
const lines = tab => tab.page.evaluate(() => [...document.querySelectorAll('#job-notices .job-notice')].map(l => l.textContent.replace(/×$/, '').trim()));
const saveError = tab => tab.page.evaluate(() => {
  const b = document.getElementById('save-error-banner');
  return b && b.style.display !== 'none' ? (document.getElementById('save-error-msg') || {}).textContent || '' : '';
});
async function openSuppliers(tab) {
  await tab.page.evaluate(() => adminSwitchTab('supplier'));
  await tab.page.waitForSelector('#supplier-root input[data-sup-field="name"]', { timeout: 10000 });
}
const supBox = (tab, name, field) => tab.page.locator(`#supplier-root tr:has(input[data-sup-field="name"][value="${name}"]) input[data-sup-field="${field}"]`).first();
async function openLists(tab, list) {
  await tab.page.evaluate(() => openModal());
  await tab.page.click(`#modal-tabs .modal-tab-btn[data-list="${list}"]`);
  await tab.page.waitForSelector(`#items-${list}`, { timeout: 10000 });
}
const itemBox = (tab, list, name, field) => tab.page.locator(`#items-${list} .list-item:has(input[data-field="name"][value="${name}"]) input[data-field="${field}"]`).first();
async function typeIn(loc, value) {
  await loc.click();
  await loc.fill(value);
  await loc.press('Tab');
}
const pageLists = tab => tab.page.evaluate(() => JSON.parse(JSON.stringify(lists)));

async function ask(page, text) {
  const took = await page.evaluate(t => window.Mathis.ask(t), text);
  if (!took) throw new Error('the widget did not take the question: ' + text);
  await page.waitForFunction(() => !window.Mathis.busy(), null, { timeout: 20000 });
  await page.waitForTimeout(250);
}
const SEL = '#mathis-log .mathis-card, #mathis-log .mathis-needs';
async function cardInfo(page) {
  return page.evaluate(sel => {
    const els = [...document.querySelectorAll(sel)];
    const el = els[els.length - 1];
    if (!el) return null;
    const txt = s => { const x = el.querySelector(s); return x ? x.textContent : null; };
    return {
      status: el.dataset.status, cls: el.className, text: el.textContent, title: txt('.mathis-card-title'),
      rows: [...el.querySelectorAll('.mathis-card-row')].map(r => ({ k: r.querySelector('.mathis-card-k').textContent, v: r.querySelector('.mathis-card-v').textContent })),
      secs: [...el.querySelectorAll('.mathis-card-sec')].map(s => ({ key: s.dataset.key, items: [...s.querySelectorAll('li')].map(l => l.textContent) })),
      buttons: [...el.querySelectorAll('button')].map(b => ({ k: b.dataset.k, text: b.textContent, cls: b.className })),
      typed: el.querySelector('.mathis-card-ti') ? { label: txt('.mathis-card-tl') } : null,
      res: txt('.mathis-card-res'), err: txt('.mathis-card-err'),
      confirmBg: (() => { const b = el.querySelector('[data-k="confirm"]'); return b ? getComputedStyle(b).backgroundColor : null; })(),
    };
  }, SEL);
}
async function waitCard(page, test, ms = 15000) {
  const t0 = Date.now();
  for (;;) {
    const c = await cardInfo(page);
    if (c && test(c)) return c;
    if (Date.now() - t0 > ms) return c;
    await sleep(100);
  }
}
async function confirmCard(page, typed) {
  const loc = page.locator(SEL).last();
  if (typed) await loc.locator('[data-k="typed"]').fill(typed);
  await loc.locator('[data-k="confirm"]').click();
  return waitCard(page, c => ['done', 'refused', 'stale', 'interrupted'].includes(c.status));
}
const SHOTS = process.env.SHOTS ? path.resolve(process.env.SHOTS) : null;
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
async function shot(page, name) {
  if (!SHOTS) return;
  try { await page.locator(SEL).last().screenshot({ path: path.join(SHOTS, name + '.png') }); }
  catch (e) { console.log('    (shot ' + name + ' failed: ' + e.message + ')'); }
}
// 'green' or 'red' for a button's background (the app's green family, the delete red), else 'other'.
function hue(rgb) {
  const m = /rgba?\((\d+), (\d+), (\d+)/.exec(rgb || '');
  if (!m) return 'other';
  const [r, g, b] = m.slice(1).map(Number);
  if (g > r + 40 && g > b + 20) return 'green';
  if (r > g + 80 && r > b + 80) return 'red';
  return 'other';
}
const offeredLast = () => ((sent[sent.length - 1] || {}).tools || []).map(t => t.name).filter(n => /^propose_/.test(n));
const G6_TOOL = /^propose_(list_entry|supplier)/;

const ONLY = (process.env.ONLY || '').split(',').map(x => x.trim()).filter(Boolean);
async function section(name, fn) {
  if (ONLY.length && !ONLY.some(o => name.includes(o))) return;
  console.log('\n══════════ ' + name + ' ══════════');
  try { await fn(); }
  catch (e) { ok(name + ' ran to the end', false, (e.stack || e.message).split('\n').slice(0, 6).join(' | ')); }
}
async function twoPages() {
  await seed();
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 950 }, deviceScaleFactor: 1 });
  const T = await openTracker(ctx, 'lee.a');
  const C = await openConsole(ctx, 'lee.a');
  return { ctx, T, C };
}
async function clean(tab, C, what) {
  ok(`${what}: no save banner, no script error on either page`, (await saveError(tab)) === '' && tab.page.errors.length === 0 && C.errors.length === 0,
    [await saveError(tab), tab.page.errors, C.errors]);
}

// ── 1. Manage Lists ─────────────────────────────────────────────────────────
async function manageLists() {
  const { ctx, T, C } = await twoPages();
  await openLists(T, 'employees');
  T.hold();
  await typeIn(itemBox(T, 'employees', 'Ann Bell', 'prevailing_rate'), '51');
  await until(() => listWrites(T).length >= 1, 4000);
  ok('(setup) the page\'s change to Ann Bell is sent and waiting', listWrites(T).length === 1 && listWrites(T)[0].status === undefined, listWrites(T).map(e => e.status));
  await ask(C, 'set Bo Kent\'s prevailing rate to 55');
  let card = await waitCard(C, c => c.status === 'proposed');
  ok('the console\'s card: Bo Kent\'s rate, before and after, green', card && card.status === 'proposed' && /Bo Kent/.test(card.text) && /\$52\.00/.test(card.text) && /\$55\.00/.test(card.text)
    && hue(card.confirmBg) === 'green', card && [card.text, card.confirmBg]);
  await shot(C, 'g6-employee-rate-card');
  card = await confirmCard(C);
  ok('confirmed while the page\'s change waits: done', card && card.status === 'done', card && [card.status, card.res, card.err]);
  let v = await stored();
  ok('  stored: Mathis\'s value; the page\'s not yet', (emp(v, 'Bo Kent') || {}).prevailing_rate === 55 && (emp(v, 'Ann Bell') || {}).prevailing_rate === 50, v.employees);
  // The console's message reaches the page (the same browser), which reads the lists again.
  await T.page.evaluate(() => document.activeElement && document.activeElement.blur());
  const seen = await until(async () => { const l = await pageLists(T); return (emp(l, 'Bo Kent') || {}).prevailing_rate === 55 && l; }, 8000);
  ok('the page shows Mathis\'s value without a reload, its own unsaved change still shown', seen && Number((emp(seen, 'Ann Bell') || {}).prevailing_rate) === 51
    && (await itemBox(T, 'employees', 'Ann Bell', 'prevailing_rate').inputValue()) === '51', seen && seen.employees);
  T.held.release();
  await quiet(T);
  v = await stored();
  ok('released: both stored (Ann Bell 51 from the page, Bo Kent 55 from Mathis)', Number((emp(v, 'Ann Bell') || {}).prevailing_rate) === 51 && (emp(v, 'Bo Kent') || {}).prevailing_rate === 55, v.employees);
  ok('  the page\'s write was one operation (a set), answered ok', listWrites(T).length === 1 && listWrites(T)[0].status === 200
    && J((JSON.parse(listWrites(T)[0].body).ops || []).map(o => o.op)) === '["set"]', listWrites(T).map(e => [e.status, e.body]));
  ok('  the page says nothing went wrong', !(await lines(T)).length, await lines(T));
  await clean(T, C, 'Manage Lists');
  await ctx.close();
}

// ── 2. The Suppliers tab ────────────────────────────────────────────────────
async function suppliersTab() {
  const { ctx, T, C } = await twoPages();
  await openSuppliers(T);
  T.hold();
  await typeIn(supBox(T, 'Acme Supply', 'phone'), '555-0111');
  await until(() => listWrites(T).length >= 1, 4000);
  await ask(C, 'add Delta Gravel as a Turf supplier, state PA');
  let card = await waitCard(C, c => c.status === 'proposed');
  ok('the console\'s card: the supplier and its state', card && card.status === 'proposed' && /Delta Gravel/.test(card.text) && /PA/.test(card.text), card);
  card = await confirmCard(C);
  ok('confirmed while the page\'s change waits: done', card && card.status === 'done', card && [card.status, card.res, card.err]);
  await T.page.locator('#supplier-root').click({ position: { x: 5, y: 5 } });
  await T.page.evaluate(() => document.activeElement && document.activeElement.blur());
  const seen = await until(async () => { const l = await pageLists(T); return sup(l, 'Delta Gravel') && l; }, 8000);
  ok('the page lists Mathis\'s supplier without a reload, its own phone still shown', seen && (sup(seen, 'Acme Supply') || {}).phone === '555-0111'
    && await until(async () => (await supBox(T, 'Delta Gravel', 'state').inputValue().catch(() => '')) === 'PA', 4000), seen && seen.suppliers);
  T.held.release();
  await quiet(T);
  const v = await stored();
  ok('released: both stored (Acme\'s phone from the page, Delta Gravel from Mathis, at the end)', (sup(v, 'Acme Supply') || {}).phone === '555-0111'
    && v.suppliers[v.suppliers.length - 1].name === 'Delta Gravel' && v.suppliers[v.suppliers.length - 1].state === 'PA', v.suppliers);
  ok('  the page says nothing went wrong', !(await lines(T)).length, await lines(T));
  await clean(T, C, 'Suppliers tab');
  await ctx.close();
}

// ── 3. Mathis's delete against the page's change ────────────────────────────
async function deleteVsSet() {
  const { ctx, T, C } = await twoPages();
  await openSuppliers(T);
  T.hold();
  await typeIn(supBox(T, 'Bolt Bros', 'website'), 'boltbros.test');
  await until(() => listWrites(T).length >= 1, 4000);
  await ask(C, 'delete the supplier Bolt Bros');
  let card = await waitCard(C, c => c.status === 'proposed');
  ok('a red delete card asking for the supplier\'s name', card && card.status === 'proposed' && card.typed && /Bolt Bros/.test(card.typed.label || card.text)
    && hue(card.confirmBg) === 'red' && /\bred\b/.test(card.buttons.find(b => b.k === 'confirm').cls), card && [card.typed, card.confirmBg]);
  await shot(C, 'g6-supplier-delete-card');
  card = await confirmCard(C, 'Bolt Bros');
  ok('typed and confirmed: done', card && card.status === 'done', card && [card.status, card.res, card.err]);
  T.held.release();
  await quiet(T);
  const w = listWrites(T)[0] || {};
  ok('the page\'s change, sent before the delete, is answered Deleted', w.answer && Array.isArray(w.answer.results) && w.answer.results[0] && w.answer.results[0].status === 'Deleted', w.answer);
  const v = await stored();
  ok('  the supplier stays deleted', !sup(v, 'Bolt Bros') && !!sup(v, 'Acme Supply'), v.suppliers.map(s => s.name));
  const said = await until(async () => { const l = await lines(T); return l.some(t => /Bolt Bros.*was not kept: someone deleted it meanwhile/.test(t)) && l; }, 4000);
  ok('  the page says so, and lets it go', said && await until(() => T.page.evaluate(() => !lists.suppliers.some(s => s.name === 'Bolt Bros')), 4000), said || await lines(T));
  ok('  no page error', T.page.errors.length === 0 && C.errors.length === 0, [T.page.errors, C.errors]);
  await ctx.close();
}

// ── 4. Mathis's change against the page's delete ────────────────────────────
async function setVsDelete() {
  const { ctx, T, C } = await twoPages();
  await openLists(T, 'equipment');
  T.hold();
  await T.page.locator('#items-equipment .list-item:has(input[data-field="name"][value="Roller 4"]) .remove-item').first().click();
  await T.page.click('.del-confirm .dc-yes');
  await until(() => listWrites(T).length >= 1, 4000);
  await ask(C, 'set Roller 4\'s unit cost on the equipment list to 45');
  let card = await waitCard(C, c => c.status === 'proposed');
  ok('the console\'s card: Roller 4\'s cost', card && card.status === 'proposed' && /Roller 4/.test(card.text) && /\$45\.00/.test(card.text), card);
  card = await confirmCard(C);
  ok('confirmed while the page\'s delete waits: done', card && card.status === 'done', card && [card.status, card.res, card.err]);
  T.held.release();
  await quiet(T);
  const w = listWrites(T)[0] || {};
  ok('the page\'s delete, made before Mathis\'s change, is answered Conflict', w.status === 200 && w.answer && w.answer.results && w.answer.results[0].status === 'Conflict', [w.status, w.answer]);
  const v = await stored();
  const roller = (v.equipment || []).find(e => e.name === 'Roller 4');
  ok('  the machine stays, with Mathis\'s cost', roller && Number(roller.unit_cost) === 45, v.equipment);
  const said = await lines(T);
  ok('  the page says its delete was not saved, and shows the machine again', said.some(t => /Your delete of “Roller 4” on the Equipment list was not saved: someone changed it meanwhile\./.test(t))
    && await until(() => T.page.evaluate(() => lists.equipment.some(e => e.name === 'Roller 4' && Number(e.unit_cost) === 45)), 4000), said);
  ok('  no page error', T.page.errors.length === 0 && C.errors.length === 0, [T.page.errors, C.errors]);
  await ctx.close();
}

// ── 5. Who is offered these tools ───────────────────────────────────────────
async function offered() {
  await seed();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const C = await openConsole(ctx, 'lee.a');
  await ask(C, 'add Clay to the Turf field types');
  ok('the console, at admin: offered the pick-list tools', offeredLast().includes('propose_list_entry'), offeredLast());
  const card = await waitCard(C, c => c.status === 'proposed');
  ok('  and its card drawn', card && /Clay/.test(card.text), card);
  const C2 = await openConsole(await browser.newContext(), 'kim.l2');
  await ask(C2, 'add Clay to the Turf field types');
  ok('the console at level 2: none of these tools', !offeredLast().some(n => G6_TOOL.test(n)), offeredLast());
  for (const [file, label] of [['/float-old.html', 'a floating panel on a page cached from before its listener (no list of what it reads again)'],
    ['/float-po.html', 'a floating panel on a page that reads only purchase orders again']]) {
    const P = await newPage(ctx, 'lee.a', { division: 'turf' });
    await P.goto((await BASE) + file);
    await P.waitForFunction(() => window.Mathis && typeof window.Mathis.ask === 'function', null, { timeout: 15000 });
    await ask(P, 'add Clay to the Turf field types');
    ok(`${label}: none of these tools`, sent.length && !offeredLast().some(n => G6_TOOL.test(n)), offeredLast());
    await P.close();
  }
  const T = await openTracker(ctx, 'lee.a');
  const hasPanel = await T.page.evaluate(() => Boolean(window.Mathis && typeof window.Mathis.ask === 'function'));
  if (hasPanel) {
    await ask(T.page, 'add Clay to the Turf field types');
    ok('the floating panel on tracker.html (it reads the lists again): offered', offeredLast().includes('propose_list_entry'), offeredLast());
  } else ok('(info) tracker.html has no floating panel here', true);
  await ctx.close();
}

(async () => {
  let launched = false;
  try {
    await setUp();
    browser = await chromium.launch({ headless: true, executablePath: CHROME });
    launched = true;
    model = standIn;
    await section('1. T8: Manage Lists holds a change while Mathis\'s lands', manageLists);
    await section('2. T8: the Suppliers tab holds a change while Mathis adds a supplier', suppliersTab);
    await section('3. Mathis deletes a supplier the page is changing', deleteVsSet);
    await section('4. Mathis changes a machine the page is deleting', setVsDelete);
    await section('5. Who is offered these tools', offered);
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
