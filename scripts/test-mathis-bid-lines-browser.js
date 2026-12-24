#!/usr/bin/env node
'use strict';
/**
 * A job page open on a job's bid while Mathis changes one of its lines (PR 4
 * G4), in a real browser, over the real handlers and a real Postgres: the
 * Mathis console (mathis.html) and a job page (build 8, this checkout) in one
 * browser, the console driven by a stand-in model (the SDK replaced
 * in-process; nothing reaches the network).
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-mathis-bid-lines-browser.js
 *      (Chromium at PW_CHROMIUM or /opt/pw-browsers/chromium; skips when
 *       playwright is missing). ONLY=<words> runs the sections whose names
 *      hold them.
 *
 *  - tracker.html, paving.html and kiewit-pinetree.html: the job's Bid Items
 *    view open full screen shows a quantity Mathis changed without a reload,
 *    and not under the cursor (a box with the focus keeps what it shows until
 *    it is left); the Schedule tab open shows a line Mathis marked complete.
 *  - The Schedule tab's Mark Complete button does what it says: a line marked
 *    complete since the tab was drawn (a Mathis card, a colleague) is not
 *    unmarked by a click on the "Mark Complete" it still shows.
 *  - tracker.html: a change order's delete asked for on the bid line by its
 *    codes, or on its cost code with the job named: the red card, typed, and
 *    the open bid view's CO button follows without a reload.
 *
 * Company MATHBIDBR; invented names and round figures; every row it stores is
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

const { Pool } = require('pg');
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'mathis-bid-lines-browser-secret';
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
  if ((m = /^change the quantity of sub code (\S+) on (.+?) to (\d+) in (Turf Management|Paving|Kiewit Pinetree|Kiewit Mansio)\s*$/i.exec(words))) {
    return { tool: 'propose_bid_line_change', input: { division: m[4], job: m[2], sub_code: m[1], quantity: Number(m[3]) } };
  }
  if ((m = /^mark sub code (\S+) complete on (.+?) in (Turf Management|Paving|Kiewit Pinetree|Kiewit Mansio)\s*$/i.exec(words))) {
    return { tool: 'propose_bid_line_complete', input: { division: m[3], job: m[2], sub_code: m[1] } };
  }
  // A change order's delete asked for on the bid line by its codes, or on its cost code (section 6).
  if ((m = /^delete change order (\d+) (?:on the bid line for|on) cost code (\S+) \/ (\S+) (?:on|of) the (.+?) job in (Turf Management|Paving|Kiewit Pinetree|Kiewit Mansio)\s*$/i.exec(words))) {
    return { tool: 'propose_bid_change_order_delete', input: { division: m[5], job: m[4], cost_code: m[2], sub_code: m[3], number: Number(m[1]) } };
  }
  return null;
}

const jwt = require('jsonwebtoken');
const HANDLERS = {
  '/api/ai/mathis':          require(path.join(ROOT, 'api/ai/mathis.js')),
  '/api/ai/mathis-actions':  require(path.join(ROOT, 'api/ai/mathis-actions.js')),
  '/api/ai/mathis-module':   require(path.join(ROOT, 'api/ai/mathis-module.js')),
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
const CO = 'MATHBIDBR';
const DIVS = ['turf', 'paving', 'kiewit', 'mansio'];
const PEOPLE = {
  'lee.a':  { name: 'Lee A.',  roles: { turf: 'admin', paving: 'admin', kiewit: 'admin', mansio: 'admin' } },
  'kim.l1': { name: 'Kim L.',  roles: { turf: 'level1', paving: 'level1' } },
};
const IDS = {}, TOKENS = {};
const PAGES = {
  turf:   { file: 'tracker.html', prefix: 'fct_', label: 'Turf Management' },
  paving: { file: 'paving.html', prefix: 'fct_paving_', label: 'Paving' },
  kiewit: { file: 'kiewit-pinetree.html', prefix: 'fct_kiewit_', label: 'Kiewit Pinetree' },
  mansio: { file: 'kiewit-mansio.html', prefix: 'fct_mansio_', label: 'Kiewit Mansio' },
};
const JOB = 'g4bjob', JOB2 = 'g4bjob2';
const JKEY = (d, id = JOB) => PAGES[d].prefix + 'project_' + id;
const JOBREC = () => ({ id: JOB, 'project-name': 'Willow Bend Fields', 'job-number': 'WB-404', status: 'In Progress', client: 'Brookside Parks', notes: '',
  'contract-value': '100000', 'end-date': '2027-06-30',
  bidItems: [{ id: 'b1', cost_code: '2100', sub_code: '05', description: 'Sod install', quantity: '1000', unit: 'SF', unit_cost: '40' }],
  invoices: [], invoiced: '' });
const JOBREC2 = () => ({ id: JOB2, 'project-name': 'Cedar Lane Park', 'job-number': 'CL-202', status: 'In Progress', 'contract-value': '50000', bidItems: [] });
// A job card's Field Type offers Field Types, its Scope of Work the Scope of Work list.
const SOW0 = ['Tear Out and Replace', 'Full Conversion', 'Resurface'];
const LISTS = () => ({ employees: [{ name: 'Pat Rowe' }, { name: 'Sam Hale' }], equipment: [], suppliers: [], field_types: ['Soccer', 'Baseball'], scope_of_work: SOW0.slice(),
  job_classes: [], infill_types: [], cost_codes: [], _crm_lists_seeded: true });
// One Daily Tracking row of the job (served by the stand-in below).
const ROWS = () => [{ id: 'r1', _projectId: JOB, date: '2026-12-01', employee: 'Pat Rowe', cost_code: '2100', sub_code: '05', labor_hours: '8', quantity: '100' }];
const rowPuts = [];

async function cleanUp() {
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM record_tombstones WHERE company_code = $1', [CO]);
  await q('DELETE FROM record_tombstone_rejects WHERE company_code = $1', [CO]).catch(() => {});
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
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW() - INTERVAL '1 minute')
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`, [CO + ':' + key, J(value)]);
const getKey = async key => { const r = await q('SELECT value FROM app_data WHERE key = $1', [CO + ':' + key]); return r.length ? r[0].value : undefined; };
const stored = (d, id = JOB) => getKey(JKEY(d, id));

async function setUp() {
  await cleanUp();
  await q('INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, $2, $3)', [CO, 'Sample Bid Line Co', DIVS]);
  for (const [username, p] of Object.entries(PEOPLE)) {
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
                         VALUES ($1, $2, 'x', 'level1', $3, false) RETURNING id`, [username, CO, J(p.roles)]))[0].id;
    IDS[username] = id;
    TOKENS[username] = jwt.sign({ userId: id, username, name: p.name, companyCode: CO, role: 'level1', divisionRoles: p.roles }, process.env.JWT_SECRET);
  }
}
async function seed() {
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  for (const d of DIVS) {
    const P = PAGES[d];
    await putKey(P.prefix + 'project_' + JOB, JOBREC());
    await putKey(P.prefix + 'project_' + JOB2, JOBREC2());
    await putKey(P.prefix + 'projects_index', { ids: [JOB, JOB2], _ts: 1000 });
    await putKey(P.prefix + 'lists', LISTS());
  }
}

// ── The server: the repository's pages, and the handlers in-process ────────
// What a Turf job page listed before G2.
const BEFORE_G2 = ['doc', 'po', 'procurement', 'supplier-contact', 'deadline', 'equipment-hours', 'custom-report', 'report-contact', 'branding', 'lists', 'crm', 'cs-template', 'scale'];
const TYPES = { '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };
// A floating panel on a page that lists what it reads again (`listens`), or
// one cached from before its listener (no list at all).
const floatPage = (division, listens) => '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Page</title>'
  + `<script>const DIVISION = '${division}';${listens ? `window.FCT_RECORDS_LISTENS = ${J(listens)};` : ''}</script>`
  + '<script src="/mathis.js" defer></script></head><body><h1>Page</h1></body></html>';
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
  if (p === '/float-nojob.html') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(floatPage('turf', BEFORE_G2)); }
  if (p === '/float-job.html') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(floatPage('turf', BEFORE_G2.concat(['job']))); }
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
  page.dialogs = [];
  page.answer = null;
  page.on('pageerror', e => page.errors.push('pageerror: ' + e.message));
  page.on('console', m => { if (m.type() === 'error' && !EXPECTED.test(m.text())) page.errors.push('console: ' + m.text()); });
  page.on('dialog', d => { page.dialogs.push({ type: d.type(), message: d.message() }); (page.answer ? page.answer(d) : d.accept()).catch(() => {}); });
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
// ── The job page: its writes to the job logged and, on tab.hold(), held ────
async function openJobPage(ctx, user, d) {
  const page = await newPage(ctx, user, { division: d });
  const tab = { page, d, log: [], held: null, rows: new Map(ROWS().map(r => [r.id, r])) };
  await page.addInitScript(() => {
    // The minute timers (polls, the retry timer) are left to the test.
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 60000 ? 0 : every(fn, ms, ...rest));
  });
  await page.route('**/api/data/**', async route => {
    const rq = route.request();
    const u = new URL(rq.url());
    const key = decodeURIComponent(u.pathname.slice('/api/data/'.length));
    const e = { m: rq.method(), key, keys: u.searchParams.get('keys') || '', body: rq.postData() || '', at: Date.now() };
    tab.log.push(e);
    if (key === (tab.heldKey || JKEY(d)) && e.m !== 'GET' && tab.held) { e.held = true; await tab.held.promise; }
    try {
      const resp = await route.fetch();
      e.status = resp.status();
      e.answer = await resp.json().catch(() => null);
      await route.fulfill({ response: resp });
    } catch (err) { e.status = 0; e.err = err.message; await route.abort().catch(() => {}); }
  });
  // The job's Daily Tracking rows, kept here: a row's PUT is what the next read gives back.
  await page.route('**/api/daily-rows**', async route => {
    const rq = route.request();
    const m = rq.method();
    if (m === 'GET') return route.fulfill({ status: 200, contentType: 'application/json', body: J({ rows: [...tab.rows.values()].map(r => ({ ...r })), hasMore: false }) });
    let body = {};
    try { body = JSON.parse(rq.postData() || '{}'); } catch { body = {}; }
    const url = new URL(rq.url());
    for (const r of [].concat(body.row || [], body.rows || [])) {
      rowPuts.push({ d, m, id: r.id, urlId: url.searchParams.get('id'), quantity: r.quantity, at: Date.now() });
      if (r.id && tab.rows.has(r.id)) tab.rows.set(r.id, Object.assign({}, tab.rows.get(r.id), r));
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: J({ ok: true }) });
  });
  // Holds the page's writes of the job (or of `key`) until released.
  tab.hold = key => { let release; const promise = new Promise(r => { release = r; }); tab.heldKey = key || null; tab.held = { promise, release: () => { tab.held = null; release(); } }; };
  await page.goto((await BASE) + '/' + PAGES[d].file);
  await page.waitForFunction(() => typeof _projectsLoaded !== 'undefined' && _projectsLoaded
    && typeof _listsLoaded !== 'undefined' && _listsLoaded, null, { timeout: 45000 });
  await page.waitForFunction(id => { const p = getProj(id); return p && (p.dailyRows || []).length === 1; }, JOB, { timeout: 20000 });
  await quiet(tab);
  return tab;
}
async function quiet(tab, ms = 800) {
  let last = -1;
  await until(async () => {
    const n = tab.log.length, open = tab.log.some(e => e.status === undefined && !(tab.held && e.held));
    const done = n === last && !open; last = n; if (!done) await sleep(ms); return done;
  }, 60000);
}
const writesOf = (tab, key) => tab.log.filter(e => e.key === key && e.m !== 'GET');
// The page's reads of its jobs: the index, or a batch naming the job's key.
const jobReads = tab => tab.log.filter(e => e.m === 'GET' && (e.key === PAGES[tab.d].prefix + 'projects_index' || (e.key === '_batch' && e.keys.includes(JKEY(tab.d))))).length;
const pageJob = (tab, id = JOB) => tab.page.evaluate(x => JSON.parse(JSON.stringify(getProj(x) || null)), id);
const lines = tab => tab.page.evaluate(() => [...document.querySelectorAll('#job-notices .job-notice')].map(l => l.textContent.replace(/×$/, '').trim()));
const saveError = tab => tab.page.evaluate(() => {
  const b = document.getElementById('save-error-banner');
  return b && b.style.display !== 'none' ? (document.getElementById('save-error-msg') || {}).textContent || '' : '';
});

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
      status: el.dataset.status, cls: el.className, text: el.textContent, title: txt('.mathis-card-title'), count: els.length,
      rows: [...el.querySelectorAll('.mathis-card-row')].map(r => ({ k: r.querySelector('.mathis-card-k').textContent, v: r.querySelector('.mathis-card-v').textContent })),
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
const ONLY = (process.env.ONLY || '').split(',').map(x => x.trim()).filter(Boolean);
async function section(name, fn) {
  if (ONLY.length && !ONLY.some(o => name.includes(o))) return;
  console.log('\n══════════ ' + name + ' ══════════');
  try { await fn(); }
  catch (e) { ok(name + ' ran to the end', false, (e.stack || e.message).split('\n').slice(0, 6).join(' | ')); }
}
async function clean(tab, C, what) {
  ok(`${what}: no save banner, no line, no script error on either page`, (await saveError(tab)) === '' && !(await lines(tab)).length
    && tab.page.errors.length === 0 && C.errors.length === 0, [await saveError(tab), await lines(tab), tab.page.errors, C.errors]);
}
async function openBoth(d) {
  await seed();
  rowPuts.length = 0;
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 950 }, deviceScaleFactor: 1 });
  const T = await openJobPage(ctx, 'lee.a', d);
  const C = await openConsole(ctx, 'lee.a');
  await T.page.evaluate(() => { if (document.activeElement) document.activeElement.blur(); });
  await quiet(T);
  return { ctx, T, C };
}

// ── An open bid view and Schedule tab while Mathis changes a bid line ──────
const qtyShown = tab => tab.page.evaluate(id => { const tb = document.getElementById('btbody-' + id); if (!tb) return null;
  return [...tb.querySelectorAll('input.num')].map(i => i.value); }, JOB);
async function showSchedule(tab) {
  await tab.page.evaluate(id => {
    if (typeof closeBidView === 'function') closeBidView();
    if (typeof schedulesSwitchTab === 'function') schedulesSwitchTab('schedule');
    else document.querySelector('.tab-btn[data-tab="schedule"]').click();
  }, JOB);
  await tab.page.waitForTimeout(400);
  await tab.page.evaluate(id => { const sel = document.getElementById('sched-proj-select'); if (sel) sel.value = id; return renderScheduleTab(); }, JOB);
  await tab.page.waitForTimeout(600);
}
const markButton = tab => tab.page.evaluate(() => {
  const b = [...document.querySelectorAll('#sched-body button')].find(x => /toggleBidItemComplete/.test(x.getAttribute('onclick') || ''));
  return b ? b.textContent.trim() : null;
});
async function bidFollows(d) {
  const { ctx, T, C } = await openBoth(d);
  const label = PAGES[d].label;
  await T.page.evaluate(id => openBidView(id), JOB);
  await T.page.waitForTimeout(800);
  const before = await qtyShown(T);
  ok(`${label}: the bid view open full screen shows the line's quantity, 1000`, Array.isArray(before) && before.includes('1000'), before);
  await ask(C, `change the quantity of sub code 05 on Willow Bend Fields to 1200 in ${label}`);
  let card = await waitCard(C, c => c.status === 'proposed');
  ok('  the change card proposed', card && card.status === 'proposed', card && [card.title, card.err, card.text && card.text.slice(0, 300)]);
  card = await confirmCard(C);
  ok('  confirmed: done, 1200 stored', card && card.status === 'done' && Number((await stored(d)).bidItems[0].quantity) === 1200, card && [card.status, card.res, card.err]);
  const shown = await until(async () => { const v = await qtyShown(T); return Array.isArray(v) && v.includes('1200') ? v : null; }, 20000);
  ok('  the open bid view shows 1200 without a reload', Boolean(shown), await qtyShown(T));
  ok('  (the page holds it too)', Number(((await pageJob(T)).bidItems || [])[0].quantity) === 1200, (await pageJob(T)).bidItems);

  // A box with the cursor in it is never drawn over: the view waits until it is left.
  const box = `#btbody-${JOB} input.num`;
  await T.page.focus(box);
  await ask(C, `change the quantity of sub code 05 on Willow Bend Fields to 1500 in ${label}`);
  card = await waitCard(C, c => c.status === 'proposed');
  card = await confirmCard(C);
  ok('  a second change confirmed while a box of the bid view has the cursor: done, 1500 stored', card && card.status === 'done'
    && Number((await stored(d)).bidItems[0].quantity) === 1500, card && [card.status, card.err]);
  await T.page.waitForTimeout(2500);
  const under = await T.page.evaluate(sel => { const el = document.querySelector(sel); return { focused: document.activeElement === el, value: el && el.value }; }, box);
  ok('  …the box with the cursor is not drawn over (it still has the cursor and shows 1200)', under.focused && under.value === '1200', under);
  await T.page.evaluate(() => document.activeElement && document.activeElement.blur());
  const after = await until(async () => { const v = await qtyShown(T); return Array.isArray(v) && v.includes('1500') ? v : null; }, 20000);
  ok('  …once it is left, the view shows 1500', Boolean(after), await qtyShown(T));
  ok('  …and the page saved nothing of the job meanwhile', writesOf(T, JKEY(d)).length === 0, writesOf(T, JKEY(d)).map(e => [e.m, e.status]));

  await showSchedule(T);
  ok(`  the Schedule tab open: the line reads "○ Mark Complete"`, (await markButton(T)) === '○ Mark Complete', await markButton(T));
  await ask(C, `mark sub code 05 complete on Willow Bend Fields in ${label}`);
  card = await waitCard(C, c => c.status === 'proposed');
  card = await confirmCard(C);
  ok('  Mark Complete confirmed: done, stored complete', card && card.status === 'done' && (await stored(d)).bidItems[0].is_complete === true, card && [card.status, card.err]);
  const marked = await until(async () => (await markButton(T)) === '✓ Marked Complete', 20000);
  ok('  the open Schedule tab shows "✓ Marked Complete" without a reload', marked, await markButton(T));
  await clean(T, C, label);
  await ctx.close();
}

// A line marked complete since the Schedule tab was drawn (read, not drawn
// again: a colleague's change the jobs poll brought): its stale "Mark
// Complete" leaves it complete and saves nothing; "Marked Complete" unmarks.
async function markWhatShown(d) {
  const { ctx, T, C } = await openBoth(d);
  await showSchedule(T);
  ok(`${PAGES[d].label}: the Schedule tab shows "○ Mark Complete"`, (await markButton(T)) === '○ Mark Complete', await markButton(T));
  // A colleague marks it complete; the page reads the jobs again (its poll,
  // on coming back to the tab), which does not draw the Schedule tab again.
  const j = await stored(d);
  j.bidItems[0].is_complete = true;
  await putKey(JKEY(d), j);
  await putKey(PAGES[d].prefix + 'projects_index', { ids: [JOB, JOB2], _ts: 2000 });
  await T.page.evaluate(() => { if (document.activeElement) document.activeElement.blur(); document.dispatchEvent(new Event('visibilitychange')); });
  const read = await until(() => T.page.evaluate(id => (getProj(id).bidItems[0] || {}).is_complete === true, JOB), 20000);
  await quiet(T);
  ok('  a colleague marked the line complete: the page read it, its Schedule tab still shows "○ Mark Complete"', read && (await markButton(T)) === '○ Mark Complete',
    [read, await markButton(T)]);
  const n0 = writesOf(T, JKEY(d)).length;
  await T.page.evaluate(() => [...document.querySelectorAll('#sched-body button')].find(x => /toggleBidItemComplete/.test(x.getAttribute('onclick') || '')).click());
  await T.page.waitForTimeout(1500);
  await quiet(T);
  ok('  a click on the stale "Mark Complete": the line stays complete, stored and on the page', (await stored(d)).bidItems[0].is_complete === true
    && (await pageJob(T)).bidItems[0].is_complete === true, [(await stored(d)).bidItems[0].is_complete, (await pageJob(T)).bidItems[0].is_complete]);
  ok('  …nothing saved, and the button now reads "✓ Marked Complete"', writesOf(T, JKEY(d)).length === n0 && (await markButton(T)) === '✓ Marked Complete',
    [writesOf(T, JKEY(d)).slice(n0).map(e => [e.m, e.status]), await markButton(T)]);
  await T.page.evaluate(() => [...document.querySelectorAll('#sched-body button')].find(x => /toggleBidItemComplete/.test(x.getAttribute('onclick') || '')).click());
  await T.page.waitForTimeout(1500);
  await quiet(T);
  const unmarked = await until(async () => (await stored(d)).bidItems[0].is_complete === false, 15000);
  ok('  (control) a click on "✓ Marked Complete" unmarks it, saved', unmarked && (await markButton(T)) === '○ Mark Complete', [(await stored(d)).bidItems[0].is_complete, await markButton(T)]);
  await clean(T, C, PAGES[d].label);
  await ctx.close();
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
// A change order deleted, asked for on the bid line by its codes or on its
// cost code with the job named: the red card, typed; the open bid view's CO
// button follows without a reload. Before, the first wording offered no
// delete tool and the second the Manage Lists tools alone.
const coButton = tab => tab.page.evaluate(id => { const tb = document.getElementById('btbody-' + id); if (!tb) return null;
  const b = [...tb.querySelectorAll('button')].find(x => /showCOModal/.test(x.getAttribute('onclick') || '')); return b ? b.textContent.trim() : null; }, JOB);
async function coDeleted(d) {
  const label = PAGES[d].label;
  for (const words of [`Delete change order 1 on the bid line for cost code 2100 / 05 on the Willow Bend Fields job in ${label}`,
    `Delete change order 1 on cost code 2100 / 05 of the Willow Bend Fields job in ${label}`]) {
    await seed();
    const j = JOBREC();
    j.bidItems[0].change_orders = [{ id: 'co1', date: '2026-05-01', qty_delta: 100, note: 'Corner sod' }];
    await putKey(JKEY(d), j);
    rowPuts.length = 0;
    const ctx = await browser.newContext({ viewport: { width: 1400, height: 950 }, deviceScaleFactor: 1 });
    const T = await openJobPage(ctx, 'lee.a', d);
    const C = await openConsole(ctx, 'lee.a');
    await T.page.evaluate(() => { if (document.activeElement) document.activeElement.blur(); });
    await quiet(T);
    await T.page.evaluate(id => openBidView(id), JOB);
    await T.page.waitForTimeout(800);
    ok(`${label}: the bid view open full screen shows the line's change order ("CO ×1")`, (await coButton(T)) === 'CO ×1', await coButton(T));
    await ask(C, words);
    ok(`  "${words}": the change order's delete tool offered, never a list's delete`, offeredLast().includes('propose_bid_change_order_delete')
      && !offeredLast().includes('propose_list_entry_delete'), offeredLast());
    let card = await waitCard(C, c => c.status === 'proposed', 8000);
    ok('  the red card, typed "05 CO 1"', Boolean(card) && card.status === 'proposed' && hue(card.confirmBg) === 'red' && Boolean(card.typed)
      && /05 CO 1/.test(card.text), card && [card.status, card.typed, card.text && card.text.slice(0, 300)]);
    if (card && card.status === 'proposed') {
      card = await confirmCard(C, '05 CO 1');
      ok('  confirmed typed: done, the change order off the stored line', card && card.status === 'done' && !((await stored(d)).bidItems[0].change_orders || []).length,
        card && [card.status, card.res, card.err]);
      const shown = await until(async () => (await coButton(T)) === 'CO', 20000);
      ok('  the open bid view shows the line with no change order ("CO") without a reload, and the page saved nothing of the job', shown
        && writesOf(T, JKEY(d)).length === 0, [await coButton(T), writesOf(T, JKEY(d)).map(e => [e.m, e.status])]);
    }
    await clean(T, C, label);
    await ctx.close();
  }
}

(async () => {
  let launched = false;
  try {
    await setUp();
    browser = await chromium.launch({ headless: true, executablePath: CHROME });
    launched = true;
    model = standIn;
    await section('1. tracker.html: the open bid view and Schedule tab follow a Mathis bid-line change', () => bidFollows('turf'));
    await section('2. paving.html: the open bid view and Schedule tab follow a Mathis bid-line change', () => bidFollows('paving'));
    await section('3. kiewit-pinetree.html: the open bid view and Schedule tab follow a Mathis bid-line change', () => bidFollows('kiewit'));
    await section('4. tracker.html: Mark Complete does what its button says', () => markWhatShown('turf'));
    await section('5. paving.html: Mark Complete does what its button says', () => markWhatShown('paving'));
    await section('6. tracker.html: a change order deleted, asked for on the bid line by its codes or on its cost code: the red card, the open bid view follows', () => coDeleted('turf'));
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
