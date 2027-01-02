#!/usr/bin/env node
'use strict';
/**
 * Mathis's Sales Tracking cards (7B-3: api/lib/mathis-actions/kinds/
 * quarry-lines.js) in the Mathis page, in a real browser, over the real
 * handlers and a real Postgres, at a desk's size and a phone's: the console
 * (mathis.html) driven by a stand-in model (the SDK replaced in-process;
 * nothing reaches the network).
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-mathis-quarry-lines-browser.js
 *      (Chromium at PW_CHROMIUM or /opt/pw-browsers/chromium; skips when
 *       playwright is missing). ONLY=<words> runs the sections whose names
 *       hold them; SHOTS=<dir> saves pictures of the cards, over stand-in data.
 *
 *  1. At a desk: two lines on one card, each with every figure (date, pit,
 *     customer, product, tons, price a ton, net, tax, total due, payment,
 *     recorded by), the amber notes (more than a load; a locked month), a
 *     green Confirm with nothing to type; confirmed, both lines stored at
 *     once. A line's delete: red, its day, customer and tons to type; the
 *     wrong words keep Confirm shut; typed, the line goes; its Undo puts it
 *     back.
 *  2. On a phone: the same cards fit the screen (nothing wider than it, no
 *     sideways scroll), every figure and note readable, the typed box and
 *     Confirm on screen and usable; a change card shows each changed figure
 *     before and after.
 *  3. Who is offered these tools: a Quarry login the three; a Quarry
 *     Sales-only login none.
 *
 * Company MATHQLB; invented names; every row it stores is deleted at the end.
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

process.env.JWT_SECRET = 'mathis-quarry-lines-browser-secret';
process.env.DATABASE_URL = 'postgresql://stub/neondb';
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
  const words = (at >= 0 ? all.slice(at + 10) : all).trim();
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
const ADD2 = 'add two sales tracking lines on 12/10: Sample Customer A 22 tons of Sample Quarry Product at 14 from Sample Pit One, cash, and Sample Customer B 250 tons of Sample Quarry Stone at 9';
const DEL1 = 'delete the 12/02 sales tracking line for Sample Customer A';
const EDIT1 = 'change the 12/03 sales tracking line for Sample Customer B to 14 tons at 21';
const TEN = `add these sales tracking lines for Sample Customer A on 12/14, Sample Quarry Product at 10: ${Array.from({ length: 10 }, (_, i) => `${i + 1} tons`).join(', ')}`;
function standIn(words) {
  if (words === ADD2) {
    return { tool: 'propose_quarry_sale_line', input: { lines: [
      { date: '12/10', customer: 'Sample Customer A', product: 'Sample Quarry Product', tons: 22, price_per_ton: 14, pit: 'Sample Pit One', payment: 'cash' },
      { date: '12/10', customer: 'Sample Customer B', product: 'Sample Quarry Stone', tons: 250, price_per_ton: 9 },
    ] } };
  }
  if (words === TEN) {
    return { tool: 'propose_quarry_sale_line', input: { lines: Array.from({ length: 10 }, (_, i) => (
      { date: '12/14', customer: 'Sample Customer A', product: 'Sample Quarry Product', tons: i + 1, price_per_ton: 10 })) } };
  }
  if (words === DEL1) return { tool: 'propose_quarry_sale_line_delete', input: { date: '12/02', customer: 'Sample Customer A' } };
  if (words === EDIT1) return { tool: 'propose_quarry_sale_line_change', input: { date: '12/03', customer: 'Sample Customer B', set: { tons: 14, price_per_ton: 21 } } };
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
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 1200) : '')); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
const J = v => JSON.stringify(v);

// ── The company ─────────────────────────────────────────────────────────────
const CO = 'MATHQLB';
const PEOPLE = {
  'ql.office': { name: 'Office Q.', roles: { quarry: 'level2' } },
  'ql.scale':  { name: 'Scale S.',  roles: { quarry_sales: 'level1' } },
};
const IDS = {}, TOKENS = {};
const SK = 'fct_quarry_sales';
const LISTS = {
  location: [{ id: 'loc-1', name: 'Sample Pit One' }],
  employees: [{ id: 'emp-1', name: 'Test Foreman One' }],
  customer: [{ id: 'cus-1', name: 'Sample Customer A', taxable: true, taxRate: '6' }, { id: 'cus-2', name: 'Sample Customer B', taxable: false }],
  product: [{ id: 'prd-1', name: 'Sample Quarry Product' }, { id: 'prd-2', name: 'Sample Quarry Stone' }],
};
const line = (id, extra = {}) => Object.assign({
  id, date: '2026-12-02', locationId: 'loc-1', locationName: 'Sample Pit One', employeeId: 'emp-1', employeeName: 'Test Foreman One',
  customerId: 'cus-1', customerName: 'Sample Customer A', productId: 'prd-1', productName: 'Sample Quarry Product', tons: 22, payment: 'Cash', pricePerTon: 18.5,
}, extra);

async function cleanUp() {
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM blob_write_leases WHERE key LIKE $1', [CO + ':%']).catch(() => {});
  for (const t of ['record_tombstones', 'record_tombstone_rejects', 'quarry_sales_entries', 'quarry_sales_submissions']) {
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
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW() - interval '1 minute')
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`, [CO + ':' + key, J(value)]);
const getKey = async key => { const r = await q('SELECT value FROM app_data WHERE key = $1', [CO + ':' + key]); return r.length ? r[0].value : undefined; };
const lines = async () => { const v = await getKey(SK); return Array.isArray(v) ? v : []; };

async function setUp() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Test Company Quarry Browser', '{quarry,quarry_sales}')", [CO]);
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
  await q('DELETE FROM quarry_sales_entries WHERE company_code = $1', [CO]);
  await putKey('fct_quarry_lists', LISTS);
  await putKey(SK, [line('o1'), line('o2', { date: '2026-12-03', customerId: 'cus-2', customerName: 'Sample Customer B', tons: 12, pricePerTon: 20, payment: 'Credit' })]);
  await putKey('fct_quarry_royalty_periods', { '2026-12': { lockedAt: '2026-12-20T12:00:00Z' } });
}

// ── The server: the repository's pages, and the handlers in-process ────────
const TYPES = { '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };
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
async function openConsole(ctx, user) {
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
    localStorage.setItem('fct_division', 'quarry');
    ['quarry', 'quarry_sales', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
  }, { token: TOKENS[user], u: userFor(user) });
  await page.goto((await BASE) + '/mathis.html');
  await page.waitForFunction(() => window.Mathis && typeof window.Mathis.ask === 'function', null, { timeout: 15000 });
  await page.waitForTimeout(300);
  return page;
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
    const r = el.getBoundingClientRect();
    const btn = el.querySelector('[data-k="confirm"]');
    const br = btn ? btn.getBoundingClientRect() : null;
    const wide = [...el.querySelectorAll('*')].filter(x => x.getBoundingClientRect().right > window.innerWidth + 1).map(x => x.className || x.tagName).slice(0, 5);
    return {
      status: el.dataset.status, text: el.textContent, title: txt('.mathis-card-title'), count: els.length,
      blocks: [...el.querySelectorAll('.mathis-card-block')].map(b => ({
        head: (b.querySelector('.mathis-card-bh') || {}).textContent || '',
        rows: [...b.querySelectorAll('.mathis-card-row')].map(x => ({ k: x.querySelector('.mathis-card-k').textContent, v: x.querySelector('.mathis-card-v').textContent,
          was: (x.querySelector('.mathis-card-v s') || {}).textContent || null })),
      })),
      warnings: [...el.querySelectorAll('.mathis-card-warn')].map(x => x.textContent),
      notes: [...el.querySelectorAll('.mathis-card-note')].map(x => x.textContent),
      typed: el.querySelector('.mathis-card-ti') ? { label: txt('.mathis-card-tl') } : null,
      res: txt('.mathis-card-res'), err: txt('.mathis-card-err'),
      confirmBg: btn ? getComputedStyle(btn).backgroundColor : null,
      confirmOff: btn ? btn.disabled : null,
      box: { left: r.left, right: r.right, width: r.width, height: r.height },
      btn: br ? { left: br.left, right: br.right, top: br.top, bottom: br.bottom, w: br.width, h: br.height } : null,
      view: { w: window.innerWidth, h: window.innerHeight, scrollW: document.documentElement.scrollWidth },
      wide,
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
  return 'other';
}
const offeredLast = () => ((sent[sent.length - 1] || {}).tools || []).map(t => t.name).filter(n => /^propose_/.test(n));
const MINE = /^propose_quarry_sale_line/;
const FIGURES = ['Date', 'Pit', 'Customer', 'Product', 'Tons', 'Price / Ton', 'Net', 'Sales tax', 'Total due', 'Payment', 'Recorded by'];
const val = (block, k) => ((block.rows || []).find(r => r.k === k) || {}).v;

const ONLY = (process.env.ONLY || '').split(',').map(x => x.trim()).filter(Boolean);
async function section(name, fn) {
  if (ONLY.length && !ONLY.some(o => name.includes(o))) return;
  console.log('\n══════════ ' + name + ' ══════════');
  try { await fn(); }
  catch (e) { ok(name + ' ran to the end', false, (e.stack || e.message).split('\n').slice(0, 6).join(' | ')); }
}

// The add, delete and undo cards at one size; `phone` adds the fit checks.
async function cardsAt(viewport, phone) {
  await seed();
  const ctx = await browser.newContext(Object.assign({ viewport, deviceScaleFactor: phone ? 2 : 1 }, phone ? { isMobile: true, hasTouch: true } : {}));
  const C = await openConsole(ctx, 'ql.office');
  const at = phone ? 'phone' : 'desk';
  const fits = c => c && c.box.left >= -1 && c.box.right <= c.view.w + 1 && c.view.scrollW <= c.view.w + 1 && !c.wide.length;

  await ask(C, ADD2);
  const c = await waitCard(C, x => x.status === 'proposed', 10000);
  // RS-5: what the lines share once, a short row a line with every figure of its own, and the totals.
  const blockAt = (card, re) => card && card.blocks.find(b => re.test(b.head)) || null;
  const sh = blockAt(c, /^All 2 lines/), each = blockAt(c, /^Each line/), tot = blockAt(c, /^Totals/);
  ok(`${at}: two lines on one card: the day they share once, a row each, the totals`, c && c.status === 'proposed' && sh && /12\/10\/2026/.test(val(sh, 'Date'))
    && each && each.rows.length === 2 && tot, c && { blocks: c.blocks, err: c.err, text: c.text.slice(0, 300) });
  ok(`${at}: …line 1: Sample Pit One, Sample Customer A, 22 t at $14.00; net $308.00, tax $18.48 (6%), total due $326.48, Cash`, each
    && val(each, 'Line 1') === 'Sample Pit One \u00b7 Sample Customer A \u00b7 Sample Quarry Product \u00b7 $14.00 a ton \u00b7 Cash \u00b7 22 t \u00b7 Net $308.00 \u00b7 Sales tax $18.48 (6%) \u00b7 Total due $326.48',
    each && each.rows);
  ok(`${at}: …line 2: 250 t at $9.00, net $2,250.00, no sales tax for this customer, total due $2,250.00`, each
    && val(each, 'Line 2') === 'no pit \u00b7 Sample Customer B \u00b7 Sample Quarry Stone \u00b7 $9.00 a ton \u00b7 no payment \u00b7 250 t \u00b7 Net $2,250.00 \u00b7 no sales tax for this customer \u00b7 Total due $2,250.00',
    each && each.rows);
  ok(`${at}: …totals: 272 t, net $2,558.00, sales tax $18.48, total due $2,576.48`, tot && val(tot, 'Tons') === '272 t' && val(tot, 'Net') === '$2,558.00'
    && val(tot, 'Sales tax') === '$18.48' && val(tot, 'Total due') === '$2,576.48', tot && tot.rows);
  ok(`${at}: …amber notes: 250 tons more than one load; December 2026's royalties locked; the note that Mathis adds it for this login`,
    c && c.warnings.some(w => /250 tons .* more than one load/.test(w)) && c.warnings.some(w => /Royalties for December 2026 are locked/.test(w))
    && c.notes.includes('Added by Mathis for ql.office.'), c && [c.warnings, c.notes]);
  ok(`${at}: …a green Confirm, nothing to type`, c && hue(c.confirmBg) === 'green' && !c.typed, c && c.confirmBg);
  if (phone) {
    ok('phone: the card fits the screen: nothing wider than it, no sideways scroll', fits(c), c && [c.box, c.view, c.wide]);
    ok('phone: …Confirm on screen, a finger\'s size', c && c.btn && c.btn.right <= c.view.w + 1 && c.btn.left >= 0 && c.btn.h >= 32, c && c.btn);
  }
  await shot(C, `ql-add-${at}`);
  const d = c && c.status === 'proposed' ? await confirmCard(C) : null;
  const added = (await lines()).filter(x => x.date === '2026-12-10');
  ok(`${at}: confirmed: done, both lines stored at once`, d && d.status === 'done' && added.length === 2 && added.some(x => x.tons === 250) && added.some(x => x.pricePerTon === 14),
    d && [d.status, d.err, d.res, added]);

  await ask(C, DEL1);
  const del = await waitCard(C, x => x.status === 'proposed', 10000);
  ok(`${at}: a line's delete: red, "12/02 Sample Customer A 22 t" to type, every figure shown`, del && del.status === 'proposed' && hue(del.confirmBg) === 'red' && del.typed
    && /12\/02 Sample Customer A 22 t/.test(del.typed.label + del.text) && FIGURES.every(k => del.blocks[0].rows.some(r => r.k === k)), del && [del.confirmBg, del.typed, del.err]);
  if (phone) ok('phone: …the delete card fits too', fits(del), del && [del.box, del.view, del.wide]);
  await shot(C, `ql-delete-${at}`);
  const loc = C.locator(SEL).last();
  await loc.locator('[data-k="typed"]').fill('12/02 Sample Customer A');
  const shut = await loc.locator('[data-k="confirm"]').isDisabled().catch(() => null);
  ok(`${at}: …the wrong words: Confirm stays shut`, shut === true, shut);
  const dd = await confirmCard(C, '12/02 Sample Customer A 22 t');
  ok(`${at}: …typed: the line gone`, dd && dd.status === 'done' && !(await lines()).some(x => x.id === 'o1'), dd && [dd.status, dd.err]);
  const undoBtn = C.locator(SEL).last().locator('[data-k="undo"]');
  const hasUndo = await undoBtn.count();
  if (hasUndo) await undoBtn.click();
  const uc = hasUndo ? await waitCard(C, x => x.status === 'proposed', 10000) : null;
  const ud = uc && uc.status === 'proposed' ? await confirmCard(C) : null;
  ok(`${at}: its Undo puts the line back as it was`, ud && ud.status === 'done' && (await lines()).some(x => x.id === 'o1' && x.tons === 22 && x.pricePerTon === 18.5),
    [hasUndo, uc && uc.status, ud && [ud.status, ud.err]]);

  // RS-5: ten lines on one card, short enough to check against a ticket book and reach Confirm.
  await ask(C, TEN);
  const t = await waitCard(C, x => x.status === 'proposed', 10000);
  const tt = blockAt(t, /^Totals/), te = blockAt(t, /^Each line/);
  const screens = t ? t.box.height / t.view.h : null;
  ok(`${at}: a ten-line card: ten short rows and the totals (55 t, total due $583.00), about ${screens && screens.toFixed(1)} screens tall (was 6 on a desk, 10 on a phone)`,
    t && te && te.rows.length === 10 && tt && val(tt, 'Tons') === '55 t' && val(tt, 'Total due') === '$583.00' && screens <= (phone ? 3.5 : 2),
    t && { height: t.box.height, view: t.view, blocks: t.blocks.map(b => [b.head, b.rows.length]) });
  if (phone) ok('phone: …the ten-line card fits the width', fits(t), t && [t.box, t.view, t.wide]);
  await shot(C, `ql-ten-${at}`);
  if (t && t.status === 'proposed') await C.locator(SEL).last().locator('[data-k="cancel"]').click().catch(() => {});

  if (phone) {
    await ask(C, EDIT1);
    const e = await waitCard(C, x => x.status === 'proposed', 10000);
    const b = e && e.blocks[0];
    ok('phone: a change card shows each changed figure before and after (tons, price, net)', b && val(b, 'Tons').includes('12 t') && /14 t/.test(val(b, 'Tons'))
      && (b.rows.find(r => r.k === 'Price / Ton') || {}).was === '$20.00' && (b.rows.find(r => r.k === 'Net') || {}).was === '$240.00' && /\$294\.00/.test(val(b, 'Net')),
    b && b.rows);
    ok('phone: …and fits the screen', fits(e), e && [e.box, e.view, e.wide]);
    await shot(C, 'ql-edit-phone');
    const ed = e && e.status === 'proposed' ? await confirmCard(C) : null;
    ok('phone: …confirmed: 14 t at $21.00 stored', ed && ed.status === 'done' && (await lines()).some(x => x.id === 'o2' && x.tons === 14 && x.pricePerTon === 21), ed && [ed.status, ed.err]);
  }
  ok(`${at}: no page errors`, !C.errors.length, C.errors);
  await ctx.close();
}

async function offered() {
  await seed();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const O = await openConsole(ctx, 'ql.office');
  await ask(O, DEL1);
  ok('a Quarry level 2: the delete tool', offeredLast().includes('propose_quarry_sale_line_delete'), offeredLast());
  await ask(O, EDIT1);
  ok('…and the change tool', offeredLast().includes('propose_quarry_sale_line_change'), offeredLast());
  const S = await openConsole(ctx, 'ql.scale');
  await ask(S, EDIT1);
  const a = offeredLast();
  await ask(S, DEL1);
  ok('a Quarry Sales-only login: none of these tools', !a.some(n => MINE.test(n)) && !offeredLast().some(n => MINE.test(n)), [a, offeredLast()]);
  await ctx.close();
}

(async () => {
  let launched = false;
  try {
    await setUp();
    browser = await chromium.launch({ headless: true, executablePath: CHROME });
    launched = true;
    model = standIn;
    await section('1. At a desk: the add, delete and Undo cards', () => cardsAt({ width: 1400, height: 950 }, false));
    await section('2. On a phone: the same cards fit, and a change card', () => cardsAt({ width: 390, height: 844 }, true));
    await section('3. Who is offered these tools', offered);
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
