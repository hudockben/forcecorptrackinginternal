#!/usr/bin/env node
'use strict';
/**
 * Mathis's job cards (PR 4 G2: a job's Info fields, the year it counts in,
 * a Projection Planner day) beside a job page open on the same job, in a
 * real browser, over the real handlers and a real Postgres: the Mathis
 * console (mathis.html) and a job page (build 8, this checkout) in one
 * browser, the console driven by a stand-in model (the SDK replaced
 * in-process; nothing reaches the network).
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-mathis-jobs-kinds-browser.js
 *      (Chromium at PW_CHROMIUM or /opt/pw-browsers/chromium; skips when
 *       playwright is missing). ONLY=<words> runs the sections whose names
 *       hold them; SHOTS=<dir> saves pictures of the cards, over stand-in data.
 *
 * On each job page (tracker.html, paving.html, kiewit-pinetree.html and
 * kiewit-mansio.html):
 *  - T8: an Info box changed on the page, its save held, while Mathis
 *    changes the job's status: Mathis's write lands first, the page's save
 *    meets Conflict and puts only the person's change on it, both stand; the
 *    page shows Mathis's status without a reload (the 'job' records message
 *    reads the jobs once the page's save has landed).
 *  - The owed read: a Daily Tracking box being typed in while a 'job'
 *    message arrives: nothing is read while the box has the focus; once it
 *    is left, the row's PUT goes to the same row id, then the jobs are read.
 *  - Turf: the card's look (green, no money in the title), Undo from the
 *    console, the page showing the status put back.
 *  - A Projection Planner open on the job while Mathis plans a day it had no
 *    entry for (Paving, Turf, Kiewit Pinetree): once the page has read the
 *    job, the planner shows Mathis's day, and a click on that day keeps it
 *    (before, the planner kept the day it had filled from the crew's pace,
 *    and the click saved that over Mathis's).
 *  - Turf: the owed read waits for a save of the page's own to another job
 *    (tried again until it has landed), and then for a box the person went
 *    into meanwhile to be left.
 *  - Turf: a job's Field Type and Scope of Work asked for with the job named
 *    first, or after the value, at level 2 and level 3: the job's card (never
 *    a list's alone), confirmed, and the open job card shows both without a
 *    reload.
 * And who is offered the tools: a floating panel on a page that does not list
 * 'job' none of them; one that does, the job fields; a level 1 none.
 *
 * Company MATHJOBB; invented names; every row it stores is deleted at the end.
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

process.env.JWT_SECRET = 'mathis-jobs-browser-secret';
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
const DIVS_BY_LABEL = { 'Turf Management': 'turf', Paving: 'paving', 'Kiewit Pinetree': 'kiewit', 'Kiewit Mansio': 'mansio' };
function standIn(words) {
  let m;
  if ((m = /^set the (.+?) job in (Turf Management|Paving|Kiewit Pinetree|Kiewit Mansio) to (On Hold|In Progress|Complete|Awarded)\s*$/i.exec(words))) {
    return { tool: 'propose_job_fields', input: { division: m[2], job: m[1], fields: { status: m[3] } } };
  }
  if ((m = /^set the notes on the (.+?) job in (Turf Management|Paving|Kiewit Pinetree|Kiewit Mansio) to (.+?)\s*$/i.exec(words))) {
    return { tool: 'propose_job_fields', input: { division: m[2], job: m[1], fields: { notes: m[3] } } };
  }
  if ((m = /^set the scope of work on the (.+?) job in (Turf Management|Paving) to (.+?)\s*$/i.exec(words))) {
    return { tool: 'propose_job_fields', input: { division: m[2], job: m[1], fields: { scope_of_work: m[3] } } };
  }
  // The job named first, or after the value (section 9).
  if ((m = /^on the (.+?) job in (Turf Management|Paving) set the field type to (.+?) and the scope of work to (.+?)\s*$/i.exec(words))) {
    return { tool: 'propose_job_fields', input: { division: m[2], job: m[1], fields: { field_type: m[3], scope_of_work: m[4] } } };
  }
  if ((m = /^set field type (.+?) on the (.+?) job in (Turf Management|Paving)\s*$/i.exec(words))) {
    return { tool: 'propose_job_fields', input: { division: m[3], job: m[2], fields: { field_type: m[1] } } };
  }
  if ((m = /^in the projection planner for (.+?) in (Turf Management|Paving|Kiewit Pinetree|Kiewit Mansio) plan (.+?) on cost code (\S+) \/ (\S+) on (\d{4}-\d\d-\d\d)\s*$/i.exec(words))) {
    return { tool: 'propose_planner_day', input: { division: m[2], job: m[1], cost_code: m[4], sub_code: m[5], date: m[6], add_employees: [m[3]] } };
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
const CO = 'MATHJOBB';
const DIVS = ['turf', 'paving', 'kiewit', 'mansio'];
const PEOPLE = {
  'lee.a':  { name: 'Lee A.',  roles: { turf: 'admin', paving: 'admin', kiewit: 'admin', mansio: 'admin' } },
  'kim.l1': { name: 'Kim L.',  roles: { turf: 'level1', paving: 'level1' } },
  'tia.l2': { name: 'Tia M.',  roles: { turf: 'level2' } },
  'max.l3': { name: 'Max R.',  roles: { turf: 'level3' } },
};
const IDS = {}, TOKENS = {};
const PAGES = {
  turf:   { file: 'tracker.html', prefix: 'fct_', label: 'Turf Management' },
  paving: { file: 'paving.html', prefix: 'fct_paving_', label: 'Paving' },
  kiewit: { file: 'kiewit-pinetree.html', prefix: 'fct_kiewit_', label: 'Kiewit Pinetree' },
  mansio: { file: 'kiewit-mansio.html', prefix: 'fct_mansio_', label: 'Kiewit Mansio' },
};
const JOB = 'g2bjob';
const JKEY = d => PAGES[d].prefix + 'project_' + JOB;
const isoOf = t => new Date(t).toISOString().slice(0, 10);
// A weekday two to three weeks out (the planner fills from today). plannerOpen moves it
// past a holiday the page knows (a holiday is filled as a no-work day, not from the pace).
let PLAN_DAY = (() => { let t = Date.now() + 14 * 86400000; while ([0, 6].includes(new Date(t).getUTCDay())) t += 86400000; return isoOf(t); })();
const JOBREC = () => ({ id: JOB, 'project-name': 'Willow Bend Fields', 'job-number': 'WB-404', status: 'In Progress', client: 'Brookside Parks', notes: '',
  'end-date': '2027-06-30', bidItems: [{ id: 'b1', cost_code: '2100', sub_code: '05', description: 'Sod install', quantity: '1000', unit: 'SF', unit_cost: '3' }] });
// A job card's Field Type offers Field Types, its Scope of Work the Scope of Work list.
const SOW0 = ['Tear Out and Replace', 'Full Conversion', 'Resurface'];
const LISTS = () => ({ employees: [{ name: 'Pat Rowe' }, { name: 'Sam Hale' }], equipment: [], suppliers: [], field_types: ['Soccer', 'Baseball'], scope_of_work: SOW0.slice(),
  job_classes: [], infill_types: [], cost_codes: [], _crm_lists_seeded: true });
// One Daily Tracking row of the job (served by the stand-in below). A pace of 10 SF a day
// against 1000 SF bid leaves 99 working days, so the planner fills every working day of
// its 90-day window, the plan day and the days after it, whatever weekday the suite runs
// on (at 100 a day it filled 9 working days, which reached the plan day only when two
// holidays fell in between).
const ROWS = () => [{ id: 'r1', _projectId: JOB, date: '2026-12-01', employee: 'Pat Rowe', cost_code: '2100', sub_code: '05', labor_hours: '8', quantity: '10' }];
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
const stored = d => getKey(JKEY(d));

async function setUp() {
  await cleanUp();
  await q('INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, $2, $3)', [CO, 'Fieldline Jobs Browser Co', DIVS]);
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
    await putKey(P.prefix + 'projects_index', { ids: [JOB], _ts: 1000 });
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
const pageJob = tab => tab.page.evaluate(id => JSON.parse(JSON.stringify(getProj(id) || null)), JOB);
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
const G2_TOOL = /^propose_(job_fields|job_home_year|planner_day)$/;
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

// ── 1. Each job page: the owed read waits for the focus; T8 an Info box saved while Mathis changes the status ──
async function jobPage(d) {
  await seed();
  rowPuts.length = 0;
  const label = PAGES[d].label;
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 950 }, deviceScaleFactor: 1 });
  const T = await openJobPage(ctx, 'lee.a', d);
  const C = await openConsole(ctx, 'lee.a');
  ok(`(setup) ${PAGES[d].file} lists 'job' among the records it reads again`, (await T.page.evaluate(() => window.FCT_RECORDS_LISTENS || [])).includes('job'));

  // The owed read: a Daily Tracking box being typed in.
  await T.page.evaluate(id => openDailyView(id), JOB);
  const at = await T.page.evaluate(id => getProj(id).dailyRows.findIndex(r => r.id === 'r1'), JOB);
  const cell = T.page.locator(`#daily-tbody-${JOB} input[data-f="quantity"][data-i="${at}"]`);
  await cell.waitFor();
  await cell.click();
  await cell.fill('150');
  await quiet(T);
  const reads0 = jobReads(T);
  await ask(C, `set the notes on the Willow Bend Fields job in ${label} to Gate code 2468`);
  let card = await waitCard(C, c => c.status === 'proposed');
  ok('the console\'s card: green, the Job, Division and Special Conditions / Notes rows', card && card.status === 'proposed' && !card.typed && hue(card.confirmBg) === 'green'
    && J(card.rows.map(r => r.k)) === J(['Job', 'Division', 'Special Conditions / Notes']), card && [card.rows, card.confirmBg, card.text]);
  card = await confirmCard(C);
  ok('  confirmed while a Daily Tracking box is being typed in: done, stored', card && card.status === 'done' && (await stored(d)).notes === 'Gate code 2468', card && [card.status, card.res, card.err]);
  await sleep(3000);
  ok('  the box still has the focus: the jobs not read, the page\'s copy as it was', jobReads(T) === reads0 && (await pageJob(T)).notes === ''
    && await T.page.evaluate(() => document.activeElement && document.activeElement.dataset.f === 'quantity'), [jobReads(T) - reads0, (await pageJob(T)).notes]);
  await cell.press('Tab');
  const put = await until(() => rowPuts.find(x => x.d === d && x.id === 'r1' && String(x.quantity) === '150'), 8000);
  ok('  the box left: the row\'s PUT goes to the same row (r1), with what was typed', put && put.urlId === 'r1', rowPuts);
  // Tab put the caret in the next box: still nothing read, until the boxes are left.
  await sleep(1500);
  ok('  the caret in the next box: still not read', jobReads(T) === reads0 && (await pageJob(T)).notes === '', jobReads(T) - reads0);
  await T.page.evaluate(() => { if (document.activeElement) document.activeElement.blur(); });
  const read = await until(async () => (await pageJob(T)).notes === 'Gate code 2468', 15000);
  ok('  then the jobs are read: the page holds Mathis\'s notes, the row its 150', read && jobReads(T) > reads0
    && (await pageJob(T)).dailyRows.find(r => r.id === 'r1').quantity === '150', [(await pageJob(T)).notes, jobReads(T) - reads0]);

  // T8: an Info box changed on the page, its save held, while Mathis changes the status.
  await T.page.evaluate(() => { if (document.activeElement) document.activeElement.blur(); });
  await quiet(T);
  T.hold();
  await T.page.evaluate(id => updateProjectField(id, 'client', 'Lakeside Schools'), JOB);
  await until(() => writesOf(T, JKEY(d)).some(e => e.held), 6000);
  ok('(setup) the page\'s save of the job is sent and waiting', writesOf(T, JKEY(d)).some(e => e.held && e.status === undefined), writesOf(T, JKEY(d)).map(e => [e.m, e.status]));
  await ask(C, `set the Willow Bend Fields job in ${label} to On Hold`);
  card = await waitCard(C, c => c.status === 'proposed' && /On Hold/.test(c.text));
  ok('the status card: Project Status In Progress to On Hold, no figure in its title', card && card.rows.some(r => r.k === 'Project Status' && /On Hold/.test(r.v))
    && !MONEY.test(card.title || ''), card && [card.title, card.rows]);
  await shot(C, `g2-${d}-status-card`);
  card = await confirmCard(C);
  ok('  confirmed while the page\'s save waits: done; stored On Hold, the page\'s client not yet', card && card.status === 'done'
    && (await stored(d)).status === 'On Hold' && (await stored(d)).client === 'Brookside Parks', card && [card.status, card.res, card.err]);
  T.held.release();
  await quiet(T);
  const both = await until(async () => { const s = await stored(d); return s.status === 'On Hold' && s.client === 'Lakeside Schools'; }, 15000);
  ok('released: the page\'s save met Conflict and put only its change on Mathis\'s: both stand', both, await stored(d));
  const shown = await until(async () => { const p = await pageJob(T); return p.status === 'On Hold' && p.client === 'Lakeside Schools'; }, 40000);
  ok('  the page shows On Hold (Mathis\'s) and its own client, without a reload', shown, await pageJob(T));
  await clean(T, C, label);
  return { ctx, T, C };
}

async function turfUndo() {
  const { ctx, T, C } = await jobPage('turf');
  // Undo from the console: a card, green; confirmed, the page shows the status put back.
  const done = C.locator(SEL).last();
  ok('the done card offers Undo', await done.locator('[data-k="undo"]').count() === 1);
  await done.locator('[data-k="undo"]').click();
  const u = await waitCard(C, c => c.status === 'proposed' && /In Progress/.test(c.text), 10000);
  ok('Undo opens a card under it, green: Project Status On Hold to In Progress', u && u.status === 'proposed' && hue(u.confirmBg) === 'green'
    && u.rows.some(r => r.k === 'Project Status' && /In Progress/.test(r.v)), u && [u.title, u.rows, u.confirmBg]);
  const ud = await confirmCard(C);
  ok('  confirmed: done, stored In Progress, the page\'s client kept', ud && ud.status === 'done' && (await stored('turf')).status === 'In Progress'
    && (await stored('turf')).client === 'Lakeside Schools', [ud && ud.status, await stored('turf')]);
  const back = await until(async () => (await pageJob(T)).status === 'In Progress', 15000);
  ok('  the page shows In Progress again without a reload', back, (await pageJob(T)).status);
  await clean(T, C, 'the Undo');
  await ctx.close();
}
async function plainPage(d) { const { ctx } = await jobPage(d); await ctx.close(); }

// ── 5. A planner open while Mathis plans a day it had no entry for ──────────
async function plannerOpen(d) {
  await seed();
  const label = PAGES[d].label;
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 950 }, deviceScaleFactor: 1 });
  const T = await openJobPage(ctx, 'lee.a', d);
  const C = await openConsole(ctx, 'lee.a');
  PLAN_DAY = await T.page.evaluate(ds => { const t = new Date(ds + 'T12:00:00');
    while ([0, 6].includes(t.getDay()) || _isHoliday(_localDateStr(t))) t.setDate(t.getDate() + 1);
    return _localDateStr(t); }, PLAN_DAY);
  await T.page.evaluate(id => { _pp.projId = id; _pp.biKey = '2100||05'; _ppOpen(); }, JOB);
  const filled = await T.page.evaluate(ds => JSON.parse(JSON.stringify((_pp.schedule['2100||05'] || {})[ds] || null)), PLAN_DAY);
  ok('(setup) the planner open on the job; the day filled from the crew\'s pace (Pat Rowe), the job holding none', filled && J(filled.employees) === J(['Pat Rowe'])
    && !((await stored(d)).ppSchedule), filled);
  await ask(C, `in the projection planner for Willow Bend Fields in ${label} plan Sam Hale on cost code 2100 / 05 on ${PLAN_DAY}`);
  let card = await waitCard(C, c => c.status === 'proposed');
  ok('the planner card: Job, Division, Bid line, Date, Employees, Equipment, Day, Notes; no rate or cost', card
    && J(card.rows.map(r => r.k)) === J(['Job', 'Division', 'Bid line', 'Date', 'Employees', 'Equipment', 'Day', 'Notes']) && !MONEY.test(card.text), card && [card.rows, card.text]);
  if (d === 'paving') await shot(C, 'g2-planner-card');
  card = await confirmCard(C);
  ok('  confirmed: done; the job holds Sam Hale on that day', card && card.status === 'done'
    && J((await stored(d)).ppSchedule['2100||05'][PLAN_DAY].employees) === J(['Sam Hale']), card && [card.status, card.res, card.err]);
  const read = await until(async () => { const p = await pageJob(T); return p.ppSchedule && p.ppSchedule['2100||05'] && p.ppSchedule['2100||05'][PLAN_DAY]; }, 15000);
  ok('  the page reads the job: its copy holds Mathis\'s day', read && J(read.employees) === J(['Sam Hale']), read);
  // The planner open on the job takes the day the read brought (B-G2-1: it kept the day it had filled, Pat Rowe).
  const shows = await until(() => T.page.evaluate(ds => JSON.stringify(((_pp.schedule['2100||05'] || {})[ds] || {}).employees || null), PLAN_DAY).then(x => x === J(['Sam Hale'])), 5000);
  ok('  the open planner shows Mathis\'s day (Sam Hale), not the day it had filled from the pace', shows && await T.page.evaluate(() => _pp.open),
    await T.page.evaluate(ds => (_pp.schedule['2100||05'] || {})[ds], PLAN_DAY));
  // The person changes another day in the open planner: Mathis's day stands (the planner's filled day was soft, D12).
  const other = await T.page.evaluate(ds => Object.keys(_pp.schedule['2100||05'] || {}).filter(x => x > ds).sort()[0], PLAN_DAY);
  await T.page.evaluate(ds => _ppToggleEmployee(ds, 'Sam Hale'), other);
  await sleep(1200);
  await quiet(T);
  const s = (await stored(d)).ppSchedule['2100||05'];
  ok('a click on another day in the planner, saved: Mathis\'s day stands, the person\'s day saved', s && J(s[PLAN_DAY].employees) === J(['Sam Hale'])
    && s[other] && s[other].employees.includes('Sam Hale'), s);
  // A click on Mathis's day itself: Pat Rowe put on it beside Sam Hale (B-G2-1: the
  // planner's old copy of the day had Pat Rowe, so the click took him off and saved
  // the day without Sam Hale).
  await T.page.evaluate(ds => _ppToggleEmployee(ds, 'Pat Rowe'), PLAN_DAY);
  await sleep(1200);
  await quiet(T);
  const same = ((await stored(d)).ppSchedule['2100||05'] || {})[PLAN_DAY];
  ok('a click on Mathis\'s day in the planner, saved: Sam Hale kept, Pat Rowe put beside him', same && J(same.employees) === J(['Sam Hale', 'Pat Rowe']), same);
  await clean(T, C, `the planner (${label})`);
  await ctx.close();
}

// ── 7. The owed read waits for a save of the page's own, then for the focus ──
// A save of another job of the page's (no Conflict with Mathis's write) out
// when the 'job' message arrives: the read is tried again until it has landed
// (T-G2-T4); a box gone into meanwhile is waited out too (T-G2-T5). Without
// either wait, the read was dropped, and the page (its minute polls off here)
// never showed Mathis's change.
const OTHER = 'g2bother';
async function ownSaveWaits() {
  await seed();
  const P = PAGES.turf;
  await putKey(P.prefix + 'project_' + OTHER, Object.assign(JOBREC(), { id: OTHER, 'project-name': 'Cedar Hollow Lot', 'job-number': 'CH-202' }));
  await putKey(P.prefix + 'projects_index', { ids: [JOB, OTHER], _ts: 1000 });
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 950 }, deviceScaleFactor: 1 });
  const T = await openJobPage(ctx, 'lee.a', 'turf');
  const C = await openConsole(ctx, 'lee.a');
  const okey = P.prefix + 'project_' + OTHER;
  T.hold(okey);
  await T.page.evaluate(id => updateProjectField(id, 'client', 'Lakeside Schools'), OTHER);
  await until(() => writesOf(T, okey).some(e => e.held), 6000);
  ok('(setup) the page\'s save of the other job is out and waiting', writesOf(T, okey).some(e => e.held && e.status === undefined)
    && await T.page.evaluate(() => _projSavesPending()), writesOf(T, okey).map(e => [e.m, e.status]));
  const reads0 = jobReads(T);
  await ask(C, 'set the notes on the Willow Bend Fields job in Turf Management to Gate code 1357');
  let card = await waitCard(C, c => c.status === 'proposed');
  card = await confirmCard(C);
  ok('  confirmed while the page\'s other save is out: done, stored', card && card.status === 'done' && (await stored('turf')).notes === 'Gate code 1357', card && [card.status, card.res, card.err]);
  await sleep(3000);
  ok('  the save still out: the jobs not read yet, the page\'s copy as it was', jobReads(T) === reads0 && (await pageJob(T)).notes === '', [jobReads(T) - reads0, (await pageJob(T)).notes]);
  // A box gone into while the read waits (its next try finds the caret there).
  await T.page.evaluate(() => {
    const i = document.createElement('input');
    i.id = 'g2-box'; i.style.cssText = 'position:fixed;top:4px;left:4px;z-index:99999';
    document.body.appendChild(i); i.focus();
  });
  T.held.release();
  const landed = await until(async () => (await getKey(okey)).client === 'Lakeside Schools', 10000);
  await sleep(4500);
  ok('the other save landed; the box still has the focus: still not read', landed && (await pageJob(T)).notes === ''
    && await T.page.evaluate(() => document.activeElement && document.activeElement.id === 'g2-box'), [landed, (await pageJob(T)).notes, jobReads(T) - reads0]);
  await T.page.evaluate(() => document.activeElement.blur());
  const read = await until(async () => (await pageJob(T)).notes === 'Gate code 1357', 15000);
  ok('  the box left: the jobs are read, the page holds Mathis\'s notes and its own client on the other job', read && jobReads(T) > reads0
    && (await T.page.evaluate(id => getProj(id).client, OTHER)) === 'Lakeside Schools', [(await pageJob(T)).notes, jobReads(T) - reads0]);
  await clean(T, C, 'the waits');
  await ctx.close();
}

// ── 8. An open job card's Scope of Work shows what Mathis set, without a reload ──
async function scopeShown(d) {
  await seed();
  await putKey(PAGES[d].prefix + 'project_' + JOB, Object.assign(JOBREC(), { 'field-type': 'Soccer', 'scope-of-work': 'Full Conversion' }));
  const label = PAGES[d].label;
  const SOW = `select[data-scope-of-work-job="${JOB}"]`, FT = `select[data-field-type-job="${JOB}"]`;
  const valueOf = (tab, sel) => tab.page.evaluate(x => { const el = document.querySelector(x); return el ? el.value : null; }, sel);
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 950 }, deviceScaleFactor: 1 });
  const T = await openJobPage(ctx, 'lee.a', d);
  const C = await openConsole(ctx, 'lee.a');
  await T.page.evaluate(id => goToProject(id), JOB);
  await T.page.evaluate(id => { const c = document.getElementById('pcard-' + id); if (c && !c.classList.contains('expanded')) toggleCard(id); }, JOB);
  await T.page.waitForSelector(SOW, { timeout: 10000 });
  ok('(setup) the open job card: Scope of Work Full Conversion, Field Type Soccer', (await valueOf(T, SOW)) === 'Full Conversion' && (await valueOf(T, FT)) === 'Soccer',
    [await valueOf(T, SOW), await valueOf(T, FT)]);
  await T.page.evaluate(() => { if (document.activeElement) document.activeElement.blur(); });
  await quiet(T);
  await ask(C, `set the scope of work on the Willow Bend Fields job in ${label} to resurface`);
  let card = await waitCard(C, c => c.status === 'proposed');
  ok('the console\'s card: green; Job, Division and Scope of Work, Full Conversion to Resurface (the list\'s spelling)', card && card.status === 'proposed' && hue(card.confirmBg) === 'green'
    && J(card.rows.map(r => r.k)) === J(['Job', 'Division', 'Scope of Work']) && card.rows.some(r => r.k === 'Scope of Work' && /Full Conversion/.test(r.v) && /Resurface/.test(r.v)),
  card && [card.rows, card.confirmBg, card.text]);
  card = await confirmCard(C);
  ok('  confirmed: done, stored Resurface; the Project Scope / Description untouched', card && card.status === 'done' && (await stored(d))['scope-of-work'] === 'Resurface'
    && (await stored(d)).scope === undefined, card && [card.status, card.res, card.err]);
  const shown = await until(async () => (await valueOf(T, SOW)) === 'Resurface', 20000);
  ok(`  the open page's Scope of Work shows Resurface without a reload (the 'job' message), the Field Type still Soccer`, shown && (await valueOf(T, FT)) === 'Soccer',
    [await valueOf(T, SOW), await valueOf(T, FT)]);
  await clean(T, C, `the Scope of Work (${label})`);
  await ctx.close();
}

// ── 9. A job's Field Type and Scope of Work asked for with the job named first, or after the value ──
// Before, neither wording opened the job's tool: Turf level 2 got no tool, level 3 the Manage Lists tools alone.
async function boxAsked(d) {
  await seed();
  await putKey(PAGES[d].prefix + 'project_' + JOB, Object.assign(JOBREC(), { 'field-type': 'Soccer', 'scope-of-work': 'Full Conversion' }));
  const label = PAGES[d].label;
  const SOW = `select[data-scope-of-work-job="${JOB}"]`, FT = `select[data-field-type-job="${JOB}"]`;
  const valueOf = (tab, sel) => tab.page.evaluate(x => { const el = document.querySelector(x); return el ? el.value : null; }, sel);
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 950 }, deviceScaleFactor: 1 });
  const T = await openJobPage(ctx, 'lee.a', d);
  await T.page.evaluate(id => goToProject(id), JOB);
  await T.page.evaluate(id => { const c = document.getElementById('pcard-' + id); if (c && !c.classList.contains('expanded')) toggleCard(id); }, JOB);
  await T.page.waitForSelector(SOW, { timeout: 10000 });
  await T.page.evaluate(() => { if (document.activeElement) document.activeElement.blur(); });
  await quiet(T);
  const consoles = [];
  for (const [user, words, want] of [
    ['tia.l2', `On the Willow Bend Fields job in ${label} set the field type to Baseball and the scope of work to Resurface`, { ft: 'Baseball', sow: 'Resurface' }],
    ['max.l3', `set field type Soccer on the Willow Bend Fields job in ${label}`, { ft: 'Soccer', sow: 'Resurface' }],
  ]) {
    const C = await openConsole(ctx, user);
    consoles.push(C);
    const lists0 = J(await getKey(PAGES[d].prefix + 'lists'));
    await ask(C, words);
    ok(`${user} "${words}": the job's tool offered${user === 'tia.l2' ? '' : ' (the Manage Lists tools beside it, as "field type" opens them), never a list delete'}`,
      offeredLast().includes('propose_job_fields') && !offeredLast().includes('propose_list_entry_delete'), offeredLast());
    let card = await waitCard(C, c => c.status === 'proposed', 8000);
    const keys = card ? card.rows.map(r => r.k) : [];
    ok(`  the job's card, green: Job, Division, ${want.sow === 'Resurface' && user === 'tia.l2' ? 'Field Type and Scope of Work' : 'Field Type'}, the value as asked`,
      Boolean(card) && card.status === 'proposed' && hue(card.confirmBg) === 'green' && keys.includes('Job') && keys.includes('Field Type')
      && card.rows.some(r => r.k === 'Field Type' && r.v.includes(want.ft)) && (user !== 'tia.l2' || card.rows.some(r => r.k === 'Scope of Work' && /Resurface/.test(r.v))),
    card && [card.status, card.rows, card.text && card.text.slice(0, 300)]);
    if (!card || card.status !== 'proposed') continue;
    card = await confirmCard(C);
    const s = await stored(d);
    ok(`  confirmed: done, stored Field Type ${want.ft} and Scope of Work ${want.sow}; the lists untouched`, card && card.status === 'done' && s['field-type'] === want.ft
      && s['scope-of-work'] === want.sow && J(await getKey(PAGES[d].prefix + 'lists')) === lists0, card && [card.status, card.res, card.err, s['field-type'], s['scope-of-work']]);
    const shown = await until(async () => (await valueOf(T, FT)) === want.ft && (await valueOf(T, SOW)) === want.sow, 20000);
    ok(`  the open job card shows Field Type ${want.ft} and Scope of Work ${want.sow} without a reload`, shown, [await valueOf(T, FT), await valueOf(T, SOW)]);
    await shot(C, `job-box-asked-${d}-${user}`);
  }
  ok(`${label}: no save banner, no line, no script error on the page or the consoles`, (await saveError(T)) === '' && !(await lines(T)).length
    && T.page.errors.length === 0 && consoles.every(C => C.errors.length === 0), [await saveError(T), await lines(T), T.page.errors, consoles.map(C => C.errors)]);
  await ctx.close();
}

// ── 6. Who is offered these tools ───────────────────────────────────────────
async function offered() {
  await seed();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const L1 = await openConsole(ctx, 'kim.l1');
  await ask(L1, 'set the Willow Bend Fields job in Turf Management to On Hold');
  ok('a level 1 asking for a job\'s status: none of these tools, no card', !offeredLast().some(n => G2_TOOL.test(n)) && (await cardInfo(L1) || {}).status !== 'proposed', offeredLast());
  for (const [file, label, want] of [
    ['/float-nojob.html', 'a floating panel on a job page from before G2 (it lists no job)', false],
    ['/float-job.html', 'a floating panel on a job page that lists job', true]]) {
    const P = await newPage(ctx, 'lee.a', { division: 'turf' });
    await P.goto((await BASE) + file);
    await P.waitForFunction(() => window.Mathis && typeof window.Mathis.ask === 'function', null, { timeout: 15000 });
    await ask(P, 'set the Willow Bend Fields job in Turf Management to On Hold');
    ok(`${label}: ${want ? 'propose_job_fields offered' : 'none of these tools'}`, want ? offeredLast().includes('propose_job_fields') : !offeredLast().some(n => G2_TOOL.test(n)), offeredLast());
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
    await section('1. tracker.html: the owed read waits for the focus; T8 an Info box saved while Mathis changes the status; Undo', turfUndo);
    await section('2. paving.html: the same', () => plainPage('paving'));
    await section('3. kiewit-pinetree.html: the same', () => plainPage('kiewit'));
    await section('4. kiewit-mansio.html: the same', () => plainPage('mansio'));
    await section('5. paving.html: a planner open while Mathis plans a day it had no entry for', () => plannerOpen('paving'));
    await section('5b. tracker.html: a planner open while Mathis plans a day', () => plannerOpen('turf'));
    await section('5c. kiewit-pinetree.html: a planner open while Mathis plans a day', () => plannerOpen('kiewit'));
    await section('6. Who is offered these tools', offered);
    await section('7. tracker.html: the owed read waits for a save of the page\'s own, then for the focus', ownSaveWaits);
    await section('8. paving.html: an open job card\'s Scope of Work shows what Mathis set, without a reload', () => scopeShown('paving'));
    await section('8b. tracker.html: the same', () => scopeShown('turf'));
    await section('9. tracker.html: a job\'s Field Type and Scope of Work asked for with the job named first, or after the value (Turf level 2 and 3): the job\'s card', () => boxAsked('turf'));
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
