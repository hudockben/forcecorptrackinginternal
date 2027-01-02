#!/usr/bin/env node
'use strict';
/**
 * Equipment cost recovery in a real browser: the Executive division's
 * Equipment tab (executive.html) and the Cost recovery panel on the Turf,
 * Paving and Kiewit Equipment Utilization tabs, both drawn by
 * equipment-cost.js over the real /api/equipment-utilization, the real
 * sign-in check and a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-equipment-cost-browser.js
 *      (skips cleanly with no Playwright, no Chromium or no test Postgres)
 *
 * Checked:
 *   - Executive opens on the report, and Equipment is read only when its tab
 *     is opened; #equipment in the address opens it straight away;
 *   - the fleet tiles, the by-division roll-up (with the hours each division
 *     worked) and the machine table show the register's figures: a machine
 *     short of break-even with the dollars, one covering its cost, one idle,
 *     and names on no row of the register;
 *   - a machine name with markup in it is shown as text, never run;
 *   - the filters (division, status, search) and sorting by a heading;
 *   - Download CSV: one line a machine, costs included, and a name that a
 *     spreadsheet would run as a formula kept as text;
 *   - another year is read when picked;
 *   - only a company admin is offered "Change hours a day", and saving it
 *     redraws the figures at the new hours;
 *   - the Turf, Paving and Kiewit tabs show the panel above their own table,
 *     with costs for an admin or level3 and without them for level1; the
 *     table's own cost follows a row's pre-computed total; Quarry's
 *     Analytics has it too, over its own equipment table;
 *   - Trucking's Equipment Utilization tab has the panel too, over its own
 *     table by unit: Truck Tracking's hours on the machine whose VIN ends in
 *     the unit number, and the units no machine answers to listed (a unit
 *     typed with markup shown as text); Executive shows a Trucking column;
 *   - the Equipment page (equipment-rename.html) opens on Usage, the same
 *     company view, for a company admin with no Executive role: a machine
 *     opens to its jobs, a truck and a Dust vehicle to their customers, a failed
 *     read says so and can be tried again, the CSV has both, and Rename is
 *     its other tab;
 *   - Dust's Analytics has an Equipment sub-tab with the panel: Dust Control
 *     Tracking's vehicles on the machine whose VIN ends in the unit #, a dust
 *     haul also on Truck Tracking counted once under Dust, the vehicles no
 *     machine answers to listed (a name with markup shown as text), read only
 *     when opened; Executive shows a Dust column;
 *   - the tab fits a phone's width, and no page throws;
 *   - the hours a work day changed from a Mathis card (the 'fct-records'
 *     message { kind: 'equipment-hours', division: 'company' }): Executive,
 *     the division tabs and Quarry list it in FCT_RECORDS_LISTENS, read the
 *     figures again when the panel is showing (when it is next opened
 *     otherwise), never while the hours editor is open, and ignore the
 *     message filed under any other division (equipment-cost.js invalidate).
 *
 * Only this test's rows (company TESTEQUB) are written, and they are taken off.
 */

const fs     = require('fs');
const http   = require('http');
const path   = require('path');
const Module = require('module');

let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('Playwright is not installed — skipping the equipment cost browser checks'); process.exit(0); }
let Pool;
try { ({ Pool } = require('pg')); }
catch { console.log('pg is not installed — skipping the equipment cost browser checks'); process.exit(0); }

const ROOT = path.resolve(__dirname, '..');
const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_eqren_test';
const dbName = (URL.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET   = 'equipment-cost-browser-secret';
process.env.DATABASE_URL = URL;
const CO = 'TESTEQUB';

const pool = new Pool({ connectionString: URL, max: 4 });
const lazy = (text, params) => {
  let p = null;
  const go = () => (p = p || pool.query(text, params).then(r => r.rows));
  return { _text: text, _params: params, then: (a, b) => go().then(a, b), catch: b => go().catch(b) };
};
const neonShim = () => {
  const sql = (strings, ...vals) => {
    if (typeof strings === 'string') return lazy(strings, vals[0] || []);
    const text = strings.reduce((q, s, i) => q + s + (i < vals.length ? '$' + (i + 1) : ''), '');
    return lazy(text, vals);
  };
  sql.transaction = async queries => {
    const out = [];
    for (const q of queries) out.push(await pool.query(q._text, q._params).then(r => r.rows));
    return out;
  };
  return sql;
};
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') return { neon: neonShim };
  return origLoad.apply(this, arguments);
};

const jwt = require('jsonwebtoken');
const M = require(path.join(ROOT, 'api/lib/equipment-metrics.js'));
// "Today" stands at a fixed day in mid-July, for the handler (it asks
// M.todayIn) and for the pages (their clock, in signedInPage), so the fixture's
// work days are past and enough of the year is gone for the break-even states
// on any real date. Node's own clock stays real.
const FIXED_NOW = new Date('2026-07-15T16:00:00Z');
const realTodayIn = M.todayIn;
M.todayIn = (tz, now) => realTodayIn(tz, now || FIXED_NOW);
const ROUTES = { '/api/equipment-utilization': require(path.join(ROOT, 'api/equipment-utilization.js')) };
const CALLS = [];        // every /api/equipment-utilization request: method + query

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 500) : '')); }
};
const q = (text, params) => pool.query(text, params || []).then(r => r.rows);

// ── The year the figures are for: this year, to today ──
const TODAY = M.todayIn(M.TZ);
const YEAR = Number(TODAY.slice(0, 4));
const LAST = YEAR - 1;
// Work days in the year, from the first to `n` work days in.
function workDay(n, year) {
  const d = new Date(Date.UTC(year || YEAR, 0, 1));
  const hol = new Set(M.holidays(year || YEAR));
  let k = 0;
  for (;;) {
    const s = d.toISOString().slice(0, 10);
    if (d.getUTCDay() % 6 && !hol.has(s) && ++k === n) return s;
    d.setUTCDate(d.getUTCDate() + 1);
  }
}

// ── The machines and their hours ──
const XSS = 'Odd <img src=x onerror="window.__xss=1"> Saw';
const FORMULA = '=HYPERLINK("http://x","y")';
const EXC = 'Cat 315 Excavator - 1234';     // Turf; works short of break-even
const ROLLER = 'Hamm HD12 Roller - 4444';   // Paving; covers its cost, also worked for Turf
const MINI = 'Kubota KX040 Mini Excavator - 6666';   // Turf; idle
const LOADER = 'Volvo L60 Loader - 2222';   // Kiewit
const QLOADER = 'Cat 950 Loader - 3333';    // the Quarry; its hours from the quarry's daily entries
// [division, project, work day #, equipment, hours, unit cost, total override]
const ROWS = [
  ['turf', 'p1', 2, EXC, 8, 100, null],
  ['turf', 'p1', 3, EXC, 6, 100, null],
  ['turf', 'p1', 4, EXC, 2, 100, 500],        // a pre-computed total: $500, not $200
  ['turf', 'p1', 5, ROLLER, 5, 40, null],
  ['turf', 'p1', 6, XSS, 3, 20, null],
  ['turf', 'p1', 7, FORMULA, 2, 10, null],
  ['paving', 'p1', 2, ROLLER, 150, 40, null],
  ['paving', 'p1', 3, ROLLER, 150, 40, null],
  ['kiewit', 'p1', 2, LOADER, 12, 70, null],
];

// ── Division pages over a fake data API (jobs and daily rows) ──
const PAGES = {
  turf:   { file: 'tracker.html',         pfx: 'fct_' },
  paving: { file: 'paving.html',          pfx: 'fct_paving_' },
  kiewit: { file: 'kiewit-pinetree.html', pfx: 'fct_kiewit_' },
};
const STORE = {};
// The Trucking division's Truck Tracking: what /api/truck-division serves the
// page, and (once the Trucking section seeds it) the company's own record.
const LOWBOY = 'Peterbilt 389 Lowboy - 9246';
const TRUCK = { entries: [], lists: { drivers: ['Sam'], customers: ['Kovalchick'], units: [{ name: '9246', number: '9246' }, { name: '1000', number: '' }] } };
const DAILY = { turf: [], paving: [], kiewit: [] };
for (const [div, pg] of Object.entries(PAGES)) {
  STORE[`${pg.pfx}projects_index`] = ['p1'];
  STORE[`${pg.pfx}project_p1`] = { id: 'p1', 'project-name': 'Maple Ave', 'job-number': '26101', status: 'In Progress',
    'start-date': workDay(1), bidItems: [{ id: 'b1', cost_code: '0100', sub_code: 'Grading', unit: 'SY', quantity: 100, unit_cost: 5 }] };
  STORE[`${pg.pfx}lists`] = { employees: [{ name: 'Sam' }], equipment: [], cost_codes: [], job_classes: [] };
}
for (const k of ['dust_other_billing_rows', 'dust_product_cost_rows', 'dust_ees_other_rows']) STORE[k] = [];
STORE.fct_quarry_daily = [{ id: 'q1', date: workDay(3), equipmentName: QLOADER, hours: 9, rate: 25, location: 'North Pit' }];
ROWS.forEach(([div, pid, n, eq, hrs, uc, ov], i) => {
  DAILY[div].push({ id: 'r' + i, _projectId: pid, date: workDay(n), cost_code: '0100', sub_code: 'Grading', quantity: 1,
    employee: 'Sam', labor_hours: hrs, rate: 30, equipment: eq, equip_hours: hrs, equip_unit_cost: uc,
    equip_total_override: ov == null ? '' : ov, field_type: 'Production' });
});

function json(res, body, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}
function vercelCall(handler, method, headers, body, url) {
  return new Promise(resolve => {
    const u = new globalThis.URL(url || '/', 'http://x');
    const vreq = { method, headers, query: Object.fromEntries(u.searchParams), body };
    const vres = {
      statusCode: 200, headers: {},
      setHeader(k, v) { this.headers[k] = v; },
      status(c) { this.statusCode = c; return this; },
      json(o) { resolve({ code: this.statusCode, headers: this.headers, body: o }); return this; },
      end() { resolve({ code: this.statusCode, headers: this.headers, body: null }); return this; },
    };
    Promise.resolve(handler(vreq, vres)).catch(err => resolve({ code: 500, headers: {}, body: { error: String(err.message) } }));
  });
}
const server = http.createServer((req, res) => {
  const u = new globalThis.URL(req.url, 'http://x');
  const p = decodeURIComponent(u.pathname);
  if (ROUTES[p]) {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', async () => {
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch { /* left empty */ }
      CALLS.push(`${req.method} ${u.search}`);
      const r = await vercelCall(ROUTES[p], req.method, req.headers, body, req.url);
      res.writeHead(r.code, Object.assign({ 'Content-Type': 'application/json' }, r.headers));
      res.end(r.body == null ? '' : JSON.stringify(r.body));
    });
    return;
  }
  if (p.startsWith('/api/')) {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return json(res, { ok: true });
    if (p === '/api/data/_batch') {
      const keys = (u.searchParams.get('keys') || '').split(',').filter(Boolean);
      return json(res, { values: Object.fromEntries(keys.filter(k => k in STORE).map(k => [k, STORE[k]])) });
    }
    if (p === '/api/data/_keys') return json(res, { keys: [] });
    if (p.startsWith('/api/data/')) {
      const key = p.slice('/api/data/'.length);
      return json(res, { value: key in STORE ? STORE[key] : null });
    }
    if (p === '/api/daily-rows') {
      const since = u.searchParams.get('since');
      const rows = (DAILY[u.searchParams.get('division') || 'turf'] || []).filter(r => !since || r.date >= since);
      return json(res, { rows, hasMore: false });
    }
    if (p === '/api/purchase-orders') return json(res, { purchaseOrders: [] });
    if (p === '/api/trucking') return json(res, { truckingEntries: [] });
    if (p === '/api/truck-division') return json(res, { entries: TRUCK.entries, lists: TRUCK.lists });
    // The Dust page's own books (its grid; the equipment figures read Postgres).
    if (p === '/api/dust-rows') return json(res, { dustRows: [] });
    if (p === '/api/dust-config') return json(res, { settings: { ub_rate: 0.5, profit_margin: {} },
      lists: { equipment: [{ id: 'e1', name: 'Water Truck 1', unit_number: '4001', vehicle_rate: 115 }], employees: [], materials: [], states: [], mu: [], companies: [] } });
    if (p === '/api/dust-audit') return json(res, { events: [] });
    if (p === '/api/employees') return json(res, { employees: [] });
    return json(res, {});
  }
  const f = path.join(ROOT, p === '/' ? 'index.html' : p);
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : f.endsWith('.css') ? 'text/css' : 'text/html; charset=utf-8' });
  res.end(fs.readFileSync(f));
});

// ── The test company ──
async function cleanUp() {
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  for (const t of ['equipment_units', 'daily_tracking', 'dust_control_entries', 'dust_equipment']) await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]);
  await q('DELETE FROM users WHERE company_code = $1', [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}
const unit = (key, name, home, f) => q(`
  INSERT INTO equipment_units (company_code, unit_key, name, vin, make, model, type, home_division, moves_between_divisions,
    status, internal_rate, annual_payment, annual_depreciation, app_names)
  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'Active',$10,$11,$12,'{}'::jsonb)`,
  [CO, key, name, f.vin, f.make, f.model, f.type, home, !!f.moves, f.rate, f.payment == null ? null : f.payment, f.dep == null ? null : f.dep]);
async function seed() {
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Equipment cost test', '{turf,paving,kiewit,quarry}')", [CO]);
  // A year's ownership spread over the year's work days: the Excavator's
  // $25,500 at $100/hr is 255 hours a year, so a little short of break-even
  // to date on 16 hours; the Roller's $2,000 at $40/hr is 50 hours a year.
  await unit('A', EXC, 'turf', { vin: '1CAT315EXC0001234', make: 'Cat', model: '315', type: 'Excavator', rate: 100, dep: 25500 });
  await unit('C', ROLLER, 'paving', { vin: 'HAMMHD12ROLLR4444', make: 'Hamm', model: 'HD12', type: 'Roller', rate: 40, payment: 2000, moves: true });
  await unit('G', MINI, 'turf', { vin: 'KUBOTAKX040MIN6666', make: 'Kubota', model: 'KX040', type: 'Mini Excavator', rate: 50, dep: 5000 });
  await unit('D', QLOADER, 'quarry', { vin: 'CAT950LOADER03333', make: 'Cat', model: '950', type: 'Loader', rate: 80, dep: 16000 });
  await unit('E', LOADER, 'kiewit', { vin: 'VOLVOL60LOADR2222', make: 'Volvo', model: 'L60', type: 'Loader', rate: 70, dep: 9000 });
  for (const div of Object.keys(PAGES)) {
    const pfx = { turf: 'fct_project_', paving: 'fct_paving_project_', kiewit: 'fct_kiewit_project_' }[div];
    await q('INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())', [`${CO}:${pfx}p1`, JSON.stringify({ id: 'p1' })]);
  }
  for (const [div, pid, n, eq, hrs, uc, ov] of ROWS) {
    await q(`INSERT INTO daily_tracking (company_code, division, project_id, date, equipment, equip_hours, equip_unit_cost, equip_total_override, updated_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW())`, [CO, div, pid, workDay(n), eq, hrs, uc, ov]);
  }
  await q('INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())', [`${CO}:fct_quarry_daily`, JSON.stringify(STORE.fct_quarry_daily)]);
  // Last year, for the year picker: the Excavator worked 300 hours.
  await q(`INSERT INTO daily_tracking (company_code, division, project_id, date, equipment, equip_hours, equip_unit_cost, updated_at)
    VALUES ($1,'turf','p1',$2,$3,300,100,NOW())`, [CO, workDay(10, LAST), EXC]);
}
async function addUser(username, role, roles) {
  const [{ id }] = await q(
    'INSERT INTO users (username, company_code, password_hash, role, division_roles) VALUES ($1, $2, $3, $4, $5) RETURNING id',
    [username, CO, 'x', role, JSON.stringify(roles)]);
  const claims = { userId: id, username, companyCode: CO, companyName: 'Equipment cost test', role,
    divisionRoles: roles, allowedDivisions: Object.keys(roles), isPlatformAdmin: false };
  return { token: jwt.sign(claims, process.env.JWT_SECRET, { expiresIn: '1h' }), user: claims };
}
async function signedInPage(browser, who, opts) {
  const ctx = await browser.newContext(Object.assign({ viewport: { width: 1360, height: 950 }, acceptDownloads: true }, opts || {}));
  await ctx.clock.install({ time: FIXED_NOW });
  await ctx.addInitScript(([t, u, d]) => {
    try {
      localStorage.setItem('fct_token', t);
      localStorage.setItem('fct_user', u);
      localStorage.setItem('fct_company_code', JSON.parse(u).companyCode);
      if (d) localStorage.setItem('fct_division', d);
      for (const k of ['turf', 'paving', 'kiewit', 'executive']) sessionStorage.setItem('fct_mathis_nudge_' + k, '1');
    } catch { /* opaque origin */ }
  }, [who.token, JSON.stringify(who.user), opts && opts.division]);
  const page = await ctx.newPage();
  page.errors = [];
  page.on('pageerror', e => page.errors.push(e.message));
  page.ctx = ctx;
  return page;
}
const until = (page, fn, arg, ms) => page.waitForFunction(fn, arg, { timeout: ms || 20000 });
// A change confirmed from a Mathis card, as mathis.js announces it.
const hoursChanged = (page, division) => page.evaluate(d => new BroadcastChannel('fct-records').postMessage({ kind: 'equipment-hours', division: d, ids: [] }), division || 'company');
// The browser tab sent to the background or brought back, as the browser does
// when the user goes to another tab (the console's, to confirm a card).
const hideTab = (page, hidden) => page.evaluate(h => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (h ? 'hidden' : 'visible') });
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => h });
  document.dispatchEvent(new Event('visibilitychange'));
}, hidden);
const setHours = h => q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [`${CO}:${M.SETTINGS_KEY}`, JSON.stringify({ hoursPerDay: h, updatedBy: 'mathis-card', updatedAt: new Date().toISOString() })]);
async function callsReach(n, ms) {
  const end = Date.now() + (ms || 5000);
  while (CALLS.length < n && Date.now() < end) await new Promise(r => setTimeout(r, 50));
  return CALLS.length >= n;
}
const cellsOf = (page, sel) => page.$$eval(sel, trs => trs.map(tr => [...tr.children].map(td => td.innerText.trim())));
// textContent: the headings are upper-cased by the style sheet only.
const heads = (page, sel) => page.$$eval(sel, ths => ths.map(th => th.textContent.trim()));
const rowFor = (rows, name) => rows.find(r => r[0].startsWith(name));
// SHOTS=<folder> keeps a screenshot of each screen, to look at.
const shot = (page, name) => (process.env.SHOTS ? page.screenshot({ path: path.join(process.env.SHOTS, name + '.png'), fullPage: true }) : null);

(async () => {
  try { await pool.query('SELECT 1 FROM equipment_units LIMIT 1'); }
  catch (err) {
    console.log(`no test Postgres with the register table at ${URL.replace(/:[^:@/]*@/, ':***@')} (${err.message.split('\n')[0]}) — skipping`);
    await pool.end();
    process.exit(0);
  }
  let browser;
  try { browser = await chromium.launch(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {}); }
  catch (err) {
    console.log(`no Chromium (${err.message.split('\n')[0]}) — skipping`);
    await pool.end();
    process.exit(0);
  }
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    await cleanUp();
    await seed();
    const boss  = await addUser('boss', 'admin', { executive: 'admin', turf: 'admin', paving: 'admin', kiewit: 'admin', quarry: 'admin' });
    const exec  = await addUser('exec', 'level2', { executive: 'level2' });
    const turf3 = await addUser('turf3', 'level3', { turf: 'level3' });
    const pave1 = await addUser('pave1', 'level1', { paving: 'level1' });
    const turf1 = await addUser('turf1', 'level1', { turf: 'level1' });

    const W = M.workDays(`${YEAR}-01-01`, TODAY);
    const YW = M.workDays(`${YEAR}-01-01`, `${YEAR}-12-31`);
    const excCost = 25500 * W / YW, excBE = excCost / 100;
    const rolCost = 2000 * W / YW, rolBE = rolCost / 40;

    // ── The Equipment page: Usage ──
    console.log('\nDivisions → Equipment (a company admin with no Executive role)');
    {
      const admin = await addUser('eqadmin', 'admin', { turf: 'admin' });
      await q('INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())', [`${CO}:fct_truck_division`, JSON.stringify([
        { id: 't1', actual_date: workDay(2), unit: 'Test Truck <b>12</b>', customer: 'Acme <i>Stone</i>', total_hours: '8' },
        { id: 't2', actual_date: workDay(3), unit: 'Test Truck 14', customer: 'Beta Gravel', total_hours: '5' }])]);
      await q("UPDATE app_data SET value = $2::jsonb WHERE key = $1", [`${CO}:fct_project_p1`, JSON.stringify({ id: 'p1', 'project-name': 'Maple <u>Ave</u>', 'job-number': '26101' })]);
      await q(`INSERT INTO dust_control_entries (id, company_code, date, start_time, end_time, company, vehicle1, v1_unit) VALUES ('equb-d1',$1,$2,'07:00','11:00','Gas <i>Co</i>','Escort <b>1</b>','7549')`, [CO, workDay(2)]);
      const p = await signedInPage(browser, admin);
      const U = '#usageView';
      await p.goto(`${base}/equipment-rename.html`);
      await until(p, () => document.querySelector('#usageView .ec-machines table'));
      ok('it opens on Usage, with Rename as its other tab', await p.isVisible(U) && !await p.isVisible('#app') && (await heads(p, '#tabs .tab')).join('|') === 'Usage|Rename');
      const open = (name, root) => p.locator(`${root} .ec-open`, { hasText: name });
      ok('every division\'s machines are there', await open(EXC, '.ec-machines').count() === 1 && await open(ROLLER, '.ec-machines').count() === 1 && await open(QLOADER, '.ec-machines').count() === 1);
      await open(ROLLER, '.ec-machines').click();
      await until(p, () => document.querySelector('#usageView .ec-machines .ec-detail table'));
      const jobs = await cellsOf(p, `${U} .ec-machines .ec-detail tbody tr`);
      ok('a machine opens to its jobs in each division', jobs.length === 2 && jobs[0][0] === 'Paving' && jobs[0][2] === '300' && jobs[1][0] === 'Turf' && jobs[1][2] === '5', jobs);
      ok('…a job\'s name shown as text', jobs[1][1] === '26101 · Maple <u>Ave</u>', jobs[1]);
      await p.click(`${U} .ec-machines th[data-sort="name"]`);
      ok('…still open after sorting', (await cellsOf(p, `${U} .ec-machines .ec-detail tbody tr`)).length === 2);
      await shot(p, 'equipment-usage');
      await open(ROLLER, '.ec-machines').click();
      ok('…and shut again on another click', await p.locator(`${U} .ec-detail`).count() === 0);
      let fail = true;
      await p.route('**/api/equipment-utilization?*machine=*', r => (fail ? r.fulfill({ status: 500, contentType: 'application/json', body: '{"ok":false,"error":"down"}' }) : r.continue()));
      await open(EXC, '.ec-machines').click();
      await p.waitForSelector(`${U} .ec-jobs-retry`);
      ok('jobs that cannot be read say so', /could not be read: down/.test(await p.innerText(`${U} .ec-detail`)));
      fail = false;
      await p.click(`${U} .ec-jobs-retry`);
      await until(p, () => document.querySelector('#usageView .ec-detail table'));
      ok('…and Try again reads them', (await cellsOf(p, `${U} .ec-machines .ec-detail tbody tr`))[0][2] === '16');
      await open('Unit Test Truck <b>12</b>', '.ec-machines').click();
      await until(p, () => [...document.querySelectorAll('#usageView .ec-machines .ec-detail')].some(d => /Acme/.test(d.innerText)));
      const haul = (await cellsOf(p, `${U} .ec-machines .ec-detail tbody tr`)).find(r => r[0] === 'Trucking');
      ok('a truck opens to its customers, as text', haul && haul[1] === 'Acme <i>Stone</i>' && haul[2] === '8', haul);
      const esc1 = rowFor(await cellsOf(p, `${U} .ec-machines tbody tr`), 'Escort <b>1</b> · Unit 7549');
      ok('a Dust vehicle no machine answers to is among the machines, by name and unit #, not on the register', esc1 && /Not on the register/.test(esc1.join(' ')), esc1);
      ok('…and there is no list of Dust vehicles apart', await p.locator(`${U} .ec-vehicles`).count() === 0 && !/Dust vehicles/.test(await p.innerText(U)));
      await open('Escort <b>1</b> · Unit 7549', '.ec-machines').click();
      await until(p, () => [...document.querySelectorAll('#usageView .ec-machines .ec-detail')].some(d => /Gas/.test(d.innerText)));
      const visit = (await cellsOf(p, `${U} .ec-machines .ec-detail tbody tr`)).find(r => r[0] === 'Dust');
      ok('…and it opens to its customers, as text', visit && visit[1] === 'Gas <i>Co</i>' && visit[2] === '4', visit);
      const [d] = await Promise.all([p.waitForEvent('download'), p.click(`${U} .ec-csv`)]);
      const ls = fs.readFileSync(await d.path(), 'utf8').trim().split(/\r\n/);
      const cells = l => l.replace(/"(?:[^"]|"")*"/g, 'q').split(',').length;
      ok('the CSV has Trucking\'s and Dust\'s too, every line as wide as the heading', ls.filter(l => l.includes('Test Truck 14')).length === 1 && ls.some(l => l.includes('Escort')) && ls[0].includes('Hours Trucking') && ls[0].includes('Hours Dust') && ls.every(l => cells(l) === cells(ls[0])), ls.map(cells));
      await p.click('#tabs [data-view="rename"]');
      ok('Rename opens the register tools, and #rename in the address', await p.isVisible('#app') && !await p.isVisible(U) && p.url().endsWith('#rename'));
      await shot(p, 'equipment-rename-tab');
      await p.click('#tabs [data-view="usage"]');
      ok('…and Usage comes back', await p.isVisible(`${U} .ec-machines`) && !p.url().includes('#'));
      await p.setViewportSize({ width: 390, height: 844 });
      ok('it fits a phone\'s width', await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), await p.evaluate(() => document.documentElement.scrollWidth));
      ok('nothing threw', p.errors.length === 0, p.errors);
      await p.ctx.close();
      await q('DELETE FROM app_data WHERE key = $1', [`${CO}:fct_truck_division`]);
      await q('DELETE FROM dust_control_entries WHERE company_code = $1', [CO]);
      CALLS.length = 0;
    }

    // ── Executive: the report first, Equipment on its tab ──
    console.log('\nExecutive → Equipment (an Executive level2, not a company admin)');
    let page = await signedInPage(browser, exec);
    await page.goto(`${base}/executive.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('load');
    await page.waitForTimeout(300);
    ok('the page opens on the report, and Equipment is not read until its tab is opened',
      CALLS.length === 0 && await page.isVisible('#report') && !await page.isVisible('#equipView'), CALLS);
    ok('the tab bar shows Report, Equipment and Labor', (await heads(page, '#execTabs .exec-tab')).join('|') === 'Report|Equipment|Labor');
    await page.click('#execTabs [data-view="equipment"]');
    await until(page, () => document.querySelector('#equipView .ec-machines table'));
    ok('opening Equipment reads the whole company, this year', CALLS.length === 1 && /division=all/.test(CALLS[0]) && !/year=/.test(CALLS[0]), CALLS);
    ok('…hides the report and its buttons, and puts #equipment in the address',
      !await page.isVisible('#report') && !await page.isVisible('.action-btns') && page.url().endsWith('#equipment'));
    const tiles = await page.$$eval('#equipView .ec-tile', ts => ts.map(t => t.innerText.replace(/\s+/g, ' ').trim()));
    ok('the fleet tiles: 5 machines on the register, the ownership cost to date and those below break-even',
      tiles.some(t => /^Machines on the register 5\b/i.test(t)) && tiles.some(t => /^Ownership cost to date/i.test(t)) && tiles.some(t => /^Below break-even 4 of 5/i.test(t)), tiles);
    const period = await page.innerText('#equipView .ec-period');
    await shot(page, 'executive-equipment');
    ok('the period line counts this year\'s work days to today at 8 hours', period.includes(`${W} of ${YW} work days`) && period.includes('8 hours a work day'), period);
    ok('no "Change hours a day" for somebody who is not a company admin', !await page.$('#equipView .ec-hpd'));

    const divRows = await cellsOf(page, '#equipView .ec-div tbody tr');
    const divHead = await heads(page, '#equipView .ec-div thead th');
    const turfRow = divRows.find(r => r[0] === 'Turf');
    const hrsCol = divHead.findIndex(h => /worked/i.test(h));
    ok('by division: Turf worked 26 hours (its 16, the Roller\'s 5, 5 on names on no row of the register)',
      turfRow && hrsCol >= 0 && turfRow[hrsCol].replace(/,/g, '') === '26', { divHead, turfRow });
    ok('…and a Company line under it', /Company/.test(await page.innerText('#equipView .ec-div tfoot')));

    let rows = await cellsOf(page, '#equipView .ec-machines tbody tr');
    const mh = await heads(page, '#equipView .ec-machines thead th');
    const col = re => mh.findIndex(h => re.test(h));
    const exc = rowFor(rows, EXC), rol = rowFor(rows, ROLLER), mini = rowFor(rows, MINI);
    ok('the Excavator: VIN under its name, short of break-even by the cost not yet earned',
      exc && exc[0].includes('VIN 1CAT315EXC0001234') && /Below break-even/.test(exc[col(/Status/)])
      && exc[col(/Short by/)].replace(/[$,]/g, '') === String(Math.round((excBE - 16) * 100)), { exc, mh, want: (excBE - 16) * 100 });
    ok('…its break-even to date and for the year', exc && exc[col(/Break-even/)].includes('255'), exc && exc[col(/Break-even/)]);
    ok('the Roller covers its cost, with its Turf and Paving hours in their columns',
      rol && /Covering/.test(rol[col(/Status/)]) && rol[col(/^Paving$/)] === '300' && rol[col(/^Turf$/)] === '5', { rol, rolBE });
    ok('the Mini Excavator is idle', mini && /Idle/.test(mini[col(/Status/)]), mini);
    const xssRow = rows.find(r => r[0].includes('Odd'));
    ok('a name with markup in it is shown as text, never run',
      xssRow && xssRow[0].includes('<img src=x onerror="window.__xss=1"> Saw') && !await page.evaluate(() => window.__xss)
      && !await page.$('#equipView img'), xssRow);
    ok('…and a name on no row of the register says so', xssRow && /not on the register|no row of the equipment register/i.test(xssRow.join(' ')), xssRow);

    // Filters and sorting.
    await page.selectOption('#equipView .ec-f-state', 'below');
    rows = await cellsOf(page, '#equipView .ec-machines tbody tr');
    ok('"Below break-even or idle" leaves the Excavator, the two Loaders and the idle Mini Excavator',
      rows.length === 4 && rowFor(rows, EXC) && rowFor(rows, LOADER) && rowFor(rows, QLOADER) && rowFor(rows, MINI), rows.map(r => r[0].split('\n')[0]));
    await page.selectOption('#equipView .ec-f-state', '');
    await page.selectOption('#equipView .ec-f-div', 'paving');
    rows = await cellsOf(page, '#equipView .ec-machines tbody tr');
    ok('the Paving filter leaves the Roller', rows.length === 1 && rowFor(rows, ROLLER), rows.map(r => r[0].split('\n')[0]));
    await page.selectOption('#equipView .ec-f-div', '');
    await page.click('#equipView .ec-f-search');
    await page.keyboard.type('kubota');
    rows = await cellsOf(page, '#equipView .ec-machines tbody tr');
    ok('the search finds by make, and keeps the cursor in the box while typing',
      rows.length === 1 && rowFor(rows, MINI) && await page.evaluate(() => document.activeElement.classList.contains('ec-f-search')
        && document.activeElement.value === 'kubota'), rows.map(r => r[0].split('\n')[0]));
    await page.fill('#equipView .ec-f-search', '');
    await page.dispatchEvent('#equipView .ec-f-search', 'input');
    await page.click('#equipView .ec-machines th[data-sort="name"]');
    rows = await cellsOf(page, '#equipView .ec-machines tbody tr');
    const names = rows.map(r => r[0].split('\n')[0]);
    const firstClick = names.slice();
    await page.click('#equipView .ec-machines th[data-sort="name"]');
    const names2 = (await cellsOf(page, '#equipView .ec-machines tbody tr')).map(r => r[0].split('\n')[0]);
    ok('a heading sorts by it, and again the other way', firstClick.length > 3 && names2.join() === firstClick.slice().reverse().join(), { firstClick, names2 });

    // CSV.
    const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#equipView .ec-csv')]);
    const csv = fs.readFileSync(await dl.path(), 'utf8');
    const lines = csv.trim().split(/\r\n/);
    ok('Download CSV names the file for the year to date', dl.suggestedFilename() === `equipment-cost-recovery-${YEAR}-to-${TODAY}.csv`, dl.suggestedFilename());
    ok('…a heading line and a line a machine, with the cost columns', lines.length === rows.length + 1
      && lines[0].includes('Ownership cost to date') && lines[0].includes('Short by'), lines[0]);
    ok('…a name a spreadsheet would run as a formula is kept as text', csv.includes(`"'=HYPERLINK(""http://x"",""y"")"`), lines.find(l => l.includes('HYPERLINK')));
    ok('…and the markup name is plain text in its quotes', csv.includes('"Odd <img src=x onerror=""window.__xss=1""> Saw"'));

    // Another year.
    await page.selectOption('#equipView .ec-year', String(LAST));
    await until(page, y => document.querySelector('#equipView .ec-period') && document.querySelector('#equipView .ec-period').innerText.startsWith(`All of ${y}`), LAST);
    rows = await cellsOf(page, '#equipView .ec-machines tbody tr');
    ok(`picking ${LAST} reads that year: the Excavator's 300 hours`, CALLS.some(c => c.includes(`year=${LAST}`))
      && rowFor(rows, EXC) && rowFor(rows, EXC)[col(/^Turf$/)] === '300', rowFor(rows, EXC));
    ok('Executive threw nothing', page.errors.length === 0, page.errors);

    // Phone width.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(150);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    ok('the Equipment tab fits a phone\'s width (wide tables scroll inside their box)', overflow <= 1, overflow);
    await page.ctx.close();

    // ── A company admin: #equipment opens it; hours a day ──
    console.log('\nExecutive → Equipment (a company admin)');
    page = await signedInPage(browser, boss);
    CALLS.length = 0;
    await page.goto(`${base}/executive.html#equipment`, { waitUntil: 'domcontentloaded' });
    await until(page, () => document.querySelector('#equipView .ec-machines table'));
    ok('#equipment in the address opens the tab straight away', await page.isVisible('#equipView') && CALLS.length === 1);
    ok('a company admin is offered "Change hours a day"', !!await page.$('#equipView .ec-hpd'));
    await page.click('#equipView .ec-hpd');
    await page.fill('#equipView .ec-hpd-in', '10');
    await page.click('#equipView .ec-hpd-save');
    await until(page, () => /10 hours a work day/.test(document.querySelector('#equipView .ec-period').innerText));
    const period10 = await page.innerText('#equipView .ec-period');
    ok('saving 10 redraws at 10 hours a work day', period10.includes(`= ${(W * 10).toLocaleString('en-US')} available hours`), period10);
    const saved = await q('SELECT value FROM app_data WHERE key = $1', [`${CO}:${M.SETTINGS_KEY}`]);
    ok('…and it is kept for the company', saved[0] && Number(saved[0].value.hoursPerDay) === 10, saved);
    await page.click('#equipView .ec-hpd');
    await page.fill('#equipView .ec-hpd-in', '30');
    await page.click('#equipView .ec-hpd-save');
    await until(page, () => document.querySelector('#equipView .ec-hpd-msg').textContent.length > 8);
    ok('30 hours a day is refused with the reason, and nothing changes',
      /hours/i.test(await page.innerText('#equipView .ec-hpd-msg')) && (await q('SELECT value FROM app_data WHERE key = $1', [`${CO}:${M.SETTINGS_KEY}`]))[0].value.hoursPerDay === 10);

    // ── The hours a work day changed from a Mathis card ──
    ok('Executive lists the hours a work day in FCT_RECORDS_LISTENS', (await page.evaluate(() => window.FCT_RECORDS_LISTENS || [])).includes('equipment-hours'));
    await setHours(9);
    let n = CALLS.length;
    await hoursChanged(page);
    await page.waitForTimeout(900);
    ok('with the hours editor open, nothing is read under the user\'s hand', CALLS.length === n
      && await page.isVisible('#equipView .ec-hpd-in'), CALLS.slice(n));
    await page.click('#equipView .ec-hpd-cancel');
    await until(page, () => /9 hours a work day/.test(document.querySelector('#equipView .ec-period').innerText), null, 6000);
    ok('  once it is closed, the figures are read again, at 9 hours a work day', CALLS.length === n + 1
      && (await page.innerText('#equipView .ec-period')).includes(`= ${(W * 9).toLocaleString('en-US')} available hours`), CALLS.slice(n));
    await setHours(11);
    n = CALLS.length;
    await hoursChanged(page, 'turf');
    await page.waitForTimeout(700);
    ok('a message filed under a division, not the company, reads nothing', CALLS.length === n, CALLS.slice(n));
    await hoursChanged(page);
    await until(page, () => /11 hours a work day/.test(document.querySelector('#equipView .ec-period').innerText), null, 6000);
    ok('the company\'s message with the tab showing: read again at once, at 11 hours', CALLS.length === n + 1, CALLS.slice(n));
    await page.click('#execTabs [data-view="report"]');
    await setHours(12);
    n = CALLS.length;
    await hoursChanged(page);
    await page.waitForTimeout(700);
    ok('with the Report showing, nothing is read', CALLS.length === n, CALLS.slice(n));
    await page.click('#execTabs [data-view="equipment"]');
    await until(page, () => /12 hours a work day/.test(document.querySelector('#equipView .ec-period').innerText), null, 6000);
    ok('  and opening Equipment again reads it, at 12 hours', CALLS.length === n + 1, CALLS.slice(n));
    // The card is confirmed in the console's own browser tab, so this one is in
    // the background when the message comes. Coming back to it reads it then.
    await hideTab(page, true);
    await setHours(13);
    n = CALLS.length;
    await hoursChanged(page);
    await page.waitForTimeout(700);
    ok('with this browser tab in the background, nothing is read yet', CALLS.length === n, CALLS.slice(n));
    await hideTab(page, false);
    await until(page, () => /13 hours a work day/.test(document.querySelector('#equipView .ec-period').innerText), null, 6000).catch(() => {});
    await page.waitForTimeout(300);
    ok('  back on it with Equipment showing, the figures are read again, at 13 hours', CALLS.length === n + 1
      && /13 hours a work day/.test(await page.innerText('#equipView .ec-period')), CALLS.slice(n));
    await q('DELETE FROM app_data WHERE key = $1', [`${CO}:${M.SETTINGS_KEY}`]);
    await page.click('#execTabs [data-view="report"]');
    ok('Report brings the report back and takes #equipment off the address',
      await page.isVisible('#report') && !await page.isVisible('#equipView') && !page.url().includes('#'));
    ok('Executive threw nothing', page.errors.length === 0, page.errors);
    await page.ctx.close();

    // ── Somebody with no Executive access is sent away ──
    page = await signedInPage(browser, turf1);
    CALLS.length = 0;
    await page.goto(`${base}/executive.html#equipment`, { waitUntil: 'domcontentloaded' }).catch(() => {});
    await page.waitForURL(u => !/executive\.html/.test(String(u)), { timeout: 10000 }).catch(() => {});
    // Divisions sends somebody with one division on to it.
    ok('a Turf level1 is sent away from Executive', /(divisions|tracker)\.html/.test(page.url()) && CALLS.length === 0, page.url());
    await page.ctx.close();

    // ── The division tabs ──
    const divCase = async (label, who, div, expectCosts) => {
      console.log(`\n${label}`);
      CALLS.length = 0;
      const pg = await signedInPage(browser, who, { division: div });
      await pg.goto(`${base}/${PAGES[div].file}`, { waitUntil: 'domcontentloaded' });
      await until(pg, () => typeof projectsList !== 'undefined' && projectsList.length === 1 && typeof analyticsSwitchTab === 'function', null, 30000);
      await pg.evaluate(() => analyticsSwitchTab('equip'));
      await until(pg, () => document.querySelector('#equip-recovery .ec-card table') && document.querySelector('#equip-content table'));
      const order = await pg.evaluate(() => {
        const a = document.getElementById('equip-recovery'), b = document.getElementById('equip-content');
        return a.parentElement.id === 'tab-equip' && !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
      });
      ok('Cost recovery sits above the tab\'s own table, which is still drawn', order);
      await shot(pg, `${div}-equipment`);
      ok(`…read for ${div} alone`, CALLS.length === 1 && CALLS[0].includes(`division=${div}`), CALLS);
      const h = await heads(pg, '#equip-recovery thead th');
      const hasCosts = h.some(x => /Recovery/.test(x)) && h.some(x => /Short by/.test(x));
      ok(expectCosts ? '…with the cost columns' : '…without any cost column or tile',
        expectCosts ? hasCosts : (!hasCosts && !/Ownership|Break-even|Earned/.test(await pg.innerText('#equip-recovery'))), h);
      return pg;
    };

    page = await divCase('Turf → Equipment Utilization (a Turf level3)', turf3, 'turf', true);
    let pr = await cellsOf(page, '#equip-recovery tbody tr');
    const ph = await heads(page, '#equip-recovery thead th');
    const pexc = rowFor(pr, EXC);
    ok('the Excavator\'s Turf hours and its shortfall', pexc && pexc[ph.findIndex(x => /^Hours/.test(x))] === '16' && /Below break-even/.test(pexc.join(' ')), pexc);
    const prol = rowFor(pr, ROLLER);
    ok('the Roller, based in Paving, shows its 5 Turf hours and its 300 for Paving',
      prol && prol[ph.findIndex(x => /^Hours/.test(x))] === '5' && /300/.test(prol[ph.findIndex(x => /Other/.test(x))]) && /Paving/.test(prol.join(' ')), prol);
    ok('a name with markup is text here too', !await page.evaluate(() => window.__xss) && (await page.innerText('#equip-recovery')).includes('<img src=x'));
    const own = await page.evaluate(n => { const a = _buildEquipAgg({}); return a[n] && a[n].cost; }, EXC);
    ok('the tab\'s own cost takes a row\'s pre-computed total ($800 + $600 + $500 = $1,900)', own === 1900, own);
    // Drawn once: going back to the tab reads nothing again.
    await page.evaluate(() => { analyticsSwitchTab('labor'); analyticsSwitchTab('equip'); });
    await page.waitForTimeout(200);
    ok('opening the tab again keeps the panel without reading it again', CALLS.length === 1, CALLS);
    await page.click('#equip-recovery .ec-reload');
    await until(page, () => document.querySelector('#equip-recovery .ec-card table'));
    await page.waitForTimeout(200);
    ok('↻ reads it again', CALLS.length === 2, CALLS);
    ok('Turf lists the hours a work day in FCT_RECORDS_LISTENS', (await page.evaluate(() => window.FCT_RECORDS_LISTENS || [])).includes('equipment-hours'));
    await hoursChanged(page);
    ok('the hours a work day changed from a Mathis card: the showing panel is read again', await callsReach(3) && CALLS.length === 3, CALLS);
    await page.evaluate(() => analyticsSwitchTab('labor'));
    await hoursChanged(page);
    await page.waitForTimeout(700);
    ok('  with another Analytics tab showing, nothing is read', CALLS.length === 3, CALLS);
    await page.evaluate(() => analyticsSwitchTab('equip'));
    ok('  and opening Equipment Utilization again reads it', await callsReach(4) && CALLS.length === 4, CALLS);
    ok('Turf threw nothing', page.errors.length === 0, page.errors);
    await page.ctx.close();

    page = await divCase('Paving → Equipment Utilization (a Paving level1)', pave1, 'paving', false);
    pr = await cellsOf(page, '#equip-recovery tbody tr');
    ok('the Roller\'s 300 Paving hours are there, with its 5 for Turf beside them', rowFor(pr, ROLLER) && rowFor(pr, ROLLER).join(' ').includes('300'), rowFor(pr, ROLLER));
    ok('Paving threw nothing', page.errors.length === 0, page.errors);
    await page.ctx.close();

    page = await divCase('Kiewit → Equipment Utilization (a company admin)', boss, 'kiewit', true);
    pr = await cellsOf(page, '#equip-recovery tbody tr');
    ok('the Loader\'s 12 hours', rowFor(pr, LOADER) && rowFor(pr, LOADER).join(' ').includes('12'), rowFor(pr, LOADER));
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(150);
    const ov = await page.evaluate(() => {
      const el = document.getElementById('equip-recovery');
      return el.scrollWidth - el.clientWidth;
    });
    ok('the panel fits a phone\'s width (its table scrolls in its box)', ov <= 1, ov);
    ok('Kiewit threw nothing', page.errors.length === 0, page.errors);
    await page.ctx.close();

    console.log('\nQuarry → Analytics (a company admin)');
    CALLS.length = 0;
    page = await signedInPage(browser, boss, { division: 'quarry' });
    await page.goto(`${base}/quarry.html`, { waitUntil: 'domcontentloaded' });
    await until(page, () => typeof switchTab === 'function' && window.EquipCost, null, 30000);
    ok('Quarry reads nothing for it until Analytics is opened', CALLS.length === 0, CALLS);
    await page.evaluate(() => switchTab('analytics'));
    await until(page, () => document.querySelector('#quarryEquipRecovery .ec-card table')
      && document.querySelector('#analyticsEquipmentTable tbody tr td'));
    await shot(page, 'quarry-analytics');
    ok('Cost recovery is read for the quarry and drawn once, however often Analytics redraws',
      CALLS.length === 1 && CALLS[0].includes('division=quarry'), CALLS);
    pr = await cellsOf(page, '#quarryEquipRecovery tbody tr');
    ok('the quarry Loader\'s 9 hours from the daily entries, below break-even', rowFor(pr, QLOADER)
      && rowFor(pr, QLOADER).includes('9') && /Below break-even/.test(rowFor(pr, QLOADER).join(' ')), rowFor(pr, QLOADER));
    ok('the quarry\'s own equipment table is still drawn under it', (await page.innerText('#analyticsEquipmentTable')).includes(QLOADER));
    ok('Quarry lists the hours a work day in FCT_RECORDS_LISTENS', (await page.evaluate(() => window.FCT_RECORDS_LISTENS || [])).includes('equipment-hours'));
    await hoursChanged(page);
    ok('the hours a work day changed from a Mathis card: Quarry\'s panel is read again', await callsReach(2) && CALLS.length === 2 && CALLS[1].includes('division=quarry'), CALLS);
    await hideTab(page, true);
    n = CALLS.length;
    await hoursChanged(page);
    await page.waitForTimeout(700);
    ok('with Quarry\'s browser tab in the background, nothing is read yet', CALLS.length === n, CALLS.slice(n));
    await hideTab(page, false);
    ok('  back on it with Analytics showing, Quarry\'s panel is read again', await callsReach(n + 1) && CALLS.length === n + 1, CALLS.slice(n));
    ok('Quarry threw nothing', page.errors.length === 0, page.errors);
    await page.ctx.close();

    console.log('\nTrucking → Analytics → Equipment Utilization (a Trucking level 3)');
    await unit('T1', LOWBOY, 'trucking', { vin: '1XPXD49X8KD639246', make: 'Peterbilt', model: '389', type: 'Lowboy', rate: 121, dep: 12100 });
    TRUCK.entries = [
      { id: 'tt1', task_number: 'TR-1', unit: '9246', driver: 'Sam', customer: 'Kovalchick', actual_date: workDay(2), actual_start: '06:00', actual_end: '16:00', total_hours: 10, haul_fee: 120 },
      { id: 'tt2', task_number: 'TR-2', unit: '9246', driver: 'Sam', customer: 'Kovalchick', actual_date: workDay(3), actual_start: '06:00', actual_end: '12:00', total_hours: 6, haul_fee: 120 },
      { id: 'tt3', task_number: 'TR-3', unit: '1000', driver: 'Sam', customer: 'Kovalchick', actual_date: workDay(4), actual_start: '06:00', actual_end: '10:00', total_hours: 4, haul_fee: 100 },
      { id: 'tt4', task_number: 'TR-4', unit: '<img src=x onerror="window.__xss2=1">', driver: 'Sam', customer: 'Kovalchick', actual_date: workDay(5), total_hours: 1, haul_fee: 100 },
    ];
    await q('INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())', [`${CO}:fct_truck_division`, JSON.stringify(TRUCK.entries)]);
    await q('INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())', [`${CO}:fct_truck_division_lists`, JSON.stringify(TRUCK.lists)]);
    const truck3 = await addUser('truck3', 'level3', { trucking: 'level3' });
    CALLS.length = 0;
    page = await signedInPage(browser, truck3, { division: 'trucking' });
    await page.goto(`${base}/trucking.html`, { waitUntil: 'domcontentloaded' });
    await until(page, () => typeof renderEquipmentUtilization === 'function' && window.EquipCost && document.querySelector('.tab-btn[data-tab="analytics"]'), null, 30000);
    ok('Trucking reads nothing for it until the tab is opened', CALLS.length === 0, CALLS);
    await page.click('.tab-btn[data-tab="analytics"]');
    await page.click('.sub-tab-btn[data-sub="equipment-utilization"]');
    await until(page, () => document.querySelector('#equip-recovery .ec-card table') && document.querySelector('#equip-util-body table'));
    await shot(page, 'trucking-equipment');
    ok('Cost recovery is read for Trucking, once', CALLS.length === 1 && CALLS[0].includes('division=trucking'), CALLS);
    const tr = await cellsOf(page, '#equip-recovery tbody tr');
    const lr = rowFor(tr, LOWBOY);
    ok('the lowboy: its 16 Truck Tracking hours (units 9246), below break-even, costs shown to level 3',
      lr && lr[1] === '16' && /Below break-even/.test(lr.join(' ')), lr);
    ok('the panel\'s heading is Trucking\'s', (await heads(page, '#equip-recovery thead th')).includes('Hours, Trucking'), await heads(page, '#equip-recovery thead th'));
    const tnote = await page.innerText('#equip-recovery');
    ok('the note says how the hauls matched: 2 of 4, 16 hrs', /Truck Tracking: 2 of 4 hauls matched to a machine by unit number/.test(tnote) && /16 hrs counted/.test(tnote), tnote.slice(-600));
    ok('... and lists Unit 1000, which no machine answers to', /Unit 1000 · 4 hrs, 1 haul: no machine on the register has that number/.test(tnote), tnote.slice(-600));
    ok('a unit typed with markup is shown as text, never run', await page.evaluate(() => window.__xss2 === undefined && !document.querySelector('#equip-recovery img'))
      && tnote.includes('<img src=x'), tnote.slice(-400));
    ok('Trucking\'s own table by unit is still drawn under it', /9246/.test(await page.innerText('#equip-util-body')) && /1000/.test(await page.innerText('#equip-util-body')));
    await page.click('.sub-tab-btn[data-sub="financials"]');
    await page.click('.sub-tab-btn[data-sub="equipment-utilization"]');
    await page.waitForTimeout(300);
    ok('opening the tab again draws the table again but reads the panel once', CALLS.length === 1 && await page.$('#equip-recovery .ec-card table') !== null, CALLS);
    ok('Trucking threw nothing', page.errors.length === 0, page.errors);
    await page.ctx.close();

    console.log('\nExecutive → Equipment, with Truck Tracking (a company admin)');
    page = await signedInPage(browser, boss);
    await page.goto(`${base}/executive.html#equipment`, { waitUntil: 'domcontentloaded' });
    await until(page, () => document.querySelector('.ec-machines tbody tr'), null, 30000);
    const eh = await heads(page, '.ec-machines thead th');
    ok('the machine table has a Trucking column', eh.includes('Trucking'), eh);
    const er = await cellsOf(page, '.ec-machines tbody tr');
    const el = rowFor(er, LOWBOY);
    ok('... the lowboy\'s 16 hours in it, based in Trucking', el && el[eh.indexOf('Trucking')] === '16' && el[eh.indexOf('Based')] === 'Trucking', el);
    ok('... Unit 1000 listed as not on the register', !!rowFor(er, 'Unit 1000') && /Not on the register/.test(rowFor(er, 'Unit 1000').join(' ')), rowFor(er, 'Unit 1000'));
    const dr = await cellsOf(page, '.ec-div tbody tr');
    ok('by division: a Trucking row, 21 hours worked there', !!rowFor(dr, 'Trucking') && rowFor(dr, 'Trucking').includes('21'), rowFor(dr, 'Trucking'));
    ok('the Truck Tracking note is on the tab', /Truck Tracking: 2 of 4 hauls matched/.test(await page.innerText('.ec')));
    ok('Executive threw nothing', page.errors.length === 0, page.errors);
    await page.ctx.close();

    console.log('\nDust → Analytics → Equipment (a Dust level 3)');
    const WATER = 'Peterbilt 388 Water Truck - 4001';
    await unit('W1', WATER, 'dust', { vin: '1NPXLPEX9GD294001', make: 'Peterbilt', model: '388', type: 'Water Truck', rate: 115, dep: 11500 });
    const visit = (id, n, st, en, v1, u1, v2, u2) => q(`INSERT INTO dust_control_entries (id, company_code, date, start_time, end_time, company, vehicle1, v1_unit, v1_rate, vehicle2, v2_unit, v2_rate)
      VALUES ($1,$2,$3,$4,$5,'Range Resources',$6,$7,115,$8,$9,35)`, [id, CO, workDay(n), st, en, v1, u1, v2, u2]);
    await visit('equb-w1', 2, '07:00', '15:00', 'Water Truck 1', '4001', 'Escort', '8888');                   // the escort's 8888 is no machine
    await visit('equb-w2', 2, '07:00', '11:00', 'Lowboy', '9246', null, null);                                // the lowboy's 10 on Truck Tracking that day
    await visit('equb-w3', 3, '07:00', '09:00', 'Water <img src=x onerror="window.__xss3=1">', '', null, null);
    const dust3 = await addUser('dust3', 'level3', { dust: 'level3' });
    CALLS.length = 0;
    page = await signedInPage(browser, dust3, { division: 'dust' });
    await page.goto(`${base}/dust.html`, { waitUntil: 'domcontentloaded' });
    await until(page, () => window.EquipCost && document.querySelector('.tab-btn[data-tab="analytics"]') && document.querySelector('.an-subtab[data-an="equipment"]'), null, 30000);
    await page.click('.tab-btn[data-tab="analytics"]');
    await page.waitForTimeout(300);
    ok('Dust reads nothing for it until its Equipment sub-tab is opened', CALLS.length === 0, CALLS);
    await page.click('.an-subtab[data-an="equipment"]');
    await until(page, () => document.querySelector('#equip-recovery .ec-card table'));
    await shot(page, 'dust-equipment');
    ok('Cost recovery is read for Dust, once', CALLS.length === 1 && CALLS[0].includes('division=dust'), CALLS);
    const dh = await heads(page, '#equip-recovery thead th');
    ok('the panel\'s heading is Dust\'s', dh.includes('Hours, Dust'), dh);
    const drs = await cellsOf(page, '#equip-recovery tbody tr');
    const wr = rowFor(drs, WATER);
    ok('the water truck: its 8 hours on Dust Control Tracking (unit # 4001), below break-even, costs shown to level 3',
      wr && wr[dh.indexOf('Hours, Dust')] === '8' && /Below break-even/.test(wr.join(' ')), wr);
    const lw = rowFor(drs, LOWBOY);
    ok('the lowboy worked for Dust: its 4 Dust hours, and Truck Tracking\'s 6 beyond them that day under other divisions',
      lw && lw[dh.indexOf('Hours, Dust')] === '4' && /^12 · Trucking$/.test(lw[dh.indexOf('Other divisions')].replace(/\s+/g, ' ')), lw);
    ok('the escort\'s unit # no machine answers to is listed as not on the register', !!rowFor(drs, 'Escort · Unit 8888') && /Not on the register/.test(rowFor(drs, 'Escort · Unit 8888').join(' ')), drs.map(r => r[0]));
    const dnote = await page.innerText('#equip-recovery');
    ok('the note says how the vehicles matched: 2 of 4 vehicle entries, 12 hrs', /Dust Control Tracking: 2 of 4 vehicle entries matched to a machine by unit #/.test(dnote) && /12 hrs counted/.test(dnote), dnote.slice(-700));
    ok('... and lists Escort · Unit 8888, which no machine answers to', /Escort · Unit 8888 · 8 hrs, 1 vehicle entry: no machine on the register has that number/.test(dnote), dnote.slice(-700));
    ok('a vehicle named with markup is shown as text, never run', await page.evaluate(() => window.__xss3 === undefined && !document.querySelector('#equip-recovery img'))
      && dnote.includes('Water <img src=x'), dnote.slice(-400));
    ok('the tracking rows\' year pills and PDF button are hidden on it', !await page.isVisible('#an-yr-filter') && !await page.isVisible('.an-export-btn'));
    await page.click('.an-subtab[data-an="customer"]');
    ok('Customer Data comes back, with the PDF button', await page.isVisible('#an-customer') && !await page.isVisible('#an-equipment') && await page.isVisible('.an-export-btn'));
    await page.click('.tab-btn[data-tab="tracking"]');
    await page.click('.tab-btn[data-tab="analytics"]');
    await page.click('.an-subtab[data-an="equipment"]');
    await page.waitForTimeout(300);
    ok('opening it again reads the panel once', CALLS.length === 1 && await page.$('#equip-recovery .ec-card table') !== null, CALLS);
    ok('Dust threw nothing', page.errors.length === 0, page.errors);
    await page.ctx.close();

    console.log('\nExecutive → Equipment, with Dust Control Tracking (a company admin)');
    page = await signedInPage(browser, boss);
    await page.goto(`${base}/executive.html#equipment`, { waitUntil: 'domcontentloaded' });
    await until(page, () => document.querySelector('.ec-machines tbody tr'), null, 30000);
    const xh = await heads(page, '.ec-machines thead th');
    const xr = await cellsOf(page, '.ec-machines tbody tr');
    ok('the machine table has a Dust column: the water truck\'s 8, the lowboy\'s 4 beside its 12 on Truck Tracking',
      xh.includes('Dust') && rowFor(xr, WATER)[xh.indexOf('Dust')] === '8' && rowFor(xr, LOWBOY)[xh.indexOf('Dust')] === '4'
      && rowFor(xr, LOWBOY)[xh.indexOf('Trucking')] === '12' && rowFor(xr, LOWBOY)[xh.indexOf('Total hrs')] === '16', [xh, rowFor(xr, LOWBOY)]);
    ok('... and both logs\' notes, Truck Tracking\'s saying 4 hrs were Dust\'s', /Dust Control Tracking: 2 of 4 vehicle entries/.test(await page.innerText('.ec'))
      && /4 hrs on 1 day were also on Dust Control Tracking and are counted once, under Dust/.test(await page.innerText('.ec')), (await page.innerText('.ec')).slice(-900));
    ok('Executive threw nothing', page.errors.length === 0, page.errors);
    await page.ctx.close();
  } catch (err) {
    failed++;
    console.log('  ✗ the run stopped: ' + (err.stack || err.message));
  } finally {
    await browser.close();
    server.close();
    await cleanUp().catch(() => {});
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
