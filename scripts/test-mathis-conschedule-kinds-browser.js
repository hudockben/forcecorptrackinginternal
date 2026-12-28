#!/usr/bin/env node
'use strict';
/**
 * Mathis's Construction Schedule cards (PR 4 G6) beside a job page with the
 * same job's Construction Schedule open, in a real browser, over the real
 * handlers and a real Postgres: the Mathis console (mathis.html) and a job
 * page (build 8, this checkout) in one browser, the console driven by a
 * stand-in model (the SDK replaced in-process; nothing reaches the network).
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-mathis-conschedule-kinds-browser.js
 *      (Chromium at PW_CHROMIUM or /opt/pw-browsers/chromium; skips when
 *       playwright is missing). ONLY=<words> runs the sections whose names
 *       hold them; SHOTS=<dir> saves pictures of the cards, over stand-in data.
 *
 * On tracker.html, kiewit-pinetree.html and kiewit-mansio.html, the
 * schedule open on the tab:
 *  - a row's status changed from the console: the tab draws Complete and
 *    100 without a reload (the 'conschedule' records message), reads the
 *    bid's completion again, and saves nothing;
 *  - a second message at the version it holds: nothing drawn again;
 *  - a box of the schedule with the cursor: drawn once it is left;
 *  - a change of the page's own being saved (held) while Mathis changes
 *    another row: the page keeps its change, its save meets Conflict and
 *    puts only its change on Mathis's, both stand and both are shown;
 *  - Turf: a delete card (red, typed), the tab drawing the row gone, Undo
 *    from the console, the row drawn back.
 * And who is offered the tools: a Turf level 2 none; a floating panel on a
 * page that does not list 'conschedule' none; one that does, the row tool.
 *
 * Company MATHCSCHB; invented names; every row it stores is deleted at the end.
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

process.env.JWT_SECRET = 'mathis-conschedule-browser-secret';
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
const DIV_RE = '(Turf Management|Kiewit Pinetree|Kiewit Mansio)';
function standIn(words) {
  let m;
  if ((m = new RegExp(`^mark (.+?) (Complete|On Hold|In Progress) on the (.+?) construction schedule in ${DIV_RE}\\s*$`, 'i').exec(words))) {
    return { tool: 'propose_conschedule_row', input: { division: m[4], job: m[3], row: m[1], fields: { status: m[2] } } };
  }
  if ((m = new RegExp(`^set the priority of (.+?) on the (.+?) construction schedule in ${DIV_RE} to (High|Medium|Low)\\s*$`, 'i').exec(words))) {
    return { tool: 'propose_conschedule_row', input: { division: m[3], job: m[2], row: m[1], fields: { priority: m[4] } } };
  }
  if ((m = new RegExp(`^delete the (.+?) task from the (.+?) construction schedule in ${DIV_RE}\\s*$`, 'i').exec(words))) {
    return { tool: 'propose_conschedule_row_delete', input: { division: m[3], job: m[2], row: m[1] } };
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
const CO = 'MATHCSCHB';
const DIVS = ['turf', 'paving', 'kiewit', 'mansio'];
const PEOPLE = {
  'lee.a':  { name: 'Lee A.',  roles: { turf: 'admin', paving: 'admin', kiewit: 'admin', mansio: 'admin' } },
  'kim.k2': { name: 'Kim K.',  roles: { kiewit: 'level2', mansio: 'level2' } },
  'tom.t2': { name: 'Tom T.',  roles: { turf: 'level2' } },
};
const IDS = {}, TOKENS = {};
const PAGES = {
  turf:   { file: 'tracker.html', prefix: 'fct_', label: 'Turf Management' },
  paving: { file: 'paving.html', prefix: 'fct_paving_', label: 'Paving' },
  kiewit: { file: 'kiewit-pinetree.html', prefix: 'fct_kiewit_', label: 'Kiewit Pinetree' },
  mansio: { file: 'kiewit-mansio.html', prefix: 'fct_mansio_', label: 'Kiewit Mansio' },
};
const JOB = 'g6bjob';
const JKEY = d => PAGES[d].prefix + 'project_' + JOB;
const CSKEY = d => PAGES[d].prefix + 'conschedule_' + JOB;
const JOBREC = () => ({ id: JOB, 'project-name': 'Willow Bend Fields', 'job-number': 'WB-404', status: 'In Progress', client: 'Brookside Parks', pm: 'Dana Pike',
  bidItems: [{ id: 'b1', cost_code: '2100', sub_code: '05', description: 'Sod install', quantity: '1000', unit: 'SF', unit_cost: '3' },
    { id: 'b2', cost_code: '3300', sub_code: '10', description: 'Drain tile', quantity: '400', unit: 'LF', unit_cost: '12' }] });
const TASK = o => Object.assign({ kind: 'task', status: 'Not Yet Started', priority: 'High', start: '', end: '', duration: '', sched: 'seq', offField: false,
  code: '', subcode: '', description: '', deliverable: '', pct: 0, deps: [] }, o);
const SCHED = () => ({
  projectId: JOB, updatedAt: '2026-12-01T00:00:00.000Z',
  header: { heading: 'Willow Bend Fields', projectTitle: 'Willow Bend Fields', pm: 'Dana Pike', company: 'Fieldline Schedules Co', date: '12/1/26' },
  rows: [
    { id: 'ra1', kind: 'divider', description: 'Phase 1' },
    TASK({ id: 'ra2', status: 'In Progress', start: '2027-03-01', end: '2027-03-10', code: '2100', subcode: '05', description: 'Sod install', pct: 40 }),
    TASK({ id: 'ra3', priority: 'Medium', duration: '5', code: '3300', subcode: '10', description: 'Drain tile' }),
    TASK({ id: 'ra4', priority: 'Low', code: '2100', subcode: '05', description: 'Edge trim' }),
  ],
});
const LISTS = () => ({ employees: [{ name: 'Pat Rowe' }], equipment: [], suppliers: [], field_types: ['Soccer'], scope_of_work: [], job_classes: [], infill_types: [],
  cost_codes: [], _crm_lists_seeded: true });
const ROWS = () => [{ id: 'r1', _projectId: JOB, date: '2026-12-01', employee: 'Pat Rowe', cost_code: '2100', sub_code: '05', labor_hours: '8', quantity: '100' }];

async function cleanUp() {
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM record_tombstones WHERE company_code = $1', [CO]).catch(() => {});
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
const storedRow = async (d, id) => ((await getKey(CSKEY(d))) || { rows: [] }).rows.find(r => r.id === id) || null;
const storedVersion = async key => ((await q(`SELECT to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS v FROM app_data WHERE key = $1`, [CO + ':' + key]))[0] || {}).v || null;

async function setUp() {
  await cleanUp();
  await q('INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, $2, $3)', [CO, 'Fieldline Schedules Browser Co', DIVS]);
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
    await putKey(JKEY(d), JOBREC());
    await putKey(P.prefix + 'projects_index', { ids: [JOB], _ts: 1000 });
    await putKey(P.prefix + 'lists', LISTS());
    if (d !== 'paving') await putKey(CSKEY(d), SCHED());
  }
}

// ── The server: the repository's pages, and the handlers in-process ────────
// What a Turf job page listed before G6.
const BEFORE_G6 = ['doc', 'po', 'procurement', 'supplier-contact', 'deadline', 'equipment-hours', 'custom-report', 'report-contact', 'branding', 'lists', 'crm', 'cs-template', 'scale', 'job'];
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
  if (p === '/float-nocs.html') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(floatPage('turf', BEFORE_G6)); }
  if (p === '/float-cs.html') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(floatPage('turf', BEFORE_G6.concat(['conschedule']))); }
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
// ── The job page, its Construction Schedule open: its writes logged and, on tab.hold(), held ──
async function openSchedule(ctx, user, d) {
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
    if (key === CSKEY(d) && e.m !== 'GET' && tab.held) { e.held = true; await tab.held.promise; }
    // tab.holdRead(): the next read of the schedule reaches the server and is
    // answered there, but the answer reaches the page only on release.
    const lateRead = key === CSKEY(d) && e.m === 'GET' && tab.readHold && !tab.readHold.taken ? tab.readHold : null;
    if (lateRead) { lateRead.taken = e; e.readHeld = true; }
    try {
      const resp = await route.fetch();
      e.status = resp.status();
      e.answer = await resp.json().catch(() => null);
      if (lateRead) await lateRead.promise;
      await route.fulfill({ response: resp });
    } catch (err) { e.status = 0; e.err = err.message; await route.abort().catch(() => {}); }
  });
  await page.route('**/api/daily-rows**', async route => {
    if (route.request().method() === 'GET') return route.fulfill({ status: 200, contentType: 'application/json', body: J({ rows: [...tab.rows.values()].map(r => ({ ...r })), hasMore: false }) });
    return route.fulfill({ status: 200, contentType: 'application/json', body: J({ ok: true }) });
  });
  tab.hold = () => { let release; const promise = new Promise(r => { release = r; }); tab.held = { promise, release: () => { tab.held = null; release(); } }; };
  tab.holdRead = () => { let release; const promise = new Promise(r => { release = r; }); tab.readHold = { promise, taken: null, release: () => { tab.readHold = null; release(); } }; };
  await page.goto((await BASE) + '/' + PAGES[d].file);
  await page.waitForFunction(() => typeof _projectsLoaded !== 'undefined' && _projectsLoaded
    && typeof _listsLoaded !== 'undefined' && _listsLoaded, null, { timeout: 45000 });
  await page.waitForFunction(id => Boolean(getProj(id)), JOB, { timeout: 20000 });
  await page.evaluate(id => { schedulesSwitchTab('construction'); return _csLoadJob(id); }, JOB);
  await page.waitForFunction(id => _csProjId === id && _csData && document.getElementById('cs-statuscell-ra3'), JOB, { timeout: 20000 });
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
const csWrites = tab => tab.log.filter(e => e.key === CSKEY(tab.d) && e.m !== 'GET');
const csReads = tab => tab.log.filter(e => e.key === CSKEY(tab.d) && e.m === 'GET').length;
// What the open tab shows of a row: its Status box, its % Done box, and the row in the page's copy.
const shownRow = (tab, id) => tab.page.evaluate(rid => {
  const st = document.getElementById('cs-statuscell-' + rid);
  const pct = document.getElementById('cs-pct-' + rid);
  const r = (_csData && _csData.rows || []).find(x => x.id === rid);
  return { status: st ? st.value : null, pct: pct ? pct.value : null, row: r ? JSON.parse(JSON.stringify(r)) : null,
    inDom: Boolean(document.querySelector(`#construction-root [data-cs-id="${rid}"]`) || st) };
}, id);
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
const G6_TOOL = /^propose_conschedule_/;
const MONEY = /\$|\b1,?000\b|\bunit cost\b/i;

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

// ── 1. A job page with its Construction Schedule open while Mathis changes it ──
async function schedulePage(d, user) {
  await seed();
  const label = PAGES[d].label;
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 950 }, deviceScaleFactor: 1 });
  const T = await openSchedule(ctx, user, d);
  const C = await openConsole(ctx, user);
  ok(`(setup) ${PAGES[d].file} lists 'conschedule' among the records it reads again`, (await T.page.evaluate(() => window.FCT_RECORDS_LISTENS || [])).includes('conschedule'));
  const w0 = csWrites(T).length;
  const r0 = csReads(T);

  // A status changed from the console: the open tab shows it, and saves nothing.
  await ask(C, `mark Drain tile Complete on the Willow Bend Fields construction schedule in ${label}`);
  let card = await waitCard(C, c => c.status === 'proposed');
  ok('the console\'s card: green, Job, Division, Row, Status and % Done, no typed box, no figure', card && card.status === 'proposed' && !card.typed && hue(card.confirmBg) === 'green'
    && J(card.rows.map(r => r.k)) === J(['Job', 'Division', 'Row', 'Status', '% Done']) && !MONEY.test(card.text) && !/Dana Pike/.test(card.text), card && [card.rows, card.confirmBg]);
  await shot(C, `g6-${d}-row-card`);
  card = await confirmCard(C);
  ok('  confirmed: done; stored Complete at 100', card && card.status === 'done' && (await storedRow(d, 'ra3')).status === 'Complete' && (await storedRow(d, 'ra3')).pct === 100,
    card && [card.status, card.res, card.err]);
  const shown = await until(async () => { const s = await shownRow(T, 'ra3'); return s.status === 'Complete' && String(s.pct) === '100'; }, 15000);
  ok('  the open Construction Schedule shows Complete and 100 without a reload', shown, await shownRow(T, 'ra3'));
  await sleep(1200);
  ok('  …it read the schedule once, and saved nothing (a read never saves)', csReads(T) - r0 >= 1 && csWrites(T).length === w0, [csReads(T) - r0, csWrites(T).length - w0]);
  if (d === 'turf') {
    const bid = await T.page.evaluate(id => [...(_bidCsComplete[id] || [])], JOB);
    ok('  …and the bid\'s completion read again: 3300 / 10 complete', bid.includes('3300||10'), bid);
  }

  // The same version again: nothing drawn.
  await T.page.evaluate(() => { document.getElementById('cs-statuscell-ra3').dataset.mark = 'kept'; });
  const r1 = csReads(T);
  await T.page.evaluate(() => _csRecordsRead());
  await sleep(500);
  ok('a second message at the version it holds: read, nothing drawn again, nothing saved', csReads(T) === r1 + 1
    && await T.page.evaluate(() => document.getElementById('cs-statuscell-ra3').dataset.mark === 'kept') && csWrites(T).length === w0);

  // A box of the schedule has the cursor: drawn once it is left.
  const desc = T.page.locator('#construction-root input[oninput*="\'ra2\',\'description\'"]').first();
  await desc.click();
  await ask(C, `set the priority of Edge trim on the Willow Bend Fields construction schedule in ${label} to High`);
  card = await waitCard(C, c => c.status === 'proposed' && /High/.test(c.text));
  card = await confirmCard(C);
  ok('(setup) Edge trim to High, done', card && card.status === 'done' && (await storedRow(d, 'ra4')).priority === 'High', card && [card.status, card.err]);
  await sleep(2500);
  ok('  a box of the schedule has the cursor: the page\'s copy as it was', (await shownRow(T, 'ra4')).row.priority === 'Low'
    && await T.page.evaluate(() => document.activeElement && /description/.test(document.activeElement.getAttribute('oninput') || '')), (await shownRow(T, 'ra4')).row);
  await T.page.evaluate(() => { if (document.activeElement) document.activeElement.blur(); });
  ok('  the box left: drawn with High, nothing saved', await until(async () => (await shownRow(T, 'ra4')).row.priority === 'High', 15000)
    && csWrites(T).length === w0, [(await shownRow(T, 'ra4')).row, csWrites(T).length - w0]);

  // A change of the page's own being saved (held) while Mathis changes another row: both stand.
  await quiet(T);
  T.hold();
  await T.page.evaluate(() => _csEdit('ra2', 'deliverable', 'As-built set'));
  await until(() => csWrites(T).some(e => e.held), 6000);
  ok('(setup) the page\'s save of its change is sent and waiting', csWrites(T).some(e => e.held && e.status === undefined));
  await ask(C, `mark Edge trim On Hold on the Willow Bend Fields construction schedule in ${label}`);
  card = await waitCard(C, c => c.status === 'proposed' && /On Hold/.test(c.text));
  card = await confirmCard(C);
  ok('  Mathis\'s card confirmed while the page\'s save waits: done, stored On Hold, not yet the page\'s deliverable', card && card.status === 'done'
    && (await storedRow(d, 'ra4')).status === 'On Hold' && (await storedRow(d, 'ra2')).deliverable === '', card && [card.status, card.err]);
  await sleep(800);
  ok('  …the page holds a change of its own: it does not take Mathis\'s save over it', (await shownRow(T, 'ra2')).row.deliverable === 'As-built set');
  T.held.release();
  await quiet(T);
  const both = await until(async () => (await storedRow(d, 'ra4')).status === 'On Hold' && (await storedRow(d, 'ra2')).deliverable === 'As-built set', 15000);
  ok('released: the page\'s save met Conflict and put only its change on Mathis\'s: both stand', both, [await storedRow(d, 'ra4'), await storedRow(d, 'ra2')]);
  ok('  the page shows On Hold (Mathis\'s) and its own deliverable', await until(async () => (await shownRow(T, 'ra4')).status === 'On Hold', 15000)
    && (await shownRow(T, 'ra2')).row.deliverable === 'As-built set', [await shownRow(T, 'ra4'), (await shownRow(T, 'ra2')).row]);

  // A late read: the page's own save lands while the read Mathis's message
  // asked for is out; that read's answer, older, comes after it.
  await quiet(T);
  T.holdRead();
  await ask(C, `mark Sod install On Hold on the Willow Bend Fields construction schedule in ${label}`);
  card = await waitCard(C, c => c.status === 'proposed' && /On Hold/.test(c.text) && /Sod install/.test(c.text));
  card = await confirmCard(C);
  const lateOut = await until(() => Boolean(T.readHold && T.readHold.taken && T.readHold.taken.status !== undefined), 10000);
  ok('(setup) Sod install On Hold from the console: done; the page\'s read of it answered by the server, the answer held', card && card.status === 'done' && lateOut,
    card && [card.status, card.err, lateOut]);
  await T.page.evaluate(() => _csEdit('ra3', 'deliverable', 'Punch list'));
  const landed = await until(async () => (await storedRow(d, 'ra3')).deliverable === 'Punch list' && !(await T.page.evaluate(() => _csIsDirty())), 15000);
  const vNow = await storedVersion(CSKEY(d));
  ok('  meanwhile the page\'s own change (Drain tile\'s deliverable) met Conflict, was put on Mathis\'s and landed: the page holds the stored version', landed
    && (await T.page.evaluate(() => _csBase && _csBase.v)) === vNow && (await shownRow(T, 'ra2')).row.status === 'On Hold', [landed, vNow, await T.page.evaluate(() => _csBase && _csBase.v)]);
  const w1 = csWrites(T).length;
  T.readHold.release();
  await sleep(1500);
  ok('  the late, older answer arrives: not taken (the page keeps the stored version, Punch list and On Hold both shown), nothing saved',
    (await T.page.evaluate(() => _csBase && _csBase.v)) === vNow && (await shownRow(T, 'ra3')).row.deliverable === 'Punch list'
    && (await shownRow(T, 'ra2')).row.status === 'On Hold' && csWrites(T).length === w1,
    [await T.page.evaluate(() => _csBase && _csBase.v), vNow, (await shownRow(T, 'ra3')).row.deliverable, (await shownRow(T, 'ra2')).row.status, csWrites(T).length - w1]);

  // The cursor put in a box of the schedule while the read is out: drawn once it is left.
  await quiet(T);
  T.holdRead();
  await ask(C, `set the priority of Sod install on the Willow Bend Fields construction schedule in ${label} to Low`);
  card = await waitCard(C, c => c.status === 'proposed' && /Low/.test(c.text) && /Sod install/.test(c.text));
  card = await confirmCard(C);
  const focusOut = await until(() => Boolean(T.readHold && T.readHold.taken && T.readHold.taken.status !== undefined), 10000);
  ok('(setup) Sod install to Low from the console: done; the page\'s read of it held', card && card.status === 'done' && focusOut, card && [card.status, card.err, focusOut]);
  await T.page.locator('#construction-root input[oninput*="\'ra3\',\'description\'"]').first().click();
  T.readHold.release();
  await sleep(1500);
  ok('  a box of the schedule took the cursor while the read was out: the page\'s copy as it was (High), the box keeps the cursor',
    (await shownRow(T, 'ra2')).row.priority === 'High'
    && await T.page.evaluate(() => document.activeElement && /'ra3','description'/.test(document.activeElement.getAttribute('oninput') || '')), (await shownRow(T, 'ra2')).row);
  await T.page.evaluate(() => { if (document.activeElement) document.activeElement.blur(); });
  ok('  the box left: drawn with Low, nothing saved', await until(async () => (await shownRow(T, 'ra2')).row.priority === 'Low', 15000)
    && csWrites(T).length === w1, [(await shownRow(T, 'ra2')).row, csWrites(T).length - w1]);
  await clean(T, C, label);
  return { ctx, T, C };
}

// ── 2. Turf: a delete (red, typed), its Undo from the console, the page drawing both ──
async function turfDelete() {
  const { ctx, T, C } = await schedulePage('turf', 'lee.a');
  const w0 = csWrites(T).length;
  await ask(C, 'delete the Drain tile task from the Willow Bend Fields construction schedule in Turf Management');
  let card = await waitCard(C, c => c.status === 'proposed');
  ok('the delete card: red, a typed box asking for Drain tile', card && card.status === 'proposed' && card.typed && hue(card.confirmBg) === 'red' && /Drain tile/.test(card.typed.label || card.text),
    card && [card.typed, card.confirmBg, card.title]);
  await shot(C, 'g6-turf-delete-card');
  card = await confirmCard(C, 'Drain tile');
  ok('  typed and confirmed: done, the row gone from the stored schedule', card && card.status === 'done' && !(await storedRow('turf', 'ra3')), card && [card.status, card.err]);
  ok('  the open schedule no longer shows it, nothing saved by the page', await until(async () => !(await shownRow(T, 'ra3')).row && !(await shownRow(T, 'ra3')).inDom, 15000)
    && csWrites(T).length === w0, await shownRow(T, 'ra3'));
  const done = C.locator(SEL).last();
  ok('the done card offers Undo', await done.locator('[data-k="undo"]').count() === 1);
  await done.locator('[data-k="undo"]').click();
  const u = await waitCard(C, c => c.status === 'proposed', 10000);
  ok('Undo opens a card under it, green: the row put back', u && u.status === 'proposed' && hue(u.confirmBg) === 'green' && /Drain tile/.test(u.text), u && [u.title, u.rows, u.confirmBg]);
  const ud = await confirmCard(C);
  ok('  confirmed: done, the row back after Sod install', ud && ud.status === 'done' && J(((await getKey(CSKEY('turf'))).rows || []).map(r => r.id)) === J(['ra1', 'ra2', 'ra3', 'ra4']),
    [ud && ud.status, ud && ud.err]);
  ok('  the open schedule shows it again without a reload', await until(async () => Boolean((await shownRow(T, 'ra3')).row), 15000));
  await clean(T, C, 'the delete and its Undo');
  await ctx.close();
}

// ── 3. Who is offered these tools; a Turf level 2 refused in words ──────────
async function offered() {
  await seed();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const L2 = await openConsole(ctx, 'tom.t2');
  await ask(L2, 'mark Drain tile Complete on the Willow Bend Fields construction schedule in Turf Management');
  ok('a Turf level 2 asking: none of these tools, no card', !offeredLast().some(n => G6_TOOL.test(n)) && (await cardInfo(L2) || {}).status !== 'proposed', offeredLast());
  for (const [file, label, want] of [
    ['/float-nocs.html', 'a floating panel on a page from before G6 (it lists no conschedule)', false],
    ['/float-cs.html', 'a floating panel on a page that lists conschedule', true]]) {
    const P = await newPage(ctx, 'lee.a', { division: 'turf' });
    await P.goto((await BASE) + file);
    await P.waitForFunction(() => window.Mathis && typeof window.Mathis.ask === 'function', null, { timeout: 15000 });
    await ask(P, 'mark Drain tile Complete on the Willow Bend Fields construction schedule in Turf Management');
    ok(`${label}: ${want ? 'propose_conschedule_row offered' : 'none of these tools'}`, want ? offeredLast().includes('propose_conschedule_row') : !offeredLast().some(n => G6_TOOL.test(n)), offeredLast());
    await P.close();
  }
  await ctx.close();
}

(async () => {
  let launched = false;
  try {
    await setUp();
    browser = await chromium.launch({ headless: true, executablePath: CHROME });
    launched = true;
    model = standIn;
    await section('1. tracker.html: the open Construction Schedule draws Mathis\'s changes; a delete and its Undo', turfDelete);
    await section('2. kiewit-pinetree.html: the same, at Kiewit level 2', async () => { const { ctx } = await schedulePage('kiewit', 'kim.k2'); await ctx.close(); });
    await section('3. kiewit-mansio.html: the same, at Mansio level 2', async () => { const { ctx } = await schedulePage('mansio', 'kim.k2'); await ctx.close(); });
    await section('4. Who is offered these tools', offered);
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
