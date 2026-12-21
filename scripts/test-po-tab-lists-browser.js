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
 *       PW_CHROMIUM or /opt/pw-browsers/chromium; skips when playwright or
 *       Chromium is missing)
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
 *
 * Then each page is loaded afresh, the split order as the server reads it
 * out and nothing saved yet, and driven with real wheel, mouse and key input
 * only (nothing scrolled, focused or clicked from script):
 *  - Tab out of a split job's Sub Code box with a new code: the cursor goes on
 *    to that job's "+ Delivery" and is still there after the save's answer.
 *    The server answers a save with a job's keys in one order and a read in
 *    another, and the page took the same jobs for changed ones: it drew the
 *    tab again a moment after the Tab, and the cursor fell to the page's body.
 *    (A job added in the same session hid this: its keys were the page's own.)
 *  - the split dialog (⇄ on a delivery): Tab from its last control goes round
 *    to its first, Shift+Tab from its first to its last, eight Tabs never leave
 *    it, and Cancel gives the focus back to the ⇄. Before, the focus walked out
 *    onto the page under the dialog, and Cancel left it on the page's body.
 *  - 900x700, the orders table wheeled to its end: a split job's Sub Code list,
 *    opened from the part of its box still showing, starts 8px inside the left
 *    edge of the screen, the first character of every entry on screen. Before,
 *    it started where the box did, off the screen, the codes cut off. The same
 *    at 1280x700 zoomed in 2x with a pinch, where the screen's left edge is
 *    visualViewport.offsetLeft, not 0.
 *  - 1280x700: an order's Supplier list, the page wheeled until its box is
 *    under the sticky tab bar alone, and then under the header with the tab
 *    bar's top edge below it, is out of sight, and a click where its first
 *    entry was drawn reaches the Trucking tab under it and changes no
 *    supplier. Before, the list hung below the hidden box over the tab bar's
 *    tabs and the rows, and the click picked a supplier for it.
 * The checks marked (control) pass with the old pages too: each set-up step
 * reached the state the next check needs, a box with a few pixels showing
 * below the bars keeps its list, the new code is stored, the delivery the
 * dialog was cancelled on is as it was, no script errors.
 *
 * Company POLISTSB. Every order id starts "polistsb-" (purchase_orders.id is
 * one key across companies), and every row stored is deleted at the end.
 */

let chromium, devices;
try { ({ chromium, devices } = require('playwright')); }
catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
const fs     = require('fs');
const path   = require('path');
const { listServer } = require('./lib/list-stub');
const http   = require('http');
const Module = require('module');
const { Pool } = require('pg');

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
async function until(fn, ms = 8000, step = 100) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await sleep(step); }
}

const CO = 'POLISTSB';
const USER = 'polistsb';
// Every order id starts with this: purchase_orders.id is one key across
// companies, and other runs on the same database use the same short ids.
const P = 'polistsb-';
const SPLIT = P + 'po385';
const PAGES = [
  { key: 'turf',   file: 'tracker.html',         division: 'turf',   lists: 'fct_lists',        index: 'fct_projects_index',        project: 'fct_project_' },
  { key: 'paving', file: 'paving.html',          division: 'paving', lists: 'fct_paving_lists', index: 'fct_paving_projects_index', project: 'fct_paving_project_' },
  { key: 'kiewit', file: 'kiewit-pinetree.html', division: 'kiewit', lists: 'fct_kiewit_lists', index: 'fct_kiewit_projects_index', project: 'fct_kiewit_project_' },
];

let TOKEN = null;
// A save's answer can be held back this long in front of the real handler
// (the Tab check below); the saves answered are counted, and the orders the
// last one answered with (those that came out different from what was sent)
// noted.
let putDelayMs = 0, putsAnswered = 0, putAnswerIds = null;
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
  { id: SPLIT, po_number: 'PO-0385', title: 'Silt sock for the Hempfield fields', supplier: 'Frank Roberts', status: 'pending', notes: '',
    date_created: '2026-11-20', project_id: 'hb', cost_code: ES, sub_code: 'Silt Sock',
    created_at: '2026-11-20T18:13:00.000Z', created_by: USER,
    splits: [
      { id: 'sp-hs',  project_id: 'hs',  cost_code: ES, sub_code: 'Silt Sock' },
      { id: 'sp-hss', project_id: 'hss', cost_code: ES, sub_code: 'Silt Sock 18in' },
      { id: 'sp-hf',  project_id: 'hf',  cost_code: ES, sub_code: 'Silt Sock' },
    ],
    lines: [line('d1', '', '0.25'), line('d2', 'sp-hs', '0.25'), line('d3', 'sp-hss', '0.25'), line('d4', 'sp-hf', '0.25')] },
  ...[1, 2, 3, 4, 5].map(n => ({
    id: P + 'po40' + n, po_number: 'PO-040' + n, title: 'Stone and topsoil, load ' + n, status: 'pending', notes: '',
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
  // The lists record, changed one entry at a time (build 6; Turf seeds its
  // CRM pick lists once): its endpoint by the server's own rules.
  const listsStub = listServer(cfg.lists, LISTS);
  await page.route('**/api/**', async route => {
    const req = route.request();
    const u = new URL(req.url());
    const p = u.pathname, m = req.method();
    let body = null;
    try { body = req.postData() ? JSON.parse(req.postData()) : null; } catch { body = null; }
    const send = (status, b) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    if (p === '/api/data/' + cfg.lists && m === 'POST') { const r = listsStub.post(body); return send(r.status, r.body); }
    if (HANDLERS[p]) {
      const held = m === 'PUT' && p === '/api/purchase-orders' ? putDelayMs : 0;
      if (held) await sleep(held);
      const r = await callApi(m, u.pathname + u.search, body);
      await send(r.statusCode, r.body);
      if (m === 'PUT' && p === '/api/purchase-orders') {
        putsAnswered++;
        putAnswerIds = r.body && Array.isArray(r.body.orders) ? r.body.orders.map(o => o && o.id) : null;
      }
      return;
    }
    if (p === '/api/data/_batch') {
      const keys = (u.searchParams.get('keys') || '').split(',');
      const values = {};
      IDS.forEach(id => { if (keys.includes(cfg.project + id)) values[cfg.project + id] = PROJECTS[id]; });
      if (keys.includes(cfg.lists)) values[cfg.lists] = listsStub.read().value;
      return send(200, { values });
    }
    if (p === '/api/data/' + cfg.index) return send(200, { value: IDS });
    if (p === '/api/data/' + cfg.lists && m === 'GET') return send(200, listsStub.read());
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
  const EMP4 = `[data-po-id="${SPLIT}"][data-line-id="d4"][data-line-field="employee"]`;
  const PICKERS = [
    ['the order\'s Project',     `[data-po-id="${SPLIT}"][data-po-field="project_id"]`],
    ['the order\'s Sub Code',    `[data-po-id="${SPLIT}"][data-po-field="sub_code_sel"]`],
    ['the order\'s Supplier',    `[data-po-id="${SPLIT}"][data-po-field="supplier"]`],
    ['a delivery\'s Employee',   EMP4],
    ['a job\'s Job',             '#po-split-proj-sp-hf .cb-input'],
    ['a job\'s Sub Code',        '#po-split-sub-sp-hf .cb-input'],
  ];

  console.log(`\n[${cfg.file}: every list on the Purchase Orders tab is on top, the split order open]`);
  await page.evaluate(id => { _poExpanded.add(id); renderPOTab(); }, SPLIT);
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
  await page.evaluate(id => { window.scrollTo(0, 0); _poExpanded.delete(id); renderPOTab(); }, SPLIT);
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
  const supPicked = await pickOver(`[data-po-id="${SPLIT}"][data-po-field="supplier"]`, 'Frank Roberts');
  const afterSup = await page.evaluate(id => ({ open: _poExpanded.has(id), supplier: purchaseOrders.find(p => p.id === id).supplier }), SPLIT);
  ok('  picking its own Supplier does not open the closed order', supPicked && !afterSup.open && afterSup.supplier === 'Frank Roberts', { supPicked, afterSup });
  await page.evaluate(id => { _poExpanded.add(id); renderPOTab(); }, SPLIT);
  await sleep(300);
  const projPicked = await pickOver(`[data-po-id="${SPLIT}"][data-po-field="project_id"]`, 'hb');
  const afterProj = await page.evaluate(id => ({ open: _poExpanded.has(id), project: purchaseOrders.find(p => p.id === id).project_id }), SPLIT);
  ok('  nor does picking its own Project close the open order', projPicked && afterProj.open && afterProj.project === 'hb', { projPicked, afterProj });
  await page.click('#po-arrow-' + SPLIT);
  await sleep(200);
  const closedByClick = await page.evaluate(id => !_poExpanded.has(id), SPLIT);
  await page.click('#po-arrow-' + SPLIT);
  await sleep(200);
  ok('  a click on the row still opens and closes it', closedByClick && await page.evaluate(id => _poExpanded.has(id), SPLIT));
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
    await page.evaluate(id => { _poExpanded.add(id); renderPOTab(); }, SPLIT);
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

// ── On a fresh load of the page, with real wheel, mouse and key input only ──
//
// Each page is loaded again, the split order as the server reads it out and
// nothing saved yet: a save's answer read as a change only in that state (see
// the Tab check). Every step below is a real wheel turn, click or key press at
// a measured point; the page is only read, never driven, from script.

/*
 * A mouse is placed in CSS px from the top-left corner of the screen (the
 * visual viewport); getBoundingClientRect and elementFromPoint measure from
 * the layout viewport's. They are the same here (no zoom), but a press at a
 * measured point (x, y) is made at x - offsetLeft, y - offsetTop all the same.
 */
const screenOf = page => page.evaluate(() => ({ left: visualViewport.offsetLeft, top: visualViewport.offsetTop }));
// Where everything that scrolls stands: the page, the screen over it, the
// orders table sideways.
const offsets = page => page.evaluate(() => {
  const xs = [scrollX, scrollY, visualViewport.offsetLeft, visualViewport.offsetTop, visualViewport.scale];
  const fb = document.querySelector('#po-root .pofb');
  if (fb && fb.closest('table')) xs.push(fb.closest('table').parentElement.scrollLeft);
  return xs.join(',');
});
/** Until nothing scrolls any more: every offset the same over three frames. */
const settle = page => page.evaluate(() => new Promise(done => {
  const read = () => {
    const xs = [scrollX, scrollY, visualViewport.offsetLeft, visualViewport.offsetTop, visualViewport.scale];
    const fb = document.querySelector('#po-root .pofb');
    if (fb && fb.closest('table')) xs.push(fb.closest('table').parentElement.scrollLeft);
    return xs.join(',');
  };
  let last = read(), same = 0, frames = 0;
  const tick = () => {
    const now = read();
    same = now === last ? same + 1 : 0;
    last = now;
    if (same >= 3 || ++frames > 300) return done();
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}));

/** A turn of the mouse wheel with the pointer at (x, y), then settled. Whether anything moved. */
async function wheel(page, x, y, dx, dy) {
  const from = await offsets(page);
  const o = await screenOf(page);
  await page.mouse.move(x - o.left, y - o.top);
  await page.mouse.wheel(dx, dy);
  const moved = await until(async () => (await offsets(page)) !== from, 1000, 20);
  await settle(page);
  return Boolean(moved);
}
const rectOf = (page, sel) => page.evaluate(sel => {
  const b = document.querySelector(sel).getBoundingClientRect();
  return { left: b.left, top: b.top, right: b.right, bottom: b.bottom, width: b.width, height: b.height };
}, sel);
/** The page wheeled until the element's top edge sits at `top` (within `tol` px). */
async function wheelBoxTo(page, sel, at, top, tol = 1) {
  for (let i = 0; i < 10; i++) {
    const r = await rectOf(page, sel);
    const d = r.top - top;
    if (Math.abs(d) <= tol) return r;
    if (!await wheel(page, at.x, at.y, 0, Math.round(d))) break;   // the page is at its end
  }
  return rectOf(page, sel);
}
const tableScroll = page => page.evaluate(() => {
  const w = document.querySelector('#po-root .pofb').closest('table').parentElement;
  return { left: w.scrollLeft, max: w.scrollWidth - w.clientWidth, windowX: scrollX };
});
/** A point over the orders table, on screen: where a sideways wheel turns it. */
const overTable = page => page.evaluate(() => {
  const w = document.querySelector('#po-root .pofb').closest('table').parentElement.getBoundingClientRect();
  const top = Math.max(w.top, 0) + 20, bottom = Math.min(w.bottom, innerHeight) - 20;
  return { x: Math.round(Math.max(w.left, 0) + 150), y: Math.round(Math.min(Math.max(innerHeight / 2, top), bottom)) };
});
/** The orders table wheeled sideways to its start or its end, the pointer at `at`. */
async function wheelTable(page, at, to) {
  for (let i = 0; i < 8; i++) {
    const s = await tableScroll(page);
    const d = (to === 'end' ? s.max : 0) - s.left;
    if (Math.abs(d) < 1) return s;
    if (!await wheel(page, at.x, at.y, d, 0)) break;
  }
  return tableScroll(page);
}

/**
 * A box and its list as they are now: the part of the box in sight (cut by
 * the screen and every scroll box it sits in), what is on top across the
 * box's middle, the list's rect and computed visibility, and for each entry
 * its rect and whether it is on top where it lies.
 */
const look = (page, sel) => page.evaluate(sel => {
  const input = document.querySelector(sel);
  if (!input) return { missing: sel };
  const menu = input.nextElementSibling;
  const vv = window.visualViewport;
  const scr = { left: vv.offsetLeft, top: vv.offsetTop, right: vv.offsetLeft + vv.width, bottom: vv.offsetTop + vv.height };
  const R = b => ({ left: Math.round(b.left * 10) / 10, top: Math.round(b.top * 10) / 10, right: Math.round(b.right * 10) / 10, bottom: Math.round(b.bottom * 10) / 10 });
  const name = e => !e ? null : e === input ? 'the box' : e.closest('header') ? 'header' : e.closest('.tab-bar') ? 'tab bar'
    : e.closest('.cb-menu') ? (e.closest('.cb-menu') === menu ? 'its list' : 'another list') : e.tagName.toLowerCase();
  const b = input.getBoundingClientRect();
  let vis = { left: Math.max(b.left, scr.left), top: Math.max(b.top, scr.top), right: Math.min(b.right, scr.right), bottom: Math.min(b.bottom, scr.bottom) };
  for (let el = input.parentElement; el && el !== document.body; el = el.parentElement) {
    const cs = getComputedStyle(el);
    if (/auto|scroll|hidden|clip/.test(cs.overflowX + ' ' + cs.overflowY)) {
      const c = el.getBoundingClientRect();
      if (c.width && c.height) vis = { left: Math.max(vis.left, c.left), top: Math.max(vis.top, c.top), right: Math.min(vis.right, c.right), bottom: Math.min(vis.bottom, c.bottom) };
    }
    if (cs.position === 'fixed') break;
  }
  const inSight = vis.right > vis.left && vis.bottom > vis.top;
  const y = (b.top + b.bottom) / 2;
  const across = [b.left + 6, (b.left + b.right) / 2, b.right - 6]
    .map(x => (x >= scr.left && x < scr.right && y >= scr.top && y < scr.bottom) ? name(document.elementFromPoint(x, y)) : 'off screen');
  const m = menu.getBoundingClientRect();
  const opts = [...menu.querySelectorAll('.cb-opt')].map(o => {
    const r = o.getBoundingClientRect();
    const x = r.left + Math.min(20, r.width / 2), oy = (r.top + r.bottom) / 2;
    const hit = x >= scr.left && x < scr.right && oy >= scr.top && oy < scr.bottom ? document.elementFromPoint(x, oy) : null;
    return { text: o.textContent, rect: R(r), onTop: !!hit && menu.contains(hit) };
  });
  return { open: !menu.hidden, visibility: getComputedStyle(menu).visibility, focused: document.activeElement === input, value: input.value,
    box: R(b), seen: inSight ? R(vis) : null, inSight, across, screen: R(scr), menu: R(m), opts, onTop: opts.filter(o => o.onTop).length,
    scrollY: Math.round(scrollY) };
}, sel);
const brief = s => s && !s.missing ? { open: s.open, visibility: s.visibility, focused: s.focused, box: s.box, seen: s.seen, across: s.across,
  menu: s.menu, onTop: s.onTop + '/' + s.opts.length, scrollY: s.scrollY,
  opts: s.opts.slice(0, 3).map(o => o.text.slice(0, 22) + '@' + o.rect.left + ',' + o.rect.top + (o.onTop ? ' on top' : '')) } : s;
const shown = s => s.open && s.visibility !== 'hidden';
const hidden = s => s.open && s.visibility === 'hidden' && s.onTop === 0;
/** The list hangs from its box: just under it or just over it, overlapping it across. */
const besideBox = s => (Math.abs(s.menu.top - s.box.bottom - 2) <= 1.5 || Math.abs(s.box.top - s.menu.bottom - 2) <= 1.5)
  && s.menu.left < s.box.right && s.menu.right > s.box.left;

async function pressPoint(page, x, y) {
  const o = await screenOf(page);
  await page.mouse.click(x - o.left, y - o.top);
}
/** A real click at the middle of the part of the box in sight; whether the box was on top there. */
async function pressBox(page, sel) {
  const s = await look(page, sel);
  if (!s.inSight) return { pressed: false, s: brief(s) };
  const x = (s.seen.left + s.seen.right) / 2, y = (s.seen.top + s.seen.bottom) / 2;
  const onTop = await page.evaluate(({ sel, x, y }) => document.elementFromPoint(x, y) === document.querySelector(sel), { sel, x, y });
  await pressPoint(page, x, y);
  await sleep(250);
  return { pressed: true, onTop, x: Math.round(x), y: Math.round(y) };
}
/** A real click at the middle of an element that is not a picker (a button, a cell). */
async function pressElement(page, sel) {
  const t = await page.evaluate(sel => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    const hit = document.elementFromPoint(x, y);
    return { x, y, text: el.textContent.trim().slice(0, 30), onTop: !!hit && (hit === el || el.contains(hit)) };
  }, sel);
  if (t) await pressPoint(page, t.x, t.y);
  await sleep(250);
  return t;
}
/** A real click at (x, y), noting what lies under any list there, and what the click landed on. */
async function pressAt(page, pt) {
  await page.evaluate(({ x, y }) => {
    const s = { under: document.elementsFromPoint(x, y).find(e => !e.closest('.cb-menu')), hit: null };
    window.__polistsbPress = s;
    document.addEventListener('click', e => { if (!s.hit) s.hit = e.target; }, { capture: true, once: true });
  }, pt);
  await pressPoint(page, pt.x, pt.y);
  await sleep(250);
  return page.evaluate(() => {
    const s = window.__polistsbPress;
    const name = e => !e ? null : e.tagName.toLowerCase() + (e.dataset && e.dataset.tab ? '[data-tab=' + e.dataset.tab + ']' : '')
      + (typeof e.className === 'string' && e.className.trim() ? '.' + e.className.trim().split(/\s+/)[0] : '');
    return { hit: name(s.hit), under: name(s.under), inList: !!s.hit && !!s.hit.closest('.cb-menu') };
  });
}
/** What has the focus, said the way a person would point at it. */
const focusNow = page => page.evaluate(() => {
  const a = document.activeElement;
  if (!a || a === document.body) return 'the page (body)';
  const dlg = document.getElementById('po-split-dlg');
  const where = dlg && dlg.contains(a) ? ' in the split dialog' : a.closest('[id^="po-jobs-"]') ? ' in Jobs on this PO'
    : a.closest('#po-root') ? ' on the PO tab' : a.closest('header') ? ' in the header' : '';
  const label = a.getAttribute('title') || a.getAttribute('aria-label') || a.getAttribute('placeholder') || '';
  return a.tagName.toLowerCase() + (a.tagName === 'BUTTON' ? ' "' + a.textContent.trim().slice(0, 24) + '"' : '')
    + (label ? ' {' + label.slice(0, 40) + '}' : '') + (a.value != null && a.tagName !== 'BUTTON' ? ' =' + String(a.value).slice(0, 30) : '') + where;
});
const storedOrder = async (cfg, id) => ((await callApi('GET', `/api/purchase-orders?division=${cfg.division}`)).body.purchaseOrders || [])
  .find(p => p.id === id) || null;
// Over the page's left margin: the page itself, never a list or the table.
const MARGIN = { x: 10, y: 600 };

// 1. Tab out of a split job's Sub Code box with a new code.
async function tabOutOfSplitCode(cfg, page) {
  console.log(`\n[${cfg.file}: Tab out of a split job's Sub Code box with a new code, the order as the server read it out]`);
  const BOX = '#po-split-sub-sp-hss .cb-input';   // Hempfield Soccer: 'Silt Sock 18in', its bid has 'Inlet Protection' too
  const arrow = await pressElement(page, '#po-arrow-' + SPLIT);   // ▶: its jobs and deliveries
  await page.waitForSelector(BOX);
  await settle(page);
  await wheelBoxTo(page, BOX, MARGIN, 300, 3);
  const p = await pressBox(page, BOX);
  await page.keyboard.type('inlet', { delay: 40 });
  await sleep(300);
  const picked = await page.evaluate(sel => {
    const input = document.querySelector(sel);
    const hi = input.nextElementSibling.querySelector('.cb-opt.hi');
    // The next control in the job's row: its "+ Delivery".
    window.__polistsbNext = input.closest('tr').querySelector('button[title="Add a delivery on this job"]');
    return { value: input.value, highlighted: hi ? hi.textContent : null, next: !!window.__polistsbNext };
  }, BOX);
  const onNext = () => page.evaluate(() => !!window.__polistsbNext && window.__polistsbNext.isConnected
    && document.activeElement === window.__polistsbNext);
  // The save's answer held back 400 ms in front of the real handler, so the
  // cursor is seen on "+ Delivery" before it, and again after it.
  putDelayMs = 400;
  const puts0 = putsAnswered;
  const t0 = Date.now();
  await page.keyboard.press('Tab');
  await sleep(150);
  const early = { onNext: await onNext(), focus: await focusNow(page) };
  const answered = await until(() => putsAnswered > puts0, 6000, 20);
  await sleep(Math.max(300, 1500 - (Date.now() - t0)));
  const late = { at: Date.now() - t0, onNext: await onNext(), focus: await focusNow(page) };
  putDelayMs = 0;
  await settledPO(page);
  const job = ((await storedOrder(cfg, SPLIT)) || {}).splits;
  const soccer = (job || []).find(s => s.id === 'sp-hss') || null;
  // Before: the save's answer had the job's keys in another order than the
  // read, so the same jobs read as changed and the tab was drawn again under
  // the cursor, a moment after the Tab: it fell to the page's body.
  ok('  Tab from Hempfield Soccer\'s Sub Code box, "inlet" typed: the cursor goes to that job\'s "+ Delivery", and is still there 1.5 s later, after the save\'s answer',
    !!arrow && arrow.onTop && p.onTop && picked.next && /Inlet Protection/.test(picked.highlighted || '') && early.onNext && !!answered && late.onNext,
    { arrow, p, picked, early, answered: !!answered, answeredWith: putAnswerIds, late });
  ok('  (control) the new code is stored on the job',
    !!soccer && soccer.cost_code === ES && soccer.sub_code === 'Inlet Protection', soccer);
}

// 2. The split dialog keeps the focus inside it and gives it back.
async function splitDialogFocus(cfg, page) {
  console.log(`\n[${cfg.file}: the split dialog keeps Tab and Shift+Tab inside it, and Cancel gives the focus back]`);
  const OPENER = `button[onclick="openPOSplitDelivery('${SPLIT}','d1')"]`;   // ⇄ on the order's own job's delivery
  const FIRST = '#po-split-dlg input[data-split-key]';
  // The Tab to "+ Delivery" above scrolled the orders table sideways to show
  // it: back to the table's start, and the ⇄ up to the middle of the window.
  await wheelTable(page, await overTable(page), 'start');
  await wheelBoxTo(page, OPENER, MARGIN, 350, 3);
  const o = await pressElement(page, OPENER);
  await page.waitForSelector('#po-split-dlg', { timeout: 3000 }).catch(() => {});
  const where = () => page.evaluate(() => {
    const dlg = document.getElementById('po-split-dlg');
    const f = dlg ? [...dlg.querySelectorAll('input, button, select, textarea')].filter(el => !el.disabled) : [];
    const a = document.activeElement;
    return { inDialog: !!dlg && dlg.contains(a), index: f.indexOf(a), count: f.length };
  });
  const step = async key => { await page.keyboard.press(key); await sleep(80); return { ...(await where()), focus: await focusNow(page) }; };
  const start = { ...(await where()), focus: await focusNow(page) };
  // Along to its last control, "Split delivery", with Tab (the order the
  // dialog's own controls come in), then one Tab more.
  let s = start;
  const along = [];
  for (let i = 0; i < 8 && s.index !== s.count - 1; i++) { s = await step('Tab'); along.push(s.index); }
  const onLast = s.index === s.count - 1 && s.count >= 6;
  const fromLast = await step('Tab');
  // Before: it walked out of the dialog onto the page under it (here the
  // page's body, then the header's buttons).
  ok('  Tab from its last control goes round to its first',
    !!o && o.onTop && start.inDialog && onLast && fromLast.index === 0, { opener: o, start, along, fromLast });
  const c1 = await pressElement(page, FIRST);
  const onFirst = await where();
  const fromFirst = await step('Shift+Tab');
  // Before: Shift+Tab went back onto the page's own controls under the dialog.
  ok('  Shift+Tab from its first box goes round to its last control',
    !!c1 && onFirst.index === 0 && fromFirst.index === fromFirst.count - 1, { onFirst, fromFirst });
  await pressElement(page, FIRST);
  const trail = [];
  for (let i = 0; i < 8; i++) trail.push(await step('Tab'));
  ok('  eight Tabs from its first box never leave it', trail.length === 8 && trail.every(t => t.inDialog),
    trail.map(t => (t.inDialog ? t.index : 'OUT') + ' ' + t.focus));
  const cancel = await pressElement(page, '#po-split-cancel');
  await sleep(150);
  const back = await page.evaluate(sel => ({ gone: !document.getElementById('po-split-dlg'),
    onOpener: !!document.querySelector(sel) && document.activeElement === document.querySelector(sel) }), OPENER);
  // Before: the dialog went, and the focus with it, to the page's body.
  ok('  Cancel closes it and puts the focus back on the ⇄ that opened it', !!cancel && back.gone && back.onOpener,
    { ...back, focus: await focusNow(page) });
  const line = (((await storedOrder(cfg, SPLIT)) || {}).lines || []).find(l => l.id === 'd1') || null;
  ok('  (control) and the delivery is as it was', !!line && String(line.qty) === '0.25' && !line.split, line && { qty: line.qty, split: line.split });

  // Escape: the way out of a dialog that keeps the keyboard inside it, even
  // after a click on its text, which leaves the focus on the page's body.
  await reopenSplitDialog(page, OPENER);
  const title = await page.evaluate(() => {
    const t = [...document.querySelectorAll('#po-split-dlg div')].find(d => d.textContent.trim() === 'Split this delivery across jobs');
    if (!t) return null;
    const r = t.getBoundingClientRect();
    return { x: r.left + 20, y: (r.top + r.bottom) / 2 };
  });
  if (title) await pressPoint(page, title.x, title.y);
  await sleep(120);
  const beforeEsc = await focusNow(page);
  await page.keyboard.press('Escape');
  await sleep(200);
  const esc = await page.evaluate(sel => ({ gone: !document.getElementById('po-split-dlg'),
    onOpener: !!document.querySelector(sel) && document.activeElement === document.querySelector(sel) }), OPENER);
  // Before: Escape did nothing; the dialog stayed, the focus on the body.
  ok('  Escape closes it, even after a click on its text, and puts the focus back on the ⇄', !!title && esc.gone && esc.onOpener,
    { beforeEsc, ...esc, focus: await focusNow(page) });
  // One Escape left open (before the fix) is cancelled, for the checks after this.
  if (await page.$('#po-split-dlg')) { await pressElement(page, '#po-split-cancel'); await sleep(150); }
}

// The keys with the list out of sight under the bars: ArrowDown first brings
// the box out below them (the page's scroll-padding), and its list with it.
async function keysUnderTheBars(cfg, page) {
  console.log(`\n[${cfg.file}: 1280x700, ArrowDown on a Supplier list out of sight under the bars]`);
  await page.setViewportSize({ width: 1280, height: 700 });
  await settle(page);
  const ID = P + 'po404';
  const SUP = `[data-po-id="${ID}"][data-po-field="supplier"]`;
  await wheelBoxTo(page, SUP, MARGIN, 330, 3);
  const was = (await storedOrder(cfg, ID)).supplier;
  const p = await pressBox(page, SUP);
  await wheelBoxTo(page, SUP, MARGIN, 30, 1.5);   // wholly under the bars
  const under = await look(page, SUP);
  await page.keyboard.press('ArrowDown');
  await settle(page);
  const down = await look(page, SUP);
  const bar = a => a === 'header' || a === 'tab bar' || a === 'off screen';
  // Before: the box stayed under the bars and the highlight moved through a
  // list nobody could see.
  ok('  ArrowDown on its list out of sight under the bars first brings the box out below them, its list shown beside it',
    p.onTop && hidden(under) && under.across.every(bar) && down.focused && !down.across.some(bar) && shown(down) && down.onTop > 0 && besideBox(down),
    { under: brief(under), down: brief(down) });
  await page.keyboard.press('Escape');
  await sleep(300);
  const now = (await storedOrder(cfg, ID)).supplier;
  ok('  (control) and Escape then backs out of it, the supplier as it was', now === was, { was, now });
}

/** The split dialog opened again with a real click on the ⇄; one left open is cancelled first. */
async function reopenSplitDialog(page, opener) {
  if (await page.$('#po-split-dlg')) { await pressElement(page, '#po-split-cancel'); await sleep(150); }
  await wheelTable(page, await overTable(page), 'start');
  await wheelBoxTo(page, opener, MARGIN, 350, 3);
  const o = await pressElement(page, opener);
  await page.waitForSelector('#po-split-dlg', { timeout: 3000 }).catch(() => {});
  await sleep(150);
  return o;
}

// After Split delivery the tab is redrawn, the ⇄ with it: the delivery's new
// one takes the focus. Run after the checks that need the order as seeded.
async function splitDeliveryFocus(cfg, page) {
  console.log(`\n[${cfg.file}: Split delivery gives the focus back to the delivery's ⇄]`);
  await page.setViewportSize({ width: 1280, height: 700 });
  await settle(page);
  const OPENER = `button[onclick="openPOSplitDelivery('${SPLIT}','d1')"]`;
  const o = await reopenSplitDialog(page, OPENER);
  await pressElement(page, '#po-split-even');
  await sleep(120);
  await pressElement(page, '#po-split-ok');
  await sleep(400);
  const after = await page.evaluate(sel => ({ gone: !document.getElementById('po-split-dlg'),
    onOpener: !!document.querySelector(sel) && document.activeElement === document.querySelector(sel) }), OPENER);
  const stored = await until(async () => {
    const lines = (((await storedOrder(cfg, SPLIT)) || {}).lines || []);
    return lines.length > 4 ? lines : null;
  }, 8000);
  // Before: the redraw took the ⇄ away and left the focus on the page's body.
  ok('  after Split delivery the focus is on that delivery\'s ⇄ again, and the split is stored',
    !!o && after.gone && after.onOpener && !!stored, { ...after, focus: await focusNow(page), deliveriesStored: stored ? stored.length : 0 });
}

// 3. 900x700: a split job's Sub Code list from a box partly off the left.
async function leftEdge(cfg, page) {
  console.log(`\n[${cfg.file}: 900x700, a split job's Sub Code list opened from a box partly off the left of the screen]`);
  await page.setViewportSize({ width: 900, height: 700 });
  await settle(page);
  const BOX = '#po-split-sub-sp-hss .cb-input';   // Hempfield Soccer: two codes in its list
  await wheelBoxTo(page, BOX, MARGIN, 330, 3);
  // The orders table wheeled sideways to its end, the pointer over the job's row.
  const r = await rectOf(page, BOX);
  const ts = await wheelTable(page, { x: 250, y: (r.top + r.bottom) / 2 }, 'end');
  const was = await look(page, BOX);
  const partly = was.inSight && was.box.left < was.screen.left && was.seen.right - was.seen.left >= 40;
  const p = await pressBox(page, BOX);
  await settle(page);
  const s = await look(page, BOX);
  const firsts = await page.evaluate(sel => {
    const menu = document.querySelector(sel).nextElementSibling;
    const vv = window.visualViewport;
    return [...menu.querySelectorAll('.cb-opt')].map(o => {
      const t = document.createTreeWalker(o, NodeFilter.SHOW_TEXT).nextNode();
      const rg = document.createRange();
      rg.setStart(t, 0); rg.setEnd(t, 1);
      const b = rg.getBoundingClientRect();
      return { text: o.textContent.slice(0, 28), left: Math.round(b.left * 10) / 10,
        onScreen: b.left >= vv.offsetLeft - 0.5 && b.right <= vv.offsetLeft + vv.width + 0.5 };
    });
  }, BOX);
  ok('  (control) wheeled to the table\'s end, the Soccer job\'s Sub Code box is partly off the left, and a click on what shows opens its list',
    partly && ts.left >= ts.max - 1 && p.onTop && shown(s) && s.focused, { table: ts, was: brief(was), p, s: brief(s) });
  // Before: the list started where its box did, off the screen, and every
  // entry lost its first characters, the cost code with them.
  ok('  the list starts at least 8px inside the left edge of the screen', shown(s) && s.menu.left >= s.screen.left + 8 - 0.5,
    { menu: s.menu, screen: s.screen, box: s.box });
  ok('  and the first character of every entry is on screen', firsts.length >= 2 && firsts.every(f => f.onScreen), firsts);
  await page.keyboard.press('Escape');
  await sleep(150);
  await wheelTable(page, { x: 250, y: (r.top + r.bottom) / 2 }, 'start');
}
/** Where the first character of each entry in the box's list lies, and whether it is on screen. */
const firstChars = (page, sel) => page.evaluate(sel => {
  const menu = document.querySelector(sel).nextElementSibling;
  const vv = window.visualViewport;
  return [...menu.querySelectorAll('.cb-opt')].map(o => {
    const t = document.createTreeWalker(o, NodeFilter.SHOW_TEXT).nextNode();
    const rg = document.createRange();
    rg.setStart(t, 0); rg.setEnd(t, 1);
    const b = rg.getBoundingClientRect();
    return { text: o.textContent.slice(0, 28), left: Math.round(b.left * 10) / 10,
      onScreen: b.left >= vv.offsetLeft - 0.5 && b.right <= vv.offsetLeft + vv.width + 0.5 };
  });
}, sel);

// 3b. Zoomed in: the screen's left edge is visualViewport.offsetLeft, not 0.
async function leftEdgeZoomed(cfg, page) {
  console.log(`\n[${cfg.file}: 1280x700 zoomed in 2x, a split job's Sub Code list opened from a box partly off the left of the screen]`);
  const BOX = '#po-split-sub-sp-hss .cb-input';
  await wheelBoxTo(page, BOX, MARGIN, 330, 3);
  const r = await rectOf(page, BOX);
  // A pinch, as on a trackpad, anchored near the box's right end: the zoomed
  // screen then starts inside the box, the box's left end off it.
  const cdp = await page.context().newCDPSession(page);
  const ax = Math.round(Math.min(r.left + r.width * 0.92, page.viewportSize().width - 20)), ay = Math.round((r.top + r.bottom) / 2);
  await cdp.send('Input.synthesizePinchGesture', { x: ax, y: ay, scaleFactor: 2, gestureSourceType: 'mouse' });
  await sleep(300);
  await settle(page);
  const zoom = await page.evaluate(() => ({ scale: visualViewport.scale, left: visualViewport.offsetLeft, top: visualViewport.offsetTop }));
  const was = await look(page, BOX);
  const partly = Math.abs(zoom.scale - 2) < 0.05 && zoom.left > 0 && was.inSight && was.box.left < was.screen.left
    && was.seen.right - was.seen.left >= 40;
  // The mouse is placed on the zoomed screen in CSS px from its top-left corner
  // (pressPoint), which is how a press at a measured point lands on it.
  const p = await pressBox(page, BOX);
  await settle(page);
  const s = await look(page, BOX);
  const firsts = await firstChars(page, BOX);
  ok('  (control) zoomed in 2x near the box\'s right end, the Soccer job\'s Sub Code box is partly off the left of the screen, and a click on what shows opens its list',
    partly && p.onTop && shown(s) && s.focused, { zoom, was: brief(was), p, s: brief(s) });
  // Before: the list started where its box did, left of the zoomed screen,
  // every entry's first characters off it. Measured from 0 rather than from
  // the screen's own left edge, it would start there too.
  ok('  zoomed in, the list starts at least 8px inside the left edge of the screen, the first character of every entry on it',
    shown(s) && s.menu.left >= s.screen.left + 8 - 0.5 && firsts.length >= 2 && firsts.every(f => f.onScreen),
    { menu: s.menu, screen: s.screen, box: s.box, firsts });
  await page.keyboard.press('Escape');
  await sleep(150);
}

// 4. 1280x700: a box wheeled under the sticky header and tab bar.
async function stickyBars(cfg, page) {
  console.log(`\n[${cfg.file}: 1280x700, an order's Supplier list, its box wheeled under the sticky header and tab bar]`);
  await page.setViewportSize({ width: 1280, height: 700 });
  await settle(page);
  // PO-0404, a plain order high on the tab: the page (its split order open)
  // wheels far enough to take its box under the bars.
  const ID = P + 'po404';
  const SUP = `[data-po-id="${ID}"][data-po-field="supplier"]`;
  await wheelBoxTo(page, SUP, MARGIN, 330, 3);
  const bars = await page.evaluate(() => {
    const h = document.querySelector('header'), t = document.querySelector('.tab-bar');
    // Once the page has scrolled, the tab bar sticks just under the header's top.
    return { header: h.offsetHeight, stuck: Math.round(Math.max(h.offsetHeight, parseFloat(getComputedStyle(t).top) + t.offsetHeight)) };
  });
  const was = (await storedOrder(cfg, ID)).supplier;
  const p = await pressBox(page, SUP);
  const open = await look(page, SUP);
  const h = open.box.bottom - open.box.top;
  // Where the list's first entry is drawn, against its box: the list drops
  // from the box, so the entry keeps its place under it as the page moves.
  const first = open.opts[0] ? { dy: (open.opts[0].rect.top + open.opts[0].rect.bottom) / 2 - open.box.bottom,
    left: open.opts[0].rect.left - open.box.left, right: open.opts[0].rect.right - open.box.left, text: open.opts[0].text } : null;

  // A few pixels of the box still showing below the tab bar.
  await wheelBoxTo(page, SUP, MARGIN, bars.stuck + 5 - h, 1.5);
  const sliver = await look(page, SUP);
  const showing = sliver.box.bottom - bars.stuck;
  ok('  (control) a box with a few pixels showing below the tab bar keeps its list, beside it and on top',
    p.onTop && shown(open) && showing > 1 && showing < 10 && shown(sliver) && sliver.onTop > 0 && besideBox(sliver),
    { bars, showing, open: brief(open), sliver: brief(sliver) });

  // The box under the tab bar alone, below the header: the band the review
  // first found it in on tracker (a box at 85-112 under a tab bar at 55-120).
  await wheelBoxTo(page, SUP, MARGIN, bars.header + 3, 1.5);
  const tabOnly = await look(page, SUP);
  const underTab = tabOnly.box.top >= bars.header && tabOnly.box.bottom <= bars.stuck - 1 && tabOnly.across.every(a => a === 'tab bar');
  ok('  wheeled under the tab bar alone (the tab bar is what is on top across the box, below the header), the list is out of sight, none of it on top',
    underTab && hidden(tabOnly), { bars, tabOnly: brief(tabOnly) });

  // The box wholly under the bars: under the header, the tab bar's top edge
  // just below it.
  await wheelBoxTo(page, SUP, MARGIN, 30, 1.5);
  const under = await look(page, SUP);
  const covered = under.box.top >= 0 && under.box.bottom <= bars.stuck - 1 && under.across.every(a => a === 'header' || a === 'tab bar');
  // Before: the list hung below the box, over the tab bar's tabs and the
  // orders' rows, every entry on top.
  ok('  wheeled wholly under the bars (the header is what is on top across the box), the list is out of sight, none of it on top',
    covered && hidden(under), { bars, under: brief(under) });

  // A click where the first entry was drawn: over the tab bar's Trucking tab.
  const pt = await page.evaluate(({ b, first }) => {
    if (!first) return null;
    const tab = document.querySelector('.tab-btn[data-tab="trucking"]').getBoundingClientRect();
    const y = b.bottom + first.dy;
    const lo = Math.max(b.left + first.left + 6, tab.left + 6), hi = Math.min(b.left + first.right - 6, tab.right - 6);
    return lo < hi && y > tab.top + 3 && y < tab.bottom - 3 ? { x: Math.round((lo + hi) / 2), y: Math.round(y) } : null;
  }, { b: under.box, first });
  const hit = pt ? await pressAt(page, pt) : null;
  await sleep(600);
  await settledPO(page);
  const after = await page.evaluate(id => ({ tab: activeTab, supplier: (purchaseOrders.find(p => p.id === id) || {}).supplier }), ID);
  const now = (await storedOrder(cfg, ID)).supplier;
  // Before: the click picked the entry drawn there ("A&B Aggregates") for
  // the box under the header, and the Trucking tab under it never opened.
  ok('  a click where its first entry was drawn reaches the Trucking tab under it and changes no supplier',
    covered && !!pt && !!hit && !hit.inList && after.tab === 'trucking' && now === was && after.supplier === was,
    { first, pt, hit, was, now, page: after });
  // Back to the Purchase Orders tab, with a click on it.
  if (await page.evaluate(() => activeTab !== 'po')) await pressElement(page, '.tab-btn[data-tab="po"]');
}

async function freshLoad(cfg, browser) {
  await seed(cfg);
  const { ctx, page, errors } = await openPage(browser, cfg, { viewport: { width: 1280, height: 700 } });
  try {
    await tabOutOfSplitCode(cfg, page);
    await splitDialogFocus(cfg, page);
    await leftEdge(cfg, page);
    await stickyBars(cfg, page);
    await keysUnderTheBars(cfg, page);
    await splitDeliveryFocus(cfg, page);
    // Last: the page stays zoomed in after it.
    await leftEdgeZoomed(cfg, page);
    ok(`  (control) ${cfg.file} ran with no errors on the fresh load`, errors.length === 0, errors);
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
      await freshLoad(cfg, browser);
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
