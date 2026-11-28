#!/usr/bin/env node
'use strict';
/**
 * The pickers' lists on the division Purchase Orders and Trucking tabs of
 * tracker.html, paving.html and kiewit-pinetree.html, in a real browser
 * against the real /api/purchase-orders, /api/daily-rows and /api/trucking
 * handlers on a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-po-tab-lists-browser.js
 *      (default postgres://fct_test_user:test@localhost/fct_test; Chromium at
 *       PW_CHROMIUM or /opt/pw-browsers/chromium, else it skips)
 *
 * The tables on these tabs scroll sideways, and a list drawn inside one was
 * cut off by it: a new job's list on "Jobs on this PO" went under the
 * "+ Add job" row. The lists now hang from the window instead, which has its
 * own ways to go wrong. On each of the three pages:
 *  - every picker's list on the Purchase Orders tab, and on the Trucking tab's
 *    last entry, is on top where it is drawn, and a pick from it saves;
 *  - a list goes out of sight with its box when the table scrolls the box
 *    away, and comes back with it;
 *  - in a short window, a list opened upward fits under the window's top;
 *  - on a tablet, whose page runs on below its screen, a list near the bottom
 *    of the screen opens upward, on screen;
 *  - a pick from a list drawn over the order row's next cell does not open or
 *    close the order;
 *  - in a short window, the column filter's Apply stays in reach.
 */

const fs     = require('fs');
const path   = require('path');
const http   = require('http');
const Module = require('module');
const { Pool } = require('pg');
const { chromium, devices } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const CHROME = [process.env.PW_CHROMIUM, '/opt/pw-browsers/chromium', '/opt/pw-browsers/chromium-1194/chrome-linux/chrome']
  .find(p => p && fs.existsSync(p));
if (!CHROME) { console.log('no Chrome/Chromium on this box — skipping'); process.exit(0); }

const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'po-tab-lists-browser-secret';
const pool = new Pool({ connectionString: URL_, max: 6 });
const makeSql = c => (strings, ...values) => {
  let text = '';
  strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
  return c.query(text, values).then(r => r.rows);
};
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') return { neon: () => makeSql(pool) };
  return origLoad.apply(this, arguments);
};
const jwt = require('jsonwebtoken');
const HANDLERS = {
  '/api/purchase-orders': require(path.join(ROOT, 'api/purchase-orders.js')),
  '/api/daily-rows':      require(path.join(ROOT, 'api/daily-rows.js')),
  '/api/trucking':        require(path.join(ROOT, 'api/trucking.js')),
};

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 900) : '')); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
async function until(fn, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await sleep(100); }
}

const CO = 'POLISTSB';
const USER = 'polistsb';
const PAGES = [
  { key: 'turf',   file: 'tracker.html',         division: 'turf',   lists: 'fct_lists',        index: 'fct_projects_index',        project: 'fct_project_' },
  { key: 'paving', file: 'paving.html',          division: 'paving', lists: 'fct_paving_lists', index: 'fct_paving_projects_index', project: 'fct_paving_project_' },
  { key: 'kiewit', file: 'kiewit-pinetree.html', division: 'kiewit', lists: 'fct_kiewit_lists', index: 'fct_kiewit_projects_index', project: 'fct_kiewit_project_' },
];

let TOKEN = null;
async function cleanUp() {
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM trucking_entries WHERE company_code = $1', [CO]);
  await q('DELETE FROM po_deliveries WHERE company_code = $1', [CO]);
  await q('DELETE FROM purchase_orders WHERE company_code = $1', [CO]);
  await q('DELETE FROM daily_tracking WHERE company_code = $1', [CO]);
  await q('DELETE FROM users WHERE company_code = $1', [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}
async function setUp() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'PO tab lists browser', '{turf,paving,kiewit,purchase_orders}')", [CO]);
  const roles = { turf: 'admin', paving: 'admin', kiewit: 'admin' };
  const id = (await q("INSERT INTO users (username, company_code, password_hash, role, division_roles) VALUES ($1, $2, 'x', 'admin', $3) RETURNING id",
    [USER, CO, JSON.stringify(roles)]))[0].id;
  TOKEN = jwt.sign({ userId: id, username: USER, name: 'Ada', companyCode: CO, role: 'admin', divisionRoles: roles }, process.env.JWT_SECRET);
}
async function callApi(method, url, body) {
  const u = new URL(url, 'http://x');
  const handler = HANDLERS[u.pathname];
  const res = { statusCode: 200, body: null, setHeader() {}, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; } };
  await handler({ method, query: Object.fromEntries(u.searchParams), body: body == null ? {} : body,
    headers: { authorization: 'Bearer ' + TOKEN } }, res);
  return res;
}

const server = http.createServer((req, res) => {
  const f = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : 'text/html' });
  res.end(fs.readFileSync(f));
});
const BASE = new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));

// The Hempfield fields share a site; the rest are jobs of their own.
const ES = 'Erosion and Sediment Control', LS = 'Landscaping';
const bid = (cc, sc, d) => ({ id: 'b-' + cc.slice(0, 3) + '-' + sc.replace(/\W/g, ''), cost_code: cc, sub_code: sc, description: d || '' });
const PROJECTS = {
  hb:  { id: 'hb',  'project-name': 'Hempfield Baseball', 'job-number': '26057', status: 'In Progress', site: 'Hempfield',
         bidItems: [bid(ES, 'Silt Sock', 'Silt sock 12"'), bid(LS, 'Seed')] },
  hs:  { id: 'hs',  'project-name': 'Hempfield Softball', 'job-number': '26058', status: 'In Progress', site: 'Hempfield',
         bidItems: [bid(ES, 'Silt Sock', 'Silt sock 12"')] },
  hss: { id: 'hss', 'project-name': 'Hempfield Soccer',   'job-number': '26059', status: 'Awarded', site: 'Hempfield',
         bidItems: [bid(ES, 'Silt Sock 18in'), bid(ES, 'Inlet Protection')] },
  hf:  { id: 'hf',  'project-name': 'Hempfield Football', 'job-number': '26060', status: 'In Progress', site: 'Hempfield',
         bidItems: [bid(ES, 'Silt Sock', 'Silt sock 12"')] },
  ox:  { id: 'ox',  'project-name': 'Penn Cambria Field', 'job-number': '26100', status: 'In Progress', site: '',
         bidItems: [bid(ES, 'Silt Sock'), bid(LS, 'Seed')] },
  lp:  { id: 'lp',  'project-name': 'Latrobe Memorial Stadium Renovation', 'job-number': '26101', status: 'In Progress', site: '',
         bidItems: [bid(ES, 'Silt Sock'), bid(LS, 'Seed')] },
  uf:  { id: 'uf',  'project-name': 'Unity Field', 'job-number': '26102', status: 'In Progress', site: '',
         bidItems: [bid(ES, 'Silt Sock'), bid(LS, 'Seed')] },
  mt:  { id: 'mt',  'project-name': 'Mount Pleasant Area Junior Senior High Field', 'job-number': '26103', status: 'In Progress', site: '',
         bidItems: [bid(ES, 'Silt Sock'), bid(LS, 'Seed')] },
};
const IDS = Object.keys(PROJECTS);
const EMPLOYEES = ['Alice Adams', 'Alexandria Montgomery-Fitzgerald', 'Bob Brown', 'Carl Cruz', 'Dana Dale', 'Evan Eads',
  'Faye Fox', 'Gus Gray', 'Hal Hart', 'Ivy Isle', 'Jon Jett', 'Kim Kerr'];
const SUPPLIERS = ['A&B Aggregates', 'Allegheny Aggregates and Landscape Supply', 'Beaver Valley Stone', 'Central Supply',
  'Frank Roberts', 'Hanson Aggregates', 'LB Water', 'Oldcastle', 'Penn Line', 'Silt Saver', 'Tri-State Turf', 'Victory Supply'];
const TRUCK_TYPES = ['Dump Truck A', 'Dump Truck B', 'Lowboy', 'Quad Axle', 'Tri Axle', 'Tandem', 'Water Truck', 'Flatbed'];
const LISTS = { employees: EMPLOYEES.map(name => ({ name })), suppliers: SUPPLIERS.map(name => ({ name })),
  equipment: TRUCK_TYPES.map(name => ({ name })) };

// PO-0385 is the site order, split across the four fields with a delivery on
// each, and the oldest: the last row. Five plain orders sit above it.
const line = (id, split, qty) => ({ id, invoice_num: 'INV-5512', date: '2026-11-20', qty, unit_cost: '6726.97', tax: '', tax_pct: '',
  employee: '', po_row_id: null, split });
const ORDERS = [
  { id: 'po385', po_number: 'PO-0385', title: 'Silt sock for the Hempfield fields', supplier: 'Frank Roberts', status: 'pending', notes: '',
    date_created: '2026-11-20', project_id: 'hb', cost_code: ES, sub_code: 'Silt Sock',
    created_at: '2026-11-20T18:13:00.000Z', created_by: USER,
    splits: [
      { id: 'sp-hs',  project_id: 'hs',  cost_code: ES, sub_code: 'Silt Sock' },
      { id: 'sp-hss', project_id: 'hss', cost_code: ES, sub_code: 'Silt Sock 18in' },
      { id: 'sp-hf',  project_id: 'hf',  cost_code: ES, sub_code: 'Silt Sock' },
    ],
    lines: [line('d1', '', '0.25'), line('d2', 'sp-hs', '0.25'), line('d3', 'sp-hss', '0.25'), line('d4', 'sp-hf', '0.25')] },
  ...[1, 2, 3, 4, 5].map(n => ({
    id: 'po40' + n, po_number: 'PO-040' + n, title: 'Stone and topsoil, load ' + n, status: 'pending', notes: '',
    supplier: ['A&B Aggregates', 'Beaver Valley Stone', 'Central Supply', 'Hanson Aggregates', 'LB Water'][n - 1],
    date_created: '2026-11-2' + n, project_id: ['ox', 'lp', 'uf', 'mt', 'ox'][n - 1], cost_code: LS, sub_code: 'Seed',
    created_at: `2026-11-2${n}T18:13:00.000Z`, created_by: USER,
    lines: [{ id: 'l40' + n, invoice_num: 'INV-' + n, date: '2026-11-2' + n, qty: '2', unit_cost: '50', tax: '', tax_pct: '',
      employee: 'Bob Brown', po_row_id: null }] })),
];
// The first stored is the oldest, and so the Trucking tab's last row; it has
// no driver or truck type yet.
const TRUCKS = [0, 1, 2].map(i => ({
  id: 'polistsb-t' + (i + 1), tr_number: 'TR-000' + (i + 1), date: '2026-11-1' + i,
  project_id: ['hb', 'hs', 'ox'][i], cost_code: ES, sub_code: 'Silt Sock',
  driver: i ? 'Bob Brown' : '', truck_type: i ? 'Tandem' : '', material_hauled: 'stone', loads: '1', rate: '100', hours: '8',
  status: 'pending', notes: '' }));

async function seed(cfg) {
  await setUp();
  for (const po of ORDERS) {
    const r = await callApi('POST', `/api/purchase-orders?division=${cfg.division}`, { purchaseOrder: po });
    if (!r.body || !r.body.ok) throw new Error('order seed failed: ' + JSON.stringify(r.body));
  }
  const t = await callApi('PUT', `/api/trucking?division=${cfg.division}`, { truckingEntries: TRUCKS });
  if (!t.body || !t.body.ok) throw new Error('trucking seed failed: ' + JSON.stringify(t.body));
}
const storedTruck = async (cfg, id) => ((await callApi('GET', `/api/trucking?division=${cfg.division}`)).body.truckingEntries || [])
  .find(t => t.id === id) || null;

async function openPage(browser, cfg, contextOptions) {
  const ctx = await browser.newContext(contextOptions);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.accept().catch(() => {}));
  await page.addInitScript(({ division, user, co }) => {
    localStorage.setItem('fct_token', 'x.y.z');
    localStorage.setItem('fct_user', JSON.stringify({ id: 7, username: user, name: 'Ada', role: 'admin', companyCode: co,
      divisionRoles: { turf: 'admin', paving: 'admin', kiewit: 'admin' }, allowedDivisions: ['turf', 'paving', 'kiewit'] }));
    localStorage.setItem('fct_division', division);
    // Mathis has said hello already this session. His greeting sits over the
    // bottom-right corner for its first 15 seconds, over every list there.
    ['turf', 'paving', 'kiewit', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
  }, { division: cfg.division, user: USER, co: CO });
  await page.route('**/api/**', async route => {
    const req = route.request();
    const u = new URL(req.url());
    const p = u.pathname, m = req.method();
    let body = null;
    try { body = req.postData() ? JSON.parse(req.postData()) : null; } catch { body = null; }
    const send = (status, b) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    if (HANDLERS[p]) {
      const r = await callApi(m, u.pathname + u.search, body);
      return send(r.statusCode, r.body);
    }
    if (p === '/api/data/_batch') {
      const keys = (u.searchParams.get('keys') || '').split(',');
      const values = {};
      IDS.forEach(id => { if (keys.includes(cfg.project + id)) values[cfg.project + id] = PROJECTS[id]; });
      if (keys.includes(cfg.lists)) values[cfg.lists] = LISTS;
      return send(200, { values });
    }
    if (p === '/api/data/' + cfg.index) return send(200, { value: IDS });
    if (p === '/api/data/' + cfg.lists && m === 'GET') return send(200, { value: LISTS });
    if (p.startsWith('/api/data/' + cfg.project) && m === 'GET') return send(200, { value: PROJECTS[p.slice(('/api/data/' + cfg.project).length)] || null });
    if (p.startsWith('/api/data/')) return send(200, { value: null });
    return send(200, {});
  });
  await page.goto((await BASE) + '/' + cfg.file);
  await page.waitForFunction(({ nP, nO, nT }) => typeof projectsList !== 'undefined' && projectsList.length === nP
    && _poLoadOk && purchaseOrders.length === nO && typeof truckingEntries !== 'undefined' && truckingEntries.length === nT,
    { nP: IDS.length, nO: ORDERS.length, nT: TRUCKS.length }, { timeout: 30000 });
  await sleep(700);
  if (contextOptions.hasTouch) await page.tap('.tab-btn[data-tab="po"]');
  else await page.click('.tab-btn[data-tab="po"]');
  await sleep(400);
  return { ctx, page, errors };
}

// ── In-page measures ────────────────────────────────────────────────────
const blur = page => page.evaluate(() => { const a = document.activeElement; if (a && a.blur) a.blur(); });
const centreOf = (page, sel) => page.evaluate(sel => {
  const el = document.querySelector(sel);
  const r = el.getBoundingClientRect();
  const x = r.left + r.width / 2, y = r.top + r.height / 2;
  return { x, y, top: r.top, bottom: r.bottom, onTop: document.elementFromPoint(x, y) === el };
}, sel);
// A real click on the box where it is, with nothing scrolled first.
async function openAt(page, sel) {
  await blur(page);
  await sleep(120);
  const c = await centreOf(page, sel);
  await page.mouse.click(c.x, c.y);
  await sleep(250);
  return c;
}
async function closeList(page) {
  await page.keyboard.press('Escape');
  await sleep(150);
  await blur(page);
  await sleep(100);
}
// The list under a box: where it is, and which of its options are on top
// where they are drawn (an option under something else cannot be picked).
const listOf = (page, sel) => page.evaluate(sel => {
  const input = document.querySelector(sel);
  const menu = input && input.nextElementSibling;
  if (!menu || menu.hidden) return { open: false };
  const rect = el => { const r = el.getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right) }; };
  const onTop = el => {
    const r = el.getBoundingClientRect();
    const x = r.left + Math.min(20, r.width / 2), y = r.top + r.height / 2;
    if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) return false;
    const hit = document.elementFromPoint(x, y);
    return !!hit && menu.contains(hit);
  };
  const opts = [...menu.querySelectorAll('.cb-opt')];
  const vv = window.visualViewport;
  return { open: true, position: getComputedStyle(menu).position, menu: rect(menu), box: rect(input),
    first: opts[0] ? rect(opts[0]) : null, firstOnTop: !!opts[0] && onTop(opts[0]), onTop: opts.filter(onTop).length, opts: opts.length,
    innerHeight, screen: vv ? { top: vv.offsetTop, bottom: vv.offsetTop + vv.height } : { top: 0, bottom: innerHeight } };
}, sel);
const nextTo = (menu, box) => Math.abs(menu.top - box.bottom - 2) <= 1 || Math.abs(box.top - menu.bottom - 2) <= 1;
// The orders table's scroll box: to its start or its end.
const scrollOrders = (page, to) => page.evaluate(to => {
  const w = document.querySelector('#po-root .pofb').closest('table').parentElement;
  w.scrollLeft = to === 'end' ? w.scrollWidth : 0;
}, to);

async function poTab(cfg, page) {
  const EMP4 = '[data-po-id="po385"][data-line-id="d4"][data-line-field="employee"]';
  const PICKERS = [
    ['the order\'s Project',     '[data-po-id="po385"][data-po-field="project_id"]'],
    ['the order\'s Sub Code',    '[data-po-id="po385"][data-po-field="sub_code_sel"]'],
    ['the order\'s Supplier',    '[data-po-id="po385"][data-po-field="supplier"]'],
    ['a delivery\'s Employee',   EMP4],
    ['a job\'s Job',             '#po-split-proj-sp-hf .cb-input'],
    ['a job\'s Sub Code',        '#po-split-sub-sp-hf .cb-input'],
  ];

  console.log(`\n[${cfg.file}: every list on the Purchase Orders tab is on top, the split order open]`);
  await page.evaluate(() => { _poExpanded.add('po385'); renderPOTab(); });
  await sleep(300);
  for (const [label, sel] of PICKERS) {
    await blur(page);
    await page.click(sel);
    await sleep(250);
    const s = await listOf(page, sel);
    ok(`  ${label}`, s.open && s.position === 'fixed' && s.firstOnTop && nextTo(s.menu, s.box), s);
    await closeList(page);
  }

  console.log(`\n[${cfg.file}: a list goes out of sight with its box]`);
  await page.setViewportSize({ width: 1000, height: 800 });
  await sleep(300);
  await scrollOrders(page, 'end');
  await page.evaluate(sel => { const r = document.querySelector(sel).getBoundingClientRect(); window.scrollBy(0, r.top - innerHeight / 2); }, EMP4);
  await sleep(300);
  const shown = await openAt(page, EMP4);
  const atOpen = await listOf(page, EMP4);
  ok('  a delivery\'s Employee list opens on top, its box at the table\'s right end', shown.onTop && atOpen.open && atOpen.firstOnTop, { shown, atOpen });
  await scrollOrders(page, 'start');
  await sleep(400);
  const away = await listOf(page, EMP4);
  const boxOff = await page.evaluate(sel => {
    const w = document.querySelector('#po-root .pofb').closest('table').parentElement.getBoundingClientRect();
    const r = document.querySelector(sel).getBoundingClientRect();
    return r.left >= w.right || r.right <= w.left;
  }, EMP4);
  // Before: pinned to the window, it slid back in at the window's edge, over
  // other orders' rows, with no box beside it; a pick from it saved to the
  // hidden box.
  ok('  the table scrolled back to its start takes the box out of sight, and every option of its list with it',
    boxOff && away.open && away.onTop === 0, { boxOff, away });
  await scrollOrders(page, 'end');
  await sleep(400);
  const back = await listOf(page, EMP4);
  ok('  scrolled back to the box, the list is there again beside it', back.open && back.firstOnTop && nextTo(back.menu, back.box), back);
  await closeList(page);
  await scrollOrders(page, 'start');
  await page.evaluate(() => window.scrollTo(0, 0));

  console.log(`\n[${cfg.file}: in a short window a list opened upward stays under the window's top]`);
  await page.setViewportSize({ width: 844, height: 390 });
  await sleep(300);
  // The order's Project box: at this width the table is cut off at the
  // right, the Supplier column past the window's edge.
  const firstId = await page.evaluate(() => document.querySelector('#po-root [data-po-field="project_id"]').dataset.poId);
  const PROJ0 = `[data-po-id="${firstId}"][data-po-field="project_id"]`;
  await page.evaluate(sel => { window.scrollTo(0, 0); const r = document.querySelector(sel).getBoundingClientRect(); window.scrollBy(0, r.top - 195); }, PROJ0);
  await sleep(300);
  const placed = await openAt(page, PROJ0);
  const short = await listOf(page, PROJ0);
  // Before: a full-height list flipped up from y 195 ran 27px off the top,
  // and its first options with it.
  ok('  the first order\'s Project list, its box 195px down a 390px window, shows its first option',
    placed.onTop && Math.abs(placed.top - 195) <= 6 && short.open && short.first && short.first.top >= 0
      && short.first.bottom <= short.innerHeight && short.firstOnTop && nextTo(short.menu, short.box), { placed, short });
  await closeList(page);

  console.log(`\n[${cfg.file}: in a short window the column filter's Apply stays in reach]`);
  await page.setViewportSize({ width: 1366, height: 420 });
  await page.evaluate(() => window.scrollTo(0, 0));
  await sleep(300);
  const FB = '#po-root .pofb[data-pof="supplier"]';
  await page.evaluate(sel => document.querySelector(sel).scrollIntoView({ block: 'end' }), FB);
  await sleep(200);
  const fb = await centreOf(page, FB);
  await page.mouse.click(fb.x, fb.y);
  await sleep(300);
  const dd = await page.evaluate(() => {
    const dd = document.getElementById('po-filter-dd');
    const apply = [...dd.querySelectorAll('button')].find(b => b.textContent.trim() === 'Apply');
    const r = apply.getBoundingClientRect(), d = dd.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    return { shown: dd.style.display !== 'none', dd: { top: Math.round(d.top), bottom: Math.round(d.bottom), height: Math.round(d.height) },
      apply: { x, y, top: Math.round(r.top), bottom: Math.round(r.bottom) }, applyOnTop: document.elementFromPoint(x, y) === apply, innerHeight };
  });
  // The dropdown would not have fit under its button: before, it ran on below
  // the window, fixed there however the page was scrolled.
  ok('  the Supplier filter opened low in a 420px window shows Apply, on top', fb.onTop && dd.shown
    && innerFits(dd) && dd.applyOnTop && dd.innerHeight - fb.bottom < dd.dd.height + 8, { fb, dd });
  if (dd.applyOnTop) {
    await page.mouse.click(dd.apply.x, dd.apply.y);
    await sleep(300);
  }
  ok('  and Apply closes it', await page.evaluate(() => document.getElementById('po-filter-dd').style.display === 'none'));

  console.log(`\n[${cfg.file}: a pick over the order row's next cell leaves the order as it was]`);
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.evaluate(() => { window.scrollTo(0, 0); _poExpanded.delete('po385'); renderPOTab(); });
  await sleep(300);
  // The list hides on mousedown, so the mouseup lands on the cell under the
  // option, and the click goes to the row: the parent of both cells.
  const pickOver = async (sel, match) => {
    await openAt(page, sel);
    const pt = await page.evaluate(({ sel, match }) => {
      const input = document.querySelector(sel);
      const opt = [...input.nextElementSibling.querySelectorAll('.cb-opt')]
        .find(o => o.dataset.cbVal === match || o.textContent.trim() === match);
      if (!opt) return null;
      const r = opt.getBoundingClientRect(), n = input.closest('td').nextElementSibling.getBoundingClientRect();
      return { ox: r.left + Math.min(20, r.width / 2), oy: r.top + r.height / 2, nx: n.left + n.width / 2, ny: n.top + n.height / 2 };
    }, { sel, match });
    if (!pt) return false;
    await page.mouse.move(pt.ox, pt.oy);
    await page.mouse.down();
    await page.mouse.move(pt.nx, pt.ny, { steps: 3 });
    await page.mouse.up();
    await sleep(350);
    await blur(page);
    return true;
  };
  const supPicked = await pickOver('[data-po-id="po385"][data-po-field="supplier"]', 'Frank Roberts');
  const afterSup = await page.evaluate(() => ({ open: _poExpanded.has('po385'), supplier: purchaseOrders.find(p => p.id === 'po385').supplier }));
  ok('  picking its own Supplier does not open the closed order', supPicked && !afterSup.open && afterSup.supplier === 'Frank Roberts', { supPicked, afterSup });
  await page.evaluate(() => { _poExpanded.add('po385'); renderPOTab(); });
  await sleep(300);
  const projPicked = await pickOver('[data-po-id="po385"][data-po-field="project_id"]', 'hb');
  const afterProj = await page.evaluate(() => ({ open: _poExpanded.has('po385'), project: purchaseOrders.find(p => p.id === 'po385').project_id }));
  ok('  nor does picking its own Project close the open order', projPicked && afterProj.open && afterProj.project === 'hb', { projPicked, afterProj });
  await page.click('#po-arrow-po385');
  await sleep(200);
  const closedByClick = await page.evaluate(() => !_poExpanded.has('po385'));
  await page.click('#po-arrow-po385');
  await sleep(200);
  ok('  a click on the row still opens and closes it', closedByClick && await page.evaluate(() => _poExpanded.has('po385')));
  await settledPO(page);
}
const innerFits = dd => dd.apply.top >= 0 && dd.apply.bottom <= dd.innerHeight && dd.dd.top >= 0 && dd.dd.bottom <= dd.innerHeight;
const settledPO = page => until(() => page.evaluate(() => !_poSaving && !_poSaveAgain && !Object.keys(_poEditedFields).length
  && !Object.keys(_poEditedLines).length));

async function truckingTab(cfg, page) {
  console.log(`\n[${cfg.file}: the Trucking tab's last entry lists on top, and a pick saves]`);
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.click('.tab-btn[data-tab="trucking"]');
  await page.waitForFunction(n => typeof _trPayrollLoaded !== 'undefined' && _trPayrollLoaded
    && document.querySelectorAll('#trucking-root input.cb-input[data-tr-field="driver"]').length === n, TRUCKS.length, { timeout: 15000 });
  await sleep(400);
  const last = TRUCKS[0].id;
  for (const [label, field] of [['Project', 'project_id'], ['Driver', 'driver'], ['Truck Type', 'truck_type']]) {
    const sel = `#trucking-root input.cb-input[data-tr-id="${last}"][data-tr-field="${field}"]`;
    await blur(page);
    await page.click(sel);
    await sleep(250);
    const s = await listOf(page, sel);
    ok(`  ${label}`, s.open && s.firstOnTop && nextTo(s.menu, s.box), s);
    if (field === 'driver') {
      const pt = await page.evaluate(sel => {
        const opt = [...document.querySelector(sel).nextElementSibling.querySelectorAll('.cb-opt')].find(o => o.textContent.trim() === 'Alice Adams');
        if (!opt) return null;
        const r = opt.getBoundingClientRect();
        return { x: r.left + Math.min(20, r.width / 2), y: r.top + r.height / 2 };
      }, sel);
      if (pt) await page.mouse.click(pt.x, pt.y);
      const saved = await until(async () => ((await storedTruck(cfg, last)) || {}).driver === 'Alice Adams');
      ok('  a click on "Alice Adams" in the Driver list saves her on the entry', !!pt && saved,
        { pt, stored: (await storedTruck(cfg, last) || {}).driver });
    }
    await closeList(page);
  }
}

async function tablet(cfg, browser) {
  console.log(`\n[${cfg.file}: on a tablet, a list near the bottom of the screen opens upward, on screen]`);
  const { ctx, page, errors } = await openPage(browser, cfg, { ...devices['iPad Mini landscape'] });
  try {
    await page.evaluate(() => { _poExpanded.add('po385'); renderPOTab(); });
    await sleep(400);
    const JOB = '#po-split-proj-sp-hf .cb-input';
    // The page scrolled, the screen not panned: what is on screen is the top
    // of the window, and the window runs on below the screen's bottom edge.
    const geo = await page.evaluate(sel => {
      const vv = window.visualViewport;
      const r = document.querySelector(sel).getBoundingClientRect();
      window.scrollBy(0, r.top - (vv.height - 70));
      const b = document.querySelector(sel).getBoundingClientRect();
      return { innerHeight, screenTop: vv.offsetTop, screenHeight: vv.height, top: Math.round(b.top),
        x: b.left + b.width / 2, y: b.top + b.height / 2 };
    }, JOB);
    await page.touchscreen.tap(geo.x, geo.y);
    await sleep(350);
    const s = await listOf(page, JOB);
    // Before: the room under the box was measured to the window's bottom,
    // 250px below the screen's on turf, so the list opened down, off the
    // screen. Turf's tab bar is what makes its page wider than the screen
    // (and so taller); paving's runs on 44px, kiewit's not at all, and there
    // the list can only be checked to be on screen.
    const beyond = geo.innerHeight - geo.screenHeight;
    console.log(`    (the window runs on ${Math.round(beyond)}px below the screen)`);
    ok('  a job\'s Job list, its box 70px above the bottom of the screen',
      (cfg.key !== 'turf' || beyond > 50) && geo.screenTop === 0 && Math.abs(geo.top - (geo.screenHeight - 70)) <= 8
        && s.open && s.menu.top >= s.screen.top - 1 && s.menu.bottom <= s.screen.bottom + 1 && s.firstOnTop && nextTo(s.menu, s.box),
      { geo, s });
    ok('  (the tablet page ran with no errors)', errors.length === 0, errors);
  } finally {
    await ctx.close();
  }
}

(async () => {
  const browser = await chromium.launch({ executablePath: CHROME });
  try {
    for (const cfg of PAGES) {
      await seed(cfg);
      const { ctx, page, errors } = await openPage(browser, cfg, { viewport: { width: 1600, height: 1000 } });
      try {
        await poTab(cfg, page);
        await truckingTab(cfg, page);
        ok(`(${cfg.file} ran with no errors)`, errors.length === 0, errors);
      } finally {
        await ctx.close();
      }
      await tablet(cfg, browser);
    }
  } catch (e) {
    failed++;
    console.log('  ✗ threw: ' + (e && e.stack || e));
  } finally {
    await browser.close();
    await cleanUp().catch(() => {});
    await pool.end();
    server.close();
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
  }
})();
