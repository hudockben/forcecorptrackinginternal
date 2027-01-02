#!/usr/bin/env node
'use strict';
/**
 * Quarry ▸ Sales Tracking saves one line at a time (the Quarry page's build
 * 1, 7B-2), in a real Chromium at a desk (1440×900) and on a phone
 * (390×844), against the real api/data/[key].js and
 * api/quarry-sales-submissions.js on a real database.
 *
 * Until 7B-2 each change on the tab saved the whole list the tab had read, so
 * a window left open put its old copy back over everyone's changes since.
 * What is checked is what is sent and what is STORED, after real clicks and
 * keystrokes:
 *   - a typed box sends one op naming only its field, after the typing; a
 *     pick goes at once; + Add Row an add; the ✕ a remove; a form sale's
 *     Price / Ton a set on that sale; the list is never sent whole;
 *   - the ✕ and Delete N Rows show an Undo link for 30 seconds that puts the
 *     line(s) back in one step, and is gone after; a form sale's ✕ never
 *     shows one;
 *   - the minute's read (and coming back to the window) never lands under a
 *     box with the cursor in it, and lands once the cursor leaves;
 *   - a line removed on another screen goes with a note; the list busy or an
 *     answer lost is asked again under the same request id (made once); a
 *     refusal is said beside the line, which stays (a new line too) until
 *     Dismiss;
 *   - a change typed as the tab closes still arrives;
 *   - Delete N Rows counts on a fresh read, asks with that count, removes in
 *     one step checked against that read (a change landing in between is
 *     kept: the page reads again and asks again);
 *   - Bulk Upload says which Row IDs were deleted before (added back as new
 *     lines), shows its preview again when the list changed under it, and
 *     saves new list names only once its lines land;
 *   - the out-of-date banner, and the other tabs' saves say the server's
 *     words;
 *   - nothing draws the table again under a box being typed in (an Undo's
 *     answer, the tab's read after + Add Row, another line's refusal), so
 *     the keys typed go on in that box, and a half-typed name is never
 *     saved; drawn again all the same, the cursor, the caret and the
 *     half-typed name stay with the same box of the same line (RS-1);
 *   - the notes come and go over the foot of the window, and the table does
 *     not move (RS-3); on a phone a line's "Not saved" words and Dismiss
 *     stay on screen when the table scrolls sideways (RS-4).
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/<a test db> node scripts/test-quarry-sales-ops-browser.js
 *      (auth-schema.sql, then neon-schema.sql). Needs playwright; skips
 *      cleanly without it. PW_CHROMIUM names the browser to use. Every name
 *      below is made up.
 *
 * On 0a984e9b (before 7B-2) the page saves the whole list with a PUT, has no
 * Undo link, no banner and no preview notes: those checks fail there.
 */
let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
const fs = require('fs');
const http = require('http');
const path = require('path');
const Module = require('module');
const { Pool, types } = require('pg');
types.setTypeParser(1082, v => v);

const DB = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
if (!/test/i.test((DB.split('/').pop() || '').split('?')[0])) {
  console.error('Refusing to run: PG_TEST_URL does not name a test database.'); process.exit(1);
}
process.env.JWT_SECRET = process.env.JWT_SECRET || 'quarry-sales-ops-test';
process.env.DATABASE_URL = DB;
const ROOT = path.resolve(__dirname, '..');
const CO = 'TQOPS';
const OFFICE = { companyCode: CO, userId: 9731, username: 'tqoffice', divisionRoles: { quarry: 'level2' } };
const OTHER = { companyCode: CO, userId: 9732, username: 'tqother', divisionRoles: { quarry: 'level3' } };
const pool = new Pool({ connectionString: DB, max: 8 });
const q = (text, values = []) => pool.query(text, values).then(r => r.rows);
const sqlTag = (strings, ...values) => (typeof strings === 'string' ? q(strings, values[0] || [])
  : q(strings.reduce((t, s, i) => t + s + (i < values.length ? '$' + (i + 1) : ''), ''), values));

const realAuth = path.join(ROOT, 'api', 'lib', 'auth.js');
const load = Module._load;
let authOf = () => OFFICE;
Module._load = function (request, parent) {
  if (request === '@neondatabase/serverless') return { neon: () => sqlTag };
  if (/lib\/auth$/.test(request) && parent && /(quarry-sales-submissions|\[key\])\.js$/.test(parent.filename || '')) {
    return Object.assign({}, load.call(this, realAuth, parent), { requireAuth: req => authOf(req) });
  }
  return load.apply(this, arguments);
};
authOf = req => (req && req.headers && req.headers['x-test-user'] === 'other' ? OTHER : OFFICE);
const sales = require(path.join(ROOT, 'api', 'quarry-sales-submissions.js'));
const data = require(path.join(ROOT, 'api', 'data', '[key].js'));

let passed = 0, failed = 0;
const ok = (l, c, d) => { if (c) { passed++; console.log('  ✓ ' + l); } else { failed++; console.log('  ✗ ' + l + (d !== undefined ? '  — ' + (typeof d === 'string' ? d : JSON.stringify(d)) : '')); } };
const eq = (l, a, b) => ok(l, JSON.stringify(a) === JSON.stringify(b), `got ${JSON.stringify(a)}, expected ${JSON.stringify(b)}`);
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ── The server: the pages, and the two endpoints Sales Tracking uses ─────
const SK = 'fct_quarry_sales';
const reqs = [];            // every API request: { method, key, action, body, rev }
let fault = null;           // (info) → null | { code, body } | 'drop-after' | { before: async fn }; any with { delay: ms } answers that late
let minRev = null;          // a floor to announce instead of the server's own
async function handle(handler, method, query, body, headers) {
  const out = { code: 200, body: { ok: true }, headers: {} };
  const r = {
    setHeader(k, v) { out.headers[k] = v; }, status(c) { out.code = c; return this; },
    json(b) { out.body = b; return this; }, end() { return this; }, send(b) { out.body = b; return this; },
  };
  try { await handler({ method, query, body, headers }, r); }
  catch (err) { out.code = 500; out.body = { error: err.message }; }
  return out;
}
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname.startsWith('/api/')) {
    let raw = '';
    for await (const c of req) raw += c;
    const query = Object.fromEntries(u.searchParams);
    const m = /^\/api\/data\/([^/]+)$/.exec(u.pathname);
    const handler = u.pathname === '/api/quarry-sales-submissions' ? sales : m ? data : null;
    if (m) query.key = decodeURIComponent(m[1]);
    let body = {};
    try { body = raw ? JSON.parse(raw) : {}; } catch { body = {}; }
    const info = { method: req.method, key: query.key || null, action: query.action || null, path: u.pathname, body, rev: req.headers['x-fct-page-rev'] || null };
    reqs.push(info);
    let out = { code: 200, body: { ok: true }, headers: {} };
    const f = handler && fault ? fault(info) : null;
    if (f && f.delay) await sleep(f.delay);
    if (f && f.code) out = { code: f.code, body: f.body, headers: {} };
    else if (handler) {
      if (f && f.before) await f.before();
      out = await handle(handler, req.method, query, body, req.headers);
      if (f === 'drop-after') return req.socket.destroy();
    }
    const h = Object.assign({}, out.headers, { 'Content-Type': 'application/json' });
    if (minRev && h['X-FCT-Min-Quarry-Rev']) h['X-FCT-Min-Quarry-Rev'] = minRev;
    res.writeHead(out.code, h);
    return res.end(JSON.stringify(out.body));
  }
  const file = path.join(ROOT, decodeURIComponent(u.pathname));
  if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': file.endsWith('.js') ? 'text/javascript' : 'text/html' });
  return res.end(fs.readFileSync(file));
});
// One fault, for the next request it matches, then gone.
const once = (match, what) => { fault = info => { if (!match(info)) return null; fault = null; return what; }; };
const isOp = (op, id) => info => info.method === 'POST' && info.key === SK && info.body && info.body.op === op && (id === undefined || info.body.id === id);
const isMulti = info => info.method === 'POST' && info.key === SK && info.body && Array.isArray(info.body.ops);

// Another screen's change, through the same handler.
let otherRid = 0;
const remote = body => handle(data, 'POST', { key: SK }, Object.assign({ rid: `other.${process.pid}.${++otherRid}` }, body),
  { 'x-fct-page-rev': '1', 'x-test-user': 'other' });

const LISTS = {
  location:  [{ id: 'l1', name: 'Sample Pit One' }, { id: 'l2', name: 'Sample Pit Two' }],
  product:   [{ id: 'p1', name: 'Sample Quarry Product' }, { id: 'p2', name: 'Sample Quarry Product Two' }],
  customer:  [{ id: 'c1', name: 'Sample Customer A' }, { id: 'c2', name: 'Sample Customer B', taxable: true, taxRate: 6 }],
  employees: [{ id: 'e1', name: 'Test Foreman One' }],
  equipment: [], tasks: [],
};
const line = (id, date, extra = {}) => Object.assign({
  id, date, locationId: 'l1', locationName: 'Sample Pit One', employeeId: 'e1', employeeName: 'Test Foreman One',
  customerId: 'c1', customerName: 'Sample Customer A', productId: 'p1', productName: 'Sample Quarry Product', tons: 5, payment: 'Cash', pricePerTon: 10,
}, extra);
const QS = `${CO}:${SK}`;
let formRow = null, formSub = null;
async function setUp() {
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [`${CO}:%`]);
  for (const t of ['quarry_sales_submissions', 'quarry_sales_entries', 'record_tombstones']) await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]);
  try { await q(`DELETE FROM blob_write_leases WHERE key LIKE $1`, [`${CO}:%`]); } catch { /* not in this schema */ }
  await q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW()), ($3, $4::jsonb, NOW())`,
    [`${CO}:fct_quarry_lists`, JSON.stringify(LISTS), QS, JSON.stringify([
      line('h1', '2026-08-01'), line('h2', '2026-08-02', { tons: 6 }), line('h3', '2026-08-03', { tons: 7, customerId: 'c2', customerName: 'Sample Customer B' }),
      line('y1', '2025-03-01', { tons: 1 }), line('y2', '2025-03-02', { tons: 2 }),
    ])]);
  const s = { work_date: '2026-08-05', location_id: 'l1', location_name: 'Sample Pit One', employee_id: 'e1', employee_name: 'Test Foreman One', customer_id: 'c1',
    customer_name: 'Sample Customer A', product_id: 'p1', product_name: 'Sample Quarry Product', tons: 20, payment: 'Credit', price_per_ton: 21 };
  const [r] = await q(`INSERT INTO quarry_sales_submissions (company_code, user_id, username, status, work_date, location_id, location_name, employee_id,
      employee_name, customer_id, customer_name, product_id, product_name, tons, payment, price_per_ton, amount_charged)
    VALUES ($1, 9733, 'tqfield', 'submitted', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 420) RETURNING id`,
    [CO, s.work_date, s.location_id, s.location_name, s.employee_id, s.employee_name, s.customer_id, s.customer_name, s.product_id, s.product_name, s.tons, s.payment, s.price_per_ton]);
  await sales._test.injectSalesRow(sqlTag, CO, Object.assign({ id: r.id }, s));
  formSub = r.id;
  formRow = `qss-${r.id}-row`;
}
const stored = async () => ((await q(`SELECT value FROM app_data WHERE key = $1`, [QS]))[0] || {}).value || [];
const storedLine = async id => (await stored()).find(r => r.id === id);
const storedLists = async () => ((await q(`SELECT value FROM app_data WHERE key = $1`, [`${CO}:fct_quarry_lists`]))[0] || {}).value;
async function until(read, want, ms = 6000) {
  const end = Date.now() + ms;
  let v;
  do { v = await read(); if (want(v)) return v; await sleep(40); } while (Date.now() < end);
  return v;
}
const mark = () => reqs.length;
const since = (n, pred = () => true) => reqs.slice(n).filter(pred);
const salesPosts = n => since(n, i => i.method === 'POST' && i.key === SK);
const salesPuts = () => reqs.filter(i => i.method === 'PUT' && i.key === SK);

(async () => {
  await q(`INSERT INTO companies (code, name) VALUES ($1, 'Test Quarry Ops Co') ON CONFLICT (code) DO NOTHING`, [CO]);
  await q(`DELETE FROM users WHERE id IN (9731, 9732, 9733)`);
  await q(`INSERT INTO users (id, company_code, username, password_hash, role) VALUES (9731, $1, 'tqoffice', 'x', 'level2'), (9732, $1, 'tqother', 'x', 'level3'), (9733, $1, 'tqfield', 'x', 'level1')`, [CO]);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  // Nothing off this machine; the whole of Chromium (a closing tab's last
  // requests are dropped by the headless shell).
  const browser = await chromium.launch(Object.assign({ args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] },
    process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : { channel: 'chromium' }));
  const errors = [];

  async function showSales(page, year = '2026') {
    await page.evaluate(() => switchTab('sales'));
    await page.waitForFunction(() => salesLoaded);
    await page.waitForLoadState('networkidle');
    await page.evaluate(y => setYearFilter('sales', y), year);
  }
  async function open(view = { viewport: { width: 1440, height: 900 } }) {
    const context = await browser.newContext(view);
    const page = await context.newPage();
    page.said = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('dialog', d => { page.said.push(d.message()); d.accept(); });
    await page.addInitScript(() => {
      localStorage.setItem('fct_token', 'x.y.z');
      localStorage.setItem('fct_user', JSON.stringify({ userId: 9731, username: 'tqoffice', companyCode: 'TQOPS', companyName: 'Test Quarry Ops Co' }));
      localStorage.setItem('fct_division', 'quarry');
    });
    await page.goto(base + '/quarry.html');
    await showSales(page);
    return page;
  }
  const at = (page, id, selector) => page.evaluateHandle(({ id, selector }) => {
    const i = salesRows.findIndex(r => r.id === id);
    return i < 0 ? null : document.querySelector(`#salesTbody tr[data-row="${i}"] ${selector}`);
  }, { id, selector }).then(h => h.asElement());
  const shown = (page, id) => page.evaluate(id => {
    const i = salesRows.findIndex(r => r.id === id);
    const tr = i < 0 ? null : document.querySelector(`#salesTbody tr[data-row="${i}"]`);
    return !!tr && tr.style.display !== 'none';
  }, id);
  const cb = f => `.cb[data-field="${f}"] .cb-input`;
  const TONS = 'td:nth-child(6) input';
  const PRICE = 'td:nth-child(8) input';
  const undoLinks = page => page.locator('#salesNotes .sales-undo');
  const notes = page => page.evaluate(() => [...document.querySelectorAll('#salesNotes .sales-note-text')].map(e => e.textContent));
  const leaveTable = page => page.mouse.click(700, 12);

  try {
    await setUp();
    let page = await open();

    console.log('\n[a typed box: one op, naming only its field]');
    let n = mark();
    await (await at(page, 'h1', TONS)).fill('12');
    let got = await until(() => storedLine('h1'), r => r && r.tons === 12);
    let posts = salesPosts(n);
    eq('tons typed on a line: one POST, a set of that line naming only tons', posts.map(p => [p.body.op, p.body.id, p.body.fields]), [['set', 'h1', { tons: 12 }]]);
    ok('…sent with the page\'s build (X-FCT-Page-Rev: 1) and a request id', posts.length === 1 && posts[0].rev === '1' && /^qs[a-z0-9]+\.[a-z0-9]+\.\d+$/.test(posts[0].body.rid || ''), posts.map(p => [p.rev, p.body.rid]));
    eq('…stored, and no other line moved', [got.tons, (await storedLine('h2')).tons, (await storedLine('h3')).tons], [12, 6, 7]);
    n = mark();
    const h2tons = await at(page, 'h2', TONS);
    await h2tons.fill('');
    await h2tons.type('34');
    await until(() => storedLine('h2'), r => r && r.tons === 34);
    await sleep(900);
    eq('typing several keys sends one op, after the typing', salesPosts(n).map(p => p.body.fields), [{ tons: 34 }]);

    console.log('\n[a pick goes at once]');
    n = mark();
    await (await at(page, 'h2', cb('customer'))).click();
    await page.locator('.cb-menu:not([hidden]) .cb-opt', { hasText: 'Sample Customer B' }).click();
    got = await until(() => storedLine('h2'), r => r && r.customerId === 'c2');
    eq('a customer picked: one set of the customer\'s id and name', salesPosts(n).map(p => p.body.fields), [{ customerId: 'c2', customerName: 'Sample Customer B' }]);
    eq('…stored, the rest of the line as it was', [got.customerName, got.tons, got.productName], ['Sample Customer B', 34, 'Sample Quarry Product']);

    console.log('\n[a form sale: its price is a set on that sale]');
    n = mark();
    await (await at(page, formRow, PRICE)).fill('18.5');
    got = await until(() => storedLine(formRow), r => r && r.pricePerTon === 18.5);
    eq('Price / Ton on a form sale: a set of that sale naming only pricePerTon', salesPosts(n).map(p => [p.body.op, p.body.id, p.body.fields]), [['set', formRow, { pricePerTon: 18.5 }]]);
    eq('…stored, the sale as submitted otherwise', [got.pricePerTon, got.tons, got.customerName], [18.5, 20, 'Sample Customer A']);

    console.log('\n[+ Add Row, and the ✕ with its Undo link]');
    n = mark();
    await page.click('#salesAddBtn');
    const addPost = (await until(async () => salesPosts(n), p => p.length >= 1))[0];
    const newId = addPost && addPost.body.id;
    got = await until(() => storedLine(newId), r => !!r);
    ok('+ Add Row: one add of the new line, stored under the page\'s id', addPost && addPost.body.op === 'add' && got && got.date === addPost.body.row.date, addPost && addPost.body);
    await page.evaluate(() => setYearFilter('sales', 'all'));
    await (await at(page, newId, TONS)).fill('3.5');
    got = await until(() => storedLine(newId), r => r && r.tons === 3.5);
    eq('…then its tons as a set of it', got && got.tons, 3.5);
    await page.evaluate(() => setYearFilter('sales', '2026'));

    n = mark();
    const undoBefore = await undoLinks(page).count();
    await (await at(page, 'h3', '.row-del-btn')).click();
    await until(() => storedLine('h3'), r => !r);
    eq('the ✕ on a line: one remove of it, no pop-up asked', [salesPosts(n).map(p => [p.body.op, p.body.id]), page.said.length], [[['remove', 'h3']], 0]);
    await page.waitForSelector('#salesNotes .sales-undo');
    ok('…and an Undo link shows above the table', (await undoLinks(page).count()) === undoBefore + 1 && (await notes(page)).some(t => /^Deleted 08\/03 Sample Customer B 7 t\.$/.test(t)), await notes(page));
    n = mark();
    await undoLinks(page).last().click();
    got = await until(() => storedLine('h3'), r => !!r);
    eq('Undo puts the line back as it was, in one request (a restore naming that remove)',
      [got && [got.tons, got.customerName, got.date], salesPosts(n).map(p => [p.body.op, p.body.id, !!p.body.of])], [[7, 'Sample Customer B', '2026-08-03'], [['restore', 'h3', true]]]);
    await page.waitForFunction(() => salesRows.some(r => r.id === 'h3'));
    ok('…and it is on screen again, the link gone', await shown(page, 'h3') && (await undoLinks(page).count()) === undoBefore);

    console.log('\n[the Undo link lasts 30 seconds]');
    await (await at(page, 'h3', '.row-del-btn')).click();
    await until(() => storedLine('h3'), r => !r);
    await page.waitForSelector('#salesNotes .sales-undo');
    const t0 = Date.now();
    await sleep(27000);
    ok('still there after 27 seconds', (await undoLinks(page).count()) === 1);
    await sleep(Math.max(0, 30600 - (Date.now() - t0)));
    ok('gone after 30 seconds, and the line stays deleted', (await undoLinks(page).count()) === 0 && !(await storedLine('h3')));
    await remote({ op: 'restore', id: 'h3' }).catch(() => {});   // not this login's: refused, h3 stays out

    console.log('\n[a form sale\'s ✕ never shows the link]');
    n = mark();
    await (await at(page, formRow, '.row-del-btn')).click();
    await until(() => storedLine(formRow), r => !r);
    await sleep(400);
    ok('removed with its submission (asked first, as before), and no Undo link',
      since(n, i => i.method === 'DELETE' && i.path === '/api/quarry-sales-submissions').length === 1 && (await undoLinks(page).count()) === 0
        && page.said.some(s => /deleted from Sales Tracking and from the submitter's list/.test(s)), page.said);
    page.said.length = 0;

    console.log('\n[the minute\'s read never lands under a box being typed in]');
    await remote({ op: 'set', id: 'h1', fields: { tons: 50, customerId: 'c2', customerName: 'Sample Customer B' } });
    const h2box = await at(page, 'h2', TONS);
    await h2box.click();
    n = mark();
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await sleep(500);
    ok('coming back to the window with the cursor in the table: nothing is read', since(n, i => i.method === 'GET' && i.key === SK).length === 0);
    await h2box.fill('9');
    eq('the other line on screen is as it was read', await (await at(page, 'h1', TONS)).evaluate(e => e.value), '12');
    await leaveTable(page);
    await until(async () => (await at(page, 'h1', TONS)).evaluate(e => e.value), v => v === '50');
    eq('once the cursor leaves: what was typed is saved, then the list is read, the other screen\'s change on screen',
      [(await storedLine('h2')).tons, await (await at(page, 'h1', TONS)).evaluate(e => e.value), await (await at(page, 'h1', cb('customer'))).evaluate(e => e.value),
        await (await at(page, 'h2', TONS)).evaluate(e => e.value)], [9, '50', 'Sample Customer B', '9']);

    console.log('\n[a line removed on another screen]');
    await remote({ op: 'remove', id: 'h2' });
    await (await at(page, 'h2', TONS)).fill('10');
    await leaveTable(page);
    await page.waitForFunction(() => [...document.querySelectorAll('#salesNotes .sales-note-text')].some(e => /removed elsewhere/.test(e.textContent)));
    await page.waitForFunction(() => !salesRows.some(r => r.id === 'h2'));
    ok('typed on it: the line goes, with a note saying it was removed elsewhere, and nothing is stored',
      !(await storedLine('h2')) && (await notes(page)).some(t => /^08\/02 Sample Customer B 10 t: this line was removed elsewhere, so the change was not saved\.$/.test(t)), await notes(page));

    console.log('\n[the list busy, an answer lost, a refusal]');
    n = mark();
    once(isOp('set', 'h1'), { code: 409, body: { error: 'Busy', detail: 'Sales Tracking is busy.' } });
    await (await at(page, 'h1', TONS)).fill('51');
    await leaveTable(page);
    got = await until(() => storedLine('h1'), r => r && r.tons === 51);
    posts = salesPosts(n);
    ok('the list busy: asked again under the same request id, then stored, with no mark',
      got.tons === 51 && posts.length === 2 && posts[0].body.rid === posts[1].body.rid && !(await page.evaluate(() => document.querySelector('#salesTbody tr.op-unsaved'))), posts.map(p => p.body.rid));
    n = mark();
    once(isOp('add'), 'drop-after');
    await page.evaluate(() => setYearFilter('sales', 'all'));
    await page.click('#salesAddBtn');
    posts = await until(async () => salesPosts(n), p => p.length >= 2, 10000);
    const dropId = posts[0] && posts[0].body.id;
    await sleep(500);
    ok('an add made but its answer lost: asked again under the same id, made once',
      posts.length === 2 && posts[0].body.rid === posts[1].body.rid && (await stored()).filter(r => r.id === dropId).length === 1
        && !(await page.evaluate(() => document.querySelector('#salesTbody tr.op-unsaved'))), posts.map(p => [p.body.op, p.body.rid]));
    await page.evaluate(() => setYearFilter('sales', '2026'));

    once(isOp('set', 'h1'), { code: 403, body: { error: 'Refused', detail: 'Sample refusal words.' } });
    await (await at(page, 'h1', TONS)).fill('52');
    await leaveTable(page);
    await page.waitForSelector('#salesTbody tr.op-unsaved');
    const noteText = await page.evaluate(() => document.querySelector('#salesTbody tr.op-note-row .op-note-text').textContent);
    ok('refused: the server\'s words beside the line, marked not saved, no pop-up, nothing stored',
      noteText === 'Not saved: Sample refusal words.' && page.said.length === 0 && (await storedLine('h1')).tons === 51, [noteText, page.said]);
    await page.click('#salesTbody tr.op-note-row button');
    await until(async () => (await at(page, 'h1', TONS)).evaluate(e => e.value), v => v === '51');
    ok('Dismiss: the list read again, the line as stored', !(await page.evaluate(() => document.querySelector('#salesTbody tr.op-unsaved'))));

    n = mark();
    once(isOp('add'), { code: 403, body: { error: 'Refused', detail: 'Sample add refusal.' } });
    await page.click('#salesAddBtn');     // dated today: outside the 2026 filter
    await page.waitForSelector('#salesTbody tr.op-unsaved');
    const keptId = salesPosts(n)[0].body.id;
    ok('a refused add is kept on screen, outside the filters too, with the words', await shown(page, keptId)
      && (await page.evaluate(() => document.querySelector('#salesTbody tr.op-note-row .op-note-text').textContent)) === 'Not saved: Sample add refusal.' && !(await storedLine(keptId)));
    await page.click('#salesTbody tr.op-note-row button');
    await page.waitForFunction(id => !salesRows.some(r => r.id === id), keptId);
    ok('…until Dismiss', true);

    console.log('\n[the out-of-date banner]');
    once(isOp('set', 'h1'), { code: 409, body: { error: 'Reload', detail: 'This page is out of date, so the change was not saved. Reload the page, then make the change again.' } });
    await (await at(page, 'h1', TONS)).fill('53');
    await leaveTable(page);
    await page.waitForSelector('#quarryOldPage:not([hidden])');
    ok('an answer saying the page is out of date: the banner shows, and the line says why',
      /out of date/.test(await page.textContent('#quarryOldPage')) && /^Not saved: This page is out of date/.test(await page.evaluate(() => document.querySelector('#salesTbody tr.op-note-row .op-note-text').textContent)));
    await page.click('#salesTbody tr.op-note-row button');
    await page.evaluate(() => { document.getElementById('quarryOldPage').hidden = true; });
    minRev = '2';
    await page.evaluate(() => refreshSales());
    await page.waitForSelector('#quarryOldPage:not([hidden])', { timeout: 5000 }).catch(() => {});
    ok('a read naming a later build than the page\'s: the banner shows', await page.evaluate(() => !document.getElementById('quarryOldPage').hidden));
    minRev = null;

    console.log('\n[the other tabs\' saves say the server\'s words]');
    once(info => info.method === 'PUT' && info.key === 'fct_quarry_lists', { code: 409, body: { error: 'Reload', detail: 'Sample list words.' } });
    page.said.length = 0;
    await page.evaluate(() => { quarryLists.customer = quarryLists.customer.concat([{ id: 'c9', name: 'Sample Customer Z' }]); scheduleSave(); });
    await until(async () => page.said.length, v => v > 0);
    ok('a list save refused: "Not saved:" and the server\'s words', /^Not saved: Sample list words\.$/.test(page.said[0] || ''), page.said);
    page.said.length = 0;
    await page.close();

    console.log('\n[a change typed as the tab closes]');
    page = await open();
    await (await at(page, 'h1', TONS)).fill('61');
    await page.close({ runBeforeUnload: true });
    got = await until(() => storedLine('h1'), r => r && r.tons === 61);
    eq('tons typed and never left still arrive', got.tons, 61);
    page = await open();
    const dateBox = await at(page, 'h1', 'input[type=date]');
    await dateBox.focus();
    await page.keyboard.type('08152026');
    await page.close({ runBeforeUnload: true });
    got = await until(() => storedLine('h1'), r => r && r.date === '2026-08-15');
    eq('a date typed and the tab closed with the cursor still in it arrives', got.date, '2026-08-15');

    console.log('\n[Delete N Rows: counted on a fresh read, one step, with Undo]');
    page = await open();
    await page.evaluate(() => setYearFilter('sales', '2025'));
    await page.waitForFunction(() => /Delete 2 Rows/.test(document.getElementById('salesDeleteFilteredBtn').textContent));
    await remote({ op: 'add', row: line('y3', '2025-03-05', { tons: 3 }) });     // another screen, since the page read
    n = mark();
    await page.click('#salesDeleteFilteredBtn');
    await until(() => stored(), v => !v.some(r => /^y/.test(r.id)));
    ok('asked with the count on the list as it is now (3, not the 2 on screen), saying Undo lasts 30 seconds',
      /^Delete 3 Sales Tracking rows matching 2025/.test(page.said[0] || '') && /Undo link shows for 30 seconds/.test(page.said[0]) && /a re-upload adds lines deleted since then back as new lines/.test(page.said[0]), page.said);
    posts = since(n, isMulti);
    ok('…removed in one request checked against that read, form sales never in it',
      posts.length === 1 && posts[0].body.ops.map(o => o.op + ':' + o.id).sort().join(',') === 'remove:y1,remove:y2,remove:y3' && typeof posts[0].body.read === 'string', posts.map(p => p.body));
    await page.waitForSelector('#salesNotes .sales-undo');
    ok('…and an Undo link for them', (await notes(page)).some(t => t === 'Deleted 3 lines.'), await notes(page));
    n = mark();
    await undoLinks(page).last().click();
    await until(() => stored(), v => ['y1', 'y2', 'y3'].every(id => v.some(r => r.id === id)));
    posts = since(n, isMulti);
    ok('Undo puts all three back in one request', posts.length === 1 && posts[0].body.ops.every(o => o.op === 'restore' && o.of) && posts[0].body.ops.length === 3, posts.map(p => p.body));
    await page.waitForFunction(() => ['y1', 'y2', 'y3'].every(id => salesRows.some(r => r.id === id)));
    ok('…and they are on screen again', (await notes(page)).some(t => t === '3 lines are back.'), await notes(page));
    // The year menu fell back to this year when 2025 had no line left (as it
    // always has); 2025 again.
    await page.evaluate(() => setYearFilter('sales', '2025'));
    await page.waitForFunction(() => /Delete 3 Rows/.test(document.getElementById('salesDeleteFilteredBtn').textContent));
    page.said.length = 0;

    // A change landing between the fresh read and the delete: kept.
    once(isMulti, { before: () => remote({ op: 'set', id: 'y1', fields: { date: '2026-03-01' } }) });
    await page.click('#salesDeleteFilteredBtn');
    await until(() => stored(), v => !v.some(r => r.id === 'y2' || r.id === 'y3'), 10000);
    got = await storedLine('y1');
    ok('a line changed between the read and the delete is not deleted: refused whole, read again, asked again with the new count',
      /^Delete 3 /.test(page.said[0] || '') && /changed since/i.test(page.said[1] || '') && /^Delete 2 /.test(page.said[2] || '') && got && got.date === '2026-03-01', page.said);
    page.said.length = 0;

    console.log('\n[Bulk Upload: one step, checked on a fresh read]');
    await page.evaluate(() => setYearFilter('sales', 'all'));
    const csvLine = cells => cells.map(c => (/[,"]/.test(String(c)) ? `"${String(c).replace(/"/g, '""')}"` : String(c))).join(',');
    const csv = [
      csvLine(['Date', 'Location', 'Employee', 'Customer', 'Product', 'Tons', 'Payment', 'Price / Ton', 'Sales Tax', 'Net Sales', 'Total Due', 'Source', 'Row ID']),
      csvLine(['2026-08-15', 'Sample Pit One', 'Test Foreman One', 'Sample Customer B', 'Sample Quarry Product', '77', 'Cash', '10', '', '', '', 'Sales Tracking', 'h1']),
      csvLine(['2025-03-02', 'Sample Pit One', 'Test Foreman One', 'Sample Customer A', 'Sample Quarry Product', '2', 'Cash', '10', '', '', '', 'Sales Tracking', 'y2']),
      csvLine(['2026-09-09', 'Sample Pit Two', 'Test Foreman One', 'Sample Customer C', 'Sample Quarry Product Two', '4', 'Credit', '12', '', '', '', '', '']),
    ].join('\n') + '\n';
    await page.click('#salesBulkBtn');
    await page.setInputFiles('#salesUploadFile', { name: 'sales.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
    await page.waitForFunction(() => /deleted earlier — will be added as a new line/.test(document.getElementById('salesUploadResult').textContent));
    ok('the preview says which Row ID was deleted before: it comes back as a new line', true);
    once(isMulti, { code: 403, body: { error: 'Refused', detail: 'Sample import refusal.' } });
    const listsBefore = await storedLists();
    await page.click('#salesUploadConfirm');
    await until(async () => page.said.length, v => v > 0);
    await sleep(300);
    ok('refused: said in the server\'s words, nothing stored, no new list name made',
      /^Nothing was imported: Sample import refusal\.$/.test(page.said[0] || '') && (await storedLine('h1')).tons === 61
        && JSON.stringify(await storedLists()) === JSON.stringify(listsBefore) && !(await page.evaluate(() => quarryLists.customer.some(c => c.name === 'Sample Customer C'))), page.said);
    page.said.length = 0;
    await remote({ op: 'set', id: 'h1', fields: { tons: 77, customerId: 'c2', customerName: 'Sample Customer B' } });   // the file's change, made meanwhile elsewhere
    n = mark();
    await page.click('#salesUploadConfirm');
    await page.waitForSelector('#salesUploadResult .bulk-recheck');
    ok('the list changed under the preview: shown again, the line that reads differently marked, nothing sent',
      since(n, isMulti).length === 0 && (await page.locator('#salesUploadResult tr.rechecked').count()) === 1
        && /changed since this preview/.test(await page.textContent('#salesUploadResult .bulk-recheck')));
    n = mark();
    await page.click('#salesUploadConfirm');
    const all = await until(() => stored(), v => v.some(r => r.customerName === 'Sample Customer C'), 10000);
    posts = since(n, isMulti);
    const back = all.filter(r => r.date === '2025-03-02' && r.tons === 2);
    ok('imported in one request: the deleted Row ID back under a new id, the new line added',
      posts.length === 1 && posts[0].body.ops.length === 2 && posts[0].body.ops.every(o => o.op === 'add') && back.length === 1 && back[0].id !== 'y2'
        && !all.some(r => r.id === 'y2'), posts.map(p => p.body.ops));
    const lists = await until(() => storedLists(), v => v && v.customer.some(c => c.name === 'Sample Customer C'));
    ok('…and the new customer is on the lists once the lines landed', lists.customer.some(c => c.name === 'Sample Customer C'));
    await page.close();

    // ── Typing while something would draw the table again (RS-1), notes that
    // never move the table (RS-3), a line's words on a phone (RS-4). Each on
    // a fresh page over five lines of 2026 (h1..h5) and the form sale. Until
    // these fixes the table was drawn again under the cursor, which went back
    // by the row's old place in salesRows: after a line came or went, that
    // was another line's, and the keys after it (or a half-typed name, by
    // its box's old index) went to that line.
    const PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 };
    async function freshLines() {
      // A closed page's last requests (keepalive) land first.
      await sleep(700);
      try { await setUp(); } catch (_) { await sleep(1000); await setUp(); }
      for (const r of [line('h4', '2026-08-04', { tons: 8 }), line('h5', '2026-08-06', { tons: 9 })]) {
        const { id, ...row } = r;
        const a = await remote({ op: 'add', id, row });
        if (a.code !== 200) throw new Error('could not add ' + id + ': ' + JSON.stringify(a.body));
      }
    }
    // The line, field and value of the box with the cursor, as the table shows it.
    const focusAt = p => p.evaluate(() => {
      const a = document.activeElement;
      const tr = a && a.closest ? a.closest('#salesTbody tr[data-row]') : null;
      if (!tr) return { id: null, f: null, value: a && a.value !== undefined ? a.value : null };
      const box = a.closest('.cb');
      return { id: tr.dataset.id || (salesRows[Number(tr.dataset.row)] || {}).id || null, f: a.dataset.f || (box && box.dataset.field) || null, value: a.value };
    });
    const blurPage = p => p.evaluate(() => document.activeElement && document.activeElement.blur());
    const tonsOf = async ids => { const o = {}; for (const id of ids) o[id] = ((await storedLine(id)) || {}).tons; return o; };
    const setsSince = n => since(n, isOp('set')).map(p => [p.body.id, p.body.fields]);
    async function undoH5Slowly(p) {
      await (await at(p, 'h5', '.row-del-btn')).click();
      await until(() => storedLine('h5'), r => !r);
      await p.waitForSelector('#salesNotes .sales-undo');
      once(isOp('restore', 'h5'), { delay: 1800 });
      await undoLinks(p).last().click();
    }

    async function undoWhileTypingTons(tag, view) {
      await freshLines();
      page = await open(view);
      await undoH5Slowly(page);
      n = mark();
      const box = await at(page, 'h2', TONS);
      await box.scrollIntoViewIfNeeded();
      await box.click({ clickCount: 3 });
      await page.keyboard.type('1', { delay: 40 });
      await sleep(2600);                       // the Undo's answer lands meanwhile
      const spot = await focusAt(page);
      await page.keyboard.type('2', { delay: 40 });
      await blurPage(page);
      await until(() => storedLine('h2'), r => r && r.tons === 12);
      await until(() => storedLine('h5'), r => !!r);
      await sleep(900);
      eq(`(a ${tag}) the Undo's answer lands while "12" is typed in h2's tons: the cursor stays in that box`, spot, { id: 'h2', f: 'tons', value: '1' });
      eq(`…h2 stored 12, h1 untouched, h5 back`, await tonsOf(['h1', 'h2', 'h5']), { h1: 5, h2: 12, h5: 9 });
      ok('…only h2\'s tons were sent', setsSince(n).every(s => s[0] === 'h2' && Object.keys(s[1]).join() === 'tons'), setsSince(n));
      ok('…and the line put back is on screen once the cursor leaves', await shown(page, 'h5'));
      await page.close();
    }

    console.log('\n[typing while something would draw the table again (RS-1)]');
    await undoWhileTypingTons('desk');
    await undoWhileTypingTons('phone', PHONE);

    // (b) The page's new line sits first here and last on the server: the
    // tab's read, landing, would move every line.
    await freshLines();
    page = await open();
    n = mark();
    await page.click('#salesAddBtn');
    await until(async () => salesPosts(n).length, v => v >= 1);
    await sleep(700);
    await page.evaluate(() => switchTab('daily'));
    await sleep(300);
    await remote({ op: 'set', id: 'h1', fields: { pricePerTon: 33 } });   // another screen, meanwhile
    once(i => i.method === 'GET' && i.key === SK, { delay: 1800 });
    await page.evaluate(() => switchTab('sales'));
    await sleep(250);
    n = mark();
    await (await at(page, 'h3', TONS)).click({ clickCount: 3 });
    await page.keyboard.type('4', { delay: 40 });
    await sleep(2300);                         // the tab's read lands meanwhile
    let spot = await focusAt(page);
    await page.keyboard.type('0', { delay: 40 });
    await leaveTable(page);
    await until(() => storedLine('h3'), r => r && r.tons === 40);
    const price33 = await until(async () => (await at(page, 'h1', PRICE)).evaluate(e => e.value), v => v === '33');
    eq('(b) + Add Row, then the tab\'s read lands while "40" is typed in h3\'s tons: the cursor stays in that box', spot, { id: 'h3', f: 'tons', value: '4' });
    eq('…h3 stored 40, the lines beside it untouched', await tonsOf(['h2', 'h3', 'h4']), { h2: 6, h3: 40, h4: 8 });
    eq('…the read held back is laid on once the cursor leaves (the other screen\'s price shows)', price33, '33');
    await page.close();

    // (c) No line moves: another line's change refused while tons are typed.
    await freshLines();
    page = await open();
    once(isOp('set', 'h1'), { delay: 1500, code: 403, body: { error: 'Refused', detail: 'Test refusal of this change.' } });
    await (await at(page, 'h1', PRICE)).click({ clickCount: 3 });
    await page.keyboard.type('11', { delay: 20 });
    await leaveTable(page);                    // h1's price goes now, refused 1.5 s later
    await (await at(page, 'h2', TONS)).click({ clickCount: 3 });
    await page.keyboard.type('1', { delay: 40 });
    await sleep(1900);                         // the refusal lands meanwhile
    spot = await focusAt(page);
    const marked = await (await at(page, 'h1', 'td')).evaluate(td => td.closest('tr').classList.contains('op-unsaved'));
    await page.keyboard.type('2', { delay: 40 });
    const typed12 = await (await at(page, 'h2', TONS)).inputValue();
    await leaveTable(page);
    await until(() => storedLine('h2'), r => r && r.tons === 12);
    await page.waitForSelector('#salesTbody tr.op-note-row', { timeout: 4000 }).catch(() => {});
    const beside = await page.evaluate(() => {
      const note = document.querySelector('#salesTbody tr.op-note-row');
      const prev = note && note.previousElementSibling;
      return note ? [prev && (prev.dataset.id || (salesRows[Number(prev.dataset.row)] || {}).id), note.querySelector('.op-note-text').textContent] : null;
    });
    eq('(c) another line\'s change refused while "12" is typed in h2\'s tons: the cursor stays in that box', spot, { id: 'h2', f: 'tons', value: '1' });
    eq('…the box reads 12 and 12 is stored (not 21)', [typed12, (await storedLine('h2')).tons], ['12', 12]);
    ok('…the refused line is marked at once', marked);
    eq('…and its words are beside it once the cursor leaves', beside, ['h1', 'Not saved: Test refusal of this change.']);
    await page.close();

    // (d) A name half-typed into a box when the Undo's answer lands.
    await freshLines();
    page = await open();
    await undoH5Slowly(page);
    n = mark();
    await (await at(page, 'h2', cb('customer'))).click();
    await page.keyboard.type('Sample Cu', { delay: 40 });
    await sleep(2600);                         // the Undo's answer lands meanwhile
    spot = await focusAt(page);
    await page.keyboard.type('stomer B', { delay: 40 });
    const typedName = await page.evaluate(() => document.activeElement && document.activeElement.value);
    await page.keyboard.press('Enter');
    await leaveTable(page);
    await until(() => storedLine('h2'), r => r && r.customerName === 'Sample Customer B');
    await sleep(900);
    const names = {};
    for (const id of ['h1', 'h2', 'h3', 'h4', 'h5']) names[id] = ((await storedLine(id)) || {}).customerName;
    eq('(d) the Undo\'s answer lands while "Sample Cu" is typed in h2\'s customer: the cursor and the text stay in that box', spot, { id: 'h2', f: 'customer', value: 'Sample Cu' });
    eq('…the keys after it go on in the same box', typedName, 'Sample Customer B');
    eq('…one customer sent: Sample Customer B, on h2 (no half-typed name, no other line)',
      setsSince(n).filter(s => 'customerName' in s[1]).map(s => [s[0], s[1].customerName]), [['h2', 'Sample Customer B']]);
    eq('…stored customers', names, { h1: 'Sample Customer A', h2: 'Sample Customer B', h3: 'Sample Customer B', h4: 'Sample Customer A', h5: 'Sample Customer A' });

    // Drawn again under the cursor all the same (as a re-dated line re-sorts
    // the table), with salesRows in another order: the same box of the same
    // line, the caret where it was, a half-typed name kept and not saved.
    n = mark();
    await (await at(page, 'h3', TONS)).click({ clickCount: 3 });
    await page.keyboard.type('4', { delay: 40 });
    await page.evaluate(() => { salesRows.reverse(); salesRenderKeeping(() => renderSales(true)); });
    spot = await focusAt(page);
    await page.keyboard.type('1', { delay: 40 });
    const typed41 = await page.evaluate(() => document.activeElement && document.activeElement.value);
    await (await at(page, 'h4', cb('customer'))).click();
    await page.keyboard.type('Sample Cu', { delay: 40 });
    await page.evaluate(() => { salesRows.reverse(); salesRenderKeeping(() => renderSales(true)); });
    const spot2 = await focusAt(page);
    const menu = await page.evaluate(() => !!document.querySelector('#salesTbody .cb-menu:not([hidden])'));
    await page.keyboard.press('Escape');
    await leaveTable(page);
    await until(() => storedLine('h3'), r => r && r.tons === 41);
    await sleep(900);
    eq('drawn again under the cursor: the same box of the same line', spot, { id: 'h3', f: 'tons', value: '4' });
    eq('…the caret after what was typed (41, not 14)', [typed41, (await storedLine('h3')).tons], ['41', 41]);
    eq('…a half-typed name stays in its box, the menu open', [spot2, menu], [{ id: 'h4', f: 'customer', value: 'Sample Cu' }, true]);
    eq('…and Escape puts the name back, with nothing of it sent', [setsSince(n).filter(s => 'customerName' in s[1]).length, (await storedLine('h4')).customerName,
      await (await at(page, 'h4', cb('customer'))).inputValue()], [0, 'Sample Customer A', 'Sample Customer A']);
    await page.close();

    console.log('\n[the notes never move the table (RS-3)]');
    for (const [tag, view] of [['desk', undefined], ['phone', PHONE]]) {
      await freshLines();
      page = await open(view);
      const top = () => page.evaluate(() => Math.round(document.querySelector('#tab-sales .sales-table-wrap').getBoundingClientRect().top + window.scrollY));
      const t0 = await top();
      const del = await at(page, 'h5', '.row-del-btn');
      await del.scrollIntoViewIfNeeded();
      await del.click();
      await page.waitForSelector('#salesNotes .sales-undo');
      const t1 = await top();
      if (process.env.QS_SHOTS) await page.screenshot({ path: path.join(process.env.QS_SHOTS, `rs3-${tag}.png`) });
      // On screen: inside the part of the page the screen shows (a phone can
      // lay the page out wider and taller than its screen).
      const nb = await page.evaluate(() => { const r = document.querySelector('#salesNotes .sales-note').getBoundingClientRect(); const v = window.visualViewport;
        return { l: Math.round(r.left - v.offsetLeft), r: Math.round(r.right - v.offsetLeft), t: Math.round(r.top - v.offsetTop), b: Math.round(r.bottom - v.offsetTop), w: Math.round(v.width), h: Math.round(v.height) }; });
      await undoLinks(page).last().click();
      await page.waitForFunction(() => [...document.querySelectorAll('#salesNotes .sales-note-text')].some(e => / is back\.$/.test(e.textContent)));
      const t2 = await top();
      await page.evaluate(() => document.querySelectorAll('#salesNotes .sales-note-close').forEach(b => b.click()));
      const t3 = await top();
      eq(`${tag}: the table stays put as the Undo note and the "is back" note come and go`, [t1, t2, t3], [t0, t0, t0]);
      ok(`${tag}: …the note is on screen, inside the window`, nb.l >= 0 && nb.r <= nb.w && nb.t >= 0 && nb.b <= nb.h, nb);
      await page.close();
    }

    console.log('\n[a line\'s "Not saved" words on a phone (RS-4)]');
    await freshLines();
    page = await open(PHONE);
    once(isOp('set', 'h1'), { code: 403, body: { error: 'Refused', detail: 'Test refusal: this change was not taken, because the line is held for the month; ask the office to open it first.' } });
    const ptons = await at(page, 'h1', TONS);
    await ptons.scrollIntoViewIfNeeded();
    await ptons.tap();
    await ptons.fill('14');
    await blurPage(page);
    await page.waitForSelector('#salesTbody tr.op-note-row');
    const where = () => page.evaluate(() => {
      const wrap = document.querySelector('#tab-sales .sales-table-wrap');
      const w = wrap.getBoundingClientRect();
      const note = document.querySelector('#salesTbody tr.op-note-row');
      const t = note.querySelector('.op-note-text').getBoundingClientRect();
      const b = note.querySelector('button').getBoundingClientRect();
      return { scroll: wrap.scrollLeft, wl: Math.round(w.left), wr: Math.round(w.right), tl: Math.round(t.left), tr: Math.round(t.right), bl: Math.round(b.left), br: Math.round(b.right), vw: innerWidth };
    });
    const inView = w => w.tl >= w.wl && w.tr <= Math.min(w.vw, w.wr) && w.bl >= Math.max(0, w.wl) && w.br <= Math.min(w.vw, w.wr);
    const w1 = await where();                  // the table as the tap on Tons left it, scrolled sideways
    if (process.env.QS_SHOTS) await page.screenshot({ path: path.join(process.env.QS_SHOTS, 'rs4-phone.png') });
    await page.evaluate(() => { document.querySelector('#tab-sales .sales-table-wrap').scrollLeft = 0; });
    await sleep(150);
    const w0 = await where();
    ok('phone: the words and Dismiss are on screen with the table scrolled sideways to the Tons', w1.scroll > 0 && inView(w1), w1);
    ok('…and with the table at its left', w0.scroll === 0 && inView(w0), w0);
    await page.tap('#salesTbody tr.op-note-row button');
    await page.waitForFunction(() => !document.querySelector('#salesTbody tr.op-note-row'), null, { timeout: 5000 }).catch(() => {});
    ok('…and Dismiss, tapped there, does its work', !(await page.$('#salesTbody tr.op-note-row')));
    await page.close();

    console.log('\n[on a phone, 390×844]');
    page = await open({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
    n = mark();
    const phoneTons = await at(page, 'h1', TONS);
    await phoneTons.scrollIntoViewIfNeeded();
    await phoneTons.tap();
    await phoneTons.fill('66');
    await page.tap('#salesNotes', { force: true }).catch(() => {});
    await leaveTable(page);
    got = await until(() => storedLine('h1'), r => r && r.tons === 66);
    eq('tons typed on a phone: one set of that line', salesPosts(n).map(p => [p.body.op, p.body.id, p.body.fields]), [['set', 'h1', { tons: 66 }]]);
    const del = await at(page, 'h1', '.row-del-btn');
    await del.scrollIntoViewIfNeeded();
    await del.tap();
    await until(() => storedLine('h1'), r => !r);
    const link = undoLinks(page).last();
    await link.scrollIntoViewIfNeeded();
    const box = await link.boundingBox();
    ok('the ✕ tapped: an Undo link on screen, inside the phone\'s width and big enough to tap',
      box && box.x >= 0 && box.x + box.width <= 390 && box.height >= 24, box);
    await link.tap();
    got = await until(() => storedLine('h1'), r => !!r);
    eq('tapping it puts the line back', got && got.tons, 66);
    const wide = await page.evaluate(() => document.getElementById('salesNotes').getBoundingClientRect().width);
    ok('the notes fit the phone\'s width', wide <= 390, wide);
    await page.close();

    eq('the list was never saved whole (no PUT of Sales Tracking all run)', salesPuts().length, 0);
    eq('no script error on any page', errors, []);
  } catch (err) {
    failed++; console.log('  ✗ threw: ' + (err && err.stack || err));
  } finally {
    await browser.close();
    await setUp().catch(() => {});
    await q(`DELETE FROM app_data WHERE key LIKE $1`, [`${CO}:%`]);
    for (const t of ['quarry_sales_submissions', 'quarry_sales_entries', 'record_tombstones']) await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]).catch(() => {});
    await q(`DELETE FROM users WHERE id IN (9731, 9732, 9733)`).catch(() => {});
    await q(`DELETE FROM companies WHERE code = $1`, [CO]).catch(() => {});
    await pool.end();
    server.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
