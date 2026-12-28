#!/usr/bin/env node
'use strict';
/**
 * Mathis's new job, archive and restore cards and its bonus-figure cards
 * (PR 4 G5) beside an open job page, in a real browser, over the real
 * handlers and a real Postgres: the Mathis console (mathis.html) and a job
 * page (build 8, this checkout) in one browser, the console driven by a
 * stand-in model (the SDK replaced in-process; nothing reaches the network).
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-mathis-job-lifecycle-browser.js
 *      (Chromium at PW_CHROMIUM or /opt/pw-browsers/chromium; skips when
 *       playwright is missing). ONLY=<words> runs the sections whose names
 *       hold them; SHOTS=<dir> saves pictures of the cards, over stand-in data.
 *
 *  - On tracker.html, paving.html, kiewit-pinetree.html and kiewit-mansio.html
 *    with Financials open: the bonus overhead changed from the console is
 *    shown without a reload (the 'fin-settings' records message read by
 *    _finLoadBonus), and nothing is saved by the page; a save of the page's
 *    own Share still out (held) while Mathis changes the Target: the page
 *    keeps its Share on screen, its save meets Conflict and puts only the
 *    Share on Mathis's figures, and both stand, stored and shown.
 *  - On tracker.html: a new job from the console (no Undo, its card saying
 *    how it is taken off) listed on the open page; an archive taking it off
 *    the list into Archived jobs; its Undo bringing it back.
 *  - A Turf level 2: none of these tools.
 *
 * Company MATHJLB; invented names and round figures; every row it stores is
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

process.env.JWT_SECRET = 'mathis-job-lifecycle-browser-secret';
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
const DIV_RE = '(Turf Management|Paving|Kiewit Pinetree|Kiewit Mansio)';
function standIn(words) {
  let m;
  if ((m = new RegExp(`^set the bonus (overhead|target|share) to (\\d+)% in ${DIV_RE}\\s*$`, 'i').exec(words))) {
    return { tool: 'propose_bonus_figures', input: { division: m[3], [m[1].toLowerCase()]: m[2] + '%' } };
  }
  if ((m = new RegExp(`^create a new job in ${DIV_RE} called (.+?), job number (\\S+)\\s*$`, 'i').exec(words))) {
    return { tool: 'propose_job_create', input: { division: m[1], project_name: m[2], job_number: m[3] } };
  }
  if ((m = /^archive the (.+?) job\s*$/i.exec(words))) return { tool: 'propose_job_archive', input: { job: m[1] } };
  if ((m = /^restore the (.+?) job\s*$/i.exec(words))) return { tool: 'propose_job_restore', input: { job: m[1] } };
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
// The same figures whatever their keys' order (JSONB keeps its own).
const canon = v => (v && typeof v === 'object' && !Array.isArray(v) ? Object.keys(v).sort().reduce((o, k) => { o[k] = canon(v[k]); return o; }, {}) : v);
const sameFig = (a, b) => J(canon(a)) === J(canon(b));
async function until(fn, ms = 8000, step = 100) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await sleep(step); }
}

// ── The company ─────────────────────────────────────────────────────────────
const CO = 'MATHJLB';
const DIVS = ['turf', 'paving', 'kiewit', 'mansio'];
const PEOPLE = {
  'lee.a':  { name: 'Lee A.',  roles: { turf: 'admin', paving: 'admin', kiewit: 'admin', mansio: 'admin' } },
  'tom.t2': { name: 'Tom T.',  roles: { turf: 'level2' } },
};
const IDS = {}, TOKENS = {};
const PAGES = {
  turf:   { file: 'tracker.html', prefix: 'fct_', label: 'Turf Management' },
  paving: { file: 'paving.html', prefix: 'fct_paving_', label: 'Paving' },
  kiewit: { file: 'kiewit-pinetree.html', prefix: 'fct_kiewit_', label: 'Kiewit Pinetree' },
  mansio: { file: 'kiewit-mansio.html', prefix: 'fct_mansio_', label: 'Kiewit Mansio' },
};
const JOB = 'g5bjob';
const JKEY = (d, id = JOB) => PAGES[d].prefix + 'project_' + id;
const FKEY = d => PAGES[d].prefix + 'fin_settings';
const JOBREC = () => ({ id: JOB, 'project-name': 'Willow Bend Fields', 'job-number': 'WB-404', status: 'In Progress', client: 'Brookside Parks',
  'contract-value': '100000', invoices: [{ id: 'i1', number: '1001', date: '2026-11-01', amount: '20000' }],
  bidItems: [{ id: 'b1', cost_code: '2100', sub_code: '05', description: 'Sod install', quantity: '1000', unit: 'SF', unit_cost: '3' }] });
const LISTS = () => ({ employees: [{ name: 'Pat Rowe' }], equipment: [], suppliers: [], field_types: ['Soccer'], scope_of_work: [], job_classes: [], infill_types: [],
  cost_codes: [], _crm_lists_seeded: true });
const BONUS = () => ({ overhead: 6, target: 15, share: 50 });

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

async function setUp() {
  await cleanUp();
  await q('INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, $2, $3)', [CO, 'Fieldline Lifecycle Browser Co', DIVS]);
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
    await putKey(P.prefix + 'projects_index', d === 'turf' ? { ids: [JOB], archived: [], _ts: 1000 } : { ids: [JOB], _ts: 1000 });
    await putKey(P.prefix + 'lists', LISTS());
    await putKey(FKEY(d), BONUS());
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
// ── A job page: its writes logged and, on tab.hold(), the bonus figures' save held ──
async function openJobPage(ctx, user, d) {
  const page = await newPage(ctx, user, { division: d });
  const tab = { page, d, log: [], held: null };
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
    if (key === FKEY(d) && e.m !== 'GET' && tab.held) { e.held = true; await tab.held.promise; }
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
  await page.waitForFunction(id => Boolean(getProj(id)), JOB, { timeout: 20000 });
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
const finWrites = tab => tab.log.filter(e => (e.key === FKEY(tab.d) || e.keys.split(',').includes(FKEY(tab.d))) && e.m !== 'GET');
const finReads = tab => tab.log.filter(e => (e.key === FKEY(tab.d) || e.keys.split(',').includes(FKEY(tab.d))) && e.m === 'GET').length;
const jobWrites = tab => tab.log.filter(e => /_project_|_projects_index$/.test(e.key) && e.m !== 'GET');
// What the Financials tab shows of the figures: its boxes, and the page's copy.
const shownBonus = tab => tab.page.evaluate(() => {
  const box = k => { const b = document.getElementById('fin-bonus-' + k); return b ? Number(b.value) : null; };
  return { boxes: { overhead: box('overhead'), target: box('target'), share: box('share') }, copy: Object.assign({}, finBonus), fromServer: _finBonusFromServer };
});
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
async function openFinancials(tab) {
  await tab.page.evaluate(() => analyticsSwitchTab('financials'));
  await tab.page.waitForFunction(() => _finBonusFromServer === true && Boolean(document.getElementById('fin-bonus-overhead')), null, { timeout: 20000 });
  await quiet(tab);
}

// ── 1. The Financials tab open while Mathis changes the bonus figures ───────
async function financials(d) {
  await seed();
  const label = PAGES[d].label;
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 950 }, deviceScaleFactor: 1 });
  const T = await openJobPage(ctx, 'lee.a', d);
  await openFinancials(T);
  const C = await openConsole(ctx, 'lee.a');
  ok(`(setup) ${PAGES[d].file} lists 'fin-settings' among the records it reads again; the tab shows 6, 15 and 50`, (await T.page.evaluate(() => window.FCT_RECORDS_LISTENS || [])).includes('fin-settings')
    && sameFig((await shownBonus(T)).boxes, BONUS()), await shownBonus(T));
  const w0 = finWrites(T).length;
  const r0 = finReads(T);
  await ask(C, `set the bonus overhead to 8% in ${label}`);
  let card = await waitCard(C, c => c.status === 'proposed');
  ok('the console\'s card: green, Division and Overhead %, no typed box', card && card.status === 'proposed' && !card.typed && hue(card.confirmBg) === 'green'
    && J(card.rows.map(r => r.k)) === J(['Division', 'Overhead %']) && /6%/.test(card.text) && /8%/.test(card.text), card && [card.rows, card.confirmBg]);
  await shot(C, `g5-${d}-bonus-card`);
  card = await confirmCard(C);
  ok('  confirmed: done; stored 8, 15, 50', card && card.status === 'done' && sameFig(await getKey(FKEY(d)), { overhead: 8, target: 15, share: 50 }), card && [card.status, card.res, card.err]);
  ok('  the open Financials tab shows Overhead 8 without a reload (the fin-settings message)', await until(async () => (await shownBonus(T)).boxes.overhead === 8, 15000), await shownBonus(T));
  await sleep(1000);
  ok('  …it read the figures, and saved nothing (a read never saves)', finReads(T) - r0 >= 1 && finWrites(T).length === w0, [finReads(T) - r0, finWrites(T).length - w0]);

  // A save of the page's own waiting (held) while Mathis changes another figure: both stand.
  T.hold();
  // Typed into the Share box and left: the page's own save, sent at once.
  await T.page.evaluate(() => { const el = document.getElementById('fin-bonus-share'); el.value = '40'; finSetBonus('share', el.value, el); });
  await until(() => finWrites(T).some(e => e.held), 6000);
  const waiting = finWrites(T).some(e => e.held && e.status === undefined);
  await ask(C, `set the bonus target to 12% in ${label}`);
  card = await waitCard(C, c => c.status === 'proposed' && /12%/.test(c.text));
  card = await confirmCard(C);
  ok('the page\'s save of Share 40 sent and waiting, Mathis\'s Target card confirmed: done, stored target 12 and share 50', waiting && card && card.status === 'done'
    && sameFig(await getKey(FKEY(d)), { overhead: 8, target: 12, share: 50 }), card && [card.status, card.err, await getKey(FKEY(d))]);
  await sleep(800);
  ok('  …the page holds its change: Share 40 on screen, not read over', (await shownBonus(T)).boxes.share === 40, await shownBonus(T));
  T.held.release();
  await quiet(T);
  const both = await until(async () => sameFig(await getKey(FKEY(d)), { overhead: 8, target: 12, share: 40 }), 15000);
  ok('released: the page\'s save met Conflict and put only its Share on Mathis\'s figures: 8, 12 and 40 stored', both, await getKey(FKEY(d)));
  ok('  the tab shows Target 12 (Mathis\'s) and its own Share 40', await until(async () => { const s = await shownBonus(T); return s.boxes.target === 12 && s.boxes.share === 40; }, 15000),
    await shownBonus(T));
  await clean(T, C, label);
  await ctx.close();
}

// ── 2. tracker.html: a new job, its archive and its restore, from the console ──
async function jobs() {
  await seed();
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 950 }, deviceScaleFactor: 1 });
  const T = await openJobPage(ctx, 'lee.a', 'turf');
  const C = await openConsole(ctx, 'lee.a');
  const w0 = jobWrites(T).length;
  await ask(C, 'create a new job in Turf Management called Birch Lane Park, job number BL-500');
  let card = await waitCard(C, c => c.status === 'proposed');
  ok('the create card: green, Job and Division, no typed box; says how to take it off (no Undo)', card && card.status === 'proposed' && !card.typed && hue(card.confirmBg) === 'green'
    && J(card.rows.map(r => r.k)) === J(['Job', 'Division']) && /delete it on the Projects tab/.test(card.text), card && [card.rows, card.text]);
  await shot(C, 'g5-turf-create-card');
  card = await confirmCard(C);
  ok('  confirmed: done, no Undo button', card && card.status === 'done' && await C.locator(SEL).last().locator('[data-k="undo"]').count() === 0, card && [card.status, card.err]);
  const made = await until(() => T.page.evaluate(() => projectsList.some(p => p['project-name'] === 'Birch Lane Park')), 15000);
  ok('  the open page lists Birch Lane Park without a reload, and saved nothing', made && jobWrites(T).length === w0, [made, jobWrites(T).length - w0]);
  await ask(C, 'archive the Willow Bend Fields job');
  card = await waitCard(C, c => c.status === 'proposed' && /Archived/.test(c.text));
  ok('the archive card: green, Job, Division and State', card && hue(card.confirmBg) === 'green' && J(card.rows.map(r => r.k)) === J(['Job', 'Division', 'State']), card && card.rows);
  await shot(C, 'g5-turf-archive-card');
  card = await confirmCard(C);
  ok('  confirmed: done; stored archived', card && card.status === 'done' && (await getKey(JKEY('turf'))).archived === true, card && [card.status, card.err]);
  ok('  the open page takes it off its job list, into Archived jobs, saving nothing', await until(() => T.page.evaluate(id => !projectsList.some(p => p.id === id)
    && archivedProjects.some(p => p.id === id), JOB), 15000) && jobWrites(T).length === w0, await T.page.evaluate(() => [projectsList.map(p => p.id), archivedProjects.map(p => p.id)]));
  const done = C.locator(SEL).last();
  ok('the done archive card offers Undo', await done.locator('[data-k="undo"]').count() === 1);
  await done.locator('[data-k="undo"]').click();
  const u = await waitCard(C, c => c.status === 'proposed', 10000);
  ok('Undo opens a restore card, green', u && u.status === 'proposed' && hue(u.confirmBg) === 'green' && /On the job list/.test(u.text), u && [u.title, u.rows]);
  const ud = await confirmCard(C);
  ok('  confirmed: back on the job list, stored and on the open page', ud && ud.status === 'done' && (await getKey(JKEY('turf'))).archived === false
    && await until(() => T.page.evaluate(id => projectsList.some(p => p.id === id), JOB), 15000), [ud && ud.status, ud && ud.err]);
  await clean(T, C, 'the create, the archive and its Undo');
  await ctx.close();
}

// ── 3. A level 2 console: none of these tools ───────────────────────────────
async function offered() {
  await seed();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const L2 = await openConsole(ctx, 'tom.t2');
  await ask(L2, 'set the bonus overhead to 8% in Turf Management');
  const a = offeredLast();
  await ask(L2, 'archive the Willow Bend Fields job');
  const b = offeredLast();
  const have = ['propose_bonus_figures', 'propose_job_archive'].every(n => require(path.join(ROOT, 'api/lib/mathis-actions/registry.js')).ROW_TOOLS.some(t => t.name === n));
  ok('a Turf level 2 asking for the bonus figures or an archive: none of these tools (each one a level 3 has), no card', have
    && !a.concat(b).some(n => /^propose_(?:bonus_figures|job_create|job_archive|job_restore)$/.test(n))
    && (await cardInfo(L2) || {}).status !== 'proposed' && L2.errors.length === 0, [a, b]);
  await ctx.close();
}

(async () => {
  let launched = false;
  try {
    await setUp();
    browser = await chromium.launch({ headless: true, executablePath: CHROME });
    launched = true;
    model = standIn;
    await section('1. tracker.html: the Financials tab reads Mathis\'s bonus figures; a waiting save keeps them', () => financials('turf'));
    await section('2. paving.html: the same', () => financials('paving'));
    await section('3. kiewit-pinetree.html: the same', () => financials('kiewit'));
    await section('4. kiewit-mansio.html: the same', () => financials('mansio'));
    await section('5. tracker.html: a new job, an archive and its Undo from the console', jobs);
    await section('6. Who is offered these tools', offered);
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
