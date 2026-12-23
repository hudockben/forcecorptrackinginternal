#!/usr/bin/env node
'use strict';
/**
 * Mathis's crew Scheduler cards (PR 7E G3) beside the Scheduler page open on
 * the same board, in a real browser, over the real handlers and a real
 * Postgres: the Mathis console (mathis.html) and scheduler.html (build 1, this
 * checkout) in one browser, the console driven by a stand-in model (the SDK
 * replaced in-process; nothing reaches the network).
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-mathis-sched-kinds-browser.js
 *      (Chromium at PW_CHROMIUM or /opt/pw-browsers/chromium; skips when
 *       playwright is missing). ONLY=<words> runs the sections whose names
 *       hold them; SHOTS=<dir> saves pictures of the cards, over stand-in data.
 *
 *  1. T8: the board open, Mathis books a person on a job (a green card, no
 *     money): the page shows the booking once the console's message reaches
 *     it, without a reload; Mathis's delete (red, typed) takes it off the
 *     page the same way.
 *  2. T8: the page's own booking unsaved (its save held) while Mathis books
 *     another person that day: the page waits for its save, then reads the
 *     board again; both bookings stand, on the page and stored.
 *  3. T8: Mathis makes a crew at level 3: the page's saved crews list it.
 *  4. Who is offered these tools: a Scheduler level 1 none; a level 2 the
 *     booking tools and no crew tool; a floating panel cached from before its
 *     listener none; one on a page that reads bookings again and not crews
 *     the booking tools only.
 *
 * Company MATHSCHB; invented names; every row it stores is deleted at the end.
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

const { Pool, types } = require('pg');
types.setTypeParser(1082, v => v);
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'mathis-sched-browser-secret';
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

// A typed day ("1/14/2027") as the card reads it.
const isoOf = s => { const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s); return m ? `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}` : s; };
// The words typed pick the proposal.
function standIn(words) {
  let m;
  if ((m = /^book (.+?) on (Test Job \d+)(?: cost code (\d+))? on (\d+\/\d+\/\d+)\s*$/i.exec(words))) {
    return { tool: 'propose_sched_booking', input: Object.assign({ resource: m[1], job: m[2], date: isoOf(m[4]) }, m[3] ? { cost_code: m[3] } : {}) };
  }
  if ((m = /^delete (.+?)'s booking on (\d+\/\d+\/\d+)\s*$/i.exec(words))) return { tool: 'propose_sched_booking_delete', input: { resource: m[1], date: isoOf(m[2]) } };
  if ((m = /^make a crew called (.+?) with (.+?)\s*$/i.exec(words))) return { tool: 'propose_sched_crew', input: { name: m[1], members: m[2].split(/, | and /) } };
  if ((m = /^delete the (.+?) crew\s*$/i.exec(words))) return { tool: 'propose_sched_crew_delete', input: { crew: m[1] } };
  return null;
}

const jwt = require('jsonwebtoken');
const officeTime = require(path.join(ROOT, 'api/lib/report-schedule-time.js'));
const HANDLERS = {
  '/api/ai/mathis':          require(path.join(ROOT, 'api/ai/mathis.js')),
  '/api/ai/mathis-actions':  require(path.join(ROOT, 'api/ai/mathis-actions.js')),
  '/api/ai/mathis-module':   require(path.join(ROOT, 'api/ai/mathis-module.js')),
  '/api/scheduler/board':    require(path.join(ROOT, 'api/scheduler/board.js')),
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
const CO = 'MATHSCHB';
const PEOPLE = {
  'sched.lead': { name: 'Lead S.', roles: { scheduler: 'level3' } },
  'sched.two':  { name: 'Two S.',  roles: { scheduler: 'level2' } },
  'sched.one':  { name: 'One S.',  roles: { scheduler: 'level1' } },
};
const IDS = {}, TOKENS = {};
const AK = 'fct_scheduler_assignments';
const CK = 'fct_scheduler_crews';
const CREW = ['Pat Example', 'Sam Sample', 'Lee Sample'];
// Two days on: inside the week the board opens on, whatever the hour.
const TODAY = officeTime.localDate(new Date(), 'America/New_York');
const addDays = (ds, n) => { const d = new Date(ds + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const DAY = addDays(TODAY, 2);
const md = ds => { const [y, m, d] = ds.split('-').map(Number); return `${m}/${d}/${y}`; };
const JOB = (id, name, number, items) => ({ id, 'project-name': name, 'job-number': number, status: 'In Progress',
  bidItems: items.map(([cost, unitCost]) => ({ cost_code: cost, sub_code: '01', description: `Item ${cost}`, quantity: 1000, unit: 'SF', unit_cost: unitCost })) });

async function cleanUp() {
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM blob_write_leases WHERE key LIKE $1', [CO + ':%']).catch(() => {});
  for (const t of ['record_tombstones', 'record_tombstone_rejects', 'timesheet_entries', 'employees', 'equipment_list']) {
    await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]).catch(() => {});
  }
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
const storedOn = async (date, resource) => (((await getKey(AK)) || {}).assignments || {})[date]?.filter(b => !resource || b.resource === resource) || [];

async function setUp() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Fieldline Scheduler Browser Co', '{turf,scheduler}')", [CO]);
  for (const [username, p] of Object.entries(PEOPLE)) {
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
                         VALUES ($1, $2, 'x', 'level1', $3, false) RETURNING id`, [username, CO, J(p.roles)]))[0].id;
    IDS[username] = id;
    TOKENS[username] = jwt.sign({ userId: id, username, name: p.name, companyCode: CO, role: 'level1', divisionRoles: p.roles }, process.env.JWT_SECRET);
  }
  for (const [i, name] of CREW.entries()) await q('INSERT INTO employees (company_code, name, sort_order) VALUES ($1, $2, $3)', [CO, name, i]);
  await q("INSERT INTO equipment_list (company_code, name, unit_cost, sort_order, active) VALUES ($1, 'Test Loader 10', 125, 0, TRUE)", [CO]);
}
async function seed() {
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM record_tombstones WHERE company_code = $1', [CO]);
  await putKey('fct_projects_index', { ids: ['tj100'], _ts: 1 });
  await putKey('fct_project_tj100', JOB('tj100', 'Test Job 100', 'TJ-100', [['100', 7], ['200', 9]]));
  await putKey('fct_off_scheduler', { people: {} });
  await putKey(AK, { version: 1, assignments: {}, siteTimes: {} });
  await putKey(CK, { version: 1, crews: [{ id: 'cS1', name: 'Test Crew South', members: [{ name: 'Lee Sample', kind: 'emp' }] }] });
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
      res.writeHead(p === '/api/ai/mathis-library' ? 403 : 200, { 'Content-Type': 'application/json' });
      return res.end(J(p === '/api/ai/mathis-library' ? { error: 'No library for this login.' } : { ok: true }));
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
  if (p === '/float-old.html') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(floatPage('scheduler', null)); }
  if (p === '/float-bookings.html') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(floatPage('scheduler', ['sched-rows', 'sched-booking'])); }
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
async function newPage(ctx, user) {
  const page = await ctx.newPage();
  page.setDefaultTimeout(10000);
  page.errors = [];
  page.on('pageerror', e => page.errors.push('pageerror: ' + e.message));
  page.on('console', m => { if (m.type() === 'error' && !EXPECTED.test(m.text())) page.errors.push('console: ' + m.text()); });
  page.on('dialog', d => d.accept().catch(() => {}));
  await page.addInitScript(({ token, u }) => {
    localStorage.setItem('fct_token', token);
    localStorage.setItem('fct_user', JSON.stringify(u));
    localStorage.setItem('fct_mathis_scope_hint', 'done');
    localStorage.setItem('fct_division', 'scheduler');
    ['turf', 'scheduler', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
  }, { token: TOKENS[user], u: userFor(user) });
  return page;
}
async function openConsole(ctx, user) {
  const page = await newPage(ctx, user);
  await page.goto((await BASE) + '/mathis.html');
  await page.waitForFunction(() => window.Mathis && typeof window.Mathis.ask === 'function', null, { timeout: 15000 });
  await page.waitForTimeout(300);
  return page;
}
// The Scheduler page, its writes of the bookings logged and, on tab.hold(),
// kept waiting until released (route.continue: the real handler answers them then).
async function openBoard(ctx, user) {
  const page = await newPage(ctx, user);
  const tab = { page, log: [], held: null };
  await page.addInitScript(() => {
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 60000 ? 0 : every(fn, ms, ...rest));
  });
  await page.route('**/api/**', async route => {
    const rq = route.request();
    const u = new URL(rq.url());
    const e = { m: rq.method(), path: decodeURIComponent(u.pathname), body: rq.postData() || '' };
    tab.log.push(e);
    if (e.path === '/api/data/' + AK && e.m !== 'GET' && tab.held) { e.held = true; await tab.held.promise; }
    try {
      const resp = await route.fetch();
      e.status = resp.status();
      await route.fulfill({ response: resp });
    } catch (err) { e.status = 0; e.err = err.message; await route.abort().catch(() => {}); }
  });
  tab.hold = () => { let release; const promise = new Promise(r => { release = r; }); tab.held = { promise, release: () => { tab.held = null; release(); } }; };
  await page.goto((await BASE) + '/scheduler.html');
  await page.waitForFunction(() => typeof state !== 'undefined' && state.board && Array.isArray(state.board.jobs), null, { timeout: 30000 });
  // The week from today, as a scheduler switches it (the board opens on one day).
  await page.evaluate(() => setBoardSpan('week'));
  await sleep(500);
  return tab;
}
const pageHas = (tab, id) => tab.page.evaluate(({ id, day }) => (state.assignments[day] || []).some(a => a.id === id), { id, day: DAY });
const pageDrawn = (tab, id) => tab.page.evaluate(id => Boolean(document.querySelector(`[data-aid="${CSS.escape(id)}"]`)), id);
const pageCrews = tab => tab.page.evaluate(() => (state.crews || []).map(c => c.name));
const reads = (tab, from) => tab.log.slice(from).filter(e => e.m === 'GET' && e.path === '/api/scheduler/board').length;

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
      status: el.dataset.status, text: el.textContent, title: txt('.mathis-card-title'), count: els.length,
      rows: [...el.querySelectorAll('.mathis-card-row')].map(r => ({ k: r.querySelector('.mathis-card-k').textContent, v: r.querySelector('.mathis-card-v').textContent })),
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
function hue(rgb) {
  const m = /rgba?\((\d+), (\d+), (\d+)/.exec(rgb || '');
  if (!m) return 'other';
  const [r, g, b] = m.slice(1).map(Number);
  if (g > r + 40 && g > b + 20) return 'green';
  if (r > g + 80 && r > b + 80) return 'red';
  if (r > 100 && b > 100 && g < Math.min(r, b) - 30) return 'purple';
  return 'other';
}
const offeredLast = () => ((sent[sent.length - 1] || {}).tools || []).map(t => t.name).filter(n => /^propose_/.test(n));
const G3_TOOL = /^propose_sched_(booking|time|crew)/;
const MONEY = /\$|\bbid\b|\brate\b|\bunit cost\b|\b7000\b|\b9000\b|\b125\b/i;

const ONLY = (process.env.ONLY || '').split(',').map(x => x.trim()).filter(Boolean);
async function section(name, fn) {
  if (ONLY.length && !ONLY.some(o => name.includes(o))) return;
  console.log('\n══════════ ' + name + ' ══════════');
  try { await fn(); }
  catch (e) { ok(name + ' ran to the end', false, (e.stack || e.message).split('\n').slice(0, 6).join(' | ')); }
}
async function twoPages(user) {
  await seed();
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 950 }, deviceScaleFactor: 1 });
  const T = await openBoard(ctx, user);
  const C = await openConsole(ctx, user);
  return { ctx, T, C };
}

async function bookAndDelete() {
  const { ctx, T, C } = await twoPages('sched.lead');
  ok('(setup) the board loaded with Test Job 100, nobody booked', await T.page.evaluate(() => state.board.jobs.some(j => j.name === 'Test Job 100')
    && !Object.values(state.assignments).some(l => l.length)), T.page.errors);
  await ask(C, `book Pat Example on Test Job 100 cost code 100 on ${md(DAY)}`);
  const c = await waitCard(C, x => x.status === 'proposed', 8000);
  ok('a booking card: the day, Pat Example, Test Job 100 (TJ-100), cost code 100', c && c.status === 'proposed'
    && c.rows.some(r => /Test Job 100 \(TJ-100\)/.test(r.v)) && c.rows.some(r => r.v === 'Pat Example') && c.rows.some(r => r.v === '100'), c && { rows: c.rows, err: c.err });
  ok('…green, nothing to type, no money anywhere on it', c && hue(c.confirmBg) === 'green' && !c.typed && !MONEY.test(c.text), c && [c.confirmBg, c.text]);
  await shot(C, 'g3-booking');
  const before = T.log.length;
  const d = await confirmCard(C);
  ok('confirmed: done', d && d.status === 'done', d && [d.status, d.err, d.res]);
  const stored = (await storedOn(DAY, 'Pat Example'))[0];
  ok('…stored', Boolean(stored) && stored.costCode === '100', await getKey(AK));
  const seen = stored ? await until(() => pageHas(T, stored.id), 10000) : false;
  ok('T8: the open board shows the booking without a reload (the fct-records message)', seen && reads(T, before) >= 1, [seen, reads(T, before)]);
  ok('…drawn on the board', stored ? await until(() => pageDrawn(T, stored.id), 4000) : false);
  ok('…and the page did not reload', await T.page.evaluate(() => performance.getEntriesByType('navigation').length === 1 && !window.__reloaded));
  await ask(C, `delete Pat Example's booking on ${md(DAY)}`);
  const del = await waitCard(C, x => x.status === 'proposed', 8000);
  ok('its delete: red, the person\'s name to type', del && del.status === 'proposed' && hue(del.confirmBg) === 'red' && Boolean(del.typed), del && [del.confirmBg, del.typed]);
  await shot(C, 'g3-booking-delete');
  const dd = await confirmCard(C, 'Pat Example');
  ok('…confirmed: taken off', dd && dd.status === 'done' && !(await storedOn(DAY, 'Pat Example')).length, dd && [dd.status, dd.err]);
  const gone = stored ? await until(async () => !(await pageHas(T, stored.id)), 10000) : false;
  ok('T8: the open board drops it without a reload', gone);
  await sleep(1500);
  ok('…and never puts it back (no save of the page brings it back)', !(await storedOn(DAY, 'Pat Example')).length && stored && !(await pageHas(T, stored.id)));
  ok('no page errors', !T.page.errors.length && !C.errors.length, T.page.errors.concat(C.errors));
  await ctx.close();
}

async function unsavedEdit() {
  const { ctx, T, C } = await twoPages('sched.lead');
  T.hold();
  const placed = await T.page.evaluate(day => addAssignmentSpan('Sam Sample', 'emp', jobById('turf', 'tj100'), '', [day]), DAY);
  ok('(setup) the page books Sam Sample; its save is held', placed === 1 && await until(() => T.log.some(e => e.held), 5000), placed);
  await ask(C, `book Pat Example on Test Job 100 on ${md(DAY)}`);
  const c = await waitCard(C, x => x.status === 'proposed', 8000);
  const d = c && c.status === 'proposed' ? await confirmCard(C) : null;
  ok('Mathis books Pat Example the same day while the page\'s save is out: done', d && d.status === 'done', d && [d.status, d.err]);
  await sleep(1500);
  ok('…the page waits for its own save (Sam still on it, Pat not read yet)', await T.page.evaluate(day => (state.assignments[day] || []).some(a => a.resource === 'Sam Sample'), DAY));
  T.held.release();
  const both = await until(() => T.page.evaluate(day => ['Sam Sample', 'Pat Example'].every(n => (state.assignments[day] || []).some(a => a.resource === n)), DAY), 12000);
  ok('released: the page reads the board again and shows both', both, await T.page.evaluate(day => state.assignments[day], DAY));
  await sleep(800);
  const st = (await storedOn(DAY)).map(b => b.resource).sort();
  ok('…both stored (the page\'s save kept Mathis\'s booking)', JSON.stringify(st) === JSON.stringify(['Pat Example', 'Sam Sample']), st);
  ok('no page errors', !T.page.errors.length, T.page.errors);
  await ctx.close();
}

async function crews() {
  const { ctx, T, C } = await twoPages('sched.lead');
  ok('(setup) the page lists Test Crew South', JSON.stringify(await pageCrews(T)) === '["Test Crew South"]', await pageCrews(T));
  await ask(C, 'make a crew called Test Crew North with Pat Example and Test Loader 10');
  const c = await waitCard(C, x => x.status === 'proposed', 8000);
  ok('a crew card: its name and members, green', c && c.status === 'proposed' && c.rows.some(r => r.v === 'Test Crew North')
    && c.rows.some(r => /Pat Example, Test Loader 10/.test(r.v)) && hue(c.confirmBg) === 'green' && !MONEY.test(c.text), c && [c.rows, c.confirmBg]);
  await shot(C, 'g3-crew');
  const d = c && c.status === 'proposed' ? await confirmCard(C) : null;
  ok('confirmed: done', d && d.status === 'done', d && [d.status, d.err]);
  const seen = await until(async () => (await pageCrews(T)).includes('Test Crew North'), 10000);
  ok('T8: the page\'s saved crews list it without a reload', seen, await pageCrews(T));
  await ask(C, 'delete the Test Crew South crew');
  const del = await waitCard(C, x => x.status === 'proposed', 8000);
  ok('a crew delete: red, the crew\'s name to type', del && hue(del.confirmBg) === 'red' && Boolean(del.typed), del && [del.confirmBg, del.typed]);
  await shot(C, 'g3-crew-delete');
  const dd = del ? await confirmCard(C, 'Test Crew South') : null;
  ok('…confirmed: the page drops it', dd && dd.status === 'done' && await until(async () => !(await pageCrews(T)).includes('Test Crew South'), 10000), await pageCrews(T));
  ok('no page errors', !T.page.errors.length, T.page.errors);
  await ctx.close();
}

async function offered() {
  await seed();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const C1 = await openConsole(ctx, 'sched.one');
  await ask(C1, `book Pat Example on Test Job 100 on ${md(DAY)}`);
  ok('a Scheduler level 1: none of these tools', !offeredLast().some(n => G3_TOOL.test(n)), offeredLast());
  const C2 = await openConsole(ctx, 'sched.two');
  await ask(C2, `book Pat Example on Test Job 100 on ${md(DAY)}`);
  ok('a Scheduler level 2: the booking tool', offeredLast().includes('propose_sched_booking'), offeredLast());
  await ask(C2, 'make a crew called Test Crew North with Pat Example');
  ok('…and no crew tool', !offeredLast().some(n => /crew/.test(n)), offeredLast());
  for (const [file, label, want, not] of [
    ['/float-old.html', 'a floating panel on a page cached from before its listener', [], ['propose_sched_booking', 'propose_sched_crew']],
    ['/float-bookings.html', 'a floating panel on a page that reads bookings again and not crews', ['propose_sched_booking'], ['propose_sched_crew']]]) {
    const P = await newPage(ctx, 'sched.lead');
    await P.goto((await BASE) + file);
    await P.waitForFunction(() => window.Mathis && typeof window.Mathis.ask === 'function', null, { timeout: 15000 });
    await ask(P, `book Pat Example on Test Job 100 on ${md(DAY)}`);
    const b = offeredLast();
    await ask(P, 'make a crew called Test Crew North with Pat Example');
    const c = offeredLast();
    ok(`${label}: ${want.length ? want.join(', ') + ' only' : 'none of these tools'}`, want.every(n => b.includes(n)) && not.every(n => !b.includes(n) && !c.includes(n)), [b, c]);
    await P.close();
  }
  const T = await openBoard(ctx, 'sched.lead');
  ok('the Scheduler page lists what it reads again: bookings and crews among them', await T.page.evaluate(() => ['sched-booking', 'crew'].every(k => window.FCT_RECORDS_LISTENS.includes(k))));
  await ctx.close();
}

(async () => {
  let launched = false;
  try {
    await setUp();
    browser = await chromium.launch({ headless: true, executablePath: CHROME });
    launched = true;
    model = standIn;
    await section('1. T8: Mathis books and takes off a booking while the board is open', bookAndDelete);
    await section('2. T8: the page\'s own booking unsaved while Mathis books another', unsavedEdit);
    await section('3. T8: Mathis makes and deletes a crew while the board is open', crews);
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
