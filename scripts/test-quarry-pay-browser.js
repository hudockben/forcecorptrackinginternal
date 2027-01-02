#!/usr/bin/env node
'use strict';
/**
 * Quarry pay rates and labor dollars below Quarry level 3, in a real browser,
 * over the real api/data handler and a real Postgres, signed in with real
 * tokens.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-quarry-pay-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser)
 *
 * The server sends the quarry records without the employees' pay rates below
 * Quarry level 3, and says so (moneyHidden). Checked here:
 *
 *   quarry.html at level 2
 *     - Daily and Crushing: Rate, Labor / Payroll, Total Cost and Cost / Ton
 *       read "Not shown at your level", never $0 or a figure from the fuel
 *       alone, and there is no rate box; the summaries likewise;
 *     - Manage Lists: no rate box for an employee, and no rate shown;
 *     - Home and Break-Even: cost, margin, cost per ton, contribution and
 *       break-even read "Not shown at your level"; the labor benchmark is
 *       not shown and not the $30 default either;
 *     - the Daily and Crushing CSV go without the pay columns;
 *     - an hours edit saves, says it was made from a copy without pay, and
 *       the stored rate stays as it was;
 *     - the Inventory PDF's Inventory Value: not shown, as on the screen;
 *   quarry.html read at level 2 and promoted to level 3 while a save waits
 *     behind another: that save still says it was made from a copy without
 *     pay after the tab has read the record again with pay, so the stored
 *     rates stay;
 *   quarry.html at level 3: all of it as stored; a rate typed saves, the
 *     save saying it was read with pay (payShown); the login then moved
 *     down to level 2 with the page open: a rate typed there is not stored,
 *     and the page stops showing pay and says why (payKept);
 *   intercompany.html, Company Info → Quarry, for an Intercompany-only login:
 *     hours and the IC Total, Rate and Labor Cost not shown; a login that is
 *     also Quarry level 3 sees them;
 *   the scheduled Quarry Break-Even, run as a login that is admin in Turf
 *   and Quarry level 2: labor and every figure built on it not shown.
 *
 * Invented company (QPAYBR), people and figures only; taken off at the end.
 */
let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
const path   = require('path');
const http   = require('http');
const fs     = require('fs');
const Module = require('module');
const { Pool } = require('pg');

const ROOT   = path.resolve(__dirname, '..');
const CHROME = process.env.PW_CHROMIUM || '/opt/pw-browsers/chromium';
const URL_   = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }
process.env.JWT_SECRET = process.env.JWT_SECRET || 'quarry-pay-browser-secret';
process.env.DATABASE_URL = URL_;
const CO = 'QPAYBR';

// ── The server: the real api/data handler on Postgres ────────────────────
const pool = new Pool({ connectionString: URL_, max: 6 });
const neonShim = () => (strings, ...vals) => {
  if (typeof strings === 'string') return pool.query(strings, vals[0] || []).then(r => r.rows);
  const text = strings.reduce((q, s, i) => q + s + (i < vals.length ? '$' + (i + 1) : ''), '');
  return pool.query(text, vals).then(r => r.rows);
};
const orig = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') return { neon: neonShim };
  return orig.apply(this, arguments);
};
const jwt = require('jsonwebtoken');
const dataHandler = require(path.join(ROOT, 'api/data/[key].js'));
const { buildInBrowser } = require(path.join(ROOT, 'api/lib/report-schedule-runner.js'));
const { SCHEDULABLE } = require(path.join(ROOT, 'api/lib/report-catalog.js'));
// The runner drives the browser the server runs (api/lib/pdf.js), not Playwright.
const { launchBrowser } = require(path.join(ROOT, 'api/lib/pdf.js'));

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 700) : ''}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(cond, ms = 15000) { const end = Date.now() + ms; while (Date.now() < end) { if (await cond()) return true; await sleep(100); } return false; }
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
const J = v => JSON.stringify(v);
const HIDDEN = 'Not shown at your level';

const puts = [];   // every PUT the server took: { key, body }
// Each Daily PUT held this long before the server takes it (a slow line).
let holdDailyPutMs = 0;
function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = decodeURIComponent(u.pathname);
  if (p.startsWith('/api/data/')) {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch { body = {}; }
      const key = p.slice('/api/data/'.length);
      if (req.method === 'PUT') puts.push({ key, body });
      const query = Object.assign(Object.fromEntries(u.searchParams), { key });
      const headers = {};
      for (const [k, v] of Object.entries(req.headers)) headers[k.toLowerCase()] = v;
      const out = { statusCode: 200, headers: {} };
      const vres = {
        setHeader(k, v) { out.headers[k] = v; },
        status(c) { out.statusCode = c; return this; },
        json(o) { res.writeHead(out.statusCode, Object.assign({ 'Content-Type': 'application/json' }, out.headers)); res.end(JSON.stringify(o)); return this; },
        send(o) { return this.json(o); },
        end() { res.writeHead(out.statusCode, out.headers); res.end(); return this; },
      };
      const take = () => Promise.resolve(dataHandler({ method: req.method, query, headers, body }, vres))
        .catch(err => { if (!res.headersSent) sendJson(res, 500, { error: err.message }); });
      if (req.method === 'PUT' && key === 'fct_quarry_daily' && holdDailyPutMs) setTimeout(take, holdDailyPutMs);
      else take();
    });
    return;
  }
  if (p.startsWith('/api/')) {
    // The rest of what the two pages read, empty, in its real shape.
    if (p === '/api/daily-rows')       return sendJson(res, 200, { rows: [], hasMore: false });
    if (p === '/api/trucking')         return sendJson(res, 200, { truckingEntries: [] });
    if (p === '/api/projects')         return sendJson(res, 200, { projects: [] });
    if (p === '/api/dust-config')      return sendJson(res, 200, { settings: {}, lists: { companies: [] } });
    if (p === '/api/company/branding') return sendJson(res, 200, { ok: true, branding: null, canEdit: false });
    if (p === '/api/employees')        return sendJson(res, 200, { ok: true, people: [] });
    if (p === '/api/report-contacts')  return sendJson(res, 200, { ok: true, contacts: [], canEdit: false });
    return sendJson(res, 404, { error: 'Not in this test' });
  }
  const f = path.join(ROOT, p === '/' ? 'index.html' : p);
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': /\.js$/.test(f) ? 'text/javascript' : /\.css$/.test(f) ? 'text/css' : 'text/html; charset=utf-8' });
  res.end(fs.readFileSync(f));
});

// ── People and records (invented) ────────────────────────────────────────
const PEOPLE = {
  q2:     { quarry: 'level2' },
  q3:     { quarry: 'level3' },
  icOnly: { intercompany: 'level3' },
  icQ3:   { intercompany: 'level2', quarry: 'level3' },
  turfAdminQ2: { turf: 'admin', quarry: 'level2' },
  promoted: { quarry: 'level2' },
};
const U = {};
const Y = String(new Date().getFullYear());
const E1 = { id: 'emp-1', name: 'Test Employee One',   rate: 20 };
const E2 = { id: 'emp-2', name: 'Test Employee Two',   rate: 30 };
const E3 = { id: 'emp-3', name: 'Test Employee Three', rate: 40 };
const LISTS = () => ({ location: [{ id: 'loc-1', name: 'Pit 10' }], product: [{ id: 'prod-1', name: 'Product 7A' }],
  customer: [{ id: 'cus-1', name: 'Customer 100' }], equipment: [{ id: 'eq-1', name: 'Test Machine' }], tasks: [{ id: 'task-1', name: 'Loading' }],
  employees: [E1, E2, E3].map(e => Object.assign({}, e)) });
const day = (id, e, d) => ({ id, date: `${Y}-01-${d}`, locationId: 'loc-1', locationName: 'Pit 10',
  employeeId: e.id, employeeName: e.name, equipmentId: 'eq-1', equipmentName: 'Test Machine', taskId: 'task-1', taskName: 'Loading',
  hours: 8, rate: e.rate, fuelGallons: 10, ppg: 4 });
const crush = (id, e, d) => ({ id, date: `${Y}-01-${d}`, locationId: 'loc-1', locationName: 'Pit 10',
  employeeId: e.id, employeeName: e.name, productId: 'prod-1', productName: 'Product 7A', comments: '',
  hourlyRate: e.rate, hours: 8, fuelGallons: 10, fuelCost: 4, loadsToCrusher: 20, tonsPerLoad: 25, hoursCrushing: 6 });
const SEED = () => ({
  fct_quarry_lists: LISTS(),
  fct_quarry_daily: [day('d-1', E1, '10'), day('d-2', E2, '11'), day('d-3', E3, '12')],
  fct_quarry_crushing: [crush('c-1', E1, '10'), crush('c-2', E2, '11'), crush('c-3', E3, '12')],
  fct_quarry_sales: [{ id: 's-1', date: `${Y}-01-15`, locationId: 'loc-1', locationName: 'Pit 10', productId: 'prod-1', productName: 'Product 7A',
    customerId: 'cus-1', customerName: 'Customer 100', tons: 1000, pricePerTon: 15 }],
  fct_quarry_benchmarks: { laborRate: 32, ranges: { price: { lo: 11, hi: 17 }, labor: { lo: 25, hi: 35 } } },
  fct_quarry_monthly_fixed: { 'Pit 10': { [`${Y}-01`]: 1000 } },
});

async function seedAll() {
  for (const [k, v] of Object.entries(SEED())) {
    await q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW() - interval '1 minute')
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`, [CO + ':' + k, J(v)]);
  }
}
const blob = async k => { const [r] = await q(`SELECT value FROM app_data WHERE key = $1`, [CO + ':' + k]); return r ? r.value : undefined; };

async function teardown() {
  for (const t of ['quarry_daily_entries', 'quarry_crushing_entries', 'quarry_employees', 'quarry_locations', 'quarry_products', 'quarry_customers', 'quarry_equipment', 'quarry_tasks']) {
    try { await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]); } catch { /* ok */ }
  }
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  await q(`DELETE FROM users WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM companies WHERE code = $1`, [CO]);
}
async function setup() {
  await teardown();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Quarry Pay Browser Test', $2)`,
    [CO, ['turf', 'quarry', 'intercompany']]);
  for (const [name, roles] of Object.entries(PEOPLE)) {
    const username = 'qpb_' + name.toLowerCase();
    const [row] = await q(`INSERT INTO users (username, company_code, password_hash, role, is_platform_admin, division_roles)
      VALUES ($1, $2, 'x', 'level1', false, $3::jsonb) RETURNING id`, [username, CO, J(roles)]);
    const acct = { userId: row.id, username, companyCode: CO, companyName: 'Quarry Pay Browser Test', role: 'level1',
      divisionRoles: roles, allowedDivisions: Object.keys(roles), isPlatformAdmin: false };
    U[name] = Object.assign({ token: jwt.sign({ userId: row.id, username, companyCode: CO, role: 'level1' }, process.env.JWT_SECRET, { expiresIn: '1h' }) }, acct);
  }
  await seedAll();
}

let browser, baseUrl;
async function open(who, file, division) {
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 }, locale: 'en-US' });
  // The pages' clock stands in mid-June of the fixture's year, after its
  // crushing runs (10-12 January): the Inventory tab's As-Of is today, and a
  // pile as of 2 January rightly has no crushing cost basis yet.
  await ctx.clock.install({ time: new Date(`${Y}-06-15T12:00:00Z`) });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(({ token, user, division }) => {
    localStorage.setItem('fct_token', token);
    localStorage.setItem('fct_user', JSON.stringify(user));
    localStorage.setItem('fct_division', division);
  }, { token: who.token, user: { userId: who.userId, username: who.username, companyCode: CO, companyName: who.companyName, role: who.role, divisionRoles: who.divisionRoles }, division });
  await page.goto(`${baseUrl}/${file}`);
  return { ctx, page, errors };
}
const text = (page, sel) => page.$eval(sel, e => e.textContent.replace(/\s+/g, ' ').trim()).catch(() => '');

async function quarryTab(page, tab, ready) {
  await page.evaluate(t => switchTab(t), tab);
  await page.waitForFunction(ready, null, { timeout: 15000 });
  await page.waitForTimeout(400);
}

// Everything quarry.html shows of pay, read off the screen.
async function readQuarry(page) {
  const out = {};
  await quarryTab(page, 'daily', () => dailyLoaded && listsLoaded && document.querySelector('#dailyTbody tr[data-row]'));
  out.daily = await text(page, '#dailyTbody');
  out.dailySummary = await text(page, '#dailySummary');
  out.dailyRateBoxes = await page.$$eval('#dailyTbody input', els => els.filter(e => /'rate'/.test(e.getAttribute('oninput') || '')).length);
  out.dailyCsv = await page.evaluate(() => buildDailyCsv(dailyShown));
  await quarryTab(page, 'crushing', () => crushLoaded && document.querySelector('#crushTbody tr[data-row]'));
  out.crush = await text(page, '#crushTbody');
  out.crushSummary = await text(page, '#crushSummary');
  out.crushRateBoxes = await page.$$eval('#crushTbody input', els => els.filter(e => /'hourlyRate'/.test(e.getAttribute('oninput') || '')).length);
  out.crushCsv = await page.evaluate(() => buildCrushCsv(crushShown));
  await page.evaluate(() => { openManageLists(); switchListTab('employees'); });
  await page.waitForTimeout(200);
  out.lists = await text(page, '#ml-employees');
  out.listRateBoxes = await page.$$eval('#ml-employees .ml-rate-input', els => els.length);
  await page.evaluate(() => { const b = document.getElementById('manageListsBackdrop'); if (b) b.classList.remove('open'); if (typeof closeManageLists === 'function') closeManageLists(); });
  await quarryTab(page, 'home', () => dailyLoaded && crushLoaded && salesLoaded);
  out.homeCostTon = await text(page, '#homeKpiCostTon');
  out.homeMarginTon = await text(page, '#homeKpiMarginTon');
  out.homeBreakEven = await text(page, '#homeKpiBreakEven');
  out.homeLocations = await text(page, '#homeLocationTable tbody');
  await quarryTab(page, 'breakeven', () => dailyLoaded && crushLoaded && salesLoaded);
  await page.waitForTimeout(600);
  out.beVarCost = await text(page, '#beKpiVarCost');
  out.beContribution = await text(page, '#beKpiContribution');
  out.beTons = await text(page, '#beKpiTons');
  out.beLocations = await text(page, '#beLocationBody');
  out.beMonthly = await text(page, '#beMonthlyBody');
  out.beBench = await text(page, '#beBenchmarkBody');
  out.beBenchNote = await text(page, '#beBenchmarkNote');
  out.beLaborBox = await page.$$eval('#beBenchmarkBody input[data-bench="labor-value"]', els => els.length);
  return out;
}

// The Inventory PDF's Inventory Value card: { value, sub }, read off the
// report's HTML (window.dwReportTab caught, so no tab opens).
async function inventoryPdfValue(page) {
  await quarryTab(page, 'inventory', () => inventoryLoaded && crushLoaded && salesLoaded);
  const html = await page.evaluate(() => {
    let got = '';
    const real = window.dwReportTab;
    window.dwReportTab = () => ({ fill: h => { got = h; } });
    try { downloadInventoryPDF(); } finally { window.dwReportTab = real; }
    return got;
  });
  const m = html.match(/<div class="kpi-l">Inventory Value<\/div>\s*<div class="kpi-v">([^<]*)<\/div>\s*(?:<div class="kpi-s">([^<]*)<\/div>)?/);
  return m ? { value: m[1].trim(), sub: (m[2] || '').trim() } : { value: null, sub: null, html: html.slice(0, 400) };
}

(async () => {
  try {
    await setup();
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    baseUrl = 'http://127.0.0.1:' + server.address().port;
    browser = await chromium.launch({ executablePath: fs.existsSync(CHROME) ? CHROME : undefined, args: ['--no-sandbox'] });

    console.log('\nquarry.html at Quarry level 2');
    {
      const { ctx, page, errors } = await open(U.q2, 'quarry.html', 'quarry');
      const r = await readQuarry(page);
      assert('Daily: rate, labor and total cost not shown, no $ figure with labor in it (labor $160.00 / total $200.00)',
        r.daily.includes(HIDDEN) && !/\$160\.00|\$200\.00|\$240\.00/.test(r.daily) && r.daily.includes('$40.00'), r.daily);
      assert('  no rate box on any row', r.dailyRateBoxes === 0, r.dailyRateBoxes);
      assert('  the summary\'s Total Cost not shown', /Total Cost\s*Not shown at your level/.test(r.dailySummary), r.dailySummary);
      assert('Crushing: rate, payroll, total cost and cost / ton not shown', r.crush.includes(HIDDEN) && !/\$160\.00|\$200\.00|\$0\.56/.test(r.crush), r.crush);
      assert('  no hourly rate box', r.crushRateBoxes === 0, r.crushRateBoxes);
      assert('  the summary\'s Total Cost and Avg Cost/Ton not shown', (r.crushSummary.match(/Not shown at your level/g) || []).length === 2, r.crushSummary);
      const dHead = r.dailyCsv.replace(/^\uFEFF/, '').split('\r\n')[0];
      const cHead = r.crushCsv.replace(/^\uFEFF/, '').split('\r\n')[0];
      assert('the Daily CSV goes without Rate, Labor Cost and Total Cost; Hours and Fuel stay',
        !/(^|,)Rate(,|$)|Labor Cost|Total Cost/.test(dHead) && /Hours/.test(dHead) && /Fuel Cost/.test(dHead), dHead);
      assert('the Crushing CSV goes without Hourly Rate, Total Payroll, Total Cost and Cost / Ton',
        !/Hourly Rate|Total Payroll|Total Cost|Cost \/ Ton/.test(cHead) && /Estimated Tons/.test(cHead), cHead);
      assert('  and no rate in any line of either (20, 30, 40 / 160)', !/,20(\.00)?,|,160\.00,/.test(r.dailyCsv.split('\r\n').slice(1).join('\n')), r.dailyCsv);
      assert('Manage Lists → Employees: no rate box, no rate', r.listRateBoxes === 0 && r.lists.includes(HIDDEN) && !/20\.00|30\.00|40\.00/.test(r.lists), r.lists);
      assert('Home: cost / ton, margin / ton and break-even not shown',
        r.homeCostTon === HIDDEN && r.homeMarginTon === HIDDEN && r.homeBreakEven === HIDDEN, J([r.homeCostTon, r.homeMarginTon, r.homeBreakEven]));
      assert('  the location table: sales shown ($15,000.00), cost and margin not', r.homeLocations.includes('$15,000.00') && r.homeLocations.includes(HIDDEN), r.homeLocations);
      assert('Break-Even: variable cost, contribution and break-even tons not shown', r.beVarCost === HIDDEN && r.beContribution === HIDDEN && r.beTons === HIDDEN,
        J([r.beVarCost, r.beContribution, r.beTons]));
      assert('  by location and month by month likewise, price and fixed cost stand', r.beLocations.includes(HIDDEN) && r.beLocations.includes('$15.00')
        && r.beMonthly.includes(HIDDEN) && r.beMonthly.includes('$1,000.00'), r.beLocations + ' | ' + r.beMonthly);
      assert('  the labor benchmark: not shown, no box, never $32 or the $30 default', r.beLaborBox === 0 && r.beBench.includes(HIDDEN)
        && !/\$32\.00|\$30\.00/.test(r.beBench + r.beBenchNote), r.beBench + ' | ' + r.beBenchNote);
      const pdf = await inventoryPdfValue(page);
      assert('the Inventory PDF: Inventory Value not shown, and no carrying cost per ton (the screen\'s words, never a fuel-only $ figure)',
        pdf.value === HIDDEN && pdf.sub === 'Carried at crushing cost, labor in it', J(pdf));
      assert('  no page error', !errors.length, errors.join(' | '));

      // An hours edit: saved, said to be from a copy without pay, stored rate kept.
      puts.length = 0;
      await quarryTab(page, 'daily', () => dailyLoaded && document.querySelector('#dailyTbody tr[data-row]'));
      const box = await page.evaluateHandle(() => {
        const i = dailyRows.findIndex(r => r.id === 'd-1');
        return document.querySelector(`#dailyTbody tr[data-row="${i}"] input[oninput*="'hours'"]`);
      });
      await box.fill('9');
      await until(async () => { const v = await blob('fct_quarry_daily'); return v && v.find(x => x.id === 'd-1').hours === 9; });
      const v = await blob('fct_quarry_daily');
      const d1 = (v || []).find(x => x.id === 'd-1') || {};
      assert('an hours edit at level 2 saves (9 hours), and the stored rates stay (20, 30, 40)',
        d1.hours === 9 && d1.rate === 20 && J((v || []).map(x => x.rate)) === J([20, 30, 40]), J(v));
      const put = puts.find(x => x.key === 'fct_quarry_daily');
      assert('  the save said it was made from a copy without pay (moneyHidden: true), no rate in it',
        put && put.body.moneyHidden === true && put.body.value.every(x => x.rate === '' || x.rate === undefined), J(put && put.body));
      await ctx.close();
    }

    console.log('\nquarry.html at Quarry level 3');
    {
      await seedAll();
      const { ctx, page, errors } = await open(U.q3, 'quarry.html', 'quarry');
      const r = await readQuarry(page);
      assert('Daily: rates and labor as stored ($160.00 labor, $200.00 total), no "not shown"', !r.daily.includes(HIDDEN) && r.daily.includes('$160.00') && r.daily.includes('$200.00'), r.daily);
      assert('  a rate box on each row', r.dailyRateBoxes === 3, r.dailyRateBoxes);
      assert('Crushing: payroll and cost as stored', !r.crush.includes(HIDDEN) && r.crush.includes('$160.00') && r.crushRateBoxes === 3, r.crush);
      const dHead = r.dailyCsv.replace(/^\uFEFF/, '').split('\r\n')[0];
      assert('the Daily CSV has Rate, Labor Cost and Total Cost', /,Rate,Labor Cost,/.test(dHead) && /Total Cost/.test(dHead), dHead);
      assert('Manage Lists: a rate box for each employee', r.listRateBoxes === 4 && !r.lists.includes(HIDDEN), r.lists);
      assert('Home and Break-Even: figures', r.homeCostTon.startsWith('$') && r.beVarCost.startsWith('$') && !r.beBench.includes(HIDDEN) && r.beLaborBox === 1,
        J([r.homeCostTon, r.beVarCost, r.beBench]));
      const pdf = await inventoryPdfValue(page);
      assert('the Inventory PDF: Inventory Value and its cost per ton', /^\$/.test(pdf.value || '') && /^Carried at \$[\d.,]+\/ton/.test(pdf.sub || ''), J(pdf));
      assert('  no page error', !errors.length, errors.join(' | '));

      // A rate typed at level 3: saved, and the save says it was read with pay.
      puts.length = 0;
      await quarryTab(page, 'daily', () => dailyLoaded && document.querySelector('#dailyTbody tr[data-row]'));
      const rateBox = id => page.evaluateHandle(i => {
        const n = dailyRows.findIndex(r => r.id === i);
        return document.querySelector(`#dailyTbody tr[data-row="${n}"] input[oninput*="'rate'"]`);
      }, id);
      await (await rateBox('d-1')).fill('21');
      await until(async () => { const v = await blob('fct_quarry_daily'); return v && v.find(x => x.id === 'd-1').rate === 21; });
      const put3 = puts.find(x => x.key === 'fct_quarry_daily');
      const v3 = await blob('fct_quarry_daily');
      assert('a rate typed at level 3 saves (21); the save says it was read with pay (payShown: true)',
        put3 && put3.body.payShown === true && !put3.body.moneyHidden && v3.find(x => x.id === 'd-1').rate === 21, J(put3 && put3.body));
      // The login moved down to level 2 with the page still open.
      const dialogs = [];
      page.on('dialog', d => { dialogs.push(d.message()); d.accept().catch(() => {}); });
      await q(`UPDATE users SET division_roles = $1::jsonb WHERE id = $2`, [J({ quarry: 'level2' }), U.q3.userId]);
      puts.length = 0;
      await (await rateBox('d-2')).fill('99');
      await until(async () => puts.some(x => x.key === 'fct_quarry_daily'));
      await until(async () => dialogs.length > 0, 8000);
      await page.waitForTimeout(400);
      const shown = await text(page, '#dailyTbody');
      const boxes = await page.$$eval('#dailyTbody input', els => els.filter(e => /'rate'/.test(e.getAttribute('oninput') || '')).length);
      const v4 = await blob('fct_quarry_daily');
      assert('moved down to level 2 with the page open, a rate typed (99): not stored, 30 stays',
        (v4.find(x => x.id === 'd-2') || {}).rate === 30, J(v4));
      assert('  the page stops showing pay (no rate box, no $792.00 labor) and says the rate was not saved',
        boxes === 0 && shown.includes(HIDDEN) && !shown.includes('$792.00') && dialogs.length === 1 && /not saved/.test(dialogs[0]),
        J({ boxes, dialogs, shown: shown.slice(0, 300) }));
      assert('  no page error', !errors.length, errors.join(' | '));
      await q(`UPDATE users SET division_roles = $1::jsonb WHERE id = $2`, [J({ quarry: 'level3' }), U.q3.userId]);
      await ctx.close();
    }

    console.log('\nquarry.html read at level 2, promoted to level 3 while a save waits');
    {
      // Two hours edits on a slow line: the first is on its way, the second
      // waits behind it, both made from the copy read without pay. The login
      // is raised to level 3 and the Daily tab read again (with pay) before
      // the second goes. It still says it was made from a copy without pay,
      // so the stored rates stay.
      await seedAll();
      const { ctx, page, errors } = await open(U.promoted, 'quarry.html', 'quarry');
      await quarryTab(page, 'daily', () => dailyLoaded && listsLoaded && document.querySelector('#dailyTbody tr[data-row]'));
      await q(`UPDATE users SET division_roles = $1::jsonb WHERE id = $2`, [J({ quarry: 'level3' }), U.promoted.userId]);
      puts.length = 0;
      holdDailyPutMs = 2500;
      const hoursBox = () => page.evaluateHandle(() => {
        const n = dailyRows.findIndex(r => r.id === 'd-2');
        return document.querySelector(`#dailyTbody tr[data-row="${n}"] input[oninput*="'hours'"]`);
      });
      await (await hoursBox()).fill('9');
      await page.waitForFunction(() => dailySaveInFlight, null, { timeout: 5000 });
      await (await hoursBox()).fill('10');
      const queued = await page.evaluate(() => Boolean(dailySavePending));
      await page.evaluate(() => { switchTab('crushing'); switchTab('daily'); });
      await page.waitForFunction(() => _payShownKeys.has(QUARRY_DAILY_KEY), null, { timeout: 10000 });
      await until(async () => puts.filter(x => x.key === 'fct_quarry_daily').length >= 2, 15000);
      await page.waitForFunction(() => !dailySaveInFlight && !dailySavePending, null, { timeout: 15000 });
      holdDailyPutMs = 0;
      await sleep(300);
      const v = await blob('fct_quarry_daily');
      const sent = puts.filter(x => x.key === 'fct_quarry_daily').map(x => ({ moneyHidden: x.body.moneyHidden === true, payShown: x.body.payShown === true,
        hours: (x.body.value || []).map(r => r.hours), rates: (x.body.value || []).map(r => r.rate) }));
      assert('the second save, queued from the copy without pay, waited while the tab read Daily again with pay',
        queued && sent.length === 2 && sent[0].moneyHidden, J(sent));
      assert('  it still says it was made from a copy without pay (moneyHidden, not payShown)',
        sent.length === 2 && sent[1].moneyHidden && !sent[1].payShown && J(sent[1].hours) === J([8, 10, 8]), J(sent));
      assert('  the stored rates stay (20, 30, 40) and the last hours land (10)',
        J((v || []).map(x => x.rate)) === J([20, 30, 40]) && (v.find(x => x.id === 'd-2') || {}).hours === 10, J(v));
      assert('  no page error', !errors.length, errors.join(' | '));
      await ctx.close();
      await q(`UPDATE users SET division_roles = $1::jsonb WHERE id = $2`, [J({ quarry: 'level2' }), U.promoted.userId]);
      await seedAll();
    }

    console.log('\nintercompany.html, Company Info → Quarry');
    for (const [who, hidden] of [['icOnly', true], ['icQ3', false]]) {
      const { ctx, page, errors } = await open(U[who], 'intercompany.html', 'intercompany');
      await page.waitForFunction(() => typeof switchTab === 'function');
      await page.click('.tab-btn[data-tab="company-info"]');
      await page.click('#ciSubQuarry', { timeout: 15000 });
      await page.waitForFunction(() => document.querySelector('#ciBody .ci-co-card') || /No Quarry/.test(document.getElementById('ciBody').textContent), null, { timeout: 15000 });
      const card = await page.$eval('#ciBody', b => {
        const t = e => e.textContent.replace(/\s+/g, ' ').trim();
        const c = b.querySelector('.ci-co-card');
        if (!c) return { text: t(b) };
        const stats = {};
        c.querySelectorAll('.ci-co-stat').forEach(s => { stats[t(s.querySelector('.ci-co-stat-lbl'))] = t(s.querySelector('.ci-co-stat-val')); });
        return { text: t(c), stats, entries: [...c.querySelectorAll('.ci-detail-table tbody tr')].map(tr => [...tr.children].map(t)) };
      });
      if (hidden) {
        assert('an Intercompany-only login: Labor Hours shown (48.00 or 48), Labor Cost not shown, the IC Total a figure',
          card.stats && /^48/.test(card.stats['Labor Hours'] || '') && card.stats['Labor Cost'] === HIDDEN && /^\$/.test(card.stats['Intercompany'] || ''), J(card));
        assert('  each entry\'s Rate and Labor Cost not shown, never $20.00/hr or $160.00', (card.entries || []).length === 6
          && card.entries.every(e => e.filter(c => c === HIDDEN).length === 2) && !/\$20\.00\/hr|\$160\.00/.test(card.text), J(card.entries));
      } else {
        assert('an Intercompany login that is Quarry level 3: rates and labor ($20.00/hr, $160.00)', /\$20\.00\/hr/.test(card.text) && card.text.includes('$160.00') && !card.text.includes(HIDDEN), card.text);
      }
      assert('  no page error', !errors.length, errors.join(' | '));
      await ctx.close();
    }

    console.log('\nThe scheduled Quarry Break-Even');
    const robotBrowser = await launchBrowser();
    for (const [who, hidden] of [['turfAdminQ2', true], ['q3', false]]) {
      const spec = { type: 'quarry_breakeven', projectId: null, options: {}, timezone: 'America/New_York', today: new Date().toISOString().slice(0, 10), year: Y };
      let out = null, err = null;
      try { out = await buildInBrowser(robotBrowser, { baseUrl, def: SCHEDULABLE.quarry_breakeven, acct: U[who], spec }); }
      catch (e) { err = e.message; }
      const item = out && out.items && out.items[0];
      const html = item ? item.html : '';
      const plain = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
      if (hidden) {
        assert('run as a login that is Turf admin and Quarry level 2: built, labor and the figures built on it not shown',
          Boolean(item) && plain.includes(HIDDEN) && !/\$0\.56|\$32\.00|\$30\.00/.test(plain) && plain.includes('$15.00'), err || J(out && { errors: out.errors, skipped: out.skipped }) + ' ' + plain.slice(0, 600));
      } else {
        assert('run as Quarry level 3: the variable cost ($0.56 / ton) and the labor rate ($32.00)', Boolean(item) && plain.includes('$0.56') && plain.includes('$32.00') && !plain.includes(HIDDEN),
          err || plain.slice(0, 600));
      }
    }
    await robotBrowser.close();
  } catch (err) {
    failed++; console.error('crashed:', err && err.stack || err);
  } finally {
    try { if (browser) await browser.close(); } catch { /* ok */ }
    try { await teardown(); } catch (err) { console.error('teardown:', err.message); }
    server.close();
    await pool.end();
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
  }
})();
