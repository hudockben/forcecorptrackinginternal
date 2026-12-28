#!/usr/bin/env node
'use strict';
/**
 * Mathis's cards on the job cards' two lists (F0) beside a page open on a
 * job's card, in a real browser, over the real handlers and a real
 * Postgres: the Mathis console (mathis.html) and tracker.html or paving.html
 * (build 8, this checkout), the console driven by a stand-in model (the SDK
 * replaced in-process; nothing reaches the network).
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-mathis-card-lists-browser.js
 *      (Chromium at PW_CHROMIUM or /opt/pw-browsers/chromium; skips when
 *       playwright is missing). ONLY=<words> runs the sections whose names
 *      hold them; SHOTS=<dir> saves pictures of the cards, over stand-in data.
 *
 *  1. Turf, T8, a job's card: the page has changed the job's Scope of Work
 *     (its save not yet answered) while Mathis adds a scope to the Scope of
 *     Work list: the card is green, on Scope of Work; both stored; the job
 *     card's Scope of Work offers the new one once the lists message comes,
 *     without a reload, the page's own choice kept.
 *  2. Paving: Mathis takes a scope the job holds off the scopes of work:
 *     red, typed, saying the jobs keep it; the job keeps it, its card shows
 *     it "(not on the list)", still picked, and the page saves nothing for
 *     it.
 *  3. Turf: the job card's Field Type is Field Types: an add named as the
 *     job field types lands on Field Types and the card's Field Type offers
 *     it; a type taken off "the Field Type dropdown on the job card" (before
 *     F0 no delete was offered for these words) is Field Types' red delete,
 *     and the card shows it "(not on the list)".
 *  4. Who is offered the tools: the console at admin; not a level 2. A
 *     type taken off one job ("remove the Hybrid field type from the
 *     Pinwheel Park Field job") is that job's own box: no list delete is
 *     offered, so no red card comes, and Field Types keeps Hybrid.
 *  5. A level 2 tab whose login is moved to sales while it is open: its
 *     change of the job's Field Type or Scope of Work meets a Conflict (a
 *     colleague saved the job meanwhile) and is sent again on the fresh
 *     read, which is the sales level's. The server keeps the stored value
 *     and does not name it on such a read: the page says the person's value
 *     was not saved, and leaves it off its copy (before: no word at all,
 *     and the page went on showing the unsaved value).
 *
 * Fails on the code before F0 (e62aa17b): Mathis knew no Scope of Work list,
 * and opened no delete for the dropdown's words.
 *
 * Company MATHCLB; invented names; every row it stores is deleted at the end.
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

process.env.JWT_SECRET = 'mathis-card-lists-browser-secret';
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


// The words typed pick the proposal (the division named in them).
function standIn(words) {
  let m;
  const division = /\bPaving\b/.test(words) ? 'paving' : 'turf';
  if ((m = /^add (.+?) to the scopes? of work/i.exec(words))) return { tool: 'propose_list_entry', input: { division, list: 'scope_of_work', name: m[1] } };
  if ((m = /^remove (.+?) from the scopes? of work/i.exec(words))) return { tool: 'propose_list_entry_delete', input: { division, list: 'scope_of_work', entry: m[1] } };
  if ((m = /^add (.+?) to the job field types/i.exec(words))) return { tool: 'propose_list_entry', input: { division, list: 'field_types', name: m[1] } };
  if ((m = /^remove (.+?) from the Field Type dropdown on the job card/i.exec(words))) return { tool: 'propose_list_entry_delete', input: { division, list: 'field_types', entry: m[1] } };
  // A model that would take the job's own type off the list, were it offered the tool (section 4).
  if ((m = /^remove the (.+?) field type from the .+ job\b/i.exec(words))) return { tool: 'propose_list_entry_delete', input: { division, list: 'field_types', entry: m[1] } };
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
const CO = 'MATHCLB';
const DIVS = ['turf', 'paving', 'kiewit', 'mansio'];
const SOW = 'scope_of_work';
const PEOPLE = {
  'ivy.a':  { name: 'Ivy A.',  roles: { turf: 'admin', paving: 'admin' } },
  'rue.l2': { name: 'Rue L.',  roles: { turf: 'level2' } },
};
const IDS = {}, TOKENS = {};
const JOB = 'cljob';
const P = { turf: { page: 'tracker.html', job: 'fct_project_' + JOB, index: 'fct_projects_index', lists: 'fct_lists' },
  paving: { page: 'paving.html', job: 'fct_paving_project_' + JOB, index: 'fct_paving_projects_index', lists: 'fct_paving_lists' } };
const LISTS = () => ({
  employees: [{ name: 'Ann Bell', job_class: 'Laborer', non_prevailing_rate: 30, prevailing_rate: 50 }],
  equipment: [{ name: 'Loader 9', unit_cost: 60 }],
  suppliers: [{ name: 'Acme Supply', state: 'PA' }],
  field_types: ['Natural', 'Synthetic', 'Hybrid'], [SOW]: ['Tear Out and Replace', 'Full Conversion', 'Resurface'],
  job_classes: ['Laborer'], infill_types: [], cost_codes: [{ value: '100', description: 'Base' }],
  _crm_lists_seeded: true,
});

async function cleanUp() {
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM record_tombstones WHERE company_code = $1', [CO]);
  await q('DELETE FROM record_tombstone_rejects WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM employees WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM equipment_list WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM suppliers WHERE company_code = $1', [CO]).catch(() => {});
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
const stored = async d => (await getKey(P[d].lists)) || {};

async function setUp() {
  await cleanUp();
  await q('INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, $2, $3)', [CO, 'Pinwheel Card Lists Browser Co', DIVS]);
  for (const [username, p] of Object.entries(PEOPLE)) {
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
                         VALUES ($1, $2, 'x', 'level1', $3, false) RETURNING id`, [username, CO, J(p.roles)]))[0].id;
    IDS[username] = id;
    TOKENS[username] = jwt.sign({ userId: id, username, name: p.name, companyCode: CO, role: 'level1', divisionRoles: p.roles }, process.env.JWT_SECRET);
  }
}
async function seed(job) {
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM record_tombstones WHERE company_code = $1', [CO]);
  for (const d of ['turf', 'paving']) {
    await putKey(P[d].job, Object.assign({ id: JOB, 'project-name': 'Pinwheel Park Field', 'job-number': '26-888', status: 'In Progress',
      'field-type': 'Hybrid', 'scope-of-work': 'Resurface', scope: 'Resurface the infield', sqft: '52000', bidItems: [] }, job || {}));
    await putKey(P[d].index, { ids: [JOB], _ts: 1000 });
    await putKey(P[d].lists, LISTS());
  }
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
// The division's page (tracker.html or paving.html), its writes logged and,
// on tab.hold(test), the writes `test` picks kept waiting until released
// (route.continue: the real handler answers them then).
async function openPage(ctx, user, d) {
  const page = await newPage(ctx, user, { division: d });
  const tab = { page, log: [], held: null, d };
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
    if (e.m !== 'GET' && tab.held && tab.held.test(e)) await tab.held.promise;
    try {
      const resp = await route.fetch();
      e.status = resp.status();
      e.answer = await resp.json().catch(() => null);
      await route.fulfill({ response: resp });
    } catch (err) { e.status = 0; e.err = err.message; await route.abort().catch(() => {}); }
  });
  tab.hold = test => { let release; const promise = new Promise(r => { release = r; }); tab.held = { test, promise, release: () => { tab.held = null; release(); } }; };
  await page.goto((await BASE) + '/' + P[d].page);
  await page.waitForFunction(() => typeof _projectsLoaded !== 'undefined' && _projectsLoaded
    && typeof _listsLoaded !== 'undefined' && _listsLoaded, null, { timeout: 45000 });
  await quiet(tab);
  return tab;
}
async function quiet(tab, ms = 800) {
  let last = -1;
  await until(async () => {
    const n = tab.log.length, open = tab.log.some(e => e.status === undefined && !(tab.held && tab.held.test(e)));
    const done = n === last && !open; last = n; if (!done) await sleep(ms); return done;
  }, 60000);
}
const lines = tab => tab.page.evaluate(() => [...document.querySelectorAll('#job-notices .job-notice')].map(l => l.textContent.replace(/×$/, '').trim()));
const saveError = tab => tab.page.evaluate(() => {
  const b = document.getElementById('save-error-banner');
  return b && b.style.display !== 'none' ? (document.getElementById('save-error-msg') || {}).textContent || '' : '';
});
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
const LIST_TOOL = /^propose_list_entry/;
// The job card's two boxes (Project Details).
const BOX = { ft: `select[data-field-type-job="${JOB}"]`, sow: `select[data-scope-of-work-job="${JOB}"]` };
const optionsOf = (tab, box) => tab.page.evaluate(s => { const el = document.querySelector(s); return el ? [...el.options].map(o => o.textContent) : null; }, BOX[box]);
const chosenOf = (tab, box) => tab.page.evaluate(s => { const el = document.querySelector(s); return el ? el.value : null; }, BOX[box]);
async function openJobCard(tab) {
  await tab.page.evaluate(id => goToProject(id), JOB);
  await tab.page.evaluate(id => { const c = document.getElementById('pcard-' + id); if (c && !c.classList.contains('expanded')) toggleCard(id); }, JOB);
  await tab.page.waitForSelector(BOX.sow, { timeout: 10000 });
}
const jobWrites = tab => tab.log.filter(e => e.key === P[tab.d].job && e.m !== 'GET');
const SOW0 = ['Tear Out and Replace', 'Full Conversion', 'Resurface'];

const ONLY = (process.env.ONLY || '').split(',').map(x => x.trim()).filter(Boolean);
async function section(name, fn) {
  if (ONLY.length && !ONLY.some(o => name.includes(o))) return;
  console.log('\n══════════ ' + name + ' ══════════');
  try { await fn(); }
  catch (e) { ok(name + ' ran to the end', false, (e.stack || e.message).split('\n').slice(0, 6).join(' | ')); }
}
async function twoPages(d, job) {
  await seed(job);
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 950 }, deviceScaleFactor: 1 });
  const T = await openPage(ctx, 'ivy.a', d);
  const C = await openConsole(ctx, 'ivy.a');
  return { ctx, T, C };
}
async function clean(tab, C, what) {
  ok(`${what}: no save banner, no script error on either page`, (await saveError(tab)) === '' && tab.page.errors.length === 0 && C.errors.length === 0,
    [await saveError(tab), tab.page.errors, C.errors]);
}
const rowOf = (card, k) => (card && card.rows.find(r => r.k === k) || {}).v;


// ── 1. Turf: a job's card, while Mathis adds a scope of work ───────────────
async function addScope() {
  const { ctx, T, C } = await twoPages('turf');
  await openJobCard(T);
  ok('(setup) the job card\'s Scope of Work offers the three scopes, Resurface picked', J(await optionsOf(T, 'sow')) === J(['— Select —'].concat(SOW0))
    && await chosenOf(T, 'sow') === 'Resurface', await optionsOf(T, 'sow'));
  T.hold(e => e.key === P.turf.job);
  await T.page.selectOption(BOX.sow, 'Full Conversion');
  await T.page.evaluate(() => document.activeElement && document.activeElement.blur());
  await until(() => jobWrites(T).length >= 1, 8000);
  ok('(setup) the page\'s save of the job\'s new Scope of Work is sent and waiting', jobWrites(T).length === 1 && jobWrites(T)[0].status === undefined, jobWrites(T).map(e => e.status));
  await ask(C, 'add Comet Resurface to the scope of work in Turf Management');
  let card = await waitCard(C, c => c.status === 'proposed');
  ok('the console\'s card: on the Scope of Work, green', card && card.status === 'proposed'
    && card.title === 'Add to Scope of Work · Comet Resurface' && rowOf(card, 'List') === 'Scope of Work' && /Comet Resurface/.test(rowOf(card, 'Scope of work') || '')
    && hue(card.confirmBg) === 'green' && !card.typed, card && [card.title, card.rows, card.confirmBg]);
  ok('  it says the job cards\' Scope of Work will offer it; no dollar amount', card && /Job cards' Scope of Work in Turf Management will offer it/.test(card.text) && !/\$/.test(card.text), card && card.text);
  await shot(C, 'f0-scope-of-work-add-card');
  card = await confirmCard(C);
  ok('confirmed while the page\'s job save waits: done', card && card.status === 'done', card && [card.status, card.res, card.err]);
  ok('  stored: last on Turf\'s Scope of Work, Field Types untouched', J((await stored('turf'))[SOW]) === J(SOW0.concat(['Comet Resurface']))
    && J((await stored('turf')).field_types) === J(['Natural', 'Synthetic', 'Hybrid']), await stored('turf'));
  const seen = await until(async () => { const o = await optionsOf(T, 'sow'); return o && o.includes('Comet Resurface') && o; }, 8000);
  ok('the job card\'s Scope of Work offers Comet Resurface without a reload, the page\'s own choice (Full Conversion) kept', seen && await chosenOf(T, 'sow') === 'Full Conversion',
    [seen, await chosenOf(T, 'sow')]);
  T.held.release();
  await quiet(T);
  await until(async () => ((await getKey(P.turf.job)) || {})['scope-of-work'] === 'Full Conversion', 8000);
  ok('released: both stored (the job\'s Scope of Work from the page, the scope from Mathis)', ((await getKey(P.turf.job)) || {})['scope-of-work'] === 'Full Conversion'
    && ((await stored('turf'))[SOW] || []).includes('Comet Resurface'), [await getKey(P.turf.job), (await stored('turf'))[SOW]]);
  ok('  the job\'s Project Scope / Description untouched', ((await getKey(P.turf.job)) || {}).scope === 'Resurface the infield');
  ok('  the page\'s job save answered ok, and it says nothing went wrong', jobWrites(T).every(e => e.status === 200) && !(await lines(T)).length, [jobWrites(T).map(e => e.status), await lines(T)]);
  await clean(T, C, 'a job\'s card in Turf');
  await ctx.close();
}

// ── 2. Paving: a scope the job holds, taken off the list ───────────────────
async function deleteScope() {
  const { ctx, T, C } = await twoPages('paving');
  await openJobCard(T);
  ok('(setup) the Paving job\'s Scope of Work is Resurface', await chosenOf(T, 'sow') === 'Resurface', await optionsOf(T, 'sow'));
  const before = jobWrites(T).length;
  const asked = sent.length;
  await ask(C, 'remove Resurface from the scopes of work in Paving');
  const first = (sent[asked] || {}).tools || [];
  ok('the delete tool is offered to these words (before F0: no tool)', first.some(t => t.name === 'propose_list_entry_delete'), first.map(t => t.name).filter(n => /^propose_/.test(n)));
  let card = await waitCard(C, c => c.status === 'proposed');
  ok('a red card on its own, on the Scope of Work, asking for the scope\'s name', card && card.status === 'proposed' && card.title === 'Delete from Scope of Work · Resurface'
    && card.typed && hue(card.confirmBg) === 'red', card && [card.title, card.typed, card.confirmBg]);
  const stays = card && (card.secs.find(s => s.key === 'stays') || {}).items;
  ok('  it says the jobs keep it, shown "(not on the list)"', stays && stays.some(t => /Jobs whose Scope of Work is Resurface keep it; their job card shows it as "Resurface \(not on the list\)"/.test(t)),
    stays || (card && card.secs));
  await shot(C, 'f0-scope-of-work-delete-card');
  card = await confirmCard(C, 'Resurface');
  ok('typed and confirmed: done', card && card.status === 'done', card && [card.status, card.res, card.err]);
  ok('  stored: off Paving\'s Scope of Work, Turf\'s untouched; the job keeps Resurface', !((await stored('paving'))[SOW] || []).includes('Resurface')
    && J((await stored('turf'))[SOW]) === J(SOW0) && ((await getKey(P.paving.job)) || {})['scope-of-work'] === 'Resurface',
  [(await stored('paving'))[SOW], await getKey(P.paving.job)]);
  const marked = await until(async () => { const o = await optionsOf(T, 'sow'); return o && o.includes('Resurface (not on the list)') && o; }, 8000);
  ok('the job card shows "Resurface (not on the list)", still picked, without a reload', marked && await chosenOf(T, 'sow') === 'Resurface', [marked, await chosenOf(T, 'sow')]);
  await quiet(T);
  ok('  and the page saves nothing for the job (drawing changes nothing)', jobWrites(T).length === before && ((await getKey(P.paving.job)) || {})['scope-of-work'] === 'Resurface',
    jobWrites(T).length - before);
  await clean(T, C, 'a scope a Paving job holds');
  await ctx.close();
}

// ── 3. Turf: the job card's Field Type is Field Types ───────────────────────
async function fieldType() {
  const { ctx, T, C } = await twoPages('turf');
  await openJobCard(T);
  ok('(setup) the job card\'s Field Type offers Field Types, Hybrid picked', J(await optionsOf(T, 'ft')) === J(['— Select —', 'Natural', 'Synthetic', 'Hybrid'])
    && await chosenOf(T, 'ft') === 'Hybrid', await optionsOf(T, 'ft'));
  await ask(C, 'add Gopher Polo to the job field types in Turf Management');
  let card = await waitCard(C, c => c.status === 'proposed');
  ok('"the job field types": a green card on Field Types, saying the job cards\' Field Type will offer it', card && card.title === 'Add to Field Types · Gopher Polo'
    && hue(card.confirmBg) === 'green' && /the job cards' Field Type on pages opened since the 22 December update/.test(card.text), card && [card.title, card.text]);
  card = await confirmCard(C);
  const seen = await until(async () => { const o = await optionsOf(T, 'ft'); return o && o.includes('Gopher Polo') && o; }, 8000);
  ok('(guard) confirmed: on Field Types, and the job card\'s Field Type offers it without a reload', card && card.status === 'done'
    && ((await stored('turf')).field_types || []).includes('Gopher Polo') && seen, [card && card.status, seen]);
  const before = jobWrites(T).length;
  const asked = sent.length;
  await ask(C, 'Remove Hybrid from the Field Type dropdown on the job card in Turf Management');
  const first = (sent[asked] || {}).tools || [];
  ok('the delete tool is offered to "the Field Type dropdown on the job card" (before F0: not)', first.some(t => t.name === 'propose_list_entry_delete'),
    first.map(t => t.name).filter(n => /^propose_/.test(n)));
  card = await waitCard(C, c => c.status === 'proposed');
  const stays = card && (card.secs.find(s => s.key === 'stays') || {}).items;
  ok('a red card on Field Types, typed, saying the jobs and Daily Tracking rows keep it', card && card.title === 'Delete from Field Types · Hybrid' && card.typed
    && hue(card.confirmBg) === 'red' && stays && stays.some(t => /^Jobs and Daily Tracking rows whose Field Type is Hybrid keep it; job cards on pages opened since the 22 December update show it as "Hybrid \(not on the list\)"$/.test(t)),
  card && [card.title, card.typed, stays]);
  await shot(C, 'f0-field-type-delete-card');
  card = await confirmCard(C, 'Hybrid');
  const marked = await until(async () => { const o = await optionsOf(T, 'ft'); return o && o.includes('Hybrid (not on the list)') && o; }, 8000);
  ok('confirmed: off Field Types; the job keeps Hybrid, its card shows "Hybrid (not on the list)", still picked', card && card.status === 'done'
    && !((await stored('turf')).field_types || []).includes('Hybrid') && ((await getKey(P.turf.job)) || {})['field-type'] === 'Hybrid' && marked
    && await chosenOf(T, 'ft') === 'Hybrid', [card && card.status, marked]);
  await quiet(T);
  ok('  and the page saves nothing for the job', jobWrites(T).length === before, jobWrites(T).length - before);
  await clean(T, C, 'the job card\'s Field Type');
  await ctx.close();
}

// ── 4. Who is offered these tools ───────────────────────────────────────────
async function offered() {
  await seed();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const C = await openConsole(ctx, 'ivy.a');
  await ask(C, 'add Comet Resurface to the scope of work in Turf Management');
  ok('the console, at admin: offered the pick-list tools', offeredLast().includes('propose_list_entry'), offeredLast());
  const card = await waitCard(C, c => c.status === 'proposed');
  ok('  and its card drawn', card && /Comet Resurface/.test(card.text), card && card.text);
  const C2 = await openConsole(await browser.newContext(), 'rue.l2');
  await ask(C2, 'add Comet Resurface to the scope of work in Turf Management');
  ok('(guard) the console at level 2: none of these tools', !offeredLast().some(n => LIST_TOOL.test(n)), offeredLast());
  ok('(guard)   nothing written', J((await stored('turf'))[SOW]) === J(SOW0), (await stored('turf'))[SOW]);
  // One job's own Field Type taken off it: never a delete from Field Types.
  const asked = sent.length;
  await ask(C, 'remove the Hybrid field type from the Pinwheel Park Field job in Turf Management');
  const first = ((sent[asked] || {}).tools || []).map(t => t.name).filter(n => /^propose_/.test(n));
  ok('"remove the Hybrid field type from the Pinwheel Park Field job": no list delete offered (before: propose_list_entry_delete)',
    first.length > 0 && !first.includes('propose_list_entry_delete'), first);
  await sleep(800);
  const red = await cardInfo(C);
  ok('  no red delete card, and Field Types keeps Hybrid', !(red && /Delete from Field Types/.test(red.title || ''))
    && ((await stored('turf')).field_types || []).includes('Hybrid'), red && red.title);
  await ctx.close();
}

// ── 5. A level 2 tab moved to sales: a Field Type change after a Conflict ──
async function movedDown() {
  for (const [box, value, was] of [['field-type', 'Synthetic', 'Hybrid'], ['scope-of-work', 'Full Conversion', 'Resurface']]) {
    await seed();
    await q('UPDATE users SET division_roles = $1 WHERE id = $2', [J(PEOPLE['rue.l2'].roles), IDS['rue.l2']]);
    const ctx = await browser.newContext({ viewport: { width: 1400, height: 950 } });
    const T = await openPage(ctx, 'rue.l2', 'turf');
    // The login is moved down while the tab stays open.
    await q('UPDATE users SET division_roles = $1 WHERE id = $2', [J({ turf: 'sales' }), IDS['rue.l2']]);
    T.hold(e => e.key === P.turf.job && e.m !== 'GET');
    await T.page.evaluate(([id, f, v]) => updateProjectField(id, f, v), [JOB, box, value]);
    await until(() => jobWrites(T).length > 0, 6000);
    // A colleague saves the job meanwhile: its version moves.
    const cur = await getKey(P.turf.job);
    await q('UPDATE app_data SET value = $2::jsonb, updated_at = clock_timestamp() WHERE key = $1', [CO + ':' + P.turf.job, J(Object.assign({}, cur, { notes: 'colleague note' }))]);
    T.held.release();
    await sleep(2500); await quiet(T);
    await sleep(1500); await quiet(T);
    const ws = jobWrites(T).map(e => ({ status: e.status, err: e.answer && e.answer.error, kept: e.answer && e.answer.kept }));
    const s = (await getKey(P.turf.job)) || {};
    const said = (await lines(T)).concat([await saveError(T)]).filter(Boolean);
    const copy = await T.page.evaluate(([id, f]) => { const p = getProj(id); return p ? (p[f] === undefined ? null : p[f]) : 'none'; }, [JOB, box]);
    // Re-applied on the fresh (sales) read: nothing of the person's is left to send, or what is left lands.
    ok(`(setup) ${box}: the save met a Conflict, and nothing after it was refused`, ws.length >= 1 && ws[0].status === 409 && ws.slice(1).every(w => w.status === 200), ws);
    ok(`${box}: the job keeps ${was} and the colleague's note`, s[box] === was && s.notes === 'colleague note', [s[box], s.notes]);
    ok(`${box}: the page says the person's ${value} was not saved, as the level cannot change it (before: nothing said)`,
      said.some(x => new RegExp(`${value}.*was not saved, as your level in this division cannot change it now`).test(x)), said);
    ok(`${box}: the page's copy no longer holds the unsaved ${value} (before: it did, after the next poll too)`, copy !== value, copy);
    ok(`${box}: no script error`, T.page.errors.length === 0, T.page.errors);
    await ctx.close();
  }
  await q('UPDATE users SET division_roles = $1 WHERE id = $2', [J(PEOPLE['rue.l2'].roles), IDS['rue.l2']]);
}

(async () => {
  let launched = false;
  try {
    await setUp();
    browser = await chromium.launch({ headless: true, executablePath: CHROME });
    launched = true;
    model = standIn;
    await section('1. Turf, T8: a job card\'s Scope of Work changed while Mathis adds a scope of work', addScope);
    await section('2. Paving: Mathis takes a scope the job holds off the list', deleteScope);
    await section('3. Turf: the job card\'s Field Type is Field Types', fieldType);
    await section('4. Who is offered these tools', offered);
    await section('5. A level 2 tab moved to sales: its Field Type or Scope of Work change after a Conflict', movedDown);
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
