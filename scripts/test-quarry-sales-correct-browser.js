#!/usr/bin/env node
'use strict';
/**
 * Quarry ▸ Sales Tracking — correcting a sale the scale house submitted, in a
 * real browser, against the real API handlers and a real database.
 *
 * A form sale's row used to be locked but for its price. Its cells are open
 * now, and each change goes to api/quarry-sales-submissions.js ?action=correct
 * rather than out with the grid's own save, which the server would undo. So
 * what is checked is what is STORED — in the grid's list and on the
 * submitter's own sale — after real clicks and keystrokes:
 *   - a customer picked with the mouse and one typed; tons, date, payment; the
 *     money and the sales tax follow on screen; it is all there after a reload
 *   - tabbing across a row changes nothing, and a cell cleared is put back
 *   - the price still saves with the grid, and takes nothing back with it
 *   - refused, or offline: said so, and put back; an answer lost on the way
 *     back is not taken for a failure
 *   - a tab closed on a change still saves it
 *   - a row typed in by hand works as it did
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/<a test db> node scripts/test-quarry-sales-correct-browser.js
 *      (auth-schema.sql, then neon-schema.sql). Needs playwright; skips
 *      cleanly without it.
 */
let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
const fs = require('fs');
const http = require('http');
const path = require('path');
const Module = require('module');
const { Pool } = require('pg');

const DB = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
if (!/test/i.test((DB.split('/').pop() || '').split('?')[0])) {
  console.error('Refusing to run: PG_TEST_URL does not name a test database.'); process.exit(1);
}
process.env.JWT_SECRET = process.env.JWT_SECRET || 'quarry-sales-correct-test';
process.env.DATABASE_URL = DB;
const ROOT = path.resolve(__dirname, '..');
const CO = 'TQSCO';
const OFFICE = { companyCode: CO, userId: 9712, username: 'tqsoffice', divisionRoles: { quarry: 'level2' } };
const pool = new Pool({ connectionString: DB, max: 6 });
const q = (text, values = []) => pool.query(text, values).then(r => r.rows);
const sqlTag = (strings, ...values) => (typeof strings === 'string' ? q(strings, values[0] || [])
  : q(strings.reduce((t, s, i) => t + s + (i < values.length ? '$' + (i + 1) : ''), ''), values));

const realAuth = path.join(ROOT, 'api', 'lib', 'auth.js');
const load = Module._load;
Module._load = function (request, parent) {
  if (request === '@neondatabase/serverless') return { neon: () => sqlTag };
  if (/lib\/auth$/.test(request) && parent && /(quarry-sales-submissions|\[key\])\.js$/.test(parent.filename || '')) {
    return Object.assign({}, load.call(this, realAuth, parent), { requireAuth: () => OFFICE });
  }
  return load.apply(this, arguments);
};
const sales = require(path.join(ROOT, 'api', 'quarry-sales-submissions.js'));
const data = require(path.join(ROOT, 'api', 'data', '[key].js'));

let passed = 0, failed = 0;
const ok = (l, c, d) => { if (c) { passed++; console.log('  ✓ ' + l); } else { failed++; console.log('  ✗ ' + l + (d !== undefined ? '  — ' + (typeof d === 'string' ? d : JSON.stringify(d)) : '')); } };
const eq = (l, a, b) => ok(l, JSON.stringify(a) === JSON.stringify(b), `got ${JSON.stringify(a)}, expected ${JSON.stringify(b)}`);

// The pages, and the two endpoints Sales Tracking uses, for real.
let corrections = [];   // the bodies of every ?action=correct
let loseAnswer = false; // make the change, then drop the connection
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname.startsWith('/api/')) {
    let body = '';
    for await (const c of req) body += c;
    const query = Object.fromEntries(u.searchParams);
    const m = /^\/api\/data\/([^/]+)$/.exec(u.pathname);
    const handler = u.pathname === '/api/quarry-sales-submissions' ? sales : m ? data : null;
    if (m) query.key = decodeURIComponent(m[1]);
    const out = { code: 200, body: { ok: true } };
    if (handler) {
      const r = { setHeader() {}, status(c) { out.code = c; return this; }, json(b) { out.body = b; return this; }, end() { return this; }, send(b) { out.body = b; return this; } };
      const parsed = body ? JSON.parse(body) : {};
      if (query.action === 'correct') corrections.push(parsed.set);
      try { await handler({ method: req.method, query, body: parsed, headers: req.headers }, r); }
      catch (err) { out.code = 500; out.body = { error: err.message }; }
      if (query.action === 'correct' && loseAnswer) return req.socket.destroy();
    }
    res.writeHead(out.code, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(out.body));
  }
  const f = path.join(ROOT, decodeURIComponent(u.pathname));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : 'text/html' });
  return res.end(fs.readFileSync(f));
});

const LISTS = {
  location:  [{ id: 'l1', name: 'Homer City' }, { id: 'l2', name: 'McGees Mills' }],
  product:   [{ id: 'p1', name: '2B Limestone' }, { id: 'p2', name: '2A Limestone' }],
  customer:  [{ id: 'c1', name: 'Force Corporation' }, { id: 'c2', name: 'CASH TAXABLE', taxable: true, taxRate: 6 }, { id: 'c3', name: 'Kinkead Aggregates' }],
  employees: [{ id: 'e1', name: 'Nick Detwiler' }, { id: 'e2', name: 'Kris Fairman' }],
};
const QS = `${CO}:fct_quarry_sales`;
const ids = {};
async function setUp() {
  corrections = [];
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [`${CO}:%`]);
  await q(`DELETE FROM quarry_sales_submissions WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM quarry_sales_entries WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM record_tombstones WHERE company_code = $1`, [CO]);
  await q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW()), ($3, $4::jsonb, NOW())`,
    [`${CO}:fct_quarry_lists`, JSON.stringify(LISTS), QS, JSON.stringify([
      { id: 'hand', date: '2026-08-01', locationId: 'l1', locationName: 'Homer City', employeeId: '', employeeName: '', customerId: 'c1', customerName: 'Force Corporation',
        productId: 'p1', productName: '2B Limestone', tons: 5, payment: 'Cash', pricePerTon: 10 }])]);
  for (const [name, date] of [['one', '2026-08-20'], ['two', '2026-08-10']]) {
    const s = { work_date: date, location_id: 'l1', location_name: 'Homer City', employee_id: 'e1', employee_name: 'Nick Detwiler', customer_id: 'c1',
      customer_name: 'Force Corporation', product_id: 'p1', product_name: '2B Limestone', tons: 20, payment: 'Credit', price_per_ton: 21 };
    const [r] = await q(`INSERT INTO quarry_sales_submissions (company_code, user_id, username, status, work_date, location_id, location_name, employee_id,
        employee_name, customer_id, customer_name, product_id, product_name, tons, payment, price_per_ton, amount_charged)
      VALUES ($1, 9711, 'tqsfield', 'submitted', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 420) RETURNING id`,
      [CO, date, s.location_id, s.location_name, s.employee_id, s.employee_name, s.customer_id, s.customer_name, s.product_id, s.product_name, s.tons, s.payment, s.price_per_ton]);
    await sales._test.injectSalesRow(sqlTag, CO, Object.assign({ id: r.id }, s));
    ids[name] = { sub: r.id, row: `qss-${r.id}-row` };
  }
}
const grid = async name => (await q(`SELECT value FROM app_data WHERE key = $1`, [QS]))[0].value.find(r => r.id === (ids[name] ? ids[name].row : name));
const list = async name => (await q(`SELECT customer_id, customer_name, location_name, employee_name, product_name, tons::float AS tons, payment, work_date::text AS date,
  amount_charged::float AS amount FROM quarry_sales_submissions WHERE id = $1`, [ids[name].sub]))[0];
async function until(read, want, ms = 5000) {
  const end = Date.now() + ms;
  let v;
  do { v = await read(); if (want(v)) return v; await new Promise(r => setTimeout(r, 40)); } while (Date.now() < end);
  return v;
}

(async () => {
  await q(`INSERT INTO companies (code, name) VALUES ($1, 'Test Quarry Co') ON CONFLICT (code) DO NOTHING`, [CO]);
  await q(`DELETE FROM users WHERE id IN (9711, 9712)`);
  await q(`INSERT INTO users (id, company_code, username, password_hash, role) VALUES (9711, $1, 'tqsfield', 'x', 'level1'), (9712, $1, 'tqsoffice', 'x', 'level2')`, [CO]);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  // Nothing off this machine (fonts and the like). Not page.route: a request
  // sent as a tab closes is lost while it waits to be intercepted. And the
  // whole of Chromium, as people run it: Playwright's default, the headless
  // shell, drops a closing tab's last requests, keepalive or not.
  const browser = await chromium.launch(Object.assign({ args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] },
    process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : { channel: 'chromium' }));
  const errors = [];

  // The tab opens on this year, and the sales here are 2026's.
  async function showSales(page) {
    await page.evaluate(() => switchTab('sales'));
    await page.waitForFunction(() => salesLoaded);
    await page.waitForLoadState('networkidle');
    await page.evaluate(() => setYearFilter('sales', '2026'));
    await page.waitForFunction(() => document.querySelectorAll('#salesTbody tr[data-row]').length === 3);
  }
  async function open() {
    const page = await browser.newPage({ viewport: { width: 1700, height: 900 } });
    page.said = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('dialog', d => { page.said.push(d.message()); d.accept(); });
    await page.addInitScript(() => {
      localStorage.setItem('fct_token', 'x.y.z');
      localStorage.setItem('fct_user', JSON.stringify({ userId: 9712, username: 'tqsoffice', companyCode: 'TQSCO', companyName: 'Test Quarry Co' }));
      localStorage.setItem('fct_division', 'quarry');
    });
    await page.goto(base + '/quarry.html');
    await showSales(page);
    return page;
  }
  const at = (page, name, selector) => page.evaluateHandle(({ id, selector }) => {
    const i = salesRows.findIndex(r => r.id === id);
    return document.querySelector(`#salesTbody tr[data-row="${i}"] ${selector}`);
  }, { id: ids[name] ? ids[name].row : name, selector }).then(h => h.asElement());
  const cb = f => `.cb[data-field="${f}"] .cb-input`;
  const text = async (page, name, cell) => page.evaluate(({ id, cell }) => {
    const i = salesRows.findIndex(r => r.id === id);
    return document.querySelector(`#salesTbody tr[data-row="${i}"]`).cells[cell].innerText.trim();
  }, { id: ids[name] ? ids[name].row : name, cell });

  try {
    console.log('\n[the customer, with the mouse]');
    await setUp();
    let page = await open();
    await (await at(page, 'one', cb('customer'))).click();
    await page.locator('.cb-menu:not([hidden]) .cb-opt', { hasText: 'CASH TAXABLE' }).click();
    let g = await until(() => grid('one'), r => r.customerId === 'c2');
    eq('stored in Sales Tracking', [g.customerId, g.customerName], ['c2', 'CASH TAXABLE']);
    let l = await until(() => list('one'), r => r.customer_id === 'c2');
    eq('and on the scale house\'s own list', [l.customer_id, l.customer_name], ['c2', 'CASH TAXABLE']);
    eq('nothing else on it moved', [g.date, g.locationName, g.employeeName, g.productName, g.tons, g.payment, g.pricePerTon],
      ['2026-08-20', 'Homer City', 'Nick Detwiler', '2B Limestone', 20, 'Credit', 21]);
    eq('the sales tax and total follow the new customer', [await text(page, 'one', 8), await text(page, 'one', 10)], ['$25.20', '$445.20']);
    eq('one change sent, and only the customer in it', corrections, [{ customer_id: 'c2', customer_name: 'CASH TAXABLE' }]);

    console.log('\n[the rest of the row, on the keyboard]');
    await (await at(page, 'two', cb('customer'))).focus();
    await page.keyboard.type('kink');
    await page.keyboard.press('Tab');
    await page.keyboard.type('2a');
    await page.keyboard.press('Tab');
    await page.keyboard.type('22.5');
    await page.keyboard.press('Tab');
    await (await at(page, 'two', '.col-payment select')).selectOption('Cash');
    await (await at(page, 'two', cb('location'))).focus();
    await page.keyboard.type('mcg');
    await page.keyboard.press('Tab');
    await page.keyboard.type('kris');
    await page.keyboard.press('Enter');
    g = await until(() => grid('two'), r => r.employeeName === 'Kris Fairman' && r.payment === 'Cash');
    eq('customer, product, tons, payment, pit and employee are all stored',
      [g.customerName, g.productName, g.tons, g.payment, g.locationName, g.employeeName], ['Kinkead Aggregates', '2A Limestone', 22.5, 'Cash', 'McGees Mills', 'Kris Fairman']);
    l = await until(() => list('two'), r => r.employee_name === 'Kris Fairman');
    eq('and on the scale house\'s list, the amount charged with the tons',
      [l.customer_name, l.product_name, l.tons, l.payment, l.location_name, l.employee_name, l.amount], ['Kinkead Aggregates', '2A Limestone', 22.5, 'Cash', 'McGees Mills', 'Kris Fairman', 472.5]);
    eq('Net Sales on screen follows the tons', await text(page, 'two', 9), '$472.50');

    const box = await at(page, 'two', 'input[type=date]');
    await box.focus();
    await page.keyboard.type('08252026');
    eq('a date is not sent while it is being typed', (await grid('two')).date, '2026-08-10');
    for (let n = 0; n < 4 && await box.evaluate(e => document.activeElement === e).catch(() => false); n++) await page.keyboard.press('Tab');
    g = await until(() => grid('two'), r => r.date === '2026-08-25');
    l = await until(() => list('two'), r => r.date === '2026-08-25');
    eq('it is once the cell is left, on both sides', [g.date, l.date], ['2026-08-25', '2026-08-25']);
    eq('and the row moves to its place by date', await page.evaluate(() => [...document.querySelectorAll('#salesTbody tr[data-row]')].map(t => salesRows[t.dataset.row].date)),
      ['2026-08-25', '2026-08-20', '2026-08-01']);

    console.log('\n[the price, with the grid\'s own save]');
    await (await at(page, 'one', `input[step="0.0001"]`)).fill('18.5');
    g = await until(() => grid('one'), r => r.pricePerTon === 18.5);
    eq('it saves, and the corrected customer stays', [g.pricePerTon, g.customerName], [18.5, 'CASH TAXABLE']);
    eq('…on every form sale', [(await grid('two')).customerName, (await grid('two')).tons], ['Kinkead Aggregates', 22.5]);

    await page.reload();
    await showSales(page);
    eq('after a reload the page shows all of it', await page.evaluate(() => salesRows.filter(r => r.id.startsWith('qss-')).map(r => [r.customerName, r.tons, r.pricePerTon]).sort()),
      [['CASH TAXABLE', 20, 18.5], ['Kinkead Aggregates', 22.5, 21]]);
    eq('no message was shown', page.said, []);

    console.log('\n[looking is not changing]');
    corrections = [];
    await (await at(page, 'one', cb('location'))).focus();
    for (let n = 0; n < 7; n++) await page.keyboard.press('Tab');
    await page.waitForTimeout(300);
    eq('tabbing across the row sends nothing', corrections, []);
    // The same with its names off the lists since (renamed there, or removed),
    // on a form sale and on a row typed in by hand.
    const was = await page.evaluate(() => {
      const keep = JSON.stringify(quarryLists);
      ['location', 'product', 'customer', 'employees'].forEach(k => { quarryLists[k] = [{ id: 'other-' + k, name: 'A First Name' }]; });
      return keep;
    });
    const stored = JSON.stringify([await grid('one'), await grid('hand')]);
    for (const name of ['one', 'hand']) {
      await (await at(page, name, cb('location'))).focus();
      for (let n = 0; n < (name === 'hand' ? 1 : 7); n++) await page.keyboard.press('Tab');
      await (await at(page, name, cb('customer'))).focus();
      await page.keyboard.press('Tab');
      await page.keyboard.press('Enter');
    }
    await page.waitForTimeout(300);
    eq('nor does it when those names are no longer on the lists', [corrections, JSON.stringify([await grid('one'), await grid('hand')]) === stored,
      await page.evaluate(() => salesRows.some(r => Object.values(r).includes('A First Name')))], [[], true, false]);
    await page.evaluate(v => { quarryLists = JSON.parse(v); renderSales(); }, was);
    const cust = await at(page, 'one', cb('customer'));
    await cust.focus();
    await page.keyboard.press('Backspace');
    await page.mouse.click(5, 880);
    await page.waitForTimeout(300);
    eq('a customer cleared and left is put back', [await cust.evaluate(e => e.value), corrections.length], ['CASH TAXABLE', 0]);
    const tons = await at(page, 'one', 'input[data-sale="tons"]');
    await tons.fill('');
    await page.keyboard.press('Tab');
    await page.waitForTimeout(100);
    eq('so are tons, and the total with them', [await tons.evaluate(e => e.value), await text(page, 'one', 9), corrections.length], ['20', '$370.00', 0]);

    console.log('\n[a change that does not go through]');
    await tons.fill('240');
    await page.keyboard.press('Tab');
    await until(async () => page.said.length, n => n > 0);
    ok('over one load\'s limit: the server\'s reason is shown', /not saved/.test(page.said[0]) && /200-ton limit/.test(page.said[0]), page.said);
    await page.waitForTimeout(100);
    eq('and the tons are put back', [await (await at(page, 'one', 'input[data-sale="tons"]')).evaluate(e => e.value), (await grid('one')).tons], ['20', 20]);
    page.said.length = 0;
    await page.context().setOffline(true);
    await (await at(page, 'one', '.col-payment select')).selectOption('Cash');
    await until(async () => page.said.length, n => n > 0);
    await page.waitForTimeout(100);
    ok('offline: said so', /was not saved, so it has been put back/.test(page.said[0] || ''), page.said);
    eq('and put back', [await (await at(page, 'one', '.col-payment select')).evaluate(e => e.value), (await grid('one')).payment], ['Credit', 'Credit']);
    await page.context().setOffline(false);
    page.said.length = 0;
    loseAnswer = true;
    await (await at(page, 'one', '.col-payment select')).selectOption('Cash');
    await until(() => grid('one'), r => r.payment === 'Cash');
    await page.waitForTimeout(400);
    loseAnswer = false;
    eq('made, but the answer lost on the way back: the change stays, with no message',
      [await (await at(page, 'one', '.col-payment select')).evaluate(e => e.value), (await grid('one')).payment, page.said.length], ['Cash', 'Cash', 0]);

    console.log('\n[a tab closed on a change]');
    await (await at(page, 'two', 'input[data-sale="tons"]')).fill('19.25');
    await page.close({ runBeforeUnload: true });
    g = await until(() => grid('two'), r => r.tons === 19.25);
    eq('tons typed and never left still save', g.tons, 19.25);
    page = await open();
    await (await at(page, 'two', '.col-payment select')).selectOption('Credit');
    await page.goto(base + '/index.html');
    g = await until(() => grid('two'), r => r.payment === 'Credit');
    eq('so does a payment picked on the way to another page', g.payment, 'Credit');
    await page.close();

    console.log('\n[a row typed in by hand, and the ✕]');
    page = await open();
    corrections = [];
    await (await at(page, 'hand', cb('customer'))).focus();
    await page.keyboard.type('kink');
    await page.keyboard.press('Enter');
    g = await until(() => grid('hand'), r => r.customerId === 'c3');
    eq('its customer saves with the grid, as before', [g.customerName, corrections.length], ['Kinkead Aggregates', 0]);
    eq('and no form sale is touched by it', [(await grid('one')).customerName, (await grid('two')).tons], ['CASH TAXABLE', 19.25]);
    await (await at(page, 'one', '.row-del-btn')).click();
    await until(() => list('one'), r => !r);   // the grid's row goes first
    eq('a corrected sale can still be removed, from both', [await grid('one'), await list('one')], [undefined, undefined]);
    eq('no script error on the page', errors, []);
    if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
  } catch (err) {
    failed++; console.log('  ✗ threw: ' + (err && err.stack || err));
  } finally {
    await browser.close();
    await setUp().catch(() => {});
    await q(`DELETE FROM app_data WHERE key LIKE $1`, [`${CO}:%`]);
    await q(`DELETE FROM companies WHERE code = $1`, [CO]).catch(() => {});
    await pool.end();
    server.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
