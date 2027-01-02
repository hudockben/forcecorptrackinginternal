#!/usr/bin/env node
'use strict';
/**
 * A page opened before "Show the data" (m39), against the server of this
 * tree, in a real browser: it still shows every note that says a figure
 * could not be read (RS1).
 *
 * The owner's words (2026-12-31): "i dont want the dataset to show everytime
 * mathis works through it unless its requested". Reads the user did not ask
 * to see are kept closed under the answer — but only for a widget that says
 * it can (its renders claim 'ondemand'). Tabs stay open for days and the job
 * pages' floating panels run the mathis.js they loaded, so a copy from
 * before the change must not lose "Could not read … just now" and the other
 * notes drawn from a read's digest: it is sent the read as figures, drawn as
 * it always was, until it reloads.
 *
 * Run: PW_CHROMIUM=/opt/pw-browsers/chromium NODE_PATH=/usr/local/lib/node_modules_global \
 *        node scripts/test-mathis-show-data-old-tab-browser.js
 *      (prints "playwright not installed — skipping" and exits 0 without
 *      NODE_PATH). SHOTS=<dir> saves the pictures there.
 *
 * Sections:
 *   O1  main's Mathis page (0a984e9's mathis.html and mathis.js, m31):
 *       "how is paving doing?" while the purchase orders read fails — the
 *       note is on screen; a plain question draws its table, as before.
 *   O2  main's mathis.js in the floating panel on a division page: the same.
 *   O3  this tree's page: the same failed read is kept closed under the
 *       answer, with the note in view beside "Show the data".
 *   O4  the plain page (PR 688's mathis.html and mathis.js, m38), the page a
 *       tab opened between that PR and this one runs: the same as O1.
 *       Skipped, saying so, when that commit is not in this clone.
 *
 * Harness: the REAL /api/ai/mathis handler of this tree, with the database
 * driver and the model SDK replaced in the require cache (a stub database,
 * a scripted stand-in model — never the Anthropic API, the owner's rule).
 * Every name is made up (Sample Field Job A, Test Foreman One).
 */
const path = require('path');
const http = require('http');
const fs = require('fs');
const { execFileSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..');
const root = p => path.join(ROOT, p);
const MAIN = '0a984e9b';
// The plain page (PR 688, m38): merged before this change, so the tabs open
// when this change deploys run it.
const PLAIN_PAGE = '82a3b1f7';

process.env.ANTHROPIC_API_KEY = 'sk-ant-test-not-a-key';
process.env.DATABASE_URL = 'postgres://test/test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-for-mathis-old-tab';
delete process.env.VERCEL_ENV;

function gitShow(spec) {
  try { return execFileSync('git', ['show', spec], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 }); }
  catch { return null; }
}

// ── The stub database (stand-in records) ────────────────────────────────────
const COMPANY = 'FC';
const PROJECTS = {
  p1: { id: 'p1', 'project-name': 'Sample Field Job A', 'job-number': '26040', status: 'In Progress', 'contract-amount': '123894',
        bidItems: [{ cost_code: '2100', sub_code: 'A', quantity: 100, unit_cost: 1000, description: 'Base repair' }],
        assigned_employees: ['Test Foreman One'], assigned_equipment: ['Roller 3'] },
  p2: { id: 'p2', 'project-name': 'Sample Field Job B', 'job-number': '26004', status: 'In Progress', 'contract-amount': '90000',
        bidItems: [{ cost_code: '2100', sub_code: 'B', quantity: 50, unit_cost: 900 }], assigned_employees: [], assigned_equipment: ['Paver 1'] },
  p3: { id: 'p3', 'project-name': 'Sample Field Job C', 'job-number': '26077', status: 'In Progress', 'contract-amount': '40000',
        bidItems: [], assigned_employees: [], assigned_equipment: [] },
};
const COST = [
  { project_id: 'p1', cost_code: '2100', sub_code: 'A', actual: 30000, range_actual: 0, range_rows: 0, rqty: 30 },
  { project_id: 'p2', cost_code: '2100', sub_code: 'B', actual: 52000, range_actual: 0, range_rows: 0, rqty: 40 },
  { project_id: 'p3', cost_code: '9000', sub_code: '', actual: 12000, range_actual: 0, range_rows: 0, rqty: 0 },
];
const PURCHASE_ORDERS = [{ id: 'po1', po_number: 'PO-1', project_id: 'p1', supplier: 'Sample Supplier A', status: 'Open', title: 'Stone', lines: [{ qty: 10, unit_cost: 10, tax: 0 }] }];
const BLOBS = {
  fct_paving_projects_index: { ids: ['p1', 'p2', 'p3'] },
  fct_purchase_orders_paving: PURCHASE_ORDERS,
  'fct_purchase_orders:paving': PURCHASE_ORDERS,
  fct_paving_lists: { employees: [{ name: 'Test Foreman One' }], equipment: [{ name: 'Roller 3' }, { name: 'Paver 1' }] },
  fct_paving_cost_rows: [],
};
const DB = { failKey: null, script: null, calls: 0 };
function answerFor(text, values) {
  if (/FROM users u JOIN companies c/.test(text)) {
    return [{ division_roles: { paving: 'level3' }, divisions: null, role: 'level2', is_platform_admin: false, company_code: COMPANY, allowed_divisions: null }];
  }
  if (/INSERT INTO mathis_usage/.test(text)) return [{ turns: 1 }];
  if (/INSERT INTO mathis_threads/.test(text)) return [{ id: 501 }];
  if (/SELECT id FROM mathis_threads/.test(text)) return [{ id: 501 }];
  if (/SELECT seed_thread_id/.test(text)) return [{ seed_thread_id: null, seed_through_turn: null }];
  if (/SELECT value FROM app_data/.test(text)) {
    const key = String(values[0] || '');
    if (!key.startsWith(COMPANY + ':')) return [];
    const bare = key.slice(COMPANY.length + 1);
    return bare in BLOBS ? [{ value: BLOBS[bare] }] : [];
  }
  if (/SELECT key, value FROM app_data/.test(text)) {
    return (values[0] || []).map(k => {
      const s = String(k);
      if (s.startsWith(COMPANY + ':') && s.slice(COMPANY.length + 1) in BLOBS) return { key: k, value: BLOBS[s.slice(COMPANY.length + 1)] };
      const id = s.split('fct_paving_project_')[1];
      return PROJECTS[id] ? { key: k, value: PROJECTS[id] } : null;
    }).filter(Boolean);
  }
  if (/FROM daily_tracking/.test(text)) {
    const ids = new Set((values[2] || []).map(String));
    return COST.filter(r => !ids.size || ids.has(r.project_id));
  }
  return [];
}
const sqlFn = (strings, ...values) => {
  const text = (Array.isArray(strings) ? strings.join('?') : String(strings)).replace(/\s+/g, ' ').trim();
  return Promise.resolve().then(() => {
    // A blob that could not be read: a statement whose values name a matching key.
    if (DB.failKey && [].concat(...values.map(v => (Array.isArray(v) ? v : [v]))).some(v => DB.failKey.test(String(v)))) {
      throw new Error('connection lost');
    }
    return answerFor(text, values);
  });
};
const neonPath = require.resolve('@neondatabase/serverless', { paths: [ROOT] });
require.cache[neonPath] = { id: neonPath, filename: neonPath, loaded: true, exports: { neon: () => sqlFn } };

// ── The scripted stand-in model ─────────────────────────────────────────────
function* modelEvents(turn, body, n) {
  yield { type: 'message_start', message: { model: body.model, usage: { input_tokens: 10, output_tokens: 1 } } };
  let index = 0;
  if (turn.text) {
    yield { type: 'content_block_start', index, content_block: { type: 'text' } };
    yield { type: 'content_block_delta', index, delta: { type: 'text_delta', text: turn.text } };
    yield { type: 'content_block_stop', index };
    index++;
  }
  for (const t of turn.tools || []) {
    yield { type: 'content_block_start', index, content_block: { type: 'tool_use', id: 'tu_' + n + '_' + index, name: t.name } };
    yield { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(t.input || {}) } };
    yield { type: 'content_block_stop', index };
    index++;
  }
  yield { type: 'message_delta', delta: { stop_reason: (turn.tools || []).length ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 5, speed: body.speed || 'standard' } };
  yield { type: 'message_stop' };
}
function FakeAnthropic() {
  this.messages = {
    create: body => {
      const n = DB.calls++;
      const assistants = (body.messages || []).filter(m => m.role === 'assistant').length;
      const turn = (DB.script && DB.script[assistants]) || { text: 'Here it is.' };
      const gen = modelEvents(turn, body, n);
      return Promise.resolve({ [Symbol.asyncIterator]: () => ({ next: () => { try { return Promise.resolve(gen.next()); } catch (e) { return Promise.reject(e); } } }) });
    },
  };
}
const sdkPath = require.resolve('@anthropic-ai/sdk', { paths: [ROOT] });
require.cache[sdkPath] = { id: sdkPath, filename: sdkPath, loaded: true, exports: FakeAnthropic };

const quiet = console.log;
console.log = (...a) => { if (String(a[0] || '').startsWith('[mathis]')) return; quiet(...a); };
const quietErr = console.error;
console.error = (...a) => { if (String(a[0] || '').startsWith('[mathis]')) return; quietErr(...a); };
const handler = require(root('api/ai/mathis.js'));
const jwt = require(require.resolve('jsonwebtoken', { paths: [ROOT] }));
const TOKEN = jwt.sign({ userId: 7, username: 'testforeman1', companyCode: COMPANY, role: 'level2',
  divisionRoles: { paving: 'level3' }, isPlatformAdmin: false }, process.env.JWT_SECRET);

// ── The server: main's page or this tree's, the real handler behind it ─────
const S = { tree: 'main', posts: [] };
let OLD = null, OLD_PLAIN = null;
const DIVISION_PAGE = '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Paving</title>' +
  '<script>const DIVISION = \'paving\';</script><script src="mathis.js" defer></script></head><body><h1>Paving</h1></body></html>';
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };
const file = f => (S.tree === 'main' ? OLD[f] : S.tree === 'plain' ? OLD_PLAIN[f]
  : fs.existsSync(root(f)) ? fs.readFileSync(root(f), 'utf8') : null);
function serve(res, p, body) { res.writeHead(200, { 'Content-Type': TYPES[path.extname(p)] || 'application/octet-stream', 'Cache-Control': 'no-store' }); res.end(body); }
function json(res, code, o) { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); }
function startServer() {
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    if (p === '/mathis.html' || p === '/mathis.js' || p === '/mathis-neurons.js') {
      // The site plan went with the plain page: only main's page has one.
      const body = file(p.slice(1));
      if (body == null) { res.writeHead(404); return res.end(); }
      return serve(res, p, body);
    }
    if (p === '/division.html') return serve(res, p, DIVISION_PAGE);
    if (p === '/api/ai/mathis-module') {
      if (u.searchParams.get('catalog')) return json(res, 200, { fieldOnly: false, divisions: [{ division: 'paving', name: 'Paving', level: 'full', means: 'stand-in', narrows: true }], datasets: [] });
      if (u.searchParams.get('pulse')) return json(res, 200, { asOf: new Date().toISOString(), divisions: [] });
      return json(res, 200, { threads: [] });
    }
    if (p === '/api/ai/mathis' && req.method === 'POST') {
      let raw = '';
      req.on('data', c => { raw += c; });
      await new Promise(r => req.on('end', r));
      let body = null;
      try { body = JSON.parse(raw); } catch { body = null; }
      S.posts.push(body);
      res.status = c => { res.statusCode = c; return res; };
      res.json = b => { if (!res.headersSent) res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(b)); return res; };
      try { await handler({ method: 'POST', headers: Object.assign({}, req.headers), body, query: {} }, res); }
      catch (e) { if (!res.headersSent) json(res, 500, { error: 'threw' }); else res.end(); }
      return;
    }
    if (/^\/api\//.test(p)) return json(res, 403, { error: 'Not here.' });
    res.writeHead(404); res.end();
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r(server)));
}

// ── Checks ──────────────────────────────────────────────────────────────────
let passed = 0, failed = 0;
function ok(label, cond, detail) {
  if (cond) { passed++; console.log('  \u2713 ' + label); }
  else { failed++; console.log('  \u2717 ' + label + (detail !== undefined ? '  \u2014 ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 1200) : '')); }
}
async function section(name, fn) {
  console.log('\n\u2550\u2550\u2550\u2550 ' + name + ' \u2550\u2550\u2550\u2550');
  try { await fn(); } catch (e) { ok(name + ' ran to the end', false, (e.stack || e.message).split('\n').slice(0, 4).join(' | ')); }
}
const EXPECTED = /Failed to load resource: the server responded with a status of (403|404)/;
let browser, APP;
const SHOTS = process.env.SHOTS || '';
async function open(where) {
  S.posts = [];
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const p = await ctx.newPage();
  p.setDefaultTimeout(15000);
  p.errors = [];
  p.on('pageerror', e => p.errors.push('pageerror: ' + e.message));
  p.on('console', m => { if (m.type() === 'error' && !EXPECTED.test(m.text())) p.errors.push('console: ' + m.text()); });
  await p.addInitScript(t => {
    localStorage.setItem('fct_token', t);
    localStorage.setItem('fct_user', JSON.stringify({ username: 'testforeman1' }));
    localStorage.setItem('fct_mathis_scope_hint', 'done');
  }, TOKEN);
  await p.goto(APP + (where === 'module' ? '/mathis.html' : '/division.html'));
  await p.waitForFunction(() => window.Mathis && typeof window.Mathis.ask === 'function', null, { timeout: 15000 });
  if (where !== 'module') await p.evaluate(() => { const b = document.getElementById('mathis-launch'); if (b) b.click(); });
  await p.waitForTimeout(300);
  return p;
}
async function ask(p, text, script, failKey) {
  DB.script = script; DB.failKey = failKey || null; DB.calls = 0;
  try {
    await p.evaluate(t => window.Mathis.ask(t), text);
    await p.waitForFunction(() => window.Mathis && !window.Mathis.busy(), null, { timeout: 15000 });
    await p.waitForTimeout(250);
  } finally { DB.failKey = null; }
}
const state = p => p.evaluate(() => {
  const log = document.getElementById('mathis-log');
  const vis = el => Boolean(el && el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden'
    && (typeof el.checkVisibility !== 'function' || el.checkVisibility({ contentVisibilityAuto: true, visibilityProperty: true })));
  const det = Array.from(log.querySelectorAll('details.mathis-data')).pop() || null;
  return {
    visibleText: log.innerText,
    visibleTables: Array.from(log.querySelectorAll('table.mathis-tbl')).filter(vis).length,
    boxes: log.querySelectorAll('.mathis-data-wrap').length,
    open: Boolean(det && det.open),
  };
});
async function shot(p, name) {
  if (!SHOTS) return;
  await p.evaluate(() => {
    const d = document.createElement('div');
    d.textContent = 'Drawn over stand-in data (Sample Field Job A) \u2014 not DataWatch records';
    d.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:2147483647;background:#fef3c7;color:#713f12;font:600 12px system-ui;padding:4px 8px;text-align:center;pointer-events:none';
    document.body.appendChild(d);
  });
  fs.mkdirSync(SHOTS, { recursive: true });
  await p.screenshot({ path: path.join(SHOTS, name + '.png') });
}

const FIGS = [{ tools: [{ name: 'get_division_figures', input: { division: 'paving' } }] }, { text: 'Paving has 3 jobs.' }];
const PLAIN_WORDS = 'Sample Field Job A has the biggest contract, $123,894, of the 3 jobs.';
const PLAIN = [{ tools: [{ name: 'query_data', input: { dataset: 'jobs', columns: ['job', 'contract'] } }] }, { text: PLAIN_WORDS }];
const NOTE = /could not read (the )?purchase orders/i;
const FAIL_POS = /fct_purchase_orders/;

async function main() {
  let pw;
  try { pw = require('playwright'); } catch { console.log('playwright not installed \u2014 skipping'); process.exit(0); }
  OLD = { 'mathis.html': gitShow(MAIN + ':mathis.html'), 'mathis.js': gitShow(MAIN + ':mathis.js'), 'mathis-neurons.js': gitShow(MAIN + ':mathis-neurons.js') };
  if (!OLD['mathis.js'] || !OLD['mathis.html'] || /renderOnDemand/.test(OLD['mathis.js'])) {
    console.error('main\'s page (' + MAIN + ') could not be read from git: these checks need it.');
    process.exit(1);
  }
  OLD_PLAIN = { 'mathis.html': gitShow(PLAIN_PAGE + ':mathis.html'), 'mathis.js': gitShow(PLAIN_PAGE + ':mathis.js'), 'mathis-neurons.js': null };
  if (!OLD_PLAIN['mathis.js'] || !OLD_PLAIN['mathis.html'] || /renderOnDemand/.test(OLD_PLAIN['mathis.js'])
    || !/mathis\.js\?v=m38/.test(OLD_PLAIN['mathis.html'])) OLD_PLAIN = null;
  const launch = { headless: true };
  if (process.env.PW_CHROMIUM) launch.executablePath = process.env.PW_CHROMIUM;
  browser = await pw.chromium.launch(launch);
  const server = await startServer();
  APP = 'http://127.0.0.1:' + server.address().port;
  try {
    const olds = [['O1 main\'s Mathis page (m31)', 'module', 'main'], ['O2 main\'s mathis.js in the floating panel', 'division', 'main']];
    if (OLD_PLAIN) olds.push(['O4 the plain page (m38)', 'module', 'plain']);
    else console.log('\n\u2550\u2550\u2550\u2550 O4 the plain page (m38): skipped, ' + PLAIN_PAGE + ' is not in this clone \u2550\u2550\u2550\u2550');
    for (const [name, where, tree] of olds) {
      await section(name + ' against this server', async () => {
        S.tree = tree;
        const p = await open(where);
        await ask(p, 'how is paving doing?', FIGS, FAIL_POS);
        const claims = (S.posts[S.posts.length - 1] || {}).renders || [];
        ok('it asks without the ondemand claim (a copy from before m39)', Array.isArray(claims) && claims.length > 0 && !claims.includes('ondemand'), claims);
        let a = await state(p);
        ok('the purchase orders read fails: "Could not read purchase orders just now" is on screen', NOTE.test(a.visibleText), a.visibleText.slice(-500));
        ok('  beside the words', a.visibleText.includes('Paving has 3 jobs.'), a.visibleText.slice(-300));
        await shot(p, 'O-' + (tree === 'main' ? '' : tree + '-') + where + '-failed-read');
        await ask(p, 'which job has the biggest contract?', PLAIN);
        a = await state(p);
        ok('a plain question: its read drawn as a table, as before the change, and the words', a.visibleTables >= 1 && a.visibleText.includes(PLAIN_WORDS), a);
        ok('  "show the figures I used" offered, as before', /show the figures I used/.test(await p.evaluate(() => document.getElementById('mathis-log').textContent)));
        ok('  no error on the page', p.errors.length === 0, p.errors);
        await p.context().close();
      });
    }

    await section('O3 this tree\'s page against the same failed read', async () => {
      S.tree = 'new';
      const p = await open('module');
      await ask(p, 'how is paving doing?', FIGS, FAIL_POS);
      const claims = (S.posts[S.posts.length - 1] || {}).renders || [];
      ok('it claims ondemand', claims.includes('ondemand'), claims);
      const a = await state(p);
      ok('the read kept closed under the answer: one "Show the data", closed, no table in view', a.boxes === 1 && !a.open && a.visibleTables === 0, a);
      ok('  the note in view beside it', NOTE.test(a.visibleText), a.visibleText.slice(-400));
      ok('  no error on the page', p.errors.length === 0, p.errors);
      await shot(p, 'O-new-failed-read');
      await p.context().close();
    });
  } finally {
    await browser.close();
    server.close();
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
