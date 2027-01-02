#!/usr/bin/env node
'use strict';
/**
 * A Quarry page opened before the one-line Sales page (7B-2) — quarry.html as
 * it was on main at dd3aa46b, read from git — in a real Chromium against
 * today's api/data/[key].js and api/quarry-sales-submissions.js on a real
 * database.
 *
 * That page saves the whole Sales list it read with every change. Left open,
 * it put its copy back over every line changed since. Today's server refuses
 * it, and the page shows the refusal in its own "Sales save refused" box:
 *   - a Sales edit, the ✕ and Delete N Rows: refused, with the exact words;
 *     nothing stored moves, a line changed and a line added on another screen
 *     since included;
 *   - its Daily tab still saves (nothing there is refused yet), and its ✕ on
 *     a sale submitted on the Quarry Sales form still removes it (one sale,
 *     never the list).
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/<a test db> node scripts/test-quarry-old-page-browser.js
 *      (auth-schema.sql, then neon-schema.sql). Needs playwright and the git
 *      history (the old page is read with git show); skips cleanly without
 *      either. Every name below is made up.
 *
 * On dd3aa46b (and on 0a984e9b before it) the server takes the old page's
 * save, so the Sales checks fail there.
 */
let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
const fs = require('fs');
const http = require('http');
const path = require('path');
const Module = require('module');
const { execFileSync } = require('child_process');
const { Pool, types } = require('pg');
types.setTypeParser(1082, v => v);

const DB = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
if (!/test/i.test((DB.split('/').pop() || '').split('?')[0])) {
  console.error('Refusing to run: PG_TEST_URL does not name a test database.'); process.exit(1);
}
process.env.JWT_SECRET = process.env.JWT_SECRET || 'quarry-old-page-test';
process.env.DATABASE_URL = DB;
const ROOT = path.resolve(__dirname, '..');
const OLD = 'dd3aa46b4a7ce23fca95dd04fb597e75b3926f8f';
let OLD_PAGE;
try { OLD_PAGE = execFileSync('git', ['-C', ROOT, 'show', `${OLD}:quarry.html`], { maxBuffer: 64 * 1024 * 1024 }).toString('utf8'); }
catch { console.log(`the git history does not hold ${OLD.slice(0, 8)} — skipping the old page's checks`); process.exit(0); }

const CO = 'TQOLD';
const OFFICE = { companyCode: CO, userId: 9741, username: 'tqoldoffice', divisionRoles: { quarry: 'level2' } };
const OTHER = { companyCode: CO, userId: 9742, username: 'tqoldother', divisionRoles: { quarry: 'level3' } };
const pool = new Pool({ connectionString: DB, max: 6 });
const q = (text, values = []) => pool.query(text, values).then(r => r.rows);
const sqlTag = (strings, ...values) => (typeof strings === 'string' ? q(strings, values[0] || [])
  : q(strings.reduce((t, s, i) => t + s + (i < values.length ? '$' + (i + 1) : ''), ''), values));
const realAuth = path.join(ROOT, 'api', 'lib', 'auth.js');
const load = Module._load;
Module._load = function (request, parent) {
  if (request === '@neondatabase/serverless') return { neon: () => sqlTag };
  if (/lib\/auth$/.test(request) && parent && /(quarry-sales-submissions|\[key\])\.js$/.test(parent.filename || '')) {
    return Object.assign({}, load.call(this, realAuth, parent), {
      requireAuth: req => (req && req.headers && req.headers['x-test-user'] === 'other' ? OTHER : OFFICE),
    });
  }
  return load.apply(this, arguments);
};
const sales = require(path.join(ROOT, 'api', 'quarry-sales-submissions.js'));
const data = require(path.join(ROOT, 'api', 'data', '[key].js'));

let passed = 0, failed = 0;
const ok = (l, c, d) => { if (c) { passed++; console.log('  ✓ ' + l); } else { failed++; console.log('  ✗ ' + l + (d !== undefined ? '  — ' + (typeof d === 'string' ? d : JSON.stringify(d)) : '')); } };
const eq = (l, a, b) => ok(l, JSON.stringify(a) === JSON.stringify(b), `got ${JSON.stringify(a)}, expected ${JSON.stringify(b)}`);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const REFUSED = 'Sales save refused:\n\nThis page is out of date, so the change was not saved. Reload the page, then make the change again.'
  + '\n\nYour edits are kept locally. To force the save, contact an admin.';

async function handle(handler, method, query, body, headers) {
  const out = { code: 200, body: { ok: true } };
  const r = { setHeader() {}, status(c) { out.code = c; return this; }, json(b) { out.body = b; return this; }, end() { return this; }, send(b) { out.body = b; return this; } };
  try { await handler({ method, query, body, headers }, r); }
  catch (err) { out.code = 500; out.body = { error: err.message }; }
  return out;
}
const reqs = [];
// The server's refusals, as the log has them.
const refusals = [];
const warn = console.warn;
console.warn = (...a) => { const t = a.map(String).join(' '); if (/^\[old-page\]/.test(t)) refusals.push(t); else warn(...a); };
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname.startsWith('/api/')) {
    let raw = '';
    for await (const c of req) raw += c;
    const query = Object.fromEntries(u.searchParams);
    const m = /^\/api\/data\/([^/]+)$/.exec(u.pathname);
    const handler = u.pathname === '/api/quarry-sales-submissions' ? sales : m ? data : null;
    if (m) query.key = decodeURIComponent(m[1]);
    const body = raw ? JSON.parse(raw) : {};
    reqs.push({ method: req.method, key: query.key || null, path: u.pathname });
    const out = handler ? await handle(handler, req.method, query, body, req.headers) : { code: 200, body: { ok: true } };
    res.writeHead(out.code, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(out.body));
  }
  // The old page in place of today's; its scripts as they are today.
  if (u.pathname === '/quarry.html') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(OLD_PAGE); }
  const f = path.join(ROOT, decodeURIComponent(u.pathname));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : 'text/html' });
  return res.end(fs.readFileSync(f));
});

const SK = 'fct_quarry_sales';
const LISTS = {
  location: [{ id: 'l1', name: 'Sample Pit One' }], product: [{ id: 'p1', name: 'Sample Quarry Product' }],
  customer: [{ id: 'c1', name: 'Sample Customer A' }, { id: 'c2', name: 'Sample Customer B' }], employees: [{ id: 'e1', name: 'Test Foreman One' }], equipment: [], tasks: [],
};
const line = (id, date, extra = {}) => Object.assign({
  id, date, locationId: 'l1', locationName: 'Sample Pit One', employeeId: 'e1', employeeName: 'Test Foreman One',
  customerId: 'c1', customerName: 'Sample Customer A', productId: 'p1', productName: 'Sample Quarry Product', tons: 5, payment: 'Cash', pricePerTon: 10,
}, extra);
let formRow = null;
async function setUp() {
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [`${CO}:%`]);
  for (const t of ['quarry_sales_submissions', 'quarry_sales_entries', 'quarry_daily_entries', 'record_tombstones']) await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]).catch(() => {});
  await q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW()), ($3, $4::jsonb, NOW()), ($5, $6::jsonb, NOW())`, [
    `${CO}:fct_quarry_lists`, JSON.stringify(LISTS),
    `${CO}:${SK}`, JSON.stringify([line('o1', '2026-08-01'), line('o2', '2026-08-02', { tons: 6 })]),
    `${CO}:fct_quarry_daily`, JSON.stringify([{ id: 'd1', date: '2026-08-01', locationId: 'l1', locationName: 'Sample Pit One', employeeId: 'e1', employeeName: 'Test Foreman One',
      equipmentId: '', equipmentName: '', taskId: '', taskName: '', hours: 8, rate: '', fuelGallons: '', ppg: '', comments: '' }]),
  ]);
  const [r] = await q(`INSERT INTO quarry_sales_submissions (company_code, user_id, username, status, work_date, location_id, location_name, employee_id,
      employee_name, customer_id, customer_name, product_id, product_name, tons, payment, price_per_ton, amount_charged)
    VALUES ($1, 9743, 'tqoldfield', 'submitted', '2026-08-05', 'l1', 'Sample Pit One', 'e1', 'Test Foreman One', 'c1', 'Sample Customer A', 'p1', 'Sample Quarry Product', 20, 'Credit', 21, 420) RETURNING id`, [CO]);
  await sales._test.injectSalesRow(sqlTag, CO, { id: r.id, work_date: '2026-08-05', location_id: 'l1', location_name: 'Sample Pit One', employee_id: 'e1',
    employee_name: 'Test Foreman One', customer_id: 'c1', customer_name: 'Sample Customer A', product_id: 'p1', product_name: 'Sample Quarry Product', tons: 20, payment: 'Credit', price_per_ton: 21 });
  formRow = `qss-${r.id}-row`;
}
const STAMPS = ['_c', '_t', '_l', '_r', '_a', '_ab'];
const strip = v => (Array.isArray(v) ? v.map(e => { const o = Object.assign({}, e); STAMPS.forEach(k => delete o[k]); return o; }) : v);
const stored = async (key = SK) => strip(((await q(`SELECT value FROM app_data WHERE key = $1`, [`${CO}:${key}`]))[0] || {}).value || []);
async function until(read, want, ms = 6000) {
  const end = Date.now() + ms;
  let v;
  do { v = await read(); if (want(v)) return v; await sleep(40); } while (Date.now() < end);
  return v;
}
const remote = body => handle(data, 'POST', { key: SK }, Object.assign({ rid: `oldother.${process.pid}.${Date.now()}` }, body), { 'x-fct-page-rev': '1', 'x-test-user': 'other' });

(async () => {
  await q(`INSERT INTO companies (code, name) VALUES ($1, 'Test Quarry Old Co') ON CONFLICT (code) DO NOTHING`, [CO]);
  await q(`DELETE FROM users WHERE id IN (9741, 9742, 9743)`);
  await q(`INSERT INTO users (id, company_code, username, password_hash, role) VALUES (9741, $1, 'tqoldoffice', 'x', 'level2'), (9742, $1, 'tqoldother', 'x', 'level3'), (9743, $1, 'tqoldfield', 'x', 'level1')`, [CO]);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const browser = await chromium.launch(Object.assign({ args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] },
    process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : { channel: 'chromium' }));
  const at = (page, rows, id, selector) => page.evaluateHandle(({ rows, id, selector }) => {
    const list = rows === 'daily' ? dailyRows : salesRows;
    const i = list.findIndex(r => r.id === id);
    return i < 0 ? null : document.querySelector(`#${rows === 'daily' ? 'dailyTbody' : 'salesTbody'} tr[data-row="${i}"] ${selector}`);
  }, { rows, id, selector }).then(h => h.asElement());

  try {
    await setUp();
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const said = [];
    page.on('dialog', d => { said.push(d.message()); d.accept(); });
    await page.addInitScript(() => {
      localStorage.setItem('fct_token', 'x.y.z');
      localStorage.setItem('fct_user', JSON.stringify({ userId: 9741, username: 'tqoldoffice', companyCode: 'TQOLD', companyName: 'Test Quarry Old Co' }));
      localStorage.setItem('fct_division', 'quarry');
    });
    await page.goto(base + '/quarry.html');
    ok('the page served is the old one (no build named, no one-line saves)', await page.evaluate(() => typeof QUARRY_PAGE_REV === 'undefined' && typeof putSales === 'function'));
    await page.evaluate(() => switchTab('sales'));
    await page.waitForFunction(() => salesLoaded);
    await page.waitForLoadState('networkidle');
    await page.evaluate(() => setYearFilter('sales', '2026'));

    // Since the old page read the list: a line changed and a line added on
    // another screen (a page of build 1).
    await remote({ op: 'set', id: 'o2', fields: { tons: 60 } });
    await remote({ op: 'add', row: line('o3', '2026-08-03', { customerId: 'c2', customerName: 'Sample Customer B' }) });
    const held = await stored();

    console.log('\n[the old page edits a Sales line]');
    await (await at(page, 'sales', 'o1', 'td:nth-child(6) input')).fill('12');
    await until(async () => said.length, v => v > 0);
    eq('refused, in the old page\'s own box, with the exact words', said[0], REFUSED);
    await sleep(300);
    ok('nothing stored moved: the other screen\'s change and its new line are still there', JSON.stringify(await stored()) === JSON.stringify(held), await stored());
    said.length = 0;

    console.log('\n[its ✕ and its Delete N Rows]');
    await (await at(page, 'sales', 'o1', '.row-del-btn')).click();
    await until(async () => said.length, v => v > 0);
    eq('the ✕: refused the same way', said[0], REFUSED);
    said.length = 0;
    await page.click('#salesDeleteFilteredBtn');
    await until(async () => said.length, v => v > 1);
    ok('Delete N Rows: asked as before, then refused the same way', /^Delete \d+ Sales Tracking rows? matching/.test(said[0] || '') && said[1] === REFUSED, said);
    await sleep(300);
    ok('…every line is still stored', JSON.stringify(await stored()) === JSON.stringify(held), await stored());
    said.length = 0;

    console.log('\n[what the old page still does]');
    await page.evaluate(() => switchTab('daily'));
    await page.waitForFunction(() => dailyLoaded);
    await page.evaluate(() => setYearFilter('daily', '2026'));
    await (await at(page, 'daily', 'd1', 'td:nth-child(6) input')).fill('9.5');
    const daily = await until(() => stored('fct_quarry_daily'), v => v.some(r => r.id === 'd1' && r.hours === 9.5));
    ok('its Daily tab still saves (nothing refused there yet)', daily.some(r => r.id === 'd1' && r.hours === 9.5) && said.length === 0, [daily, said]);
    await page.evaluate(() => switchTab('sales'));
    await page.waitForFunction(() => salesLoaded);
    await page.evaluate(() => setYearFilter('sales', '2026'));
    await page.waitForFunction(id => salesRows.some(r => r.id === id), formRow);
    said.length = 0;
    await (await at(page, 'sales', formRow, '.row-del-btn')).click();
    const after = await until(() => stored(), v => !v.some(r => r.id === formRow));
    await until(async () => (await q(`SELECT count(*)::int AS n FROM quarry_sales_submissions WHERE company_code = $1`, [CO]))[0].n, n => n === 0);   // the grid's row goes first
    ok('its ✕ on a form sale still removes it, with its submission, and no other line',
      !after.some(r => r.id === formRow) && ['o1', 'o2', 'o3'].every(id => after.some(r => r.id === id)) && (await stored()).find(r => r.id === 'o2').tons === 60
        && (await q(`SELECT count(*)::int AS n FROM quarry_sales_submissions WHERE company_code = $1`, [CO]))[0].n === 0, [said, after.map(r => r.id)]);
    ok('and it never reached the list whole (every PUT of it refused, none written)', reqs.filter(r => r.method === 'PUT' && r.key === SK).length >= 3);
    ok('each refusal is logged, naming the login and the build (0: none)', refusals.length >= 3
      && refusals.every(t => /^\[old-page\] refused a save of Sales Tracking — user tqoldoffice \(TQOLD\), page build 0, browser /.test(t)), refusals);
    await page.close();
  } catch (err) {
    failed++; console.log('  ✗ threw: ' + (err && err.stack || err));
  } finally {
    await browser.close();
    await setUp().catch(() => {});
    await q(`DELETE FROM app_data WHERE key LIKE $1`, [`${CO}:%`]);
    for (const t of ['quarry_sales_submissions', 'quarry_sales_entries', 'quarry_daily_entries', 'record_tombstones']) await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]).catch(() => {});
    await q(`DELETE FROM users WHERE id IN (9741, 9742, 9743)`).catch(() => {});
    await q(`DELETE FROM companies WHERE code = $1`, [CO]).catch(() => {});
    await pool.end();
    server.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
