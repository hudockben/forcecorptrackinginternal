#!/usr/bin/env node
'use strict';
/**
 * Re-renders that took the cursor away on purchase-orders.html, in a real
 * browser, against the real /api/purchase-orders and /api/po-catalog handlers
 * on a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-po-central-rerender-browser.js
 *      (default postgres://fct_test_user:test@localhost/fct_test; Chromium at
 *       PW_CHROMIUM or /opt/pw-browsers/chromium; skips when playwright or
 *       Chromium is missing). PO_RERENDER_VERBOSE=1 also prints what each
 *       passing check saw.
 *
 * The page draws its list of orders in one go (render()), and a render
 * rebuilds every box in the list, the one the cursor is in included. Four
 * things re-rendered at the wrong moment, and each time the cursor, the list
 * being typed in and the rest of the typing went with the box:
 *
 *  - A split order's job code taken with Tab under "Jobs on this PO": the
 *    table was rebuilt inside the keystroke, before the browser moved the
 *    cursor on, so it landed at the top of the page instead of on the row's
 *    next control (or, with Shift+Tab, its Job), and the page jumped there. A code typed
 *    in full and left by a click into a delivery's Received By did the same
 *    to Received By a moment later.
 *  - The save's answer to that code re-rendered too, one round trip later.
 *    The server answers a save with a job's keys in one order (id,
 *    project_id, cost_code, sub_code) and a read in another (the database's:
 *    id, sub_code, cost_code, project_id), and the same jobs compared as text
 *    read as changed. A stub that echoes the save back hides this, so the
 *    orders here are read and written by the real handler, with only latency
 *    added in front of it.
 *  - The paperclip counts, which land a second or two after the table. With
 *    a box in use the page held its re-render back until that box was left,
 *    and then ran it inside the blur: the Tab or click that left the box
 *    went nowhere, and nor did the typing after it. Now the counts are
 *    painted where they stand.
 *  - A deleted order. Its DELETE answers a moment after the click, by which
 *    time the user is often typing in another order; the re-render took that
 *    box away halfway through the name, and the half typed is what got
 *    saved. Now the deleted order's rows go where they stand.
 *
 * Checked, every step with real mouse, keyboard and touch input:
 *  - a laptop window (1280x800), the split order at the foot of the list and
 *    the page wheeled down to its jobs: Tab out of a job's code box with a
 *    new code puts the cursor on that job's next control (its + Sub code),
 *    keeps it there after the save has answered, and the page stays where
 *    it was; Shift+Tab puts it
 *    on that job's Job select, and keeps it there. The save is held 400 ms
 *    on its way, so the keystroke's own re-render and the answer's are told
 *    apart;
 *  - a job's code typed in full, then a click straight into a delivery's
 *    Received By: Received By keeps the cursor and its list through the
 *    code's save, and "Lee" typed there stays and is saved;
 *  - the paperclip counts held back 2.5 s while an order's code is typed:
 *    the paperclip shows the count when they land, and then Tab reaches
 *    Description, where the typing goes on; in another load, the first
 *    click on another order's Vendor box opens it;
 *  - the same with the search box typed in while the page loads: the first
 *    click on the found order's Vendor box opens it;
 *  - an order deleted while another order's Vendor is typed in, its DELETE
 *    held at least 1.5 s and until the typing has begun, in the table and on
 *    a phone's cards: the same box keeps the cursor and its list when the
 *    DELETE answers, and the whole name typed is saved.
 * The checks marked (control) pass with the old page too: Tab through a
 * job's box with no change, the codes and the deleted order reaching the
 * server, the job's box on the order's phone card showing its new code, the
 * box keeping the cursor while the counts land, the deleted order's rows
 * going and the count going down by one, and each set-up step reaching the
 * state the next check needs.
 *
 * Only the paperclip counts are stubbed (there is no document vault here).
 * Company POCLC. Every id stored starts "poclc-" (purchase_orders.id is one
 * key across companies), and every row stored is deleted at the end.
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

const { Pool } = require('pg');
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'po-central-rerender-browser-secret';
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

const VERBOSE = Boolean(process.env.PO_RERENDER_VERBOSE);
let passed = 0, failed = 0;
const ok = (l, c, d) => {
  const detail = d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, VERBOSE ? 4000 : 900) : '';
  if (c) { passed++; console.log('  ✓ ' + l + (VERBOSE ? detail : '')); }
  else   { failed++; console.log('  ✗ ' + l + detail); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
async function until(fn, ms = 8000, step = 50) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await sleep(step); }
}

// ── The company, its jobs and its orders ────────────────────────────────
const CO = 'POCLC';
const USER = 'poclc';
const P = 'poclc-';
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
// Every job carries the same codes, so any job's code can be changed to any.
const ES = 'Erosion and Sediment Control', LS = 'Landscaping';
const bid = (cc, sc, d) => ({ id: P + 'b-' + (cc + '-' + sc).replace(/\W+/g, ''), cost_code: cc, sub_code: sc, description: d || '' });
const CODES = [
  bid(ES, 'Silt Sock', 'Silt sock 12in'),
  bid(ES, 'Silt Sock 18in', 'Silt sock 18in around the stockpiles'),
  bid(LS, 'Seed', 'Turf seed mix'),
  bid(LS, 'Topsoil', 'Screened topsoil'),
  bid('420', 'Base', 'Stone base'),
  bid('510', 'Stone', 'Rip rap'),
];
const J = { hb: P + 'hb', hs: P + 'hs', hss: P + 'hss', hf: P + 'hf', ox: P + 'ox' };
const PROJECTS = {
  [J.hb]:  { id: J.hb,  'project-name': 'Hempfield Baseball', 'job-number': '26057', status: 'In Progress', site: 'Hempfield', bidItems: CODES },
  [J.hs]:  { id: J.hs,  'project-name': 'Hempfield Softball', 'job-number': '26058', status: 'In Progress', site: 'Hempfield', bidItems: CODES },
  [J.hss]: { id: J.hss, 'project-name': 'Hempfield Soccer',   'job-number': '26059', status: 'In Progress', site: 'Hempfield', bidItems: CODES },
  [J.hf]:  { id: J.hf,  'project-name': 'Hempfield Football', 'job-number': '26060', status: 'In Progress', site: 'Hempfield', bidItems: CODES },
  [J.ox]:  { id: J.ox,  'project-name': 'Penn Cambria Field', 'job-number': '26100', status: 'In Progress', site: '', bidItems: CODES },
};
const SUPPLIERS = ['84 Lumber', 'A&B Aggregates', 'Beaver Valley Stone', 'Central Supply', 'Fastenal', 'Ferguson', 'Frank Roberts',
  'Hanson Aggregates', 'Home Depot', 'Martin Limestone', 'Silt Saver', 'Victory Supply'];
const EMPLOYEES = ['Chris Yoder', 'Dana Ruiz', 'Lee Park', 'Sam Ortiz'];
const LISTS = { suppliers: SUPPLIERS.map(name => ({ name })), employees: EMPLOYEES.map(name => ({ name })), equipment: [] };

// Eleven plain orders, newest first, and PO-0385 — the site order, split
// across the four fields with a delivery on each — the oldest, so the last
// row on the page.
const SPLIT = P + 'po385';
const S = { hs: P + 'sp-hs', hss: P + 'sp-hss', hf: P + 'sp-hf' };
const L = { own: P + 'd1', hs: P + 'd2', hss: P + 'd3', hf: P + 'd4' };
const dl = (id, split) => Object.assign({ id, invoice_num: 'INV-5512', date: '2026-11-03', qty: '0.25', unit_cost: '6726.97',
  tax: '', tax_pct: '', employee: '', po_row_id: null }, split ? { split } : {});
const PLAIN = Array.from({ length: 11 }, (_, i) => ({
  id: P + 'po4' + String(i + 1).padStart(2, '0'), po_number: 'PO-04' + String(i + 1).padStart(2, '0'),
  title: 'Stone and topsoil, load ' + (i + 1), supplier: ['Home Depot', 'Fastenal', 'Central Supply', 'Silt Saver'][i % 4],
  status: 'pending', notes: '', date_created: '2026-11-' + String(26 - i).padStart(2, '0'), project_id: J.ox,
  cost_code: LS, sub_code: 'Seed', created_by: USER,
  lines: [{ id: P + 'l' + (i + 1), invoice_num: 'INV-' + (i + 1), date: '2026-11-' + String(26 - i).padStart(2, '0'), qty: '2',
    unit_cost: '50', tax: '', tax_pct: '', employee: 'Lee Park', po_row_id: null }],
}));
const ORDERS = [...PLAIN, {
  id: SPLIT, po_number: 'PO-0385', title: 'Silt sock for the Hempfield fields', supplier: 'Frank Roberts', status: 'pending', notes: '',
  date_created: '2026-11-03', project_id: J.hb, cost_code: ES, sub_code: 'Silt Sock', created_by: USER,
  splits: [
    { id: S.hs,  project_id: J.hs,  cost_code: ES, sub_code: 'Silt Sock' },
    { id: S.hss, project_id: J.hss, cost_code: ES, sub_code: 'Silt Sock 18in' },
    { id: S.hf,  project_id: J.hf,  cost_code: ES, sub_code: 'Silt Sock' },
  ],
  lines: [dl(L.own), dl(L.hs, S.hs), dl(L.hss, S.hss), dl(L.hf, S.hf)],
}];
const PO = n => PLAIN[n - 1];   // the n-th plain order: the n-th row on the page, newest first

async function seed() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'PO central re-render browser', '{turf,paving,kiewit,purchase_orders}')", [CO]);
  const id = (await q("INSERT INTO users (username, company_code, password_hash, role, division_roles) VALUES ($1, $2, 'x', 'admin', $3) RETURNING id",
    [USER, CO, JSON.stringify(ROLES)]))[0].id;
  TOKEN = jwt.sign({ userId: id, username: USER, name: 'Ada', companyCode: CO, role: 'admin', divisionRoles: ROLES }, process.env.JWT_SECRET);
  // What api/po-catalog.js builds the jobs and the vendor and employee lists from.
  const put = (k, v) => q('INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb)', [CO + ':' + k, JSON.stringify(v)]);
  await put('fct_projects_index', Object.keys(PROJECTS));
  for (const pid of Object.keys(PROJECTS)) await put('fct_project_' + pid, PROJECTS[pid]);
  await put('fct_lists', LISTS);
  // The orders as purchasing stores them, through the real handler, so the
  // page reads them back the way the database hands them out.
  for (const po of ORDERS) {
    const r = await callApi('POST', '/api/purchase-orders?division=turf', { purchaseOrder: po });
    if (!r.body || !r.body.ok) throw new Error('seed ' + po.id + ' failed: ' + r.statusCode + ' ' + JSON.stringify(r.body));
  }
}
const stored = async id => ((await callApi('GET', '/api/purchase-orders?division=turf')).body.purchaseOrders || [])
  .find(p => p.id === id) || null;
const storedSplit = async splitId => {
  const po = await stored(SPLIT);
  return ((po && po.splits) || []).find(s => s.id === splitId) || null;
};

const server = http.createServer((req, res) => {
  const f = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : 'text/html' });
  res.end(fs.readFileSync(f));
});
const BASE = new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));

/**
 * purchase-orders.html as a purchasing admin. The orders and the catalogue
 * are the real handlers'; latency can be put in front of them:
 *   catalogHold  ms before the catalogue answers (the page loads its orders after it)
 *   postHold     ms before an order's save reaches the handler
 *   deleteHold   ms before a DELETE reaches the handler — and, with gateDelete,
 *                not before the test lets it go (st.releaseDelete), so it
 *                answers while the test is typing
 *   countsHold   ms before the paperclip counts answer, and `counts` what they say
 * `noWait` returns as soon as the page's markup is in; otherwise once the
 * orders are drawn and (unless countsHold) the counts are in.
 */
async function openPage(browser, contextOptions, opts = {}) {
  const ctx = await browser.newContext(contextOptions);
  const page = await ctx.newPage();
  let release;
  const gate = new Promise(r => { release = r; });
  const st = { errors: [], posts: 0, answered: 0, deletes: 0, deletesAnswered: 0, counts: 0, countsAnswered: 0,
    releaseDelete: () => release() };
  page.on('pageerror', e => st.errors.push(e.message));
  page.on('dialog', d => d.accept().catch(() => {}));
  await page.addInitScript(({ user, co, roles }) => {
    localStorage.setItem('fct_token', 'x.y.z');
    localStorage.setItem('fct_user', JSON.stringify({ id: 7, username: user, name: 'Ada', role: 'admin', companyCode: co,
      divisionRoles: roles, allowedDivisions: Object.keys(roles) }));
    localStorage.setItem('fct_division', 'purchase_orders');
    // What has the cursor, in words, for the failure messages.
    window.__describe = el => {
      if (!el || el === document.body) return el ? 'BODY' : 'nothing';
      const cb = el.closest && el.closest('.cb');
      const label = el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || el.id || '';
      const row = el.closest && el.closest('tr');
      return el.tagName + (label ? ' "' + label + '"' : '') + (cb ? ' in ' + cb.dataset.list + ' box' : '') +
        (row ? ' in a row reading "' + row.textContent.replace(/\s+/g, ' ').trim().slice(0, 40) + '"' : '');
    };
  }, { user: USER, co: CO, roles: ROLES });
  await page.route('**/api/**', async route => {
    const req = route.request();
    const u = new URL(req.url());
    const p = u.pathname, m = req.method();
    let body = null;
    try { body = req.postData() ? JSON.parse(req.postData()) : null; } catch { body = null; }
    const send = (status, b) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    const isOrders = p === '/api/purchase-orders';
    if (p === '/api/po-catalog' && opts.catalogHold) await sleep(opts.catalogHold);
    if (isOrders && m === 'POST') {
      st.posts++;
      if (opts.postHold) await sleep(opts.postHold);
    }
    if (isOrders && m === 'DELETE') {
      st.deletes++;
      await Promise.all([sleep(opts.deleteHold || 0), opts.gateDelete ? gate : null]);
    }
    if (HANDLERS[p]) {
      const r = await callApi(m, u.pathname + u.search, body);
      await send(r.statusCode, r.body);
      if (isOrders && m === 'POST') st.answered++;
      if (isOrders && m === 'DELETE') st.deletesAnswered++;
      return;
    }
    if (p === '/api/documents') {
      if (m === 'GET' && u.searchParams.get('poCounts')) {
        st.counts++;
        if (opts.countsHold) await sleep(opts.countsHold);
        await send(200, { counts: opts.counts || {} });
        st.countsAnswered++;
        return;
      }
      return send(200, m === 'GET' ? { counts: {}, documents: [] } : {});
    }
    return send(200, {});
  });
  await page.goto((await BASE) + '/purchase-orders.html', { waitUntil: 'domcontentloaded' });
  if (!opts.noWait) {
    await ordersDrawn(page);
    // The counts land a moment after the table, and the page as it was
    // re-rendered the table then: wait them out before touching anything.
    if (!opts.countsHold) await countsIn(page, st);
  }
  return { ctx, page, st };
}
/** Every order loaded and `rows` of them drawn (a page of twelve, unless a search narrows it). */
async function ordersDrawn(page, rows) {
  const drawn = await until(() => page.evaluate(([n, rows]) => typeof purchaseOrders !== 'undefined' && purchaseOrders.length === n
    && document.querySelectorAll('#po-body tr.po-head').length === rows
    && typeof catalog !== 'undefined' && catalog && (catalog.vendors || []).length > 0,
    [ORDERS.length, rows == null ? Math.min(ORDERS.length, 12) : rows]), 30000);
  if (!drawn) throw new Error('the orders were never drawn');
}
/** Every list's paperclip counts answered, and the page past them. */
async function countsIn(page, st) {
  const lists = await page.evaluate(() => listKeys().length);
  const landed = await until(() => st.countsAnswered >= lists, 15000, 20);
  await sleep(400);
  return Boolean(landed);
}

// ── Where things are, and real input on them ────────────────────────────
// All in CSS px from the top-left of the window; none of these pages is
// zoomed, so the screen (visual viewport) and the layout viewport coincide.

const HEAD   = id => `#po-body tr.po-head:has(.cb[data-po="${id}"])`;   // an order's own row in the table
const ARROW  = id => `${HEAD(id)} > td:first-child`;
const CODE   = id => `${HEAD(id)} .cb[data-list="codes"] .cb-input`;
const VENDOR = id => `${HEAD(id)} .cb[data-list="vendors"] .cb-input`;
const DESC   = id => `${HEAD(id)} input[placeholder="Material / description"]`;
const CLIP   = id => `${HEAD(id)} button.icon-btn`;
const DEL    = id => `${HEAD(id)} button.del-btn`;
const JOBCODE = split => `#po-body .cb[data-list="split-codes"][data-po="${SPLIT}"][data-split="${split}"] .cb-input`;
const RECV    = line => `#po-body .cb[data-list="employees"][data-po="${SPLIT}"][data-line="${line}"] .cb-input`;
// A phone card, found by its PO number (the old page's cards carry no other
// mark), and a button on it or a box in its editor.
const cardButton = (num, text) => ({ card: num, button: text });
const cardBox    = (num, sel) => ({ card: num, sel });

/**
 * An element's middle, whether it is what is on top there, and where the
 * screen and the sticky header are. `t` is a selector, or a card's button or
 * box (above).
 */
const spot = (page, t) => page.evaluate(t => {
  let el = null;
  if (typeof t === 'string') el = document.querySelector(t);
  else {
    const card = [...document.querySelectorAll('#po-cards .po-card')]
      .find(c => (c.querySelector('.num') || {}).textContent === t.card);
    if (card && t.button) el = [...card.querySelectorAll('.card-actions button')].find(b => b.textContent.trim().startsWith(t.button)) || null;
    else if (card) el = card.querySelector(t.sel);
  }
  if (!el) return null;
  const r = el.getBoundingClientRect();
  const vv = window.visualViewport;
  const head = document.querySelector('header');
  const x = r.left + Math.min(r.width / 2, 60), y = r.top + r.height / 2;
  const hit = document.elementFromPoint(x, y);
  return { x: Math.round(x), y: Math.round(y), top: Math.round(r.top), bottom: Math.round(r.bottom),
    headBottom: head ? Math.round(head.getBoundingClientRect().bottom) : 0,
    screenBottom: Math.round(vv ? vv.offsetTop + vv.height : innerHeight),
    onTop: Boolean(hit && (hit === el || el.contains(hit))), hit: hit ? hit.tagName + '.' + hit.className : null };
}, t);

/** Until nothing scrolls any more: every offset the same over a few frames. */
const settle = page => page.evaluate(() => new Promise(done => {
  const read = () => {
    const xs = [scrollX, scrollY];
    const vv = window.visualViewport;
    if (vv) xs.push(vv.offsetLeft, vv.offsetTop, vv.scale);
    document.querySelectorAll('.table-wrap, div[style*="overflow-x"]').forEach(el => xs.push(el.scrollLeft, el.scrollTop));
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

/**
 * The page wheeled (or, on a phone, dragged with a finger) until `t` sits
 * about `y` px down the screen. The pointer, or the finger, is in the page's
 * left margin, clear of every box.
 */
async function scrollTo(page, t, y, cdp) {
  for (let i = 0; i < 12; i++) {
    const s = await spot(page, t);
    if (!s) throw new Error('nothing on the page for ' + JSON.stringify(t));
    const d = s.y - y;
    if (Math.abs(d) <= 40) return s;
    const before = await page.evaluate(() => scrollY);
    if (cdp) {
      // At most 400 px a stroke, so the finger stays on the screen.
      const dy = Math.max(-400, Math.min(400, -d));
      await drag(page, cdp, 6, dy < 0 ? 650 : 250, dy);
    } else {
      await page.mouse.move(6, y);
      await page.mouse.wheel(0, d);
      await until(async () => (await page.evaluate(() => scrollY)) !== before, 1000, 20);
      await settle(page);
    }
    if ((await page.evaluate(() => scrollY)) === before) return spot(page, t);   // as far as it goes
  }
  return spot(page, t);
}
/** A finger dragged from (x, y) by dy, held still at the end so it does not fling. */
async function drag(page, cdp, x, y, dy, steps = 16) {
  const pt = i => [{ x: Math.round(x), y: Math.round(y + dy * i / steps), id: 1, radiusX: 5, radiusY: 5, force: 1 }];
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

/**
 * A real click (or tap) on the middle of `t`, which has to be on screen, below
 * the header and on top there — what a person could press.
 */
async function press(page, t, how = 'click') {
  const s = await spot(page, t);
  if (!s || !s.onTop || s.y <= s.headBottom || s.y >= s.screenBottom) {
    throw new Error('not there to be pressed: ' + JSON.stringify(t) + ' ' + JSON.stringify(s));
  }
  if (how === 'tap') await page.touchscreen.tap(s.x, s.y);
  else await page.mouse.click(s.x, s.y);
  return s;
}

/** Keep hold of the element `t` names now, as window[ref], to ask later whether it is still the same one. */
const mark = (page, ref, t) => page.evaluate(([ref, t]) => {
  let el = null;
  if (typeof t === 'string') el = document.querySelector(t);
  else {
    const card = [...document.querySelectorAll('#po-cards .po-card')]
      .find(c => (c.querySelector('.num') || {}).textContent === t.card);
    el = card ? card.querySelector(t.sel) : null;
  }
  window[ref] = el;
  return Boolean(el);
}, [ref, t]);
/** The element kept as window[ref]: still in the page, the one with the cursor, what it holds and whether its list is open. */
const boxState = (page, ref) => page.evaluate(ref => {
  const el = window[ref];
  const menu = el && el.nextElementSibling;
  const a = document.activeElement;
  return {
    connected: Boolean(el && el.isConnected),
    focused: Boolean(el) && a === el,
    value: el ? el.value : null,
    listOpen: Boolean(menu && menu.classList.contains('cb-menu') && !menu.hidden
      && getComputedStyle(menu).visibility !== 'hidden' && menu.querySelector('.cb-opt')),
    active: window.__describe(a),
  };
}, ref);
/** The entry a box's open list has highlighted, for Tab or Enter to take. */
const highlighted = (page, sel) => page.evaluate(sel => {
  const box = document.querySelector(sel);
  const hi = box && box.nextElementSibling && !box.nextElementSibling.hidden && box.nextElementSibling.querySelector('.cb-opt.hi');
  return hi ? hi.textContent : null;
}, sel);
const activeIs = (page, ref) => page.evaluate(ref => Boolean(window[ref]) && window[ref].isConnected && document.activeElement === window[ref], ref);
const activeNow = page => page.evaluate(() => window.__describe(document.activeElement));
const scrollYOf = page => page.evaluate(() => Math.round(scrollY));
const resultCount = page => page.evaluate(() => document.getElementById('result-count').textContent.trim());

// ── The scenarios ───────────────────────────────────────────────────────

const allErrors = [];
/** Each scenario on its own seed and its own page, so one that breaks leaves the rest to report. */
async function scenario(title, browser, contextOptions, opts, fn) {
  console.log('\n[' + title + ']');
  let o = null;
  try {
    await seed();
    o = await openPage(browser, contextOptions, opts);
    await fn(o);
  } catch (err) {
    failed++;
    console.log('  ✗ could not finish: ' + String(err && err.stack || err).split('\n').slice(0, 3).join(' | '));
  } finally {
    if (o) {
      o.st.releaseDelete();
      allErrors.push(...o.st.errors.map(e => title + ': ' + e));
      await o.ctx.close().catch(() => {});
    }
  }
}

/**
 * The split order opened with a real click on its ▶, and the page wheeled
 * until the jobs, or the box `focusOn`, sit `y` px down the screen.
 */
async function openSplit(page, focusOn, y) {
  await scrollTo(page, ARROW(SPLIT), 400);
  await press(page, ARROW(SPLIT));
  const opened = await until(() => page.evaluate(sel => Boolean(document.querySelector(sel)), JOBCODE(S.hs)), 5000);
  if (!opened) throw new Error('the split order did not open');
  await sleep(300);   // its deliveries' paperclip counts, painted in place
  return scrollTo(page, focusOn, y);
}

(async () => {
  const browser = await chromium.launch({ executablePath: CHROME });
  const t0 = Date.now();
  try {
    // ── 1. A job's code taken with Tab, on a laptop, low on the page ──────
    // The save is held 400 ms on its way to the handler, as a real network
    // holds it: where the cursor is 150 ms after the key is the keystroke's
    // own doing, and where it is once the save has answered is the answer's.
    await scenario('a split order low on a laptop screen: a job\'s new code taken with Tab', browser,
      { viewport: { width: 1280, height: 800 } }, { postHold: 400 }, async ({ page, st }) => {
        const box = JOBCODE(S.hs);
        const at = await openSplit(page, box, 430);
        const y0 = await scrollYOf(page);
        // The next control along its row: its "+ Sub code" (another of the
        // job's codes on the same order), then its ✕.
        await page.evaluate(sel => {
          const tr = document.querySelector(sel).closest('tr');
          window.__x = tr.querySelector('button[onclick^="addSplitCode"]') || tr.querySelector('button.del-btn');
        }, box);

        // Control: Tab through the box with nothing changed.
        await press(page, box);
        await sleep(200);
        await page.keyboard.press('Tab');
        await sleep(300);
        ok('(control) Tab through a job\'s code box with no change lands on that job\'s next control, its + Sub code',
          await activeIs(page, '__x'), { active: await activeNow(page), box: at, scrollY: y0 });

        // A new code, highlighted by what is typed, taken with Tab.
        await press(page, box);
        await sleep(200);
        await page.keyboard.type('topsoil', { delay: 40 });
        await sleep(200);
        const hi = await highlighted(page, box);
        const before = { scrollY: await scrollYOf(page), answered: st.answered };
        const tab = Date.now();
        await page.keyboard.press('Tab');
        await sleep(150);
        const right = await activeIs(page, '__x');
        const rightNow = await activeNow(page);
        await until(() => st.answered > before.answered, 8000, 20);
        await sleep(Math.max(300, 1500 - (Date.now() - tab)));
        const later = await activeIs(page, '__x');
        const after = { scrollY: await scrollYOf(page), active: await activeNow(page), saveAnswered: st.answered > before.answered };
        ok('Tab takes a new code and the cursor lands on that job\'s + Sub code, the next control',
          /^Landscaping \/ Topsoil/.test(hi || '') && right, { highlighted: hi, active: rightNow });
        ok('  and is still there 1.5 s later, after the save has answered', later && after.saveAnswered, after);
        ok('  and the page has not jumped: it is scrolled where it was', after.scrollY === before.scrollY,
          { scrollYBefore: before.scrollY, scrollYAfter: after.scrollY });
        const hs = await until(async () => { const s = await storedSplit(S.hs); return s && s.sub_code === 'Topsoil' ? s : null; }, 5000);
        ok('(control) the job\'s new code is stored on the server', Boolean(hs) && hs.cost_code === LS, await storedSplit(S.hs));
        // The order is open on the phone's card too (hidden in this window, but
        // in the page): its copy of the job's box has to show the new code as
        // well, which a re-render did and the in-place repaint has to.
        const cardCopy = await page.$eval(`#po-cards .cb[data-list="split-codes"][data-split="${S.hs}"] .cb-input`,
          el => ({ text: el.value, code: el.dataset.cbValue || '' })).catch(() => null);
        ok('(control) the same job\'s box on the order\'s phone card shows the new code too',
          Boolean(cardCopy) && /^Landscaping \/ Topsoil/.test(cardCopy.text) && cardCopy.code === LS + '||Topsoil', cardCopy);

        // Shift+Tab, from another job's box, the page wheeled to it (the old
        // page's Tab above had thrown it to the top). Its Job select is the
        // control before it along its row.
        const fbox = JOBCODE(S.hf);
        await scrollTo(page, fbox, 430);
        await page.evaluate(sel => { window.__job = document.querySelector(sel).closest('tr').querySelector('select[aria-label="Job"]'); }, fbox);
        await press(page, fbox);
        await sleep(200);
        await page.keyboard.type('seed', { delay: 40 });
        await sleep(200);
        const hi2 = await highlighted(page, fbox);
        const before2 = { scrollY: await scrollYOf(page), answered: st.answered };
        const shift = Date.now();
        await page.keyboard.press('Shift+Tab');
        await sleep(150);
        const back = await activeIs(page, '__job');
        const backNow = await activeNow(page);
        await until(() => st.answered > before2.answered, 8000, 20);
        await sleep(Math.max(300, 1500 - (Date.now() - shift)));
        const after2 = { stillThere: await activeIs(page, '__job'), active: await activeNow(page), scrollY: await scrollYOf(page),
          saveAnswered: st.answered > before2.answered };
        ok('Shift+Tab with a new code lands on that job\'s Job select, and stays there, the page unmoved, after the save has answered',
          /^Landscaping \/ Seed/.test(hi2 || '') && back && after2.stillThere && after2.saveAnswered && after2.scrollY === before2.scrollY,
          { highlighted: hi2, activeAt150ms: backNow, scrollYBefore: before2.scrollY, after: after2 });
        const hf = await until(async () => { const s = await storedSplit(S.hf); return s && s.sub_code === 'Seed' ? s : null; }, 5000);
        ok('(control) that job\'s new code is stored too', Boolean(hf) && hf.cost_code === LS, await storedSplit(S.hf));
      });

    // ── 2. A job's code typed in full, then a click into Received By ──────
    await scenario('a job\'s code typed in full, then a click straight into a delivery\'s Received By', browser,
      { viewport: { width: 1600, height: 1000 } }, {}, async ({ page, st }) => {
        const box = JOBCODE(S.hss), recv = RECV(L.hss);
        await openSplit(page, box, 380);
        await press(page, box);
        await sleep(200);
        await page.keyboard.type('510 / Stone', { delay: 40 });
        await sleep(200);
        const hi = await highlighted(page, box);
        const target = await spot(page, recv);
        ok('(control) the code is typed in full, and Received By is on screen and clear of its list',
          /^510 \/ Stone/.test(hi || '') && target && target.onTop, { highlighted: hi, receivedBy: target });
        const n0 = st.answered;
        await press(page, recv);
        const clicked = Date.now();
        await mark(page, '__recv', recv);
        await sleep(60);
        await page.keyboard.type('Lee', { delay: 80 });
        await until(() => st.answered > n0, 6000, 20);
        await sleep(Math.max(300, 1300 - (Date.now() - clicked)));
        const s = await boxState(page, '__recv');
        ok('Received By keeps the cursor and its list through the code\'s save',
          s.connected && s.focused && s.listOpen && st.answered > n0, Object.assign({ codeSaveAnswered: st.answered > n0 }, s));
        const emp = await until(async () => {
          const po = await stored(SPLIT);
          const l = po && (po.lines || []).find(x => x.id === L.hss);
          return l && l.employee === 'Lee' ? l.employee : null;
        }, 5000);
        const po = await stored(SPLIT);
        ok('  and "Lee" typed there stays in the box and is saved', s.value === 'Lee' && emp === 'Lee',
          { box: s.value, stored: ((po && po.lines) || []).find(x => x.id === L.hss) });
        const sp = await storedSplit(S.hss);
        ok('(control) the job\'s code typed in full is stored for it', Boolean(sp) && sp.cost_code === '510' && sp.sub_code === 'Stone', sp);
      });

    // ── 3. The paperclip counts landing while an order's code is typed ────
    // Twice, from a fresh load each time: the old page held back one re-render,
    // and whichever of the Tab or the click left the box first spent it.
    const X = PO(1), Y = PO(2);
    await scenario('the paperclip counts held back while an order\'s code is typed, then Tab', browser,
      { viewport: { width: 1474, height: 900 } }, { countsHold: 2500, counts: { [X.id]: 2 } }, async ({ page, st }) => {
        await press(page, CODE(X.id));
        await mark(page, '__code', CODE(X.id));
        await page.keyboard.type('rip', { delay: 60 });
        const early = st.countsAnswered === 0;
        const lists = await page.evaluate(() => listKeys().length);
        await until(() => st.countsAnswered >= lists, 10000, 20);
        await until(() => page.evaluate(id => docCounts[id] === 2, X.id), 3000, 20);
        await sleep(300);
        const clip = await page.$eval(CLIP(X.id), b => b.textContent.trim());
        const s = await boxState(page, '__code');
        ok('when the counts land, the order\'s paperclip shows its 2 receipts at once', /^\u{1F4CE}\s*2$/u.test(clip),
          { paperclip: clip, typedBeforeTheyLanded: early });
        ok('(control) while the box being typed in keeps the cursor, what was typed and its list',
          early && s.connected && s.focused && s.value === 'rip' && s.listOpen, Object.assign({ typedBeforeTheyLanded: early }, s));
        await page.keyboard.press('Tab');
        await sleep(300);
        const inDesc = await page.evaluate(sel => document.activeElement === document.querySelector(sel), DESC(X.id));
        const activeAfterTab = await activeNow(page);
        await page.keyboard.press('End');
        await page.keyboard.type(' x2', { delay: 60 });
        await sleep(200);
        const desc = await page.$eval(DESC(X.id), el => el.value);
        ok('Tab then takes the code and puts the cursor in Description, where the typing goes on',
          inDesc && desc === X.title + ' x2', { activeAfterTab, description: desc });
        const code = await until(async () => { const po = await stored(X.id); return po && po.sub_code === 'Stone' ? po : null; }, 5000);
        ok('(control) the code taken with that Tab is stored', Boolean(code) && code.cost_code === '510', await stored(X.id));
      });
    await scenario('the paperclip counts held back while an order\'s code is typed, then a click on another order', browser,
      { viewport: { width: 1474, height: 900 } }, { countsHold: 2500, counts: { [X.id]: 2 } }, async ({ page, st }) => {
        await press(page, CODE(X.id));
        await page.keyboard.type('rip', { delay: 60 });
        const early = st.countsAnswered === 0;
        const lists = await page.evaluate(() => listKeys().length);
        await until(() => st.countsAnswered >= lists, 10000, 20);
        await sleep(300);
        await press(page, VENDOR(Y.id));
        await mark(page, '__v', VENDOR(Y.id));
        await sleep(300);
        const s = await boxState(page, '__v');
        await page.keyboard.type('Ferg', { delay: 60 });
        await sleep(200);
        const v = await page.$eval(VENDOR(Y.id), el => el.value);
        ok('a single click on another order\'s Vendor box after the counts land focuses it, opens its list and takes the typing',
          early && s.connected && s.focused && s.listOpen && v === 'Ferg', Object.assign({ typedBeforeTheyLanded: early, typedValue: v }, s));
      });

    // ── 4. The search box typed in while the page loads ───────────────────
    const Z = PO(5);
    await scenario('the search box typed in while the page loads, then a click on the order it finds', browser,
      { viewport: { width: 1474, height: 900 } }, { noWait: true, catalogHold: 1200, countsHold: 2500, counts: { [Z.id]: 2 } },
      async ({ page, st }) => {
        await page.waitForSelector('#po-search', { state: 'visible' });
        const loading = await page.evaluate(() => typeof purchaseOrders === 'undefined' || purchaseOrders.length === 0);
        await press(page, '#po-search');
        await page.keyboard.type(Z.po_number, { delay: 80 });
        await ordersDrawn(page, 1);   // all twelve loaded, the search showing one of them
        const lists = await page.evaluate(() => listKeys().length);
        await until(() => st.countsAnswered >= lists, 12000, 20);
        await sleep(300);
        const pre = await page.evaluate(() => ({
          searchHasCursor: document.activeElement === document.getElementById('po-search'),
          rows: [...document.querySelectorAll('#po-body tr.po-head')].map(tr => tr.children[1].textContent.trim()),
        }));
        ok('(control) the search typed while the page loaded keeps the cursor as the counts land, and finds the order',
          loading && pre.searchHasCursor && pre.rows.length === 1 && pre.rows[0].startsWith(Z.po_number), Object.assign({ typedWhileLoading: loading }, pre));
        await press(page, VENDOR(Z.id));
        await mark(page, '__v', VENDOR(Z.id));
        await sleep(300);
        const s = await boxState(page, '__v');
        ok('the first click on the found order\'s Vendor box focuses it and opens its list', s.connected && s.focused && s.listOpen, s);
      });

    // ── 5. An order deleted while another order's Vendor is typed in ──────
    // The order deleted is below the one typed in, so the box itself stays
    // where it is when the deleted order's rows go. The window is wide enough
    // for the whole row, its ✕ at the far end included.
    const A = PO(3), B = PO(1);
    await scenario('an order deleted in the table while another order\'s Vendor is typed in', browser,
      { viewport: { width: 1600, height: 900 } }, { deleteHold: 1500, gateDelete: true }, async ({ page, st }) => {
        const count0 = await resultCount(page);
        await press(page, DEL(A.id));   // and the confirm is accepted
        await until(() => st.deletes > 0, 3000, 20);
        await sleep(150);
        await press(page, VENDOR(B.id));
        await mark(page, '__v', VENDOR(B.id));
        await page.keyboard.type('Ma', { delay: 90 });
        await sleep(100);
        const s1 = await boxState(page, '__v');
        const inFlight = st.deletes === 1 && st.deletesAnswered === 0;
        ok('(control) while the DELETE is on its way, the Vendor box has the cursor, "Ma" and its list',
          inFlight && s1.focused && s1.value === 'Ma' && s1.listOpen, Object.assign({ deleteInFlight: inFlight }, s1));
        st.releaseDelete();
        await until(() => st.deletesAnswered > 0, 6000, 20);
        await sleep(300);
        const s2 = await boxState(page, '__v');
        ok('when the DELETE answers, the same Vendor box still has the cursor and its list open',
          st.deletesAnswered === 1 && s2.connected && s2.focused && s2.listOpen, s2);
        await page.keyboard.type('rtin Limestone', { delay: 50 });
        const saved = await until(async () => { const po = await stored(B.id); return po && po.supplier === 'Martin Limestone'; }, 5000);
        const boxNow = await page.$eval(VENDOR(B.id), el => el.value).catch(() => null);
        ok('  and the rest of the name goes on in it, and the whole name is saved',
          saved && boxNow === 'Martin Limestone', { box: boxNow, stored: (await stored(B.id) || {}).supplier });
        const gone = await page.evaluate(num => ![...document.querySelectorAll('#po-body tr.po-head, #po-cards .po-card')]
          .some(r => r.textContent.includes(num)), A.po_number);
        const count1 = await resultCount(page);
        ok('(control) the deleted order\'s rows are gone from the page, the count reads one fewer, and the server has it no more',
          gone && count0 === '12 orders' && count1 === '11 orders' && !(await stored(A.id)), { gone, count0, count1 });
      });

    // On a phone: Delete on the second card, then, with its DELETE on the way,
    // "Edit details" on the first and its Vendor box.
    await scenario('an order deleted on a phone while another order\'s Vendor is typed in', browser,
      { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 },
      { deleteHold: 1500, gateDelete: true }, async ({ ctx, page, st }) => {
        const cdp = await ctx.newCDPSession(page);
        const A2 = PO(2), B2 = PO(1);
        const count0 = await resultCount(page);
        await scrollTo(page, cardButton(A2.po_number, 'Delete'), 420, cdp);
        await press(page, cardButton(A2.po_number, 'Delete'), 'tap');   // and the confirm is accepted
        await until(() => st.deletes > 0, 3000, 20);
        await sleep(150);
        await press(page, cardButton(B2.po_number, 'Edit details'), 'tap');
        const vendor = cardBox(B2.po_number, '.cb[data-list="vendors"] .cb-input');
        await until(() => spot(page, vendor), 3000);
        await scrollTo(page, vendor, 400, cdp);
        await press(page, vendor, 'tap');
        await mark(page, '__v', vendor);
        await page.keyboard.type('Ma', { delay: 90 });
        await sleep(100);
        const s1 = await boxState(page, '__v');
        const inFlight = st.deletes === 1 && st.deletesAnswered === 0;
        ok('(control) while the DELETE is on its way, the card\'s Vendor box has the cursor, "Ma" and its list',
          inFlight && s1.focused && s1.value === 'Ma' && s1.listOpen, Object.assign({ deleteInFlight: inFlight }, s1));
        st.releaseDelete();
        await until(() => st.deletesAnswered > 0, 6000, 20);
        await sleep(300);
        const s2 = await boxState(page, '__v');
        ok('when the DELETE answers, the same Vendor box on the card still has the cursor and its list open',
          st.deletesAnswered === 1 && s2.connected && s2.focused && s2.listOpen, s2);
        await page.keyboard.type('rtin Limestone', { delay: 50 });
        const saved = await until(async () => { const po = await stored(B2.id); return po && po.supplier === 'Martin Limestone'; }, 5000);
        const s3 = await boxState(page, '__v');
        ok('  and the rest of the name goes on in it, and the whole name is saved',
          saved && s3.value === 'Martin Limestone', { box: s3.value, stored: (await stored(B2.id) || {}).supplier });
        const gone = await page.evaluate(num => ![...document.querySelectorAll('#po-cards .po-card .num')].some(n => n.textContent === num),
          A2.po_number);
        const count1 = await resultCount(page);
        ok('(control) the deleted order\'s card is gone, the count reads one fewer, and the server has it no more',
          gone && count0 === '12 orders' && count1 === '11 orders' && !(await stored(A2.id)), { gone, count0, count1 });
      });

    ok('(control) no script errors on any page', allErrors.length === 0, allErrors);
  } catch (err) {
    failed++;
    console.log('  ✗ crashed: ' + (err && err.stack || err));
  } finally {
    await browser.close().catch(() => {});
    server.close();
    try { await cleanUp(); } catch { /* best effort */ }
    const left = await q('SELECT (SELECT count(*) FROM purchase_orders WHERE company_code = $1) + (SELECT count(*) FROM app_data WHERE key LIKE $2)'
      + ' + (SELECT count(*) FROM daily_tracking WHERE company_code = $1) + (SELECT count(*) FROM users WHERE company_code = $1) AS n',
      [CO, CO + ':%']).catch(() => [{ n: '?' }]);
    await pool.end();
    if (VERBOSE) console.log(`\n(${Math.round((Date.now() - t0) / 1000)} s; ${left[0].n} POCLC rows left)`);
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
  }
})();
