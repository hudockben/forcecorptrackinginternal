#!/usr/bin/env node
'use strict';
/**
 * Mathis's construction template and Scale of Economy cards (PR 5 G8) beside
 * a page that is open on the same records, in a real browser, over the real
 * handlers and a real Postgres: the Mathis console (mathis.html) and a job
 * page (build 8, this checkout: tracker.html, then kiewit-mansio.html) in one
 * browser, the console driven by a stand-in model (the SDK replaced
 * in-process; nothing reaches the network).
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-mathis-templates-kinds-browser.js
 *      (Chromium at PW_CHROMIUM or /opt/pw-browsers/chromium; skips when
 *       playwright is missing). ONLY=<words> runs the sections whose names
 *       hold them; SHOTS=<dir> saves pictures of the cards, over stand-in data.
 *
 *  1. T8, Turf: the Construction Schedule open with its template menu, the
 *     page's "Save as template" sent and held while Mathis deletes another
 *     template (typed, red): both kept; the page's menus drop Mathis's
 *     delete once the console's message reaches it, its own template still
 *     listed and then saved. Undo opens a restore card; confirmed, the page
 *     lists the template again.
 *  2. T8, Turf: the Scale of Economy tab, an entry the page sent from Cost
 *     Tracking held while Mathis deletes another entry: both kept; the tab
 *     drops Mathis's delete and still shows its own entry, then saves it.
 *  3. Turf: Mathis saves a job's schedule as a template (green, no money, no
 *     dates) while the page's delete of another template is on its way: both
 *     stand; the page's menus list Mathis's template.
 *  4. T8, Kiewit Mansio: the same page holds a template of its own and the
 *     delete of a Scale of Economy entry while Mathis saves a template and
 *     deletes another entry: all four stand.
 *  5. Who is offered the tools: a Turf level 2 none of them; a Kiewit Mansio
 *     level 2 the template ones and not the Scale of Economy one; a floating
 *     panel on a page that reads only orders and Scale of Economy entries
 *     again (Paving's) the Scale of Economy delete and no template tool; one
 *     cached from before its listener none.
 *
 * Company MATHTPLB; invented names; every row it stores is deleted at the end.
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

process.env.JWT_SECRET = 'mathis-templates-browser-secret';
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
const DIV_OF = { 'Turf Management': 'Turf Management', 'Kiewit Mansio': 'Kiewit Mansio' };
function standIn(words) {
  let m;
  if ((m = /^delete the (.+?) construction template in (Turf Management|Kiewit Mansio)/i.exec(words))) return { tool: 'propose_schedule_template_delete', input: { division: DIV_OF[m[2]], template: m[1] } };
  if ((m = /^save the (.+?) schedule in (Turf Management|Kiewit Mansio) as a construction template named (.+?)\s*$/i.exec(words))) {
    return { tool: 'propose_schedule_template', input: { division: DIV_OF[m[2]], job: m[1], name: m[3] } };
  }
  if ((m = /^delete the (.+?) entry from the Scale of Economy in (Turf Management|Kiewit Mansio|Paving)/i.exec(words))) return { tool: 'propose_scale_entry_delete', input: { division: m[2], entry: m[1] } };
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
const CO = 'MATHTPLB';
const DIVS = ['turf', 'paving', 'kiewit', 'mansio'];
const PEOPLE = {
  'lee.a':  { name: 'Lee A.',  roles: { turf: 'admin', paving: 'admin', mansio: 'admin' } },
  'kim.l2': { name: 'Kim L.',  roles: { turf: 'level2', mansio: 'level2' } },
};
const IDS = {}, TOKENS = {};
const PAGES = {
  turf:   { file: 'tracker.html', prefix: 'fct_', label: 'Turf Management' },
  mansio: { file: 'kiewit-mansio.html', prefix: 'fct_mansio_', label: 'Kiewit Mansio' },
};
const TKEY = d => PAGES[d].prefix + 'conschedule_templates';
const SKEY = d => PAGES[d].prefix + 'scale_manual';
const JOB = 'g8bjob';
const task = (id, description, o) => Object.assign({ id, kind: 'task', status: 'In Progress', priority: 'Medium', start: '2026-04-01', end: '2026-04-04', duration: '',
  sched: 'seq', schedRef: '', offField: false, code: '', subcode: '', description, deliverable: '', pct: 20 }, o || {});
const SCHED = () => ({ v: 1, header: { heading: '', projectTitle: 'Hillview Park', pm: '', company: '', date: '' },
  rows: [{ id: 'd1', kind: 'divider', description: 'Prep' }, task('a1', 'Strip sod'), task('a2', 'Rough grade', { sched: 'par', schedRef: 'a1', start: '', end: '', duration: '3' }),
    { id: 'm1', kind: 'milestone', status: 'Complete', start: '2026-04-09', offField: false, code: '', subcode: '', description: 'Base approved', deliverable: '', deps: ['a2'] }] });
const tTask = (tid, description) => ({ kind: 'task', status: 'Not Yet Started', priority: 'High', start: '', end: '', duration: '2', sched: 'seq',
  tid, schedRef: '', offField: false, code: '', subcode: '', description, deliverable: '', pct: 0 });
const TPLS = () => [{ id: 'tA', name: 'Base Sod Plan', rows: [tTask('x1', 'Strip sod')] }, { id: 'tB', name: 'Drainage First', rows: [tTask('y1', 'Trench')] }];
const entry = (id, label, cc, sc, run, total) => ({ id, label, cost_code: cc, sub_code: sc, run_qty: run, total_cost: total, labor_hrs: 20, equip_hrs: 5,
  bid_qty: run, bid_unit_cost: 0, created_at: '2026-12-01' });
const SCALES = () => [entry('s1', 'Sod install', '2100', '05', 1200, 36000), entry('s2', 'Drain tile', '3300', '10', 500, 9000)];
const LISTS = () => ({ employees: [], equipment: [], suppliers: [], field_types: ['Soccer'], job_classes: [], infill_types: [], cost_codes: [], _crm_lists_seeded: true });

async function cleanUp() {
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM record_tombstones WHERE company_code = $1', [CO]);
  await q('DELETE FROM record_tombstone_rejects WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM scale_manual_entries WHERE company_code = $1', [CO]).catch(() => {});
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
const tplNames = async d => ((await getKey(TKEY(d))) || []).map(t => t.name);
const scaleLabels = async d => ((await getKey(SKEY(d))) || []).map(e => e.label);

async function setUp() {
  await cleanUp();
  await q('INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, $2, $3)', [CO, 'Fieldline Templates Browser Co', DIVS]);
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
  for (const d of Object.keys(PAGES)) {
    const P = PAGES[d];
    await putKey(P.prefix + 'project_' + JOB, { id: JOB, 'project-name': 'Hillview Park', 'job-number': 'HV-101', status: 'In Progress', bidItems: [] });
    await putKey(P.prefix + 'projects_index', { ids: [JOB], _ts: 1000 });
    await putKey(P.prefix + 'lists', LISTS());
    await putKey(P.prefix + 'conschedule_' + JOB, SCHED());
    await putKey(TKEY(d), TPLS());
    await putKey(SKEY(d), SCALES());
  }
}

// ── The server: the repository's pages, and the handlers in-process ────────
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
  if (p === '/float-old.html') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(floatPage('turf', null)); }
  if (p === '/float-paving.html') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(floatPage('paving', ['po', 'scale'])); }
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
// A job page (build 8), its template and Scale of Economy writes logged and,
// on tab.hold(), kept waiting until released (route.continue: the real
// handler answers them then).
async function openJobPage(ctx, user, d) {
  const page = await newPage(ctx, user, { division: d });
  const tab = { page, d, log: [], held: null };
  const watched = [TKEY(d), SKEY(d)];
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
    if (watched.includes(key) && e.m !== 'GET' && tab.held) { e.held = true; await tab.held.promise; }
    try {
      const resp = await route.fetch();
      e.status = resp.status();
      e.answer = await resp.json().catch(() => null);
      await route.fulfill({ response: resp });
    } catch (err) { e.status = 0; e.err = err.message; await route.abort().catch(() => {}); }
  });
  tab.hold = () => { let release; const promise = new Promise(r => { release = r; }); tab.held = { promise, release: () => { tab.held = null; release(); } }; };
  await page.goto((await BASE) + '/' + PAGES[d].file);
  await page.waitForFunction(() => typeof _projectsLoaded !== 'undefined' && _projectsLoaded
    && typeof _listsLoaded !== 'undefined' && _listsLoaded, null, { timeout: 45000 });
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
const opsOf = e => { try { return (JSON.parse(e.body).ops || []).map(o => o.op); } catch { return []; } };
const lines = tab => tab.page.evaluate(() => [...document.querySelectorAll('#job-notices .job-notice')].map(l => l.textContent.replace(/×$/, '').trim()));
const saveError = tab => tab.page.evaluate(() => {
  const b = document.getElementById('save-error-banner');
  return b && b.style.display !== 'none' ? (document.getElementById('save-error-msg') || {}).textContent || '' : '';
});

// The Construction Schedule of the job, its template menus drawn.
async function openSchedule(tab) {
  await tab.page.evaluate(() => schedulesSwitchTab('construction'));
  await tab.page.evaluate(id => _csLoadJob(id), JOB);
  await tab.page.waitForSelector('button[onclick*="_csSaveAsTemplate"]', { timeout: 15000 });
  await sleep(300); await quiet(tab);
}
const menuNames = (tab, id = 'cs-tmpl-apply') => tab.page.$$eval(`#${id} option`, os => os.filter(o => o.value).map(o => o.textContent));
// A template menu pressed, as a person opens it (the native list itself is
// not drawn in a headless browser).
async function pressMenu(tab, id = 'cs-tmpl-apply') {
  await tab.page.locator('#' + id).dispatchEvent('mousedown');
  await sleep(300); await quiet(tab);
}
async function saveAsTemplate(tab, name) {
  tab.page.answer = d => (d.type() === 'prompt' ? d.accept(name) : d.accept());
  await tab.page.click('button[onclick*="_csSaveAsTemplate"]');
}
async function deleteTemplate(tab, name) {
  tab.page.answer = d => d.accept();
  const id = await tab.page.$$eval('#cs-tmpl-delete option', (os, n) => (os.find(o => o.textContent === n) || {}).value, name);
  await tab.page.selectOption('#cs-tmpl-delete', id);
}
// The Scale of Economy tab.
async function openScale(tab) {
  await tab.page.evaluate(() => analyticsSwitchTab('scale'));
  await sleep(300); await quiet(tab);
}
const pageEntries = tab => tab.page.evaluate(() => scaleManualEntries.map(e => e.label));
// An entry sent from Cost Tracking's "send to Scale of Economy" pop-up.
async function sendEntry(tab, label, cc, sc) {
  await tab.page.evaluate(({ label, cc, sc }) => {
    const btn = document.createElement('button');
    btn.id = 'g8-send-src'; btn.textContent = 'send'; btn.style.cssText = 'position:fixed;top:120px;left:20px';
    document.body.appendChild(btn);
    _soeSendFromCT(btn, cc, sc, 300, 4500, 30, 8, 300, 15);
    document.getElementById('soe-send-label').value = label;
  }, { label, cc, sc });
  await tab.page.locator('#soe-send-pop button', { hasText: 'Send' }).click();
  await tab.page.evaluate(() => { const b = document.getElementById('g8-send-src'); if (b) b.remove(); });
}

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
const G8_TOOL = /^propose_(schedule_template|scale_entry)/;
const MONEY_OR_DATE = /\$|\b\d{1,2}\/\d{1,2}\/\d{2,4}\b|\b20\d\d-\d\d-\d\d\b/;

const ONLY = (process.env.ONLY || '').split(',').map(x => x.trim()).filter(Boolean);
async function section(name, fn) {
  if (ONLY.length && !ONLY.some(o => name.includes(o))) return;
  console.log('\n══════════ ' + name + ' ══════════');
  try { await fn(); }
  catch (e) { ok(name + ' ran to the end', false, (e.stack || e.message).split('\n').slice(0, 6).join(' | ')); }
}
async function twoPages(d) {
  await seed();
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 950 }, deviceScaleFactor: 1 });
  const T = await openJobPage(ctx, 'lee.a', d);
  const C = await openConsole(ctx, 'lee.a');
  return { ctx, T, C };
}
async function clean(tab, C, what) {
  ok(`${what}: no save banner, no line, no script error on either page`, (await saveError(tab)) === '' && !(await lines(tab)).length
    && tab.page.errors.length === 0 && C.errors.length === 0, [await saveError(tab), await lines(tab), tab.page.errors, C.errors]);
}

// ── 1. The template menu open, the page's template held, Mathis deletes another ──
async function templateMenu() {
  const { ctx, T, C } = await twoPages('turf');
  await openSchedule(T);
  await pressMenu(T);
  ok('(setup) the page\'s template menu lists both stored templates', J(await menuNames(T)) === J(['Base Sod Plan', 'Drainage First']), await menuNames(T));
  T.hold();
  await saveAsTemplate(T, 'Page Plan');
  await until(() => writesOf(T, TKEY('turf')).length >= 1, 6000);
  ok('(setup) the page\'s "Save as template" is sent (one add) and waiting', writesOf(T, TKEY('turf')).length === 1 && J(opsOf(writesOf(T, TKEY('turf'))[0])) === '["add"]'
    && writesOf(T, TKEY('turf'))[0].status === undefined, writesOf(T, TKEY('turf')).map(e => [e.status, e.body]));
  await ask(C, 'delete the Drainage First construction template in Turf Management');
  let card = await waitCard(C, c => c.status === 'proposed');
  ok('the console\'s card: red, asking for the template\'s name, its tasks counted, no money and no dates', card && card.status === 'proposed' && card.typed
    && /Drainage First/.test(card.typed.label || card.text) && hue(card.confirmBg) === 'red' && /1 task/.test(card.text) && !MONEY_OR_DATE.test(card.text),
  card && [card.typed, card.confirmBg, card.text]);
  await shot(C, 'g8-template-delete-card');
  const wrong = await (async () => {
    const loc = C.locator(SEL).last();
    await loc.locator('[data-k="typed"]').fill('Base Sod Plan');
    return loc.locator('[data-k="confirm"]').isDisabled();
  })();
  ok('  another template\'s name typed: Delete stays off', wrong === true);
  card = await confirmCard(C, 'Drainage First');
  ok('typed and confirmed while the page\'s template waits: done', card && card.status === 'done', card && [card.status, card.res, card.err]);
  ok('  stored: Mathis\'s delete; the page\'s template not yet', J(await tplNames('turf')) === J(['Base Sod Plan']), await tplNames('turf'));
  // The console's message reaches the page (the same browser): the menus read again.
  const seen = await until(async () => { const n = await menuNames(T); return !n.includes('Drainage First') && n; }, 8000);
  ok('the page\'s menus drop Drainage First without a reload, its own template still listed', seen && J(seen) === J(['Base Sod Plan', 'Page Plan'])
    && J(await menuNames(T, 'cs-tmpl-delete')) === J(['Base Sod Plan', 'Page Plan']), seen || await menuNames(T));
  T.held.release();
  await quiet(T);
  ok('released: both stored (Page Plan from the page, Drainage First gone by Mathis)', J(await tplNames('turf')) === J(['Base Sod Plan', 'Page Plan']), await tplNames('turf'));
  ok('  the page\'s write answered ok', writesOf(T, TKEY('turf'))[0].status === 200 && writesOf(T, TKEY('turf'))[0].answer.results[0].status === 'ok', writesOf(T, TKEY('turf'))[0].answer);
  await clean(T, C, 'the template menu');

  // Undo: a restore card, nothing to type; confirmed, the page lists it again.
  const done = C.locator(SEL).last();
  ok('the done card offers Undo', await done.locator('[data-k="undo"]').count() === 1);
  await done.locator('[data-k="undo"]').click();
  const u = await waitCard(C, c => c.status === 'proposed' && c.count >= 2, 10000);
  ok('Undo opens a restore card under it, green, nothing to type', u && u.status === 'proposed' && !u.typed && hue(u.confirmBg) === 'green' && /Drainage First/.test(u.text), u && [u.title, u.typed, u.confirmBg]);
  await shot(C, 'g8-template-restore-card');
  const ud = await confirmCard(C);
  ok('  confirmed: done, the template back where it was', ud && ud.status === 'done' && J(await tplNames('turf')) === J(['Base Sod Plan', 'Drainage First', 'Page Plan']),
    [ud && ud.status, await tplNames('turf')]);
  const back = await until(async () => { const n = await menuNames(T); return n.includes('Drainage First') && n; }, 8000);
  ok('  the page lists it again without a reload', back && J(back) === J(['Base Sod Plan', 'Drainage First', 'Page Plan']), back || await menuNames(T));
  await clean(T, C, 'the Undo');
  await ctx.close();
}

// ── 2. The Scale of Economy tab, the page's entry held, Mathis deletes another ──
async function scaleTab() {
  const { ctx, T, C } = await twoPages('turf');
  await openScale(T);
  ok('(setup) the tab shows both stored entries', J((await pageEntries(T)).slice().sort()) === J(['Drain tile', 'Sod install']), await pageEntries(T));
  T.hold();
  await sendEntry(T, 'Edging', '5100', '02');
  await until(() => writesOf(T, SKEY('turf')).length >= 1, 6000);
  ok('(setup) the entry sent from Cost Tracking is on its way (one add) and waiting', writesOf(T, SKEY('turf')).length === 1 && J(opsOf(writesOf(T, SKEY('turf'))[0])) === '["add"]',
    writesOf(T, SKEY('turf')).map(e => [e.status, e.body]));
  await ask(C, 'delete the Drain tile entry from the Scale of Economy in Turf Management');
  let card = await waitCard(C, c => c.status === 'proposed');
  const row = k => ((card && card.rows) || []).find(r => r.k === k) || {};
  ok('the console\'s card: red, asking for the label, its cost code and figures shown', card && card.typed && /Drain tile/.test(card.typed.label || card.text)
    && hue(card.confirmBg) === 'red' && /3300/.test(card.text) && /\$9,000\.00/.test(card.text) && /\$18\.00/.test(card.text), card && [card.rows, card.confirmBg]);
  await shot(C, 'g8-scale-delete-card');
  card = await confirmCard(C, 'drain tile');
  ok('typed (any case) and confirmed while the page\'s entry waits: done', card && card.status === 'done', card && [card.status, card.res, card.err, row('Label')]);
  const seen = await until(async () => { const l = await pageEntries(T); return !l.includes('Drain tile') && l; }, 8000);
  ok('the tab drops Drain tile without a reload, its own entry still shown', seen && J(seen.slice().sort()) === J(['Edging', 'Sod install']), seen || await pageEntries(T));
  T.held.release();
  await quiet(T);
  ok('released: both stored (Edging from the page, at the end; Drain tile gone by Mathis)', J(await scaleLabels('turf')) === J(['Sod install', 'Edging']), await scaleLabels('turf'));
  ok('  the tab still shows the same two', J((await pageEntries(T)).slice().sort()) === J(['Edging', 'Sod install']), await pageEntries(T));
  await clean(T, C, 'the Scale of Economy tab');
  await ctx.close();
}

// ── 3. Mathis saves a template while the page's delete of another is on its way ──
async function templateAdd() {
  const { ctx, T, C } = await twoPages('turf');
  await openSchedule(T);
  await pressMenu(T);
  T.hold();
  await deleteTemplate(T, 'Base Sod Plan');
  await until(() => writesOf(T, TKEY('turf')).length >= 1, 6000);
  ok('(setup) the page\'s delete is sent (one remove) and waiting', writesOf(T, TKEY('turf')).length === 1 && J(opsOf(writesOf(T, TKEY('turf'))[0])) === '["remove"]',
    writesOf(T, TKEY('turf')).map(e => [e.status, e.body]));
  await ask(C, 'save the Hillview Park schedule in Turf Management as a construction template named Spring Sod Plan');
  let card = await waitCard(C, c => c.status === 'proposed');
  ok('the console\'s card: green, the template, its tasks, the job, no money and no dates', card && card.status === 'proposed' && !card.typed && hue(card.confirmBg) === 'green'
    && /Spring Sod Plan/.test(card.text) && /2 tasks, 1 milestone, 1 section divider/.test(card.text) && /Hillview Park \(HV-101\)/.test(card.text) && !MONEY_OR_DATE.test(card.text),
  card && [card.rows, card.confirmBg, card.text]);
  await shot(C, 'g8-template-add-card');
  card = await confirmCard(C);
  ok('confirmed while the page\'s delete waits: done', card && card.status === 'done' && /Saved Spring Sod Plan/.test(card.res || ''), card && [card.status, card.res, card.err]);
  const seen = await until(async () => { const n = await menuNames(T); return n.includes('Spring Sod Plan') && n; }, 8000);
  ok('the page\'s menus list Mathis\'s template without a reload, its own delete still applied', seen && J(seen) === J(['Drainage First', 'Spring Sod Plan']), seen || await menuNames(T));
  T.held.release();
  await quiet(T);
  ok('released: both stand (Base Sod Plan deleted by the page, Spring Sod Plan saved by Mathis)', J(await tplNames('turf')) === J(['Drainage First', 'Spring Sod Plan']), await tplNames('turf'));
  const made = ((await getKey(TKEY('turf'))) || []).find(t => t.name === 'Spring Sod Plan') || {};
  ok('  the template\'s rows carry no dates, the link kept (tid and schedRef)', (made.rows || []).length === 4 && made.rows.every(r => !r.start && !r.end)
    && made.rows[2].schedRef === 'a1' && made.rows[1].tid === 'a1', made.rows);
  await clean(T, C, 'the template saved');
  await ctx.close();
}

// ── 4. A Kiewit Mansio page ─────────────────────────────────────────────────
async function mansio() {
  const { ctx, T, C } = await twoPages('mansio');
  await openSchedule(T);
  await pressMenu(T);
  T.hold();
  await saveAsTemplate(T, 'Mansio Page Plan');
  await until(() => writesOf(T, TKEY('mansio')).length >= 1, 6000);
  await ask(C, 'save the Hillview Park schedule in Kiewit Mansio as a construction template named Mansio Chat Plan');
  let card = await waitCard(C, c => c.status === 'proposed');
  ok('Kiewit Mansio: a green template card', card && card.status === 'proposed' && hue(card.confirmBg) === 'green' && /Mansio Chat Plan/.test(card.text), card && card.text);
  card = await confirmCard(C);
  ok('  confirmed while the page\'s template waits: done', card && card.status === 'done', card && [card.status, card.res, card.err]);
  const seen = await until(async () => { const n = await menuNames(T); return n.includes('Mansio Chat Plan') && n; }, 8000);
  ok('  the page\'s menu lists both its own and Mathis\'s', seen && seen.includes('Mansio Page Plan'), seen || await menuNames(T));
  T.held.release();
  await quiet(T);
  ok('  released: both stored', J((await tplNames('mansio')).slice().sort()) === J(['Base Sod Plan', 'Drainage First', 'Mansio Chat Plan', 'Mansio Page Plan']), await tplNames('mansio'));
  ok('  Turf\'s templates untouched', J(await tplNames('turf')) === J(['Base Sod Plan', 'Drainage First']), await tplNames('turf'));

  await openScale(T);
  T.hold();
  T.page.answer = d => d.accept();
  const before = writesOf(T, SKEY('mansio')).length;
  await T.page.evaluate(() => _soeDeleteManual('s1'));
  await until(() => writesOf(T, SKEY('mansio')).length > before, 6000);
  ok('(setup) the page\'s delete of Sod install is sent (one remove) and waiting', J(opsOf(writesOf(T, SKEY('mansio'))[before] || {})) === '["remove"]');
  await ask(C, 'delete the Drain tile entry from the Scale of Economy in Kiewit Mansio');
  card = await waitCard(C, c => c.status === 'proposed');
  ok('Kiewit Mansio: a red entry card', card && card.typed && hue(card.confirmBg) === 'red', card && [card.typed, card.confirmBg]);
  card = await confirmCard(C, 'Drain tile');
  ok('  typed and confirmed while the page\'s delete waits: done', card && card.status === 'done', card && [card.status, card.res, card.err]);
  const gone = await until(async () => { const l = await pageEntries(T); return !l.includes('Drain tile') && l; }, 8000);
  ok('  the tab drops Drain tile, its own delete still applied', gone && J(gone) === J([]), gone || await pageEntries(T));
  T.held.release();
  await quiet(T);
  ok('  released: both deletes stand', J(await scaleLabels('mansio')) === J([]) && J(await scaleLabels('turf')) === J(['Sod install', 'Drain tile']),
    [await scaleLabels('mansio'), await scaleLabels('turf')]);
  ok('  the page\'s delete answered ok', writesOf(T, SKEY('mansio'))[before].status === 200 && writesOf(T, SKEY('mansio'))[before].answer.results[0].status === 'ok',
    writesOf(T, SKEY('mansio'))[before].answer);
  await clean(T, C, 'Kiewit Mansio');
  await ctx.close();
}

// ── 5. Who is offered these tools ───────────────────────────────────────────
async function offered() {
  await seed();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const C2 = await openConsole(ctx, 'kim.l2');
  await ask(C2, 'delete the Drainage First construction template in Turf Management');
  ok('a Turf level 2 asking for a Turf template\'s delete: the template tools only for the division it may change (Kiewit Mansio)',
    !offeredLast().some(n => /scale_entry/.test(n)) && (await cardInfo(C2) || {}).status !== 'proposed', offeredLast());
  await ask(C2, 'delete the Drain tile entry from the Scale of Economy in Turf Management');
  ok('  …a Scale of Economy delete: none of these tools', !offeredLast().some(n => G8_TOOL.test(n)), offeredLast());
  await ask(C2, 'delete the Drainage First construction template in Kiewit Mansio');
  const k = await waitCard(C2, c => c.status === 'proposed', 6000);
  ok('a Kiewit Mansio level 2: offered the template delete, and its card drawn', offeredLast().includes('propose_schedule_template_delete') && k && k.status === 'proposed', [offeredLast(), k && k.status]);
  const C = await openConsole(ctx, 'lee.a');
  for (const [file, label, want, not] of [
    ['/float-old.html', 'a floating panel on a page cached from before its listener (no list of what it reads again)', [], ['propose_scale_entry_delete', 'propose_schedule_template_delete']],
    ['/float-paving.html', 'a floating panel on a page that reads orders and the Scale of Economy again (Paving\'s)', ['propose_scale_entry_delete'], ['propose_schedule_template_delete']]]) {
    const P = await newPage(ctx, 'lee.a', { division: 'paving' });
    await P.goto((await BASE) + file);
    await P.waitForFunction(() => window.Mathis && typeof window.Mathis.ask === 'function', null, { timeout: 15000 });
    await ask(P, 'delete the Drain tile entry from the Scale of Economy in Paving');
    const scaleOffered = offeredLast();
    await ask(P, 'delete the Drainage First construction template in Turf Management');
    const tplOffered = offeredLast();
    ok(`${label}: ${want.length ? want.join(', ') + ' only' : 'none of these tools'}`, want.every(n => scaleOffered.includes(n)) && not.every(n => !scaleOffered.includes(n) && !tplOffered.includes(n)),
      [scaleOffered, tplOffered]);
    await P.close();
  }
  await ask(C, 'delete the Drain tile entry from the Scale of Economy in Turf Management');
  ok('the console at admin: offered the Scale of Economy delete', offeredLast().includes('propose_scale_entry_delete'), offeredLast());
  await ctx.close();
}

(async () => {
  let launched = false;
  try {
    await setUp();
    browser = await chromium.launch({ headless: true, executablePath: CHROME });
    launched = true;
    model = standIn;
    await section('1. T8: the template menu open, the page\'s template held while Mathis deletes another; Undo', templateMenu);
    await section('2. T8: the Scale of Economy tab, the page\'s entry held while Mathis deletes another', scaleTab);
    await section('3. Mathis saves a template while the page\'s delete of another is on its way', templateAdd);
    await section('4. T8: a Kiewit Mansio page', mansio);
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
