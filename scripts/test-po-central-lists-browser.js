#!/usr/bin/env node
'use strict';
/**
 * Where purchase-orders.html draws its pickers' lists, in a real browser,
 * against the real /api/purchase-orders and /api/po-catalog handlers on a
 * real Postgres.
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-po-central-lists-browser.js
 *      (default postgres://fct_test_user:test@localhost/fct_test; Chromium at
 *       PW_CHROMIUM or /opt/pw-browsers/chromium; skips when playwright or
 *       Chromium is missing). PO_LISTS_VERBOSE=1 also prints what each
 *       passing check measured.
 *
 * Every picker on this page — an order's Vendor and Cost / Sub Code, a split
 * job's code, a delivery's Received By — sits in something that scrolls: the
 * order table sideways, the page under its sticky header, a phone card's
 * deliveries. Its list is position: fixed, so that none of those cut it off,
 * and _cbPositionFixed pins it to its box. Pinned to the window, it has to go
 * out of sight when its box does. It did not: scrolled away from its box it
 * stayed on screen over other orders' rows, slid back in from the edge, and a
 * click on it wrote a name or a code into a box nobody could see. Checked
 * here, every step with real wheel, mouse and touch input:
 *
 *  - the order table wheeled sideways until a delivery's Received By box has
 *    left it: the list is hidden, nothing of it is on top, and a click where
 *    it was drawn reaches the row beneath and saves nothing;
 *  - the page wheeled until the box is above, or below, the window: hidden;
 *  - the box wheeled under the sticky header: hidden, and a click where the
 *    list was drawn picks nothing;
 *  - a phone card's deliveries dragged sideways past an open Received By:
 *    hidden, and a tap where it was drawn saves nothing;
 *  - a split job's code box partly scrolled off the left of the window: its
 *    list starts on screen, and the first character of every entry with it;
 *  - a tablet pinch-zoomed to 2x: a list from a box near the right edge of
 *    the zoomed screen ends on that screen;
 *  - the page is no wider than the window at 900, 1024 and 1280 wide (the
 *    table's hidden "Delete" label was placed against the page, past the
 *    table's scroll box), and on a tablet the window is the screen, so the
 *    toast of a failed save is seen;
 *  - with its box out of sight, an arrow or Enter first brings the box back
 *    into view, and its list with it: nothing is picked from a list nobody
 *    can see; and Shift+Tab into a box under the sticky header brings it out
 *    from under the header, its list shown.
 * The checks marked (control) pass with the old page too: a list opened in
 * view is on top and a pick from it saves; a list comes back beside its box
 * when the box does; a box still showing a few pixels keeps its list; each
 * set-up step reached the state the next check needs; no script errors.
 *
 * The catalogue is api/po-catalog.js reading the jobs and lists seeded in
 * app_data, the orders are api/purchase-orders.js, and every "saves nothing"
 * is read back through that handler, as well as counted at the page's POSTs.
 * Only the paperclip counts are stubbed, and on the tablet whose save fails,
 * the order POST (a 503).
 *
 * Company POCLA. Every order id starts "pocla-" (purchase_orders.id is one key
 * across companies), and every row stored is deleted at the end.
 */

let chromium, devices;
try { ({ chromium, devices } = require('playwright')); }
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

process.env.JWT_SECRET = 'po-central-lists-browser-secret';
process.env.DATABASE_URL = process.env.DATABASE_URL || URL_;   // the driver below answers whatever it names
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
  '/api/po-catalog':      require(path.join(ROOT, 'api/po-catalog.js')),
};

// PO_LISTS_VERBOSE=1 also prints what each passing check measured.
const VERBOSE = Boolean(process.env.PO_LISTS_VERBOSE);
let passed = 0, failed = 0;
const ok = (l, c, d) => {
  const detail = d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, VERBOSE ? 4000 : 1200) : '';
  if (c) { passed++; console.log('  ✓ ' + l + (VERBOSE ? detail : '')); }
  else   { failed++; console.log('  ✗ ' + l + detail); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
async function until(fn, ms = 8000, step = 100) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await sleep(step); }
}

// ── The company, its jobs and its orders ────────────────────────────────
const CO = 'POCLA';
const USER = 'pocla';
const P = 'pocla-';
const ROLES = { turf: 'admin', paving: 'admin', purchase_orders: 'admin' };
let TOKEN = null;

async function cleanUp() {
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM po_deliveries WHERE company_code = $1', [CO]);
  await q('DELETE FROM purchase_orders WHERE company_code = $1', [CO]);
  await q('DELETE FROM daily_tracking WHERE company_code = $1', [CO]);
  await q('DELETE FROM users WHERE company_code = $1', [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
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

// The four Hempfield fields share a site; Penn Cambria is a job of its own.
// The code descriptions are long, as bid items' are: a list as wide as it may
// grow (460px) is the one that runs off an edge.
const ES = 'Erosion and Sediment Control', LS = 'Landscaping';
const bid = (cc, sc, d) => ({ id: 'b-' + (cc + '-' + sc).replace(/\W+/g, ''), cost_code: cc, sub_code: sc, description: d || '' });
const FIELD_CODES = [
  bid(ES, 'Silt Sock', 'Silt sock 12in, staked every 10 ft along the outfield fence line'),
  bid(ES, 'Inlet Protection', 'Inlet filter bags on the four parking-lot catch basins'),
  bid(LS, 'Seed', 'Turf seed mix, hydroseeded with tackifier and straw mulch'),
  bid(LS, 'Topsoil', 'Screened topsoil, a 4in lift over the infield skin'),
  bid('420', 'Base', 'Stone base'),
  bid('510', 'Stone', 'Rip rap'),
];
const PROJECTS = {
  hb:  { id: 'hb',  'project-name': 'Hempfield Baseball', 'job-number': '26057', status: 'In Progress', site: 'Hempfield', bidItems: FIELD_CODES },
  hs:  { id: 'hs',  'project-name': 'Hempfield Softball', 'job-number': '26058', status: 'In Progress', site: 'Hempfield', bidItems: FIELD_CODES },
  hss: { id: 'hss', 'project-name': 'Hempfield Soccer',   'job-number': '26059', status: 'Awarded',     site: 'Hempfield',
         bidItems: [bid(ES, 'Silt Sock 18in', 'Silt sock 18in around the stockpiles'), bid(ES, 'Inlet Protection', 'Inlet filter bags')] },
  hf:  { id: 'hf',  'project-name': 'Hempfield Football', 'job-number': '26060', status: 'In Progress', site: 'Hempfield', bidItems: FIELD_CODES },
  ox:  { id: 'ox',  'project-name': 'Penn Cambria Field', 'job-number': '26100', status: 'In Progress', site: '', bidItems: FIELD_CODES },
};
const IDS = Object.keys(PROJECTS);
const SUPPLIERS = ['84 Lumber', 'A&B Aggregates', 'Allegheny Aggregates and Landscape Supply', 'Beaver Valley Stone', 'Central Supply',
  'Fastenal', 'Frank Roberts', 'Hanson Aggregates', 'Home Depot', 'Martin Limestone', 'Silt Saver', 'Tri-State Aggregates & Supply Co',
  'Victory Supply'];
const EMPLOYEES = ['Chris Yoder', 'Dana Ruiz', 'Lee Park', 'Pat Kline', 'Sam Ortiz'];
const LISTS = { suppliers: SUPPLIERS.map(name => ({ name })), employees: EMPLOYEES.map(name => ({ name })), equipment: [] };

// PO-0385 is the site order, split across the four fields with a delivery on
// each, and the newest: the first row. Eleven plain orders follow it.
const SPLIT = P + 'po385';
const dl = (id, split) => Object.assign({ id, invoice_num: 'INV-5512', date: '2026-11-20', qty: '0.25', unit_cost: '6726.97',
  tax: '', tax_pct: '', employee: '', po_row_id: null }, split ? { split } : {});
const ORDERS = [
  { id: SPLIT, po_number: 'PO-0385', title: 'Silt sock for the Hempfield fields', supplier: 'Frank Roberts', status: 'pending', notes: '',
    date_created: '2026-11-27', project_id: 'hb', cost_code: ES, sub_code: 'Silt Sock', created_by: USER,
    splits: [
      { id: 'sp-hs',  project_id: 'hs',  cost_code: ES, sub_code: 'Silt Sock' },
      { id: 'sp-hss', project_id: 'hss', cost_code: ES, sub_code: 'Silt Sock 18in' },
      { id: 'sp-hf',  project_id: 'hf',  cost_code: ES, sub_code: 'Silt Sock' },
    ],
    lines: [dl('d1'), dl('d2', 'sp-hs'), dl('d3', 'sp-hss'), dl('d4', 'sp-hf')] },
  ...Array.from({ length: 11 }, (_, i) => ({
    id: P + 'po4' + String(i + 1).padStart(2, '0'), po_number: 'PO-04' + String(i + 1).padStart(2, '0'),
    title: 'Stone and topsoil, load ' + (i + 1), supplier: SUPPLIERS[(i * 5) % SUPPLIERS.length], status: 'pending', notes: '',
    date_created: '2026-11-' + String(26 - i).padStart(2, '0'), project_id: 'ox', cost_code: LS, sub_code: 'Seed', created_by: USER,
    lines: [{ id: 'l' + (i + 1), invoice_num: 'INV-' + (i + 1), date: '2026-11-' + String(26 - i).padStart(2, '0'), qty: '2',
      unit_cost: '50', tax: '', tax_pct: '', employee: 'Lee Park', po_row_id: null }] })),
];
const ROW = n => ORDERS[n].id;   // the n-th order row on the page, newest first
const HEAD = id => `#po-body tr.po-head:has(.cb[data-po="${id}"])`;   // an order's own row in the table

async function seed() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'PO central lists browser', '{turf,paving,kiewit,purchase_orders}')", [CO]);
  const id = (await q("INSERT INTO users (username, company_code, password_hash, role, division_roles) VALUES ($1, $2, 'x', 'admin', $3) RETURNING id",
    [USER, CO, JSON.stringify(ROLES)]))[0].id;
  TOKEN = jwt.sign({ userId: id, username: USER, name: 'Ada', companyCode: CO, role: 'admin', divisionRoles: ROLES }, process.env.JWT_SECRET);
  // What api/po-catalog.js builds the jobs and lists from.
  const put = (k, v) => q('INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb)', [CO + ':' + k, JSON.stringify(v)]);
  await put('fct_projects_index', IDS);
  for (const pid of IDS) await put('fct_project_' + pid, PROJECTS[pid]);
  await put('fct_lists', LISTS);
  // The orders as purchasing stores them, through the real handler.
  for (const po of ORDERS) {
    const r = await callApi('POST', '/api/purchase-orders?division=turf', { purchaseOrder: po });
    if (!r.body || !r.body.ok) throw new Error('seed ' + po.id + ' failed: ' + r.statusCode + ' ' + JSON.stringify(r.body));
  }
}
const stored = async id => ((await callApi('GET', '/api/purchase-orders?division=turf')).body.purchaseOrders || [])
  .find(p => p.id === id) || null;

const server = http.createServer((req, res) => {
  const f = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : 'text/html' });
  res.end(fs.readFileSync(f));
});
const BASE = new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));

/**
 * purchase-orders.html as a purchasing admin. The orders and the catalogue
 * come from the real handlers; only the paperclip counts are stubbed (no
 * document vault here). `failSaves` answers every order save with a 503, the
 * way a dropped connection or a deploy does.
 */
async function openPage(browser, contextOptions, opts = {}) {
  const ctx = await browser.newContext(contextOptions);
  const page = await ctx.newPage();
  const st = { posts: [], docCounts: 0, errors: [], failSaves: Boolean(opts.failSaves) };
  page.on('pageerror', e => st.errors.push(e.message));
  page.on('dialog', d => d.accept().catch(() => {}));
  await page.addInitScript(({ user, co, roles }) => {
    localStorage.setItem('fct_token', 'x.y.z');
    localStorage.setItem('fct_user', JSON.stringify({ id: 7, username: user, name: 'Ada', role: 'admin', companyCode: co,
      divisionRoles: roles, allowedDivisions: Object.keys(roles) }));
    localStorage.setItem('fct_division', 'purchase_orders');
  }, { user: USER, co: CO, roles: ROLES });
  await page.route('**/api/**', async route => {
    const req = route.request();
    const u = new URL(req.url());
    const p = u.pathname, m = req.method();
    let body = null;
    try { body = req.postData() ? JSON.parse(req.postData()) : null; } catch { body = null; }
    const send = (status, b) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    if (p === '/api/purchase-orders' && m === 'POST') {
      st.posts.push({ at: Date.now(), id: body && body.purchaseOrder && body.purchaseOrder.id });
      if (st.failSaves) return send(503, { error: 'Service unavailable' });
    }
    if (HANDLERS[p]) {
      const r = await callApi(m, u.pathname + u.search, body);
      return send(r.statusCode, r.body);
    }
    if (p === '/api/documents') {
      if (m === 'GET' && u.searchParams.get('poCounts')) st.docCounts++;
      return send(200, m === 'GET' ? { counts: {}, documents: [] } : {});
    }
    return send(200, {});
  });
  await page.goto((await BASE) + '/purchase-orders.html');
  await page.waitForFunction(n => typeof purchaseOrders !== 'undefined' && purchaseOrders.length === n
    && document.querySelectorAll('#po-body tr.po-head').length === Math.min(n, 12)
    && typeof catalog !== 'undefined' && catalog && (catalog.employees || []).length > 0, ORDERS.length, { timeout: 30000 });
  // The paperclip counts land a moment after the table, and the page as it
  // was re-rendered the table then: wait them out before touching anything.
  const lists = await page.evaluate(() => listKeys().length);
  await until(async () => st.docCounts >= lists, 10000, 50);
  await sleep(400);
  return { ctx, page, st };
}

// ── Measures, all in layout-viewport (client) coordinates ───────────────

/*
 * A mouse or a finger is placed in CSS px from the top-left corner of
 * the screen (the visual viewport); getBoundingClientRect and elementFromPoint
 * measure from the layout viewport's. The two differ on a zoomed tablet, so the
 * wheel, a click or a tap at a measured point (x, y) is made at
 * x - offsetLeft, y - offsetTop.
 */
const screenOf = page => page.evaluate(() => ({ left: visualViewport.offsetLeft, top: visualViewport.offsetTop }));

/** Until nothing scrolls any more: every offset the same over a few frames. */
const settle = page => page.evaluate(() => new Promise(done => {
  const read = () => {
    const xs = [scrollX, scrollY];
    const vv = window.visualViewport;
    if (vv) xs.push(vv.offsetLeft, vv.offsetTop, vv.scale);
    document.querySelectorAll('.table-wrap, div[style*="overflow-x"], .sheet').forEach(el => xs.push(el.scrollLeft, el.scrollTop));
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
const offsets = page => page.evaluate(() => {
  const xs = [scrollX, scrollY];
  document.querySelectorAll('.table-wrap, div[style*="overflow-x"]').forEach(el => xs.push(el.scrollLeft));
  return xs.join(',');
});

/**
 * A turn of the mouse wheel with the pointer at the measured point (x, y),
 * then settled. Whether anything moved.
 */
async function wheel(page, x, y, dx, dy) {
  const from = await offsets(page);
  const o = await screenOf(page);
  await page.mouse.move(x - o.left, y - o.top);
  await page.mouse.wheel(dx, dy);
  const moved = await until(async () => (await offsets(page)) !== from, 1000, 20);
  await settle(page);
  return Boolean(moved);
}
const tableScroll = page => page.evaluate(() => {
  const w = document.querySelector('.table-wrap');
  return { left: w.scrollLeft, max: w.scrollWidth - w.clientWidth };
});
/** The order table wheeled sideways to its start or its end. */
async function wheelTable(page, at, to) {
  for (let i = 0; i < 6; i++) {
    const s = await tableScroll(page);
    const d = (to === 'end' ? s.max : 0) - s.left;
    if (Math.abs(d) < 1) return s;
    await wheel(page, at.x, at.y, d, 0);
  }
  return tableScroll(page);
}
/** The page wheeled until the box's top edge sits at `top` (to the pixel, within `tol`). */
async function wheelBoxTo(page, sel, at, top, tol = 1) {
  for (let i = 0; i < 8; i++) {
    const r = await rectOf(page, sel);
    const d = r.top - top;
    if (Math.abs(d) <= tol) return r;
    if (!await wheel(page, at.x, at.y, 0, Math.round(d))) break;   // the page is at its end
  }
  return rectOf(page, sel);
}
const rectOf = (page, sel) => page.evaluate(sel => {
  const b = document.querySelector(sel).getBoundingClientRect();
  return { left: b.left, top: b.top, right: b.right, bottom: b.bottom, width: b.width, height: b.height };
}, sel);
const centreOf = async (page, sel) => { const r = await rectOf(page, sel); return { x: (r.left + r.right) / 2, y: (r.top + r.bottom) / 2 }; };

/**
 * A box and its list as they are now: the part of the box in sight (cut by
 * every scroll box it sits in and by the screen), what is at the box's middle,
 * the list's rect and computed visibility, and for every entry laid out on
 * the screen whether it is on top where it lies (elementFromPoint), and what
 * lies under the list there.
 */
const look = (page, sel) => page.evaluate(sel => {
  const input = document.querySelector(sel);
  if (!input) return { missing: sel };
  const menu = input.nextElementSibling;
  const vv = window.visualViewport;
  const scr = { left: vv.offsetLeft, top: vv.offsetTop, right: vv.offsetLeft + vv.width, bottom: vv.offsetTop + vv.height };
  const R = b => ({ left: Math.round(b.left * 10) / 10, top: Math.round(b.top * 10) / 10, right: Math.round(b.right * 10) / 10, bottom: Math.round(b.bottom * 10) / 10 });
  const describe = e => !e ? null : e.tagName.toLowerCase() + (e.id ? '#' + e.id : '')
    + (typeof e.className === 'string' && e.className.trim() ? '.' + e.className.trim().split(/\s+/).join('.') : '')
    + (e.getAttribute('placeholder') ? '[' + e.getAttribute('placeholder') + ']' : '')
    + (e.getAttribute('aria-label') ? '[' + e.getAttribute('aria-label') + ']' : '');
  // Somewhere a press does nothing of its own: a text box, a plain cell. Not a
  // button, a select, a picker, the ▶ cell, the header, or a number box (its
  // spin arrows change the value).
  const plain = e => {
    if (!e || !e.closest || e.closest('header, button, select, a, label, [onclick], .cb, .cb-menu')) return false;
    if (e.tagName === 'INPUT') return e.type === 'text';
    return /^(TD|TH|TR|DIV|SPAN|TABLE|TBODY|THEAD|MAIN|BODY)$/.test(e.tagName);
  };
  const b = input.getBoundingClientRect();
  let vis = { left: Math.max(b.left, scr.left), top: Math.max(b.top, scr.top), right: Math.min(b.right, scr.right), bottom: Math.min(b.bottom, scr.bottom) };
  let scroller = null;   // the nearest box around it that does scroll sideways
  for (let el = input.parentElement; el && el !== document.body; el = el.parentElement) {
    const cs = getComputedStyle(el);
    if (/auto|scroll|hidden|clip/.test(cs.overflowX + ' ' + cs.overflowY)) {
      const c = el.getBoundingClientRect();
      if (c.width && c.height) {
        if (!scroller && el.scrollWidth > el.clientWidth) scroller = R(c);
        vis = { left: Math.max(vis.left, c.left), top: Math.max(vis.top, c.top), right: Math.min(vis.right, c.right), bottom: Math.min(vis.bottom, c.bottom) };
      }
    }
    if (cs.position === 'fixed') break;
  }
  const inSight = vis.right > vis.left && vis.bottom > vis.top;
  const cx = (b.left + b.right) / 2, cy = (b.top + b.bottom) / 2;
  const atCentre = cx >= scr.left && cx < scr.right && cy >= scr.top && cy < scr.bottom ? document.elementFromPoint(cx, cy) : null;
  const header = document.querySelector('header').getBoundingClientRect();
  const m = menu.getBoundingClientRect();
  const opts = [...menu.querySelectorAll('.cb-opt')].map(o => {
    const r = o.getBoundingClientRect();
    const top = Math.max(r.top, m.top, scr.top), bottom = Math.min(r.bottom, m.bottom, scr.bottom);
    const left = Math.max(r.left, m.left, scr.left), right = Math.min(r.right, m.right, scr.right);
    if (bottom - top < 6 || right - left < 6) return { text: o.textContent, laidOut: false };
    // Its middle, or failing that a point a quarter in from either end, where
    // what lies beneath is plain.
    const y = (top + bottom) / 2;
    const pts = [0.5, 0.25, 0.75].map(f => {
      const x = left + (right - left) * f;
      const under = document.elementsFromPoint(x, y).find(e => !e.closest('.cb-menu'));
      return { x, under, plain: plain(under) };
    });
    const at = pts.find(p => p.plain) || pts[0];
    const hit = document.elementFromPoint(at.x, y);
    return { text: o.textContent, laidOut: true, x: Math.round(at.x), y: Math.round(y), onTop: !!hit && menu.contains(hit),
      under: describe(at.under), plain: at.plain };
  });
  return {
    open: !menu.hidden, visibility: getComputedStyle(menu).visibility, focused: document.activeElement === input, value: input.value,
    box: R(b), seen: inSight ? R(vis) : null, inSight, scroller, screen: R(scr), scale: vv.scale,
    atCentre: describe(atCentre), headerAtCentre: !!atCentre && !!atCentre.closest('header'), headerBottom: Math.round(header.bottom * 10) / 10,
    menu: R(m), laidOut: opts.filter(o => o.laidOut).length, onTop: opts.filter(o => o.onTop).length, opts,
    innerWidth, innerHeight, scrollX, scrollY,
  };
}, sel);
const brief = s => s && !s.missing ? { open: s.open, visibility: s.visibility, focused: s.focused, box: s.box, seen: s.seen, scroller: s.scroller,
  menu: s.menu, onTop: s.onTop + '/' + s.laidOut, atCentre: s.atCentre, screen: s.screen, scrollY: s.scrollY,
  opts: s.opts.filter(o => o.laidOut).slice(0, 4).map(o => o.text.slice(0, 18) + '@' + o.x + ',' + o.y + (o.onTop ? ' ON TOP' : '') + ' over ' + o.under) } : s;
const shown = s => s.open && s.visibility !== 'hidden';
const hidden = s => s.open && s.visibility === 'hidden' && s.onTop === 0;
/** The list hangs from its box: just under it or just over it, overlapping it across. */
const besideBox = s => (Math.abs(s.menu.top - s.box.bottom - 2) <= 1.5 || Math.abs(s.box.top - s.menu.bottom - 2) <= 1.5)
  && s.menu.left < s.box.right && s.menu.right > s.box.left;
/**
 * Where to press to test a list out of sight: an entry laid out on the screen,
 * over something a press does nothing to of its own, and not the box's own
 * value (a pick of that would save nothing either way).
 */
const pressTarget = (s, more = () => true) => s.opts.find(o => o.laidOut && o.plain && o.text !== s.value && more(o)) || null;
/** Of these points, how many does the box's list take a press at. */
const listTakesAt = (page, sel, pts) => page.evaluate(({ sel, pts }) => {
  const menu = document.querySelector(sel).nextElementSibling;
  return pts.filter(p => { const h = document.elementFromPoint(p.x, p.y); return !!h && menu.contains(h); }).length;
}, { sel, pts });

async function pressPoint(page, x, y, how) {
  const o = await screenOf(page);
  if (how === 'tap') await page.touchscreen.tap(x - o.left, y - o.top);
  else await page.mouse.click(x - o.left, y - o.top);
}
/** A real click, or a tap, at the middle of the part of the box in sight. */
async function pressBox(page, sel, how) {
  const s = await look(page, sel);
  if (!s.inSight) return { pressed: false, s };
  const x = (s.seen.left + s.seen.right) / 2, y = (s.seen.top + s.seen.bottom) / 2;
  const onTop = await page.evaluate(({ sel, x, y }) => document.elementFromPoint(x, y) === document.querySelector(sel), { sel, x, y });
  await pressPoint(page, x, y, how);
  await sleep(250);
  return { pressed: true, onTop, x, y };
}
/** A real click, or a tap, on an element that is not a picker: at its middle, or `fx` of the way across. */
async function pressElement(page, sel, how, fx = 0.5) {
  const t = await page.evaluate(({ sel, fx }) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const x = r.left + r.width * fx, y = r.top + r.height / 2;
    return { x, y, text: el.textContent.trim(), onTop: document.elementFromPoint(x, y) === el };
  }, { sel, fx });
  if (t) await pressPoint(page, t.x, t.y, how);
  await sleep(250);
  return t;
}

/**
 * A real click (or tap) at (x, y), noting first what lies under the list
 * there, and then what the click landed on.
 */
async function pressAt(page, pt, how) {
  await page.evaluate(({ x, y }) => {
    const s = { under: document.elementsFromPoint(x, y).find(e => !e.closest('.cb-menu')), hit: null };
    window.__poclaPress = s;
    document.addEventListener('click', e => { if (!s.hit) s.hit = e.target; }, { capture: true, once: true });
  }, pt);
  await pressPoint(page, pt.x, pt.y, how);
  await sleep(250);
  return page.evaluate(() => {
    const s = window.__poclaPress;
    const name = e => !e ? null : e.tagName.toLowerCase() + (typeof e.className === 'string' && e.className.trim() ? '.' + e.className.trim().split(/\s+/)[0] : '');
    return { hit: name(s.hit), under: name(s.under), inList: !!s.hit && !!s.hit.closest('.cb-menu'),
      reachedUnder: !!s.hit && !!s.under && (s.hit === s.under || s.under.contains(s.hit)) };
  });
}
/** POSTs of order `id` the page sent since `n0`, after giving a save time to go out. */
async function savesSince(st, n0, id, ms = 1500) {
  await sleep(ms);
  return st.posts.slice(n0).filter(p => p.id === id).length;
}

/** A finger dragged from (x, y) by (dx, dy), held still at the end so it does not fling. */
async function drag(page, cdp, x, y, dx, dy, steps = 16) {
  const pt = i => [{ x: Math.round(x + dx * i / steps), y: Math.round(y + dy * i / steps), id: 1, radiusX: 5, radiusY: 5, force: 1 }];
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: pt(0) });
  for (let i = 1; i <= steps; i++) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: pt(i) });
    await sleep(16);
  }
  await sleep(150);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await sleep(100);
  await settle(page);
}

// ── 1. The order table wheeled sideways ─────────────────────────────────
async function tableSideways(browser) {
  console.log('\n[desktop 1000x800: the order table wheeled sideways past an open Received By list]');
  const { ctx, page, st } = await openPage(browser, { viewport: { width: 1000, height: 800 } });
  try {
    await pressElement(page, HEAD(SPLIT) + ' > td:first-child');   // ▶: the order's deliveries
    const RECV = `#po-body .cb[data-list="employees"][data-po="${SPLIT}"][data-line="d1"] .cb-input`;
    await page.waitForSelector(RECV);
    await settle(page);
    // The pointer stays on the order's own row: over the table, never over the list.
    const at = await centreOf(page, HEAD(SPLIT) + ' > td:nth-child(2)');

    const atRest = await look(page, RECV);
    await wheelTable(page, at, 'end');
    const pressed = await pressBox(page, RECV);
    const open = await look(page, RECV);
    ok('(control) at the table\'s far end a delivery\'s Received By opens its list, on top and beside the box',
      !atRest.inSight && pressed.onTop && shown(open) && open.focused && open.onTop === open.laidOut && open.laidOut >= 3 && besideBox(open),
      { atRest: brief(atRest), pressed, open: brief(open) });
    const drawnAtOpen = open.opts.filter(o => o.laidOut).map(o => ({ x: o.x, y: o.y }));

    await wheelTable(page, at, 'start');
    const away = await look(page, RECV);
    const out = !away.inSight && !!away.scroller && away.box.left >= away.scroller.right;
    // Before: pinned to the window, it was slid back in at the window's edge,
    // over other deliveries' cells, with no box beside it.
    ok('wheeled back to the table\'s start, the box leaves the table\'s view and its list goes out of sight with it (visibility: hidden)',
      out && away.open && away.visibility === 'hidden', brief(away));
    const takenAtOpen = await listTakesAt(page, RECV, drawnAtOpen);
    ok('  and nothing of the list is on top anywhere it was drawn',
      out && away.onTop === 0 && takenAtOpen === 0, { onTopNow: away.onTop + '/' + away.laidOut, takenWhereDrawnAtOpen: takenAtOpen, away: brief(away) });

    await wheelTable(page, at, 'end');
    const back = await look(page, RECV);
    ok('(control) wheeled forward again, the list is back beside its box, on top', shown(back) && back.focused && back.onTop > 0 && besideBox(back), brief(back));

    await wheelTable(page, at, 'start');
    const again = await look(page, RECV);
    const target = pressTarget(again);
    const was = ((await stored(SPLIT)).lines.find(l => l.id === 'd1') || {}).employee;
    const n0 = st.posts.length;
    const hit = target ? await pressAt(page, target) : null;
    const sent = await savesSince(st, n0, SPLIT);
    const now = ((await stored(SPLIT)).lines.find(l => l.id === 'd1') || {}).employee;
    // Before: the click took the name into the hidden box, and saved it.
    ok('a click where one of its entries was drawn picks nothing: no save, Received By unchanged in the database',
      !!target && sent === 0 && now === was, { target, hit, sent, was, now, again: brief(again) });
    ok('  and the click reaches the cell under it', !!hit && hit.reachedUnder && !hit.inList, { target, hit });
    ok('(control) the page ran without script errors', st.errors.length === 0, st.errors);
  } finally {
    await ctx.close();
  }
}

// ── 2 and 3. The page wheeled: off the window, and under the sticky header ──
async function pageScroll(browser) {
  console.log('\n[desktop 1280x600: the page wheeled with a list open]');
  const H = 600;
  const { ctx, page, st } = await openPage(browser, { viewport: { width: 1280, height: H } });
  try {
    // PO-0385's deliveries open, for a page long enough to wheel.
    await pressElement(page, HEAD(SPLIT) + ' > td:first-child');
    await page.waitForSelector('#po-body .lines-wrap');
    await settle(page);
    const at = { x: 10, y: H - 40 };   // main's left margin: the page, never the list
    const VEND = id => `#po-body .cb[data-list="vendors"][data-po="${id}"] .cb-input`;
    const escape = async () => { await page.keyboard.press('Escape'); await sleep(200); };

    console.log('  — its box wheeled above the window, then below it');
    {
      const V = VEND(ROW(0));
      const p = await pressBox(page, V);
      const open = await look(page, V);
      const r = await wheelBoxTo(page, V, at, -(open.box.bottom - open.box.top) - 40, 6);
      const above = await look(page, V);
      // Before: the list hung down from the top of the window, its box gone.
      ok('a list whose box is wheeled wholly above the window goes out of sight, none of it on top',
        p.onTop && shown(open) && above.box.bottom < 0 && hidden(above), { open: brief(open), above: brief(above), r });
      await wheelBoxTo(page, V, at, open.box.top, 1);
      const back = await look(page, V);
      ok('(control) wheeled back, it is shown against its box', shown(back) && back.onTop > 0 && besideBox(back), brief(back));
      await escape();
    }
    {
      const V = VEND(ROW(1));
      await wheelBoxTo(page, V, at, H - 75, 2);
      const p = await pressBox(page, V);
      const open = await look(page, V);
      await wheelBoxTo(page, V, at, H + 30, 6);
      const below = await look(page, V);
      // Before: it flipped up and sat along the bottom of the window.
      ok('a list whose box is wheeled wholly below the window goes out of sight, none of it on top',
        p.onTop && shown(open) && below.box.top > H && hidden(below), { open: brief(open), below: brief(below) });
      await wheelBoxTo(page, V, at, open.box.top, 1);
      const back = await look(page, V);
      ok('(control) wheeled back, it is shown against its box', shown(back) && back.onTop > 0 && besideBox(back), brief(back));
      await escape();
    }

    console.log('  — its box wheeled under the sticky header');
    {
      // The first order's: high enough on the page to be wheeled up to the header.
      const id = ROW(0);
      const V = VEND(id);
      await wheelBoxTo(page, V, at, 300, 2);
      const p = await pressBox(page, V);
      const open = await look(page, V);
      const hb = open.headerBottom, h = open.box.bottom - open.box.top;
      await wheelBoxTo(page, V, at, Math.round((hb - h) / 2), 2);
      const under = await look(page, V);
      const covered = under.box.top >= 0 && under.box.bottom <= hb - 1 && under.headerAtCentre;
      // Before: the list hung below the header over the next orders' rows,
      // and its first entries over the header's own buttons.
      ok('a box wheeled wholly under the sticky header (the header is what is at the box\'s middle) has its list out of sight, none of it on top',
        p.onTop && shown(open) && covered && hidden(under), { open: brief(open), under: brief(under) });
      const target = pressTarget(under, o => o.y > hb + 6);   // below the header: its buttons are no place to press
      const was = (await stored(id)).supplier;
      const n0 = st.posts.length;
      const hit = target ? await pressAt(page, target) : null;
      const sent = await savesSince(st, n0, id);
      const now = (await stored(id)).supplier;
      ok('  and a click where one of its entries was drawn picks nothing: no save, the vendor unchanged in the database',
        covered && !!target && sent === 0 && now === was, { target, hit, sent, was, now });
      ok('  the click reaching the row beneath', !!hit && hit.reachedUnder && !hit.inList, { target, hit });

      // Only a few pixels of the box below the header: still partly in sight.
      await wheelBoxTo(page, V, at, 300, 2);
      const p2 = await pressBox(page, V);
      await wheelBoxTo(page, V, at, Math.round(hb + 4 - h), 0.5);
      const sliver = await look(page, V);
      const showing = sliver.box.bottom - hb;
      ok('(control) a box with only a few pixels showing below the header keeps its list, beside it and on top',
        p2.onTop && showing > 1 && showing < 8 && shown(sliver) && sliver.onTop > 0 && besideBox(sliver), { showing, sliver: brief(sliver) });
      await escape();
    }
    ok('(control) the page ran without script errors', st.errors.length === 0, st.errors);
  } finally {
    await ctx.close();
  }
}

// ── 4. A phone card's deliveries dragged sideways ───────────────────────
async function phoneCard(browser) {
  console.log('\n[iPhone 13: a card\'s deliveries dragged sideways past an open Received By list]');
  const { ctx, page, st } = await openPage(browser, { ...devices['iPhone 13'] });
  try {
    const cdp = await ctx.newCDPSession(page);
    // PO-0385 is the newest order, so the first card.
    const edit = await pressElement(page, '#po-cards > .po-card:first-child .card-actions > button:first-child', 'tap');
    const RECV = `#po-cards .cb[data-list="employees"][data-po="${SPLIT}"][data-line="d1"] .cb-input`;
    await page.waitForSelector(RECV, { timeout: 5000 });
    await settle(page);
    // The page dragged up by a finger on the card until the deliveries are mid-screen.
    for (let i = 0; i < 8; i++) {
      const r = await rectOf(page, RECV);
      if (r.top > 180 && r.top < 330) break;
      await drag(page, cdp, 30, 520, 0, -Math.max(-300, Math.min(300, r.top - 250)));
    }
    const wrapOf = () => page.evaluate(sel => {
      const w = document.querySelector(sel).closest('div[style*="overflow-x"]');
      const r = w.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, scrollLeft: w.scrollLeft, max: w.scrollWidth - w.clientWidth };
    }, RECV);
    const atRest = await look(page, RECV);
    // The deliveries table dragged left, a finger on its rows, until all of Received By shows.
    for (let i = 0; i < 3; i++) {
      const w = await wrapOf(), r = await rectOf(page, RECV);
      if (r.right <= w.right - 4) break;
      await drag(page, cdp, 300, Math.round((r.top + r.bottom) / 2), -Math.round(r.right - w.right + 24), 0);
    }
    const p = await pressBox(page, RECV, 'tap');
    const open = await look(page, RECV);
    ok('(control) Edit details, the deliveries dragged to Received By, and a tap opens its list, on top and beside the box',
      !!edit && /Edit details/.test(edit.text) && edit.onTop && !atRest.inSight && p.onTop && shown(open) && open.focused
        && open.onTop > 0 && besideBox(open), { edit, atRest: brief(atRest), p, open: brief(open) });
    // And dragged back to their start, a finger on the table's left end, above the list.
    for (let i = 0; i < 3; i++) {
      const w = await wrapOf();
      if (w.scrollLeft === 0) break;
      await drag(page, cdp, Math.round(w.left + 35), Math.round(open.box.top + 8), Math.round(w.scrollLeft + 30), 0);
    }
    const away = await look(page, RECV);
    const w = await wrapOf();
    const out = !away.inSight && w.scrollLeft === 0;
    // Before: it slid in at the screen's right edge over the other deliveries' cells.
    ok('dragged back, the box leaves the deliveries\' view and its list goes out of sight, none of it on top',
      out && hidden(away), { wrap: w, away: brief(away) });
    const target = pressTarget(away);
    const was = ((await stored(SPLIT)).lines.find(l => l.id === 'd1') || {}).employee;
    const n0 = st.posts.length;
    const hit = target ? await pressAt(page, target, 'tap') : null;
    const sent = await savesSince(st, n0, SPLIT);
    const now = ((await stored(SPLIT)).lines.find(l => l.id === 'd1') || {}).employee;
    ok('  and a tap where one of its entries was drawn saves nothing: Received By unchanged in the database, the tap on the cell beneath',
      out && !!target && sent === 0 && now === was && !!hit && hit.reachedUnder && !hit.inList, { target, hit, sent, was, now });
    ok('(control) the phone page ran without script errors', st.errors.length === 0, st.errors);
  } finally {
    await ctx.close();
  }
}

// ── 5. A split job's code box partly off the left of the window ─────────
async function leftEdge(browser) {
  console.log('\n[desktop 900x800: the list of a split job\'s code box partly scrolled off the left]');
  const { ctx, page, st } = await openPage(browser, { viewport: { width: 900, height: 800 } });
  try {
    await pressElement(page, HEAD(SPLIT) + ' > td:first-child');   // ▶: its jobs and deliveries
    const SOFT = `#po-body .cb[data-list="split-codes"][data-po="${SPLIT}"][data-split="sp-hs"] .cb-input`;
    await page.waitForSelector(SOFT);
    await settle(page);
    const ts = await wheelTable(page, await centreOf(page, HEAD(SPLIT) + ' > td:nth-child(2)'), 'end');
    const before = await look(page, SOFT);
    const partly = before.inSight && before.box.left < before.screen.left && before.seen.right - before.seen.left >= 40;
    const p = await pressBox(page, SOFT);
    await settle(page);
    const s = await look(page, SOFT);
    const firsts = await page.evaluate(sel => {
      const menu = document.querySelector(sel).nextElementSibling;
      const vv = window.visualViewport;
      return [...menu.querySelectorAll('.cb-opt')].map(o => {
        const t = document.createTreeWalker(o, NodeFilter.SHOW_TEXT).nextNode();
        const rg = document.createRange();
        rg.setStart(t, 0); rg.setEnd(t, 1);
        const r = rg.getBoundingClientRect();
        return { text: o.textContent.slice(0, 24), left: Math.round(r.left * 10) / 10,
          onScreen: r.left >= vv.offsetLeft - 0.5 && r.right <= vv.offsetLeft + vv.width + 0.5 };
      });
    }, SOFT);
    const vv = s.screen;
    ok('(control) wheeled to the table\'s end, the Softball job\'s code box is partly off the left, and a click on what shows opens its list',
      partly && p.onTop && shown(s) && s.focused, { tableScroll: ts, before: brief(before), p, s: brief(s) });
    // Before: the list started where the box did, off the screen, so every
    // entry lost its leading cost code.
    ok('the list starts at least 8px inside the left edge of the screen',
      shown(s) && s.menu.left >= vv.left + 8 - 0.5, { menu: s.menu, screen: vv, box: s.box });
    ok('  and the first character of every entry is on screen',
      firsts.length >= 5 && firsts.every(f => f.onScreen), firsts);
    ok('(control) the page ran without script errors', st.errors.length === 0, st.errors);
  } finally {
    await ctx.close();
  }
}

// ── 6. A tablet zoomed in ───────────────────────────────────────────────
async function zoomedTablet(browser) {
  console.log('\n[Galaxy Tab S4 landscape, pinch-zoomed to 2x: a list from a box near the right of the zoomed screen]');
  const { ctx, page, st } = await openPage(browser, { ...devices['Galaxy Tab S4 landscape'] });
  try {
    const cdp = await ctx.newCDPSession(page);
    const CODE = `#po-body .cb[data-list="codes"][data-po="${SPLIT}"] .cb-input`;
    const s0 = await look(page, CODE);
    // A pinch at x keeps x where it is and doubles everything about it, so the
    // screen then shows the layout from x/2 on, and a point at R lands at 2R - x.
    // Held at 2R - x = the screen's width less 60, the box ends 30px inside
    // the zoomed screen's right edge, its long-labelled list needing more.
    const W = s0.screen.right - s0.screen.left;
    const ax = Math.max(10, Math.min(W - 10, 2 * s0.box.right - (W - 60)));
    const ay = (s0.box.top + s0.box.bottom) / 2;
    await cdp.send('Input.synthesizePinchGesture', { x: ax, y: ay, scaleFactor: 2, relativeSpeed: 600, gestureSourceType: 'mouse' });
    await sleep(300);
    await settle(page);
    const z = await look(page, CODE);
    const nearRight = z.scale > 1.8 && z.box.left >= z.screen.left && z.box.right <= z.screen.right
      && z.screen.right - z.box.right < 80;
    const p = await pressBox(page, CODE, 'tap');
    await settle(page);
    const s = await look(page, CODE);
    ok('(control) zoomed in, the order\'s Cost / Sub Code box sits near the right of the screen, and a tap opens its list',
      nearRight && p.onTop && shown(s) && s.focused && s.scale > 1.8, { anchor: [ax, ay], zoomed: brief(z), scale: z.scale, p, s: brief(s) });
    // Before: slid in against the page's edge, not the screen's, it ran on
    // past the zoomed screen and cut off the ends of its entries.
    ok('the list it opens ends inside the right edge of the zoomed screen (visualViewport.offsetLeft + width), its left edge on it too',
      shown(s) && s.menu.right <= s.screen.right + 0.5 && s.menu.left >= s.screen.left - 0.5, { menu: s.menu, screen: s.screen, box: s.box });
    ok('(control) the tablet page ran without script errors', st.errors.length === 0, st.errors);
  } finally {
    await ctx.close();
  }
}

// ── 7 and 8. In view; and the page as wide as the window ────────────────
async function pageWidth(browser) {
  console.log('\n[desktop at 900, 1024 and 1280 wide: a list in view, and the page no wider than the window]');
  const { ctx, page, st } = await openPage(browser, { viewport: { width: 1280, height: 800 } });
  try {
    const id = ROW(3);
    const V = `#po-body .cb[data-list="vendors"][data-po="${id}"] .cb-input`;
    const p = await pressBox(page, V);
    const s = await look(page, V);
    const was = (await stored(id)).supplier;
    const pick = s.opts.find(o => o.laidOut && o.onTop && o.text !== was);
    if (pick) await page.mouse.click(pick.x, pick.y);
    const saved = pick && await until(async () => (await stored(id)).supplier === pick.text, 6000);
    ok('(control) a Vendor list opened in view is on top at every entry it shows, and a click on one saves it',
      p.onTop && shown(s) && s.laidOut >= 5 && s.onTop === s.laidOut && besideBox(s) && !!saved,
      { s: brief(s), pick: pick && pick.text, stored: (await stored(id)).supplier });

    for (const w of [900, 1024, 1280]) {
      await page.setViewportSize({ width: w, height: 800 });
      await settle(page);
      const m = await page.evaluate(() => {
        const t = document.querySelector('.table-wrap');
        return { scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth,
          tableOverflows: t.scrollWidth > t.clientWidth + 20, scrollX };
      });
      const h1 = await centreOf(page, '.toolbar h1');
      await wheel(page, h1.x, h1.y, 300, 0);
      const sx = await page.evaluate(() => scrollX);
      // Before: the label made the document 1400-odd px wide at every one of
      // these widths, and the wheel carried the whole page sideways, header and all.
      ok(`at ${w} wide the page is no wider than the window, and a sideways wheel over the toolbar leaves it where it is (scrollX 0)`,
        m.tableOverflows && m.scrollWidth <= m.clientWidth && sx === 0, { ...m, scrollXAfterWheel: sx });
      if (sx) await wheel(page, h1.x, h1.y, -sx, 0);   // back, for the next width
    }
    ok('(control) the page ran without script errors', st.errors.length === 0, st.errors);
  } finally {
    await ctx.close();
  }
}

async function tabletToast(browser) {
  console.log('\n[Galaxy Tab S4 landscape: the window is the screen, and a failed save says so on it]');
  const { ctx, page, st } = await openPage(browser, { ...devices['Galaxy Tab S4 landscape'] }, { failSaves: true });
  try {
    const v = await page.evaluate(() => ({ innerWidth, innerHeight, width: visualViewport.width, height: visualViewport.height,
      scale: visualViewport.scale }));
    // Before: the window grew past the screen to hold the table's hidden label
    // (1464x916 on this 1138x712 screen), and what is fixed to its bottom with it.
    ok('the window is as wide as the screen (innerWidth = visualViewport.width)', v.innerWidth === v.width, v);
    // A real edit: a tap into PO-0385's Description, and two keys.
    const desc = await pressElement(page, HEAD(SPLIT) + ' input[placeholder="Material / description"]', 'tap', 0.2);
    await page.keyboard.type(' x');
    const raised = await until(() => page.evaluate(() => document.getElementById('toast').classList.contains('show')), 6000);
    const t = await page.evaluate(() => {
      const el = document.getElementById('toast');
      const r = el.getBoundingClientRect(), vv = window.visualViewport;
      return { text: el.textContent, rect: { left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom) },
        screen: { left: vv.offsetLeft, top: vv.offsetTop, right: vv.offsetLeft + vv.width, bottom: vv.offsetTop + vv.height },
        onScreen: r.width > 0 && r.left >= vv.offsetLeft - 0.5 && r.right <= vv.offsetLeft + vv.width + 0.5
          && r.top >= vv.offsetTop - 0.5 && r.bottom <= vv.offsetTop + vv.height + 0.5 };
    });
    ok('a save the server refuses raises its toast on the screen, all of it',
      !!desc && desc.onTop && raised && /Could not save PO-0385/.test(t.text) && t.onScreen, { desc, raised, posts: st.posts.length, ...t });
    ok('(control) the tablet page ran without script errors', st.errors.length === 0, st.errors);
  } finally {
    await ctx.close();
  }
}

// ── 9. The keyboard, with a list out of sight ──────────────────────────
async function keyboardOutOfSight(browser) {
  console.log('\n[desktop 1000x800: the keys with a list out of sight]');
  {
    const { ctx, page, st } = await openPage(browser, { viewport: { width: 1000, height: 800 } });
    try {
      await pressElement(page, HEAD(SPLIT) + ' > td:first-child');   // ▶: the order's deliveries
      const RECV = `#po-body .cb[data-list="employees"][data-po="${SPLIT}"][data-line="d1"] .cb-input`;
      await page.waitForSelector(RECV);
      await settle(page);
      const at = await centreOf(page, HEAD(SPLIT) + ' > td:nth-child(2)');
      const employee = async () => ((await stored(SPLIT)).lines.find(l => l.id === 'd1') || {}).employee;
      await wheelTable(page, at, 'end');
      await pressBox(page, RECV);
      await wheelTable(page, at, 'start');
      const away = await look(page, RECV);
      const was = await employee();
      const n0 = st.posts.length;
      await page.keyboard.press('ArrowDown');
      await settle(page);
      const down = await look(page, RECV);
      // Before the box was brought back, the highlight moved through a list
      // nobody could see, and Enter saved it.
      ok('with the box out of the table\'s view and its list out of sight, ArrowDown first brings the box back into view, its list shown beside it',
        !away.inSight && hidden(away) && down.inSight && down.focused && shown(down) && down.onTop > 0 && besideBox(down),
        { away: brief(away), down: brief(down) });
      await wheelTable(page, at, 'start');
      const away2 = await look(page, RECV);
      await page.keyboard.press('Enter');
      await settle(page);
      const enter = await look(page, RECV);
      const sent = await savesSince(st, n0, SPLIT);
      const now = await employee();
      ok('  and Enter with the list out of sight takes nothing: it brings the box and its list back into view, and nothing is saved',
        !away2.inSight && hidden(away2) && sent === 0 && now === was && enter.inSight && enter.focused && shown(enter),
        { away2: brief(away2), enter: brief(enter), sent, was, now });
      const hi = await page.evaluate(sel => {
        const h = document.querySelector(sel).nextElementSibling.querySelector('.cb-opt.hi');
        return h ? h.textContent : null;
      }, RECV);
      await page.keyboard.press('Enter');
      const taken = await until(async () => (await employee()) === hi, 4000);
      ok('(control) Enter again, with the list in view, takes the entry it shows highlighted', !!hi && taken, { hi, now: await employee() });
      ok('(control) the page ran without script errors', st.errors.length === 0, st.errors);
    } finally {
      await ctx.close();
    }
  }
  console.log('\n[desktop 1280x600: Shift+Tab into a box under the sticky header]');
  {
    const H = 600;
    const { ctx, page, st } = await openPage(browser, { viewport: { width: 1280, height: H } });
    try {
      const at = { x: 10, y: H - 40 };   // main's left margin: the page, never a list
      // The last order's deliveries open, for a page long enough to wheel the
      // second order's row up under the header with the third's still below
      // it. That order is at the foot of the page: wheeled to it first.
      await page.mouse.move(at.x, at.y);
      await page.mouse.wheel(0, 4000);
      await settle(page);
      await pressElement(page, HEAD(ROW(ORDERS.length - 1)) + ' > td:first-child');
      await page.waitForSelector('#po-body .lines-wrap');
      await settle(page);
      const V = `#po-body .cb[data-list="vendors"][data-po="${ROW(1)}"] .cb-input`;
      const DESC = HEAD(ROW(2)) + ' input[placeholder="Material / description"]';
      const hb = (await look(page, V)).headerBottom;
      const h = (await rectOf(page, V)).height;
      await wheelBoxTo(page, V, at, Math.round((hb - h) / 2), 2);   // wholly under the header
      const under = await look(page, V);
      // Shift+Tab starts from the next order's Description, in view below the header.
      const d = await rectOf(page, DESC);
      const start = d.top >= hb + 2 && d.bottom <= H ? { x: (d.left + d.right) / 2, y: (d.top + d.bottom) / 2 } : null;
      if (start) { await pressPoint(page, start.x, start.y); await sleep(200); }
      let presses = 0;
      const trail = [];
      const onV = () => page.evaluate(sel => document.activeElement === document.querySelector(sel), V);
      while (start && presses < 30 && !(await onV())) {
        await page.keyboard.press('Shift+Tab');
        presses++;
        await sleep(60);
        trail.push(await page.evaluate(() => {
          const a = document.activeElement, r = a.closest && a.closest('tr');
          return (a.getAttribute('aria-label') || a.placeholder || a.title || a.tagName).slice(0, 18) + '@' + (r ? (r.textContent.match(/PO-\d+/) || [''])[0] : '-');
        }));
      }
      await settle(page);
      const reached = await look(page, V);
      // Before, the focus went under the header and stayed there: the page
      // did not scroll, and with the box out of sight so was its list.
      ok('Shift+Tab into a box under the sticky header brings it out from under the header, its list shown beside it',
        under.headerAtCentre && !!start && reached.focused && !reached.headerAtCentre && reached.box.top >= reached.headerBottom - 0.5
          && shown(reached) && reached.onTop > 0 && besideBox(reached),
        { presses, trail: trail.join(' < '), under: brief(under), reached: brief(reached) });
      ok('(control) the page ran without script errors', st.errors.length === 0, st.errors);
    } finally {
      await ctx.close();
    }
  }
}

(async () => {
  const t0 = Date.now();
  let browser = null;
  try {
    browser = await chromium.launch({ executablePath: CHROME });
    await seed();
    // Each part opens its own page on the same seeded orders; one that throws
    // is counted and the rest still run.
    for (const part of [tableSideways, pageScroll, phoneCard, leftEdge, zoomedTablet, pageWidth, tabletToast, keyboardOutOfSight]) {
      try { await part(browser); }
      catch (e) { failed++; console.log('  ✗ ' + part.name + ' threw: ' + (e && e.stack || e)); }
    }
  } catch (e) {
    failed++;
    console.log('  ✗ threw: ' + (e && e.stack || e));
  } finally {
    if (browser) await browser.close().catch(() => {});
    server.close();
    try { await cleanUp(); } catch (e) { console.log('  (clean-up failed: ' + e.message + ')'); }
    await pool.end();
    console.log(`\n(${Math.round((Date.now() - t0) / 1000)}s)`);
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
  }
})();
