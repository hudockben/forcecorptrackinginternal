#!/usr/bin/env node
'use strict';
/**
 * Mathis's CRM cards (PR 5 G7) beside the CRM tabs that are open on the same
 * records, in a real browser, over the real handlers and a real Postgres:
 * the Mathis console (mathis.html), tracker.html's CRM tab (Turf) and
 * paving.html's (Paving), all build 8 from this checkout, in one browser;
 * the console driven by a stand-in model (the SDK replaced in-process;
 * nothing reaches the network).
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-mathis-crm-kinds-browser.js
 *      (Chromium at PW_CHROMIUM or /opt/pw-browsers/chromium; skips when
 *       playwright is missing). ONLY=<words> runs the sections whose names
 *       hold them; SHOTS=<dir> saves pictures of the cards, over stand-in data.
 *
 *  1. T8: the Turf CRM tab and the Paving CRM tab each hold an unsaved change
 *     to one contact (its request not yet answered) while Mathis's change to
 *     another contact in each lands: all four stored; each page shows
 *     Mathis's value once the console's message reaches it, its own change
 *     still shown and then saved; a Turf opportunity's move from Mathis is
 *     in the Status Changes log.
 *  2. Mathis deletes a Paving contact (red, typed) while the page's change
 *     to it is on its way: the page's change is answered Deleted, it says
 *     so, and the contact stays deleted.
 *  3. D4: a sales login's card shows an opportunity's value and weighted
 *     value; the confirm is green.
 *  4. Who is offered the tools: the console at sales and at admin; not a
 *     level 2; not a floating panel on a page that does not read the CRM
 *     again; the floating panel on tracker.html (which does) is.
 *  5. A Turf CRM pick-list value added and one deleted from the console while
 *     the CRM tab shows a company: the tab's pick box offers the new value,
 *     and shows the deleted one as off the list on the company keeping it,
 *     with no reload; while a box of the CRM is in use the redraw waits, and
 *     what is typed there is kept and saved.
 *
 * Company MATHCRMB; invented names; every row it stores is deleted at the end.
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

process.env.JWT_SECRET = 'mathis-crm-browser-secret';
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

const DLABEL = { turf: 'Turf Management', paving: 'Paving' };
// The words typed pick the proposal.
function standIn(words) {
  let m;
  if ((m = /^change (.+?)'s title in the (Turf Management|Paving) CRM to (.+?)\s*$/i.exec(words))) {
    return { tool: 'propose_crm_record_change', input: { division: m[2], type: 'person', record: m[1], set: { title: m[3] } } };
  }
  if ((m = /^mark the (.+?) opportunity as (Won|Lost) in the (Turf Management|Paving) CRM/i.exec(words))) {
    return { tool: 'propose_crm_record_change', input: { division: m[3], type: 'opportunity', record: m[1], set: { status: m[2] } } };
  }
  if ((m = /^set the value of the (.+?) opportunity in the (Turf Management|Paving) CRM to (\d+)/i.exec(words))) {
    return { tool: 'propose_crm_record_change', input: { division: m[2], type: 'opportunity', record: m[1], set: { value: Number(m[3]) } } };
  }
  if ((m = /^delete the contact (.+?) from the (Turf Management|Paving) CRM/i.exec(words))) {
    return { tool: 'propose_crm_record_delete', input: { division: m[2], type: 'person', record: m[1] } };
  }
  if ((m = /^add (.+?) to the (Turf Management|Paving) CRM as a contact/i.exec(words))) {
    return { tool: 'propose_crm_record', input: { division: m[2], type: 'person', name: m[1] } };
  }
  if ((m = /^add (.+?) to the CRM field types\s*$/i.exec(words))) {
    return { tool: 'propose_crm_list_value', input: { list: 'crm_field_types', value: m[1] } };
  }
  if ((m = /^delete (.+?) from the CRM field types\s*$/i.exec(words))) {
    return { tool: 'propose_crm_list_value_delete', input: { list: 'crm_field_types', value: m[1] } };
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
const CO = 'MATHCRMB';
const DIVS = ['turf', 'paving', 'kiewit', 'mansio'];
const PEOPLE = {
  'lee.a':  { name: 'Lee A.', roles: { turf: 'admin', paving: 'admin' } },
  'sam.s':  { name: 'Sam S.', roles: { turf: 'sales', paving: 'sales' } },
  'kim.l2': { name: 'Kim L.', roles: { turf: 'level2', paving: 'level2' } },
};
const IDS = {}, TOKENS = {};
const KEYS = {
  turf: { people: 'fct_crm_people', companies: 'fct_crm_companies', opportunities: 'fct_crm_opportunities', fields: 'fct_crm_fields' },
  paving: { people: 'fct_paving_crm_people', companies: 'fct_paving_crm_companies', opportunities: 'fct_paving_crm_opportunities' },
};
const PREFIX = { turf: 'fct_', paving: 'fct_paving_' };
const LISTS = () => ({
  employees: [], equipment: [], suppliers: [], field_types: ['Soccer'], job_classes: [], infill_types: [], cost_codes: [],
  crm_contact_types: ['Coach', 'Athletic Director'], crm_org_types: ['Contractor', 'High School'], crm_field_types: ['Hybrid'],
  crm_turf_products: [], crm_sources: [], crm_loss_reasons: [], crm_lead_contacts: [], _crm_lists_seeded: true,
});
const CRM = {
  turf: () => ({
    people: [{ id: 'tp1', name: 'Dana Reyes', company: 'Mill Park High', title: 'Coach', work_email: 'dana@millpark.test' },
      { id: 'tp2', name: 'Lee Ash', company: 'Elm Builders', title: '', work_email: 'lee@elm.test' }],
    companies: [{ id: 'tc1', company_name: 'Elm Builders', contact_type: 'Contractor', work_phone: '555-0100' },
      { id: 'tc2', company_name: 'Mill Park High', contact_type: 'High School', state: 'PA' }],
    opportunities: [{ id: 'to1', name: 'Mill Park turf', company: 'Mill Park High', stage: 'Prospecting', status: 'Open', value: '500000', win_pct: '40' }],
    fields: [{ id: 'tf1', company_id: 'tc2', company_name: 'Mill Park High', field_name: 'Main stadium' }],
    touches: [], status_log: [],
  }),
  paving: () => ({
    people: [{ id: 'pp1', name: 'Ray Cole', company: 'Stone Lot Co', title: 'Owner', work_email: 'ray@stonelot.test' },
      { id: 'pp2', name: 'Uma Vance', company: 'Stone Lot Co', title: 'Estimator', work_email: 'uma@stonelot.test' }],
    companies: [{ id: 'pc1', company_name: 'Stone Lot Co', contact_type: 'Owner', work_phone: '555-0300' }],
    opportunities: [{ id: 'po1', name: 'Stone Lot paving', company: 'Stone Lot Co', stage: 'Proposal', status: 'Open', value: '90000', win_pct: '50' }],
  }),
};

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
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [CO + ':' + key, J(value)]);
const getKey = async key => { const r = await q('SELECT value FROM app_data WHERE key = $1', [CO + ':' + key]); return r.length ? r[0].value : undefined; };
const stored = async (d, k) => (await getKey(KEYS[d][k] || `${PREFIX[d]}crm_${k}`)) || [];
const byId = (arr, id) => (Array.isArray(arr) ? arr : []).find(x => x && x.id === id);

async function setUp() {
  await cleanUp();
  await q('INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, $2, $3)', [CO, 'Fieldline CRM Browser Co', DIVS]);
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
  for (const d of ['turf', 'paving']) {
    const job = `g7b${d}job`;
    await putKey(PREFIX[d] + 'project_' + job, { id: job, 'project-name': 'Mill Park Field', status: 'In Progress', bidItems: [] });
    await putKey(PREFIX[d] + 'projects_index', { ids: [job], _ts: 1000 });
    await putKey(PREFIX[d] + 'lists', LISTS());
    const c = CRM[d]();
    for (const k of Object.keys(c)) await putKey(`${PREFIX[d]}crm_${k}`, c[k]);
  }
  await putKey('fct_crm_news', { items: [] });
}

// ── The server: the repository's pages, and the handlers in-process ────────
const TYPES = { '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };
// A floating panel on a page that lists what it reads again (`listens`).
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
  if (p === '/float-po.html') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(floatPage(['po', 'lists'])); }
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
const IS_CRM = /^fct_(?:paving_)?crm_(?:people|companies|opportunities|fields|touches|status_log)$/;
// A job page (tracker.html for Turf, paving.html for Paving), its CRM writes
// logged and, on tab.hold(), kept waiting until released (route.continue:
// the real handler answers them then).
async function openJobPage(ctx, user, d) {
  const page = await newPage(ctx, user, { division: d });
  const tab = { d, page, log: [], held: null };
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
    if (IS_CRM.test(key) && e.m !== 'GET' && tab.held) await tab.held.promise;
    try {
      const resp = await route.fetch();
      e.status = resp.status();
      e.answer = await resp.json().catch(() => null);
      await route.fulfill({ response: resp });
    } catch (err) { e.status = 0; e.err = err.message; await route.abort().catch(() => {}); }
  });
  tab.hold = () => { let release; const promise = new Promise(r => { release = r; }); tab.held = { promise, release: () => { tab.held = null; release(); } }; };
  await page.goto((await BASE) + (d === 'turf' ? '/tracker.html' : '/paving.html'));
  await page.waitForFunction(() => typeof _projectsLoaded !== 'undefined' && _projectsLoaded
    && typeof _listsLoaded !== 'undefined' && _listsLoaded, null, { timeout: 45000 });
  await quiet(tab);
  return tab;
}
async function quiet(tab, ms = 800) {
  let last = -1;
  await until(async () => {
    const n = tab.log.length, open = tab.log.some(e => e.status === undefined && !(tab.held && IS_CRM.test(e.key) && e.m !== 'GET'));
    const done = n === last && !open; last = n; if (!done) await sleep(ms); return done;
  }, 60000);
}
const crmWrites = tab => tab.log.filter(e => IS_CRM.test(e.key) && e.m !== 'GET');
const opsOf = e => { try { const b = JSON.parse(e.body); return Array.isArray(b && b.ops) ? b.ops : null; } catch { return null; } };
const lines = tab => tab.page.evaluate(() => [...document.querySelectorAll('#job-notices .job-notice')].map(l => l.textContent.replace(/×$/, '').trim()));
const saveError = tab => tab.page.evaluate(() => {
  const b = document.getElementById('save-error-banner');
  return b && b.style.display !== 'none' ? (document.getElementById('save-error-msg') || {}).textContent || '' : '';
});
async function openCrm(tab, panel) {
  await tab.page.evaluate(() => { const b = document.querySelector('.tab-btn[data-tab="crm"]'); if (b) b.click(); });
  await tab.page.evaluate(p => crmSwitchTab(p), panel);
  await sleep(150);
}
const cell = (tab, root, id, field) => tab.page.locator(`#crm-${root}-root [data-crm-id="${id}"][data-crm-field="${field}"]`).first();
async function typeIn(loc, value) {
  await loc.click();
  await loc.fill(value);
  await loc.press('Tab');
}
async function blur(tab) { await tab.page.evaluate(() => document.activeElement && document.activeElement.blur()); }
const pagePeople = tab => tab.page.evaluate(() => JSON.parse(JSON.stringify(crmPeople)));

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
const G7_TOOL = /^propose_crm_/;

const ONLY = (process.env.ONLY || '').split(',').map(x => x.trim()).filter(Boolean);
async function section(name, fn) {
  if (ONLY.length && !ONLY.some(o => name.includes(o))) return;
  console.log('\n══════════ ' + name + ' ══════════');
  try { await fn(); }
  catch (e) { ok(name + ' ran to the end', false, (e.stack || e.message).split('\n').slice(0, 6).join(' | ')); }
}
async function clean(tabs, C, what) {
  const banners = [];
  for (const t of tabs) banners.push(await saveError(t));
  ok(`${what}: no save banner, no script error on any page`, banners.every(b => b === '') && tabs.every(t => t.page.errors.length === 0) && C.errors.length === 0,
    [banners, tabs.map(t => t.page.errors), C.errors]);
}

// ── 1. T8: both CRM tabs hold a change while Mathis's lands ────────────────
async function bothCrms() {
  await seed();
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 950 }, deviceScaleFactor: 1 });
  const T = await openJobPage(ctx, 'lee.a', 'turf');
  const P = await openJobPage(ctx, 'lee.a', 'paving');
  const C = await openConsole(ctx, 'lee.a');
  await openCrm(T, 'people');
  await openCrm(P, 'people');
  T.hold(); P.hold();
  await typeIn(cell(T, 'people', 'tp1', 'title'), 'Head Coach');
  await typeIn(cell(P, 'people', 'pp1', 'title'), 'President');
  await until(() => crmWrites(T).length >= 1 && crmWrites(P).length >= 1, 5000);
  ok('(setup) each page\'s change is sent and waiting', crmWrites(T).length === 1 && crmWrites(T)[0].status === undefined
    && crmWrites(P).length === 1 && crmWrites(P)[0].status === undefined, [crmWrites(T), crmWrites(P)].map(l => l.map(e => [e.key, e.status])));

  await ask(C, 'change Lee Ash\'s title in the Turf Management CRM to Athletic Director');
  let card = await waitCard(C, c => c.status === 'proposed');
  ok('the console\'s Turf card: Lee Ash\'s title, before and after, green', card && card.status === 'proposed' && /Lee Ash/.test(card.text) && /Athletic Director/.test(card.text)
    && hue(card.confirmBg) === 'green', card && [card.text, card.confirmBg]);
  await shot(C, 'g7-crm-contact-change-card');
  card = await confirmCard(C);
  ok('  confirmed while the Turf page\'s change waits: done', card && card.status === 'done', card && [card.status, card.res, card.err]);
  await ask(C, 'change Uma Vance\'s title in the Paving CRM to Chief Estimator');
  card = await waitCard(C, c => c.status === 'proposed' && /Uma Vance/.test(c.text));
  ok('the console\'s Paving card', card && card.status === 'proposed' && /Chief Estimator/.test(card.text), card && card.text);
  card = await confirmCard(C);
  ok('  confirmed while the Paving page\'s change waits: done', card && card.status === 'done', card && [card.status, card.res, card.err]);
  ok('  stored: Mathis\'s values; neither page\'s yet', (byId(await stored('turf', 'people'), 'tp2') || {}).title === 'Athletic Director'
    && (byId(await stored('turf', 'people'), 'tp1') || {}).title === 'Coach' && (byId(await stored('paving', 'people'), 'pp2') || {}).title === 'Chief Estimator'
    && (byId(await stored('paving', 'people'), 'pp1') || {}).title === 'Owner');

  // The console's message reaches both pages (the same browser), which read their CRM again.
  await blur(T); await blur(P);
  const seenT = await until(async () => { const l = await pagePeople(T); return (byId(l, 'tp2') || {}).title === 'Athletic Director' && l; }, 8000);
  ok('the Turf tab shows Mathis\'s value without a reload, its own unsaved change still shown', seenT && (byId(seenT, 'tp1') || {}).title === 'Head Coach'
    && (await cell(T, 'people', 'tp1', 'title').inputValue()) === 'Head Coach'
    && await until(async () => (await cell(T, 'people', 'tp2', 'title').inputValue().catch(() => '')) === 'Athletic Director', 4000), seenT);
  const seenP = await until(async () => { const l = await pagePeople(P); return (byId(l, 'pp2') || {}).title === 'Chief Estimator' && l; }, 8000);
  ok('the Paving tab too: Mathis\'s value, its own change kept', seenP && (byId(seenP, 'pp1') || {}).title === 'President'
    && (await cell(P, 'people', 'pp1', 'title').inputValue()) === 'President', seenP);
  ok('  the Turf page did not read the Paving CRM, nor the Paving page the Turf one', !T.log.some(e => /^fct_paving_crm/.test(e.key))
    && !P.log.some(e => /^fct_crm_/.test(e.key)));

  T.held.release(); P.held.release();
  await quiet(T); await quiet(P);
  const tv = await stored('turf', 'people'), pv = await stored('paving', 'people');
  ok('released: all four stored (each page\'s from the page, each other from Mathis)', (byId(tv, 'tp1') || {}).title === 'Head Coach' && (byId(tv, 'tp2') || {}).title === 'Athletic Director'
    && (byId(pv, 'pp1') || {}).title === 'President' && (byId(pv, 'pp2') || {}).title === 'Chief Estimator', [tv, pv]);
  ok('  each page\'s write was one set on its own contact, answered ok', [T, P].every((t, i) => crmWrites(t).length === 1 && crmWrites(t)[0].status === 200
    && J((opsOf(crmWrites(t)[0]) || []).map(o => [o.op, o.match])) === J([['set', i ? 'pp1' : 'tp1']])), [T, P].map(t => crmWrites(t).map(e => [e.status, e.body])));
  ok('  neither page says anything went wrong', !(await lines(T)).length && !(await lines(P)).length, [await lines(T), await lines(P)]);

  // A Turf opportunity's move from Mathis: in the Status Changes log, and the page shows it.
  await openCrm(T, 'opportunities');
  await ask(C, 'mark the Mill Park turf opportunity as Won in the Turf Management CRM');
  card = await waitCard(C, c => c.status === 'proposed' && /Mill Park turf/.test(c.text));
  ok('the move\'s card says it is logged', card && card.secs.some(s => s.key === 'log' && s.items.some(t => /Status: Open → Won/.test(t))), card && card.secs);
  card = await confirmCard(C);
  const log = await stored('turf', 'status_log');
  ok('  confirmed: Won, and its entry in the Status Changes log', card && card.status === 'done' && (byId(await stored('turf', 'opportunities'), 'to1') || {}).status === 'Won'
    && log.length === 1 && log[0].opp_id === 'to1' && log[0].field === 'Status' && log[0].from === 'Open' && log[0].to === 'Won' && log[0].by === 'lee.a', [card && card.status, log]);
  await blur(T);
  ok('  the Turf tab shows it', await until(async () => (await cell(T, 'opportunities', 'to1', 'status').inputValue().catch(() => '')) === 'Won', 8000));
  await clean([T, P], C, 'Both CRM tabs');
  await ctx.close();
}

// ── 2. Mathis's delete against the page's change ────────────────────────────
async function deleteVsSet() {
  await seed();
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 950 }, deviceScaleFactor: 1 });
  const P = await openJobPage(ctx, 'lee.a', 'paving');
  const C = await openConsole(ctx, 'lee.a');
  await openCrm(P, 'people');
  P.hold();
  await typeIn(cell(P, 'people', 'pp2', 'title'), 'Lead Estimator');
  await until(() => crmWrites(P).length >= 1, 4000);
  await ask(C, 'delete the contact Uma Vance from the Paving CRM');
  let card = await waitCard(C, c => c.status === 'proposed');
  ok('a red delete card asking for the contact\'s name', card && card.status === 'proposed' && card.typed && /Uma Vance/.test(card.typed.label || card.text)
    && hue(card.confirmBg) === 'red' && /\bred\b/.test(card.buttons.find(b => b.k === 'confirm').cls), card && [card.typed, card.confirmBg]);
  await shot(C, 'g7-crm-contact-delete-card');
  card = await confirmCard(C, 'Uma Vance');
  ok('typed and confirmed: done', card && card.status === 'done', card && [card.status, card.res, card.err]);
  P.held.release();
  await quiet(P);
  const w = crmWrites(P)[0] || {};
  ok('the page\'s change, sent before the delete, is answered Deleted', w.answer && Array.isArray(w.answer.results) && w.answer.results[0] && w.answer.results[0].status === 'Deleted', w.answer);
  const v = await stored('paving', 'people');
  ok('  the contact stays deleted', !byId(v, 'pp2') && Boolean(byId(v, 'pp1')), v.map(s => s.name));
  const said = await until(async () => { const l = await lines(P); return l.some(t => /Uma Vance.*was not kept: someone deleted it meanwhile/.test(t)) && l; }, 4000);
  ok('  the page says so, and lets it go', said && await until(() => P.page.evaluate(() => !crmPeople.some(s => s.id === 'pp2')), 4000), said || await lines(P));
  ok('  no page error', P.page.errors.length === 0 && C.errors.length === 0, [P.page.errors, C.errors]);
  await ctx.close();
}

// ── 3. D4: a sales login's card shows the value and the weighted value ─────
async function salesCard() {
  await seed();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const C = await openConsole(ctx, 'sam.s');
  await ask(C, 'set the value of the Mill Park turf opportunity in the Turf Management CRM to 600000');
  let card = await waitCard(C, c => c.status === 'proposed');
  const row = k => (card && card.rows.find(r => r.k === k) || {}).v || '';
  ok('sales: the card shows the value and the weighted value, before and after, green', card && card.status === 'proposed' && /\$500,000\.00/.test(row('Value')) && /\$600,000\.00/.test(row('Value'))
    && /\$200,000\.00/.test(row('Weighted value')) && /\$240,000\.00/.test(row('Weighted value')) && hue(card.confirmBg) === 'green', card && [card.rows, card.confirmBg]);
  await shot(C, 'g7-crm-sales-value-card');
  card = await confirmCard(C);
  ok('  confirmed at sales: stored', card && card.status === 'done' && (byId(await stored('turf', 'opportunities'), 'to1') || {}).value === '600000', card && [card.status, card.err]);
  ok('  no page error', C.errors.length === 0, C.errors);
  await ctx.close();
}

// ── 4. Who is offered these tools ───────────────────────────────────────────
async function offered() {
  await seed();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const C = await openConsole(ctx, 'lee.a');
  await ask(C, 'add Ada Lin to the Turf Management CRM as a contact');
  ok('the console, at admin: offered the CRM tools', offeredLast().includes('propose_crm_record'), offeredLast());
  const card = await waitCard(C, c => c.status === 'proposed');
  ok('  and its card drawn', card && /Ada Lin/.test(card.text), card);
  const S = await openConsole(await browser.newContext(), 'sam.s');
  await ask(S, 'add Ada Lin to the Paving CRM as a contact');
  ok('the console at sales: offered', offeredLast().includes('propose_crm_record'), offeredLast());
  const C2 = await openConsole(await browser.newContext(), 'kim.l2');
  await ask(C2, 'add Ada Lin to the Turf Management CRM as a contact');
  ok('the console at level 2: none of these tools', !offeredLast().some(n => G7_TOOL.test(n)), offeredLast());
  const F = await newPage(ctx, 'lee.a', { division: 'turf' });
  await F.goto((await BASE) + '/float-po.html');
  await F.waitForFunction(() => window.Mathis && typeof window.Mathis.ask === 'function', null, { timeout: 15000 });
  await ask(F, 'add Ada Lin to the Turf Management CRM as a contact');
  ok('a floating panel on a page that reads only orders and the lists again: none of these tools', sent.length && !offeredLast().some(n => G7_TOOL.test(n)), offeredLast());
  await F.close();
  const T = await openJobPage(ctx, 'lee.a', 'turf');
  const hasPanel = await T.page.evaluate(() => Boolean(window.Mathis && typeof window.Mathis.ask === 'function'));
  if (hasPanel) {
    await ask(T.page, 'add Ada Lin to the Turf Management CRM as a contact');
    ok('the floating panel on tracker.html (it reads the CRM again): offered', offeredLast().includes('propose_crm_record'), offeredLast());
  } else ok('(info) tracker.html has no floating panel here', true);
  await ctx.close();
}

// ── 5. The CRM tab's pick boxes follow a pick-list change from Mathis ──────
async function pickLists() {
  await seed();
  const comps = CRM.turf().companies.map(c => (c.id === 'tc1' ? Object.assign({}, c, { field_type: 'Hybrid' }) : c));
  await putKey('fct_crm_companies', comps);
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 950 }, deviceScaleFactor: 1 });
  const T = await openJobPage(ctx, 'lee.a', 'turf');
  const C = await openConsole(ctx, 'lee.a');
  await openCrm(T, 'companies');
  const opts = id => T.page.evaluate(i => {
    const s = document.querySelector(`#crm-companies-root select[data-crm-id="${i}"][data-crm-field="field_type"]`);
    return s ? [...s.options].map(o => o.textContent.trim()) : null;
  }, id);
  const o0 = await opts('tc1');
  ok('(setup) Elm Builders\' Field Type box offers Hybrid, chosen; no Clay Base', o0 && o0.includes('Hybrid') && !o0.includes('Clay Base'), o0);

  await ask(C, 'add Clay Base to the CRM field types');
  let card = await waitCard(C, c => c.status === 'proposed');
  ok('the console\'s card adds Clay Base to the Field Type list, green', card && /Clay Base/.test(card.text) && hue(card.confirmBg) === 'green', card && [card.text, card.confirmBg]);
  card = await confirmCard(C);
  ok('  confirmed: done', card && card.status === 'done', card && [card.status, card.res, card.err]);
  const seen = await until(async () => { const o = await opts('tc1'); return o && o.includes('Clay Base') && o; }, 8000);
  ok('  the open CRM tab\'s Field Type boxes offer Clay Base, with no reload and nothing pressed there', Boolean(seen), await opts('tc1'));

  // A box of the CRM in use: the redraw waits, and what is typed is kept.
  const phone = cell(T, 'companies', 'tc1', 'work_phone');
  await phone.click();
  await phone.fill('555-0177');
  await ask(C, 'delete Hybrid from the CRM field types');
  card = await waitCard(C, c => c.status === 'proposed' && /Hybrid/.test(c.text));
  ok('the console\'s card deletes Hybrid from the list, red and typed', card && card.typed && hue(card.confirmBg) === 'red', card && [card.text, card.typed, card.confirmBg]);
  card = await confirmCard(C, 'Hybrid');
  ok('  typed and confirmed: done', card && card.status === 'done', card && [card.status, card.res, card.err]);
  await sleep(1500);
  const held = await T.page.evaluate(() => {
    const a = document.activeElement;
    return { field: a && a.getAttribute('data-crm-field'), id: a && a.getAttribute('data-crm-id'), value: a && a.value };
  });
  ok('  while the Phone box is in use, the tab is not drawn under it: the box keeps the focus and what was typed', held.id === 'tc1' && held.field === 'work_phone'
    && held.value === '555-0177', held);
  await blur(T);
  const off = await until(async () => { const o = await opts('tc1'); return o && o.includes('Hybrid (not on list)') && o; }, 8000);
  ok('  the box left: Elm Builders keeps Hybrid, shown as off the list; Clay Base still offered', off && off.includes('Clay Base') && !off.includes('Hybrid'), await opts('tc1'));
  ok('  what was typed is saved, and on the tab', await until(async () => (byId(await stored('turf', 'companies'), 'tc1') || {}).work_phone === '555-0177', 8000)
    && (await cell(T, 'companies', 'tc1', 'work_phone').inputValue()) === '555-0177', byId(await stored('turf', 'companies'), 'tc1'));
  const L = (await getKey('fct_lists')) || {};
  ok('  stored: the Field Type list is Clay Base alone; Elm Builders keeps Hybrid', J(L.crm_field_types) === J(['Clay Base'])
    && (byId(await stored('turf', 'companies'), 'tc1') || {}).field_type === 'Hybrid', [L.crm_field_types]);
  await clean([T], C, 'The CRM tab');
  await ctx.close();
}

(async () => {
  let launched = false;
  try {
    await setUp();
    browser = await chromium.launch({ headless: true, executablePath: CHROME });
    launched = true;
    model = standIn;
    await section('1. T8: the Turf and Paving CRM tabs each hold a change while Mathis\'s land', bothCrms);
    await section('2. Mathis deletes a contact the Paving page is changing', deleteVsSet);
    await section('3. D4: a sales login\'s card shows the value and the weighted value', salesCard);
    await section('4. Who is offered these tools', offered);
    await section('5. The CRM tab\'s pick boxes follow a pick-list change from Mathis', pickLists);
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
