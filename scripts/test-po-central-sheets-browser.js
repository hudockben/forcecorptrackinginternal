#!/usr/bin/env node
'use strict';
/**
 * purchase-orders.html's receipt-scan sheet, attachments sheet and split
 * dialog, and its toasts, in a real browser, against the real
 * /api/purchase-orders handler on a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-po-central-sheets-browser.js
 *      (default postgres://fct_test_user:test@localhost/fct_test; Chromium at
 *       PW_CHROMIUM or /opt/pw-browsers/chromium; skips when playwright is
 *       missing or Chromium will not start)
 *
 * The scan sheet is how a receipt photographed at the supply counter becomes
 * an order. A review of the page in a real browser found it could lose that
 * work, or pick for the person, in ways only real input shows:
 *
 *  - The sheet scrolls, and its Vendor list hangs from the window. Wheeled
 *    until Vendor had left the sheet's view, the list stayed drawn over the
 *    Division, Job and Cost / Sub Code fields with no box beside it, and a
 *    click meant for the Job field picked a vendor, which Create order then
 *    stored. Now the list goes out of sight with its box and comes back with
 *    it.
 *  - A press on the dark backdrop beside the sheet, the usual way to put a
 *    list away, closed the sheet as well and threw the scan away: the photo,
 *    the read and the figures checked. Now that press closes only the list,
 *    as Escape does, and a second one closes the sheet. Desktop, a phone's
 *    8px strip of backdrop, and a tablet's wider one.
 *  - The toast took every press for its 3-6 seconds, and after a failed save
 *    it sat over the very "Try again" its message pointed to. Shrinking to
 *    fit from the middle of the screen held it to half the screen's width, so
 *    on a phone it wrapped to four lines over both of the sheet's buttons.
 *    Now presses go through it, it is as wide as its text needs, and with a
 *    sheet open it is at the top of the screen. Checked on a phone (the
 *    connection dropped) and a desktop window (a 503), and on the page with
 *    no sheet open, where a failed save's toast sat over the order table.
 *  - The refusal "Pick the cost / sub code from the list, or clear it." is
 *    gone once that list is opened, instead of covering its entries.
 *  - Keyboard focus walked out of the sheets and the split dialog into the
 *    page under them: Tab past Create order reached the header's Divisions
 *    button, and Enter there left the page with the read receipt unsaved;
 *    Shift+Tab out of the split dialog reached an order's Notes, which took
 *    the digits meant for a quantity. Now the page behind is inert while one
 *    is open, so nothing there keeps the focus and the first Tab lands in it,
 *    and the focus goes back to the button that opened it when it closes. Headless Chromium parks the focus on the
 *    page's body when Tab runs off either end of the document (a real browser
 *    moves it to its own toolbar, which is not the page either), so a body
 *    stop counts as "not on the page behind"; a control of the page behind
 *    does not.
 *
 * Every input is real: mouse wheel and clicks, keyboard, touch taps, CDP
 * touch drags for a finger scroll, and a real file chooser for the photo. The
 * orders are api/purchase-orders.js on Postgres, and every "stored" or "no
 * Notes changed" is read back through it. Stubbed with page.route: the
 * receipt reader (an outside model call), the catalogue, the documents
 * endpoints and the photo upload, and, where a check needs a save to fail,
 * that order POST (a 503, or a dropped connection).
 *
 * The checks marked (control) pass with the old page too.
 *
 * Company POCLB. Every id this test makes starts "poclb-" (purchase_orders.id
 * is one key across companies); orders the page raises get the page's own
 * random ids. Every row stored under POCLB is deleted at the end.
 */

let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
const fs     = require('fs');
const path   = require('path');
const http   = require('http');
const zlib   = require('zlib');
const Module = require('module');
const { Pool } = require('pg');

const ROOT = path.resolve(__dirname, '..');
const CHROME = [process.env.PW_CHROMIUM, '/opt/pw-browsers/chromium', '/opt/pw-browsers/chromium-1194/chrome-linux/chrome']
  .find(p => p && fs.existsSync(p));

const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'po-central-sheets-browser-secret';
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
const PO_HANDLER = require(path.join(ROOT, 'api/purchase-orders.js'));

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

// ── The company, its user, and the orders ───────────────────────────────
const CO = 'POCLB';
const USER = 'poclb';
const P = 'poclb-';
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
  const res = { statusCode: 200, body: null, setHeader() {}, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; } };
  await PO_HANDLER({ method, query: Object.fromEntries(u.searchParams), body: body == null ? {} : body,
    headers: { authorization: 'Bearer ' + TOKEN } }, res);
  return res;
}
const storedOrders = async () => (await callApi('GET', '/api/purchase-orders?division=turf')).body.purchaseOrders || [];

// The four Hempfield fields, one site, as the catalogue answers them.
const ES = 'Erosion and Sediment Control';
const CODES = [
  { cost_code: ES, sub_code: 'Silt Sock', description: 'Silt sock 12in' },
  { cost_code: ES, sub_code: 'Inlet Protection', description: '' },
  { cost_code: 'Landscaping', sub_code: 'Seed', description: 'Topsoil, seed and mulch' },
  { cost_code: 'Landscaping', sub_code: 'Stone', description: 'Stone base' },
];
const JOBS = [['hb', 'Hempfield Baseball', '26057'], ['hs', 'Hempfield Softball', '26058'],
  ['hss', 'Hempfield Soccer', '26059'], ['hf', 'Hempfield Football', '26060']];
const VENDORS = ['84 Lumber', 'Fastenal', 'Ferguson', 'Frank Roberts', 'Grainger', 'Home Depot', "Lowe's",
  'Martin Limestone', 'Pennsy Supply', 'Sunbelt Rentals', 'Tri-State Aggregates & Supply Co', 'United Rentals'];
const CATALOG = {
  divisions: [{ division: 'turf', label: 'Turf Management', projects: JOBS.map(([id, name, jobNumber]) =>
    ({ id, name, jobNumber, site: 'Hempfield', codes: CODES, done: false })) }],
  vendors: VENDORS.map(name => ({ name })),
  employees: ['Dana Ruiz', 'Lee Park'].map(name => ({ name })),
  truncated: [],
};
// What the receipt reader makes of the photo.
const RECEIPT = { vendor: 'Fastenal', description: 'Anchor bolts', date: '2026-11-20', invoice_number: 'INV-77',
  qty: 2, unit_cost: 10, tax_pct: 0, total: 20, confidence: 'high' };

// PO-0385, silt sock for all four fields, split across them, with one
// 400-unit delivery on Baseball: the oldest order, so the last row of the
// table, and its Notes box the last control on the page when it is open.
// Eleven plain orders above it fill a laptop window.
const SPLIT_ID = P + 'po385';
const ORDERS = [{
  id: SPLIT_ID, po_number: 'PO-0385', title: 'Silt sock for the Hempfield fields', supplier: 'Frank Roberts', status: 'pending',
  notes: '', date_created: '2026-11-01', project_id: 'hb', cost_code: ES, sub_code: 'Silt Sock', origin: 'purchasing',
  created_at: '2026-11-01T15:00:00.000Z', created_by: USER,
  splits: [{ id: P + 'sp-hs', project_id: 'hs', cost_code: ES, sub_code: 'Silt Sock' },
           { id: P + 'sp-hss', project_id: 'hss', cost_code: ES, sub_code: 'Silt Sock' },
           { id: P + 'sp-hf', project_id: 'hf', cost_code: ES, sub_code: 'Silt Sock' }],
  lines: [{ id: P + 'd1', invoice_num: 'INV-5512', date: '2026-11-01', qty: '400', unit_cost: '16.8174', tax: '', tax_pct: '',
    employee: '', po_row_id: null }],
}].concat(Array.from({ length: 11 }, (_, i) => {
  const day = String(2 + i).padStart(2, '0');
  return { id: P + 'po4' + day, po_number: 'PO-04' + day, title: 'Seed and straw, load ' + (i + 1), supplier: 'Fastenal',
    status: 'pending', notes: '', date_created: '2026-11-' + day, project_id: 'hb', cost_code: 'Landscaping', sub_code: 'Seed',
    origin: 'purchasing', created_at: `2026-11-${day}T15:00:00.000Z`, created_by: USER,
    lines: [{ id: P + 'l4' + day, invoice_num: 'INV-4' + day, date: '2026-11-' + day, qty: '2', unit_cost: '50', tax: '', tax_pct: '',
      employee: '', po_row_id: null }] };
}));

async function seed() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'PO central sheets browser', '{turf,purchase_orders}')", [CO]);
  const roles = { turf: 'admin' };
  const id = (await q("INSERT INTO users (username, company_code, password_hash, role, division_roles) VALUES ($1, $2, 'x', 'admin', $3) RETURNING id",
    [USER, CO, JSON.stringify(roles)]))[0].id;
  TOKEN = jwt.sign({ userId: id, username: USER, name: 'Ada', companyCode: CO, role: 'admin', divisionRoles: roles }, process.env.JWT_SECRET);
  for (const po of ORDERS) {
    const r = await callApi('POST', '/api/purchase-orders?division=turf', { purchaseOrder: po });
    if (!r.body || !r.body.ok) throw new Error('seed failed: ' + r.statusCode + ' ' + JSON.stringify(r.body));
  }
}

// ── The page ────────────────────────────────────────────────────────────
const server = http.createServer((req, res) => {
  const f = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : 'text/html' });
  res.end(fs.readFileSync(f));
});
const BASE = new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));

/** A portrait receipt photo: a 600x900 PNG with dark lines, a real image for the sheet's preview. */
function receiptPng(w = 600, h = 900) {
  const crcT = [];
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crcT[n] = c >>> 0; }
  const crc = b => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (t, d) => {
    const l = Buffer.alloc(4); l.writeUInt32BE(d.length);
    const td = Buffer.concat([Buffer.from(t), d]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
    return Buffer.concat([l, td, c]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8;
  const raw = Buffer.alloc((w + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w + 1)] = 0;
    for (let x = 0; x < w; x++) raw[y * (w + 1) + 1 + x] = (y % 40 < 6 && x > 40 && x < w - 40) ? 60 : 235;
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const PHOTO = receiptPng();

const allErrors = [];
/**
 * purchase-orders.html as a turf administrator with no purchasing role, so a
 * scanned order is raised in turf. `net.fail` makes the next order writes
 * fail: 'abort' drops the connection, an object is a 503 with that body.
 * `net.writes` logs every order write the page sends.
 */
async function openPage(browser, contextOptions) {
  const ctx = await browser.newContext(contextOptions);
  const page = await ctx.newPage();
  const errors = [], dialogs = [];
  const net = { fail: null, writes: [] };
  page.on('pageerror', e => { errors.push(e.message); allErrors.push(e.message); });
  // Asked, and answered No: nothing a stray keystroke asks for is carried out.
  page.on('dialog', d => { dialogs.push(d.type() + ': ' + d.message()); d.dismiss().catch(() => {}); });
  await page.addInitScript(({ co, user }) => {
    localStorage.setItem('fct_token', 'x.y.z');
    localStorage.setItem('fct_user', JSON.stringify({ id: 7, username: user, name: 'Ada', companyCode: co,
      divisionRoles: { turf: 'admin' }, allowedDivisions: ['turf'] }));
    localStorage.setItem('fct_division', 'purchase_orders');
  }, { co: CO, user: USER });
  const base = await BASE;
  await page.route('**/upload/**', route => route.fulfill({ status: 200, body: '' }).catch(() => {}));
  await page.route('**/api/**', async route => {
    const req = route.request();
    const u = new URL(req.url());
    const p = u.pathname, m = req.method();
    let body = null;
    try { body = req.postData() ? JSON.parse(req.postData()) : null; } catch { body = null; }
    const send = (status, b) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    if (p === '/api/po-catalog') return send(200, CATALOG);
    if (p === '/api/purchase-orders') {
      // The general list and the other divisions hold nothing for this user.
      if (u.searchParams.get('division') !== 'turf') return send(200, { purchaseOrders: [] });
      if (m !== 'GET') {
        const po = body && body.purchaseOrder;
        net.writes.push({ m, id: po && po.id, failed: Boolean(net.fail), at: Date.now() });
        if (net.fail === 'abort') return route.abort('internetdisconnected').catch(() => {});
        if (net.fail) return send(503, net.fail);
      }
      const r = await callApi(m, u.pathname + u.search, body);
      return send(r.statusCode, r.body);
    }
    if (p === '/api/ai/receipt-scan') return send(200, { receipt: RECEIPT });
    if (p === '/api/documents') {
      if (m === 'GET') return send(200, { counts: {}, documents: [] });
      if (m === 'PUT') return send(200, { folders: [{ id: 'f1', slug: 'purchase-orders' }] });
      return send(200, {});
    }
    if (p === '/api/document-upload-url') {
      return send(200, { uploadUrl: base + '/upload/r.jpg', contentType: 'image/jpeg', storageKey: 'k1', documentId: 'd1' });
    }
    return send(200, {});
  });
  await page.goto(base + '/purchase-orders.html');
  await page.waitForFunction(n => typeof purchaseOrders !== 'undefined' && purchaseOrders.length === n
    && typeof catalog !== 'undefined' && catalog && (catalog.vendors || []).length > 0
    && document.querySelectorAll('#po-body tr.po-head').length === n, ORDERS.length, { timeout: 15000 });
  await sleep(400);
  return { ctx, page, errors, dialogs, net };
}

// ── Input and measures ──────────────────────────────────────────────────
const rectOf = (page, sel) => page.evaluate(sel => {
  const el = document.querySelector(sel);
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height,
    x: r.left + r.width / 2, y: r.top + r.height / 2 };
}, sel);
/** A press where a hand makes one: the mouse held for a moment, or a finger's tap. */
async function press(page, touch, x, y) {
  if (touch) { await page.touchscreen.tap(x, y); return; }
  await page.mouse.move(x, y);
  await page.mouse.down();
  await sleep(60);
  await page.mouse.up();
}
const frames = page => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
/** Until nothing scrolls: the page, the screen and the scan sheet the same over two animation frames, twice running. */
async function settled(page) {
  const read = () => page.evaluate(() => {
    const s = document.getElementById('scan-sheet');
    const d = document.getElementById('docs-sheet');
    const vv = window.visualViewport;
    return [scrollX, scrollY, vv ? vv.offsetLeft : 0, vv ? vv.offsetTop : 0, s ? s.scrollTop : 0, d ? d.scrollTop : 0].join(',');
  });
  let calm = 0;
  for (let i = 0; i < 80 && calm < 2; i++) {
    const a = await read();
    await frames(page);
    calm = a === await read() ? calm + 1 : 0;
    if (calm < 2) await sleep(40);
  }
}
/** The mouse wheel turned over the scan sheet's left padding, clear of its fields and lists. */
async function wheelSheet(page, dy) {
  const s = await rectOf(page, '#scan-sheet');
  await page.mouse.move(s.left + 10, s.top + s.height / 2);
  await page.mouse.wheel(0, dy);
  await settled(page);
}
const sheetScroll = page => page.evaluate(() => {
  const s = document.getElementById('scan-sheet');
  return { top: s.scrollTop, max: s.scrollHeight - s.clientHeight };
});
async function wheelSheetToEnd(page) {
  for (let i = 0; i < 15; i++) {
    const s = await sheetScroll(page);
    if (s.top >= s.max - 1) return;
    await wheelSheet(page, 200);
  }
}
/** A finger dragged up the scan sheet's left padding (CDP touch points), until the sheet is at its end. */
async function dragSheetToEnd(page, cdp) {
  for (let i = 0; i < 15; i++) {
    const s = await sheetScroll(page);
    if (s.top >= s.max - 1) return;
    const r = await rectOf(page, '#scan-sheet');
    const x = Math.round(r.left + 8), y0 = Math.round(r.y + 120);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: y0 }] });
    for (let k = 1; k <= 10; k++) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y0 - k * 25 }] });
      await sleep(16);
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await settled(page);
  }
  await sleep(250);   // let a fling end before the next tap
}

/** "Scan Receipt", and a photo from the file chooser; back once the read is on the sheet. */
async function scanReceipt(page, touch) {
  const b = await rectOf(page, '#scan-btn');
  const chooser = page.waitForEvent('filechooser');
  await press(page, touch, b.x, b.y);
  await (await chooser).setFiles({ name: 'receipt.png', mimeType: 'image/png', buffer: PHOTO });
  await page.waitForSelector('#sc-save', { timeout: 15000 });
  await page.waitForFunction(() => { const i = document.querySelector('#scan-sheet .receipt-preview'); return i && i.complete; });
  await settled(page);
}
/** The scan sheet as the person sees it: open, its photo, and the figures read from the receipt. */
const scanSheetNow = page => page.evaluate(() => {
  const shown = sel => { const el = document.querySelector(sel); return Boolean(el && el.getClientRects().length); };
  const v = id => (document.getElementById(id) || {}).value;
  const menu = document.getElementById('sc-vendor').nextElementSibling;
  return { open: shown('#scan-sheet'), photo: shown('#scan-sheet .receipt-preview'), listOpen: Boolean(menu && !menu.hidden),
    vendor: v('sc-vendor'), description: v('sc-title'), invoice: v('sc-invoice'), qty: v('sc-qty'), total: v('sc-total') };
});
const keepsTheScan = s => s.open && s.photo && s.vendor === RECEIPT.vendor && s.description === RECEIPT.description
  && s.invoice === RECEIPT.invoice_number && s.total === String(RECEIPT.total);

/** An open list's entries, and how many are on top where they are drawn (what can be seen and pressed). */
const listOf = (page, sel) => page.evaluate(sel => {
  const box = document.querySelector(sel);
  const menu = box.nextElementSibling;
  const rr = r => ({ top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right) });
  const m = menu.getBoundingClientRect(), b = box.getBoundingClientRect();
  const sheet = box.closest('.sheet');
  const port = sheet ? sheet.getBoundingClientRect() : null;
  const portTop = port ? port.top + sheet.clientTop : 0, portBottom = port ? portTop + sheet.clientHeight : innerHeight;
  const onTop = [...menu.querySelectorAll('.cb-opt')].filter(o => {
    const r = o.getBoundingClientRect();
    const x = r.left + Math.min(40, r.width / 2), y = r.top + r.height / 2;
    if (y <= m.top || y >= m.bottom || x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return false;
    return document.elementFromPoint(x, y) === o;
  });
  return { open: !menu.hidden, onTop: onTop.length, onTopNames: onTop.map(o => o.textContent).slice(0, 4),
    visibility: getComputedStyle(menu).visibility, menu: rr(m), box: rr(b),
    boxInSheetView: b.bottom > portTop && b.top < portBottom, value: box.value };
}, sel);
const nextTo = (menu, box) => Math.abs(menu.top - box.bottom - 2) <= 1 || Math.abs(box.top - menu.bottom - 2) <= 1;

const toastNow = page => page.evaluate(() => {
  const t = document.getElementById('toast');
  const shown = getComputedStyle(t).display !== 'none';
  const r = t.getBoundingClientRect();
  // The width its text would take on one line, measured on a copy.
  let needs = 0;
  if (shown) {
    const c = t.cloneNode(true);
    c.removeAttribute('id');
    c.style.cssText = 'position:fixed;left:0;top:0;width:max-content;max-width:none;transform:none;visibility:hidden';
    document.body.appendChild(c);
    needs = Math.round(c.getBoundingClientRect().width);
    c.remove();
  }
  return { shown, text: t.textContent, top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left),
    right: Math.round(r.right), width: Math.round(r.width), needs, screenWidth: innerWidth, screenHeight: innerHeight };
});
const overlaps = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

/**
 * Where the keyboard focus is, against an overlay: 'inside' it; 'none' (the
 * page's body, see the header); or the control of the page behind it.
 */
const focusAt = (page, overlaySel) => page.evaluate(sel => {
  const el = document.activeElement;
  if (!el || el === document.body || el === document.documentElement) return 'none';
  const ov = document.querySelector(sel);
  if (ov && ov.contains(el)) return 'inside';
  const name = (el.getAttribute('aria-label') || el.title || el.placeholder || el.textContent || el.value || '')
    .trim().replace(/\s+/g, ' ').slice(0, 40);
  return 'behind: ' + el.tagName.toLowerCase() + ' "' + name + '"';
}, overlaySel);
/** `key` pressed `n` times, and where the focus was after each press. */
async function keyTrail(page, key, n, overlaySel) {
  const trail = [];
  for (let i = 0; i < n; i++) {
    await page.keyboard.press(key);
    await sleep(70);
    trail.push(await focusAt(page, overlaySel));
  }
  return trail;
}
const offThePageBehind = trail => trail.every(w => w === 'inside' || w === 'none') && trail.includes('inside');
/** Enter, and whether the page is still this one with nothing asked. */
async function enterStays(page, dialogs) {
  const url = page.url(), asked = dialogs.length;
  await page.keyboard.press('Enter');
  await sleep(900);
  return { stayed: page.url() === url && dialogs.length === asked, url: page.url().split('/').pop(), asked: dialogs.slice(asked) };
}

// ── 1. The scan sheet's Vendor list goes with its box ───────────────────
async function scanListWithItsBox(browser) {
  console.log('\n[the scan sheet in a 1280x600 window: the Vendor list goes out of sight with its box]');
  const { ctx, page } = await openPage(browser, { viewport: { width: 1280, height: 600 } });
  try {
    await scanReceipt(page, false);
    // Wheel the sheet until Vendor sits low in it, and click into Vendor:
    // its list opens on the focus, every vendor in it, above the box.
    const sheet = await rectOf(page, '#scan-sheet');
    let box = await rectOf(page, '#sc-vendor');
    await wheelSheet(page, Math.round(box.bottom - (sheet.bottom - 110)));
    box = await rectOf(page, '#sc-vendor');
    await press(page, false, box.left + 40, box.y);
    await sleep(250);
    const atOpen = await listOf(page, '#sc-vendor');
    const openedAt = (await sheetScroll(page)).top;

    // Back up until the box has left the bottom of the sheet's view. Before,
    // the list flipped above the box, which is off the sheet, and was drawn
    // over the Division, Job and Cost / Sub Code fields.
    await wheelSheet(page, -(openedAt + 50));
    const away = await listOf(page, '#sc-vendor');
    ok('with the sheet wheeled back up until Vendor has left its view, nothing of the Vendor list is left on screen',
      atOpen.open && atOpen.onTop > 0 && !away.boxInSheetView && away.open && away.onTop === 0, { atOpen, away });

    await wheelSheet(page, openedAt);
    const back = await listOf(page, '#sc-vendor');
    ok('(control) wheeled back down to Vendor, its list is there again beside its box',
      back.open && back.boxInSheetView && back.onTop > 0 && nextTo(back.menu, back.box), back);

    // Up again, and a click where the list hung from its box (right above
    // it, as tall as it was), on the label of the field there: Job, in this
    // window. Before, an entry was drawn over it and the click took it.
    await wheelSheet(page, -(openedAt + 50));
    const spot = await page.evaluate(h => {
      const box = document.getElementById('sc-vendor').getBoundingClientRect();
      const sheet = document.getElementById('scan-sheet');
      const s = sheet.getBoundingClientRect();
      const portTop = s.top + sheet.clientTop, portBottom = portTop + sheet.clientHeight;
      const bandTop = Math.max(box.top - 2 - h, portTop), bandBottom = Math.min(box.top - 2, portBottom);
      let best = null;
      document.querySelectorAll('#scan-sheet .field > label').forEach(l => {
        const r = l.getBoundingClientRect();
        const y = (r.top + r.bottom) / 2;
        if (y < bandTop + 4 || y > bandBottom - 4) return;
        const d = Math.abs(y - (bandTop + bandBottom) / 2);
        if (!best || d < best.d) best = { d, y, field: l.firstChild.textContent.trim() };
      });
      if (!best) return null;
      const x = box.left + Math.min(120, box.width / 2);
      const hit = document.elementFromPoint(x, best.y);
      const opt = hit && hit.closest('.cb-opt');
      return { x: Math.round(x), y: Math.round(best.y), field: best.field,
        under: opt ? 'the entry "' + opt.textContent + '"' : hit ? hit.tagName.toLowerCase() : null };
    }, back.menu.bottom - back.menu.top);
    if (spot) await press(page, false, spot.x, spot.y);
    await sleep(300);
    const after = await scanSheetNow(page);
    ok('a click on the field under where the list hung from its box leaves the scanned vendor in the box',
      Boolean(spot) && after.open && after.vendor === RECEIPT.vendor, { spot, vendorNow: after.vendor });

    const have = new Set((await storedOrders()).map(p => p.id));
    await wheelSheetToEnd(page);
    const save = await rectOf(page, '#sc-save');
    await press(page, false, save.x, save.y);
    const made = await until(async () => (await storedOrders()).find(p => !have.has(p.id)), 10000);
    ok('  and Create order stores the order with the scanned vendor (read back from the database)',
      Boolean(made) && made.supplier === RECEIPT.vendor, made ? { po_number: made.po_number, supplier: made.supplier } : 'no order stored');
  } finally {
    await ctx.close();
  }
}

// ── 2. A press beside the sheet with a list open ────────────────────────
async function pressBesideTheSheet(browser, label, contextOptions, touch) {
  const phone = contextOptions.viewport.width < 500;
  const { ctx, page } = await openPage(browser, contextOptions);
  try {
    await scanReceipt(page, touch);
    const box = await rectOf(page, '#sc-vendor');
    await press(page, touch, box.left + 40, box.y);
    await sleep(300);
    const opened = await scanSheetNow(page);
    // On the backdrop beside the sheet, level with the middle of the list:
    // halfway across the backdrop, or the middle of a phone's 8px strip.
    const spot = await page.evaluate(() => {
      const s = document.getElementById('scan-sheet').getBoundingClientRect();
      const m = document.getElementById('sc-vendor').nextElementSibling.getBoundingClientRect();
      const x = Math.max(1, Math.floor(s.left / 2)), y = Math.round((m.top + m.bottom) / 2);
      const hit = document.elementFromPoint(x, y);
      return { x, y, backdrop: Math.round(s.left), onBackdrop: Boolean(hit && hit.id === 'scan-backdrop') };
    });
    await press(page, touch, spot.x, spot.y);
    await sleep(400);
    const first = await scanSheetNow(page);
    ok(`${label}: with the Vendor list open, a ${touch ? 'tap' : 'click'} on the backdrop beside the sheet closes the list but not the sheet`,
      opened.listOpen && spot.onBackdrop && !first.listOpen && first.open, { spot, opened, first });
    ok('  and the scan is kept: the photo and the figures read from it are still there', keepsTheScan(first), first);
    // On a phone the tap is on an 8px strip. The sheet takes no focus, so
    // Chromium's touch adjustment leaves the tap on the backdrop (a focusable
    // sheet drew it onto itself), and the second tap closes the sheet there
    // too.
    await press(page, touch, spot.x, spot.y);
    await sleep(400);
    const second = await scanSheetNow(page);
    ok(`  a second ${touch ? 'tap' : 'click'} there, with no list open, closes the sheet`, first.open && !second.open, { first, second });
  } finally {
    await ctx.close();
  }
}

// ── 3. A failed Create order: the toast and "Try again" ─────────────────
async function failedSave(browser, label, contextOptions, touch, failure) {
  const { ctx, page, net } = await openPage(browser, contextOptions);
  try {
    const cdp = touch ? await ctx.newCDPSession(page) : null;
    await scanReceipt(page, touch);
    if (touch) await dragSheetToEnd(page, cdp); else await wheelSheetToEnd(page);
    net.fail = failure;
    const create = await rectOf(page, '#sc-save');
    await press(page, touch, create.x, create.y);
    await page.waitForFunction(() => document.getElementById('sc-save').textContent === 'Try again', null, { timeout: 10000 });
    const failedAt = Date.now();
    await frames(page);
    const t = await toastNow(page);
    const g = await page.evaluate(() => {
      const r = el => { const b = el.getBoundingClientRect(); return { left: b.left, top: b.top, right: b.right, bottom: b.bottom }; };
      const again = document.getElementById('sc-save');
      const cancel = [...document.querySelectorAll('#scan-sheet .sheet-actions .btn')].find(b => b.textContent.trim() === 'Cancel');
      const a = again.getBoundingClientRect();
      const x = a.left + a.width / 2, y = a.top + a.height / 2;
      const hit = document.elementFromPoint(x, y);
      return { again: r(again), cancel: r(cancel), x, y, hit: hit ? (hit.id ? '#' + hit.id : hit.tagName.toLowerCase()) : null };
    });
    const tr = { left: t.left, top: t.top, right: t.right, bottom: t.bottom };
    ok(`${label}: after a failed Create order its toast is at the top of the screen, clear of Cancel and Try again`,
      t.shown && /nothing was saved/.test(t.text) && t.top <= t.screenHeight * 0.2 && !overlaps(tr, g.again) && !overlaps(tr, g.cancel),
      { toast: t, buttons: { again: g.again, cancel: g.cancel } });
    if (touch) {
      ok('  as wide as its text needs: more than half the screen', t.shown && t.needs > t.screenWidth / 2 && t.width > t.screenWidth / 2 + 1,
        { width: t.width, needs: t.needs, screenWidth: t.screenWidth });
    }
    ok('  the middle of "Try again" is the button, not the toast', g.hit === '#sc-save', { at: [Math.round(g.x), Math.round(g.y)], hit: g.hit, toast: tr });
    // The person presses it a second later, the connection back.
    net.fail = null;
    const have = new Set((await storedOrders()).map(p => p.id));
    const sent = net.writes.length;
    await sleep(Math.max(0, 1000 - (Date.now() - failedAt)));
    await press(page, touch, g.x, g.y);
    const made = await until(async () => (await storedOrders()).find(p => !have.has(p.id)), 6000);
    ok(`  and a ${touch ? 'tap' : 'click'} there sends the save again, and the order is stored (read back from the database)`,
      net.writes.length > sent && Boolean(made) && made.supplier === RECEIPT.vendor,
      { writesSent: net.writes.length - sent, stored: made ? made.po_number : null });
  } finally {
    await ctx.close();
  }
}

// ── 4. A refusal toast in the scan sheet ────────────────────────────────
async function refusalGoesWithTheList(browser) {
  console.log('\n[a refusal in the scan sheet gives way to the list it asks for]');
  const { ctx, page } = await openPage(browser, { viewport: { width: 1280, height: 900 } });
  try {
    await scanReceipt(page, false);
    // Job: Hempfield Baseball, from the native list (a click opens it, the keys pick).
    const job = await rectOf(page, '#sc-project');
    await press(page, false, job.x, job.y);
    await sleep(200);
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await sleep(250);
    // A code typed but never picked from its list.
    const code = await rectOf(page, '#sc-code');
    await press(page, false, code.left + 40, code.y);
    await sleep(200);
    await page.keyboard.type('stone');
    await sleep(150);
    await wheelSheetToEnd(page);
    const save = await rectOf(page, '#sc-save');
    await press(page, false, save.x, save.y);
    await sleep(200);
    const refused = await toastNow(page);
    const refusedAt = Date.now();
    // Back up to the box and into it: its list opens.
    await wheelSheet(page, -2000);
    const again = await rectOf(page, '#sc-code');
    await press(page, false, again.left + 40, again.y);
    await sleep(250);
    const list = await listOf(page, '#sc-code');
    const t = await toastNow(page);
    const within = Date.now() - refusedAt;
    // Within its own 6 seconds, so it is the list that took it down.
    ok('the refusal "Pick the cost / sub code from the list, or clear it." is gone once the code box\'s list is open',
      refused.shown && /Pick the cost \/ sub code from the list/.test(refused.text) && list.open && list.onTop > 0
        && !t.shown && within < 5500, { refused: refused.text, list: { open: list.open, onTop: list.onTop }, toastNow: t.shown, msAfter: within });
  } finally {
    await ctx.close();
  }
}

// ── 5. A toast on the page, over the order table ────────────────────────
async function toastOverTheTable(browser) {
  console.log('\n[the page with no sheet open: a toast over the order table]');
  const { ctx, page, net } = await openPage(browser, { viewport: { width: 1280, height: 720 } });
  try {
    // The top order's Description, typed into while saves fail: its toast
    // comes up at the bottom of the window, over the orders further down.
    net.fail = { error: 'Could not save the purchase order. Try again.' };
    const desc = page.locator('#po-body tr.po-head').first().locator('input[placeholder="Material / description"]');
    const d = await desc.boundingBox();
    await press(page, false, d.x + d.width - 12, d.y + d.height / 2);
    await page.keyboard.press('End');
    await page.keyboard.type(' (2 bags)');
    await page.waitForFunction(() => getComputedStyle(document.getElementById('toast')).display !== 'none', null, { timeout: 8000 });
    await frames(page);
    const t = await toastNow(page);
    // A point of the toast with another order's Description box under it:
    // the first thing there that is not the toast.
    const spot = await page.evaluate(() => {
      const t = document.getElementById('toast').getBoundingClientRect();
      const y = Math.round((t.top + t.bottom) / 2);
      for (let x = Math.round(t.left) + 8; x < t.right - 8; x += 8) {
        const under = document.elementsFromPoint(x, y).find(e => e.id !== 'toast');
        if (under && under.matches('#po-body input[placeholder="Material / description"]')) {
          const hit = document.elementFromPoint(x, y);
          return { x, y, order: under.closest('tr').textContent.match(/PO-\d+/)[0], hitIsTheBox: hit === under,
            hit: hit ? (hit.id ? '#' + hit.id : hit.tagName.toLowerCase()) : null };
        }
      }
      return null;
    });
    ok('while a failed save\'s toast is up over the order table, a press on it reaches the Description box beneath (elementFromPoint), not the toast',
      t.shown && /Could not save/.test(t.text) && Boolean(spot) && spot.hitIsTheBox, { toast: t, spot });
    if (spot) await press(page, false, spot.x, spot.y);
    await sleep(150);
    const active = await page.evaluate(() => {
      const a = document.activeElement;
      const row = a && a.closest && a.closest('tr');
      return { box: a ? a.placeholder || a.tagName.toLowerCase() : null, order: row ? (row.textContent.match(/PO-\d+/) || [null])[0] : null };
    });
    ok('  and a click there puts the cursor in that box', Boolean(spot) && active.box === 'Material / description' && active.order === spot.order,
      { spot, active });
  } finally {
    await ctx.close();
  }
}

// ── 6. Keyboard focus: the scan sheet ───────────────────────────────────
async function scanSheetFocus(browser) {
  console.log('\n[the keyboard in the scan sheet]');
  const { ctx, page, dialogs } = await openPage(browser, { viewport: { width: 1600, height: 900 } });
  try {
    await scanReceipt(page, false);
    const atOpen = await focusAt(page, '#scan-backdrop');
    await page.keyboard.press('Tab');
    await sleep(70);
    const firstTab = await focusAt(page, '#scan-backdrop');
    ok('as the scan sheet opens nothing behind it keeps the focus, and the first Tab lands in the sheet',
      (atOpen === 'inside' || atOpen === 'none') && firstTab === 'inside', { atOpen, firstTab });

    // From Vendor back past Division: before, the next stop was the last
    // order's ✕, and Enter there asked to delete it.
    const vendor = await rectOf(page, '#sc-vendor');
    await press(page, false, vendor.left + 40, vendor.y);
    await sleep(200);
    const back = await keyTrail(page, 'Shift+Tab', 3, '#scan-backdrop');
    ok('Shift+Tab from Vendor, back past Division, never puts the focus on the page behind the sheet (after every press)',
      offThePageBehind(back), back);
    const e1 = await enterStays(page, dialogs);
    ok('  and Enter then asks nothing and leaves the page where it is', e1.stayed, e1);

    // From Total on past Create order: before, Tab reached the header's
    // Divisions, and Enter there left the page with the receipt unsaved.
    await wheelSheetToEnd(page);
    const total = await rectOf(page, '#sc-total');
    await press(page, false, total.x, total.y);
    await sleep(150);
    const fwd = await keyTrail(page, 'Tab', 4, '#scan-backdrop');
    ok('Tab from Total, past Cancel and Create order and on, never puts the focus on the page behind the sheet (after every press)',
      offThePageBehind(fwd), fwd);
    const e2 = await enterStays(page, dialogs);
    ok('  and Enter then leaves the page where it is', e2.stayed, e2);
  } finally {
    await ctx.close();
  }
}

// ── 6. Keyboard focus: the attachments sheet ────────────────────────────
async function attachmentsFocus(browser) {
  console.log('\n[the keyboard in the attachments sheet]');
  const { ctx, page, dialogs } = await openPage(browser, { viewport: { width: 1600, height: 900 } });
  try {
    const CLIP = '#po-body tr.po-head .icon-btn';   // the top order's paperclip
    const openSheet = async () => {
      const c = await rectOf(page, CLIP);
      await press(page, false, c.x, c.y);
      await page.waitForSelector('#docs-backdrop.open #doc-add', { timeout: 8000 });
      await settled(page);
    };
    const onTheClip = () => page.evaluate(sel => document.activeElement === document.querySelector(sel), CLIP);
    const closed = () => page.evaluate(() => !document.getElementById('docs-backdrop').classList.contains('open'));
    const heading = async () => { const h = await rectOf(page, '#docs-sheet h2'); await press(page, false, h.left + 30, h.y); await sleep(120); };

    await openSheet();
    const atOpen = await focusAt(page, '#docs-backdrop');
    await page.keyboard.press('Tab');
    await sleep(70);
    const firstTab = await focusAt(page, '#docs-backdrop');
    ok('as the attachments sheet opens nothing behind it keeps the focus, and the first Tab lands in the sheet',
      (atOpen === 'inside' || atOpen === 'none') && firstTab === 'inside', { atOpen, firstTab });

    // From its heading, back past its first control, and Enter. (Before,
    // the third stop was an order's Status, whose own list Enter opens: the
    // Enter is part of this check, not one of its own.)
    await heading();
    const back = await keyTrail(page, 'Shift+Tab', 3, '#docs-backdrop');
    const e1 = await enterStays(page, dialogs);
    ok('Shift+Tab from the top of the attachments sheet never puts the focus on the page behind it (after every press), and Enter then leaves the page where it is',
      offThePageBehind(back) && e1.stayed, { back, enter: e1 });
    // Shut, whatever Enter did: a second Escape for a native list it opened.
    for (let i = 0; i < 2 && !(await closed()); i++) { await page.keyboard.press('Escape'); await sleep(200); }

    await openSheet();
    const close = await page.evaluate(() => {
      const b = [...document.querySelectorAll('#docs-sheet .sheet-actions .btn')].find(x => x.textContent.trim() === 'Close');
      const r = b.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    await press(page, false, close.x, close.y);
    await sleep(200);
    ok('Close puts the focus back on the paperclip that opened the sheet', (await closed()) && await onTheClip(),
      await focusAt(page, '#docs-backdrop'));

    // Clicked in first, the way a person reading the list has: before, the
    // focus had never left the paperclip, so Escape had nothing to give back.
    await openSheet();
    await heading();
    await page.keyboard.press('Escape');
    await sleep(200);
    ok('Escape, after a click in the sheet, puts the focus back on the paperclip too', (await closed()) && await onTheClip(),
      await focusAt(page, '#docs-backdrop'));

    // From its heading on past "+ Add photo or file": before, Tab reached
    // the header's Divisions, and Enter there left the page.
    await openSheet();
    await heading();
    const fwd = await keyTrail(page, 'Tab', 4, '#docs-backdrop');
    ok('Tab past "+ Add photo or file" never puts the focus on the page behind the sheet (after every press)', offThePageBehind(fwd), fwd);
    const e2 = await enterStays(page, dialogs);
    ok('  and Enter then leaves the page where it is', e2.stayed, e2);
  } finally {
    await ctx.close();
  }
}

// ── 6. Keyboard focus: the split dialog ─────────────────────────────────
async function splitDialogFocus(browser) {
  console.log('\n[the keyboard in the split dialog]');
  const { ctx, page, net } = await openPage(browser, { viewport: { width: 1600, height: 900 } });
  try {
    // PO-0385 is the last row: wheel down to it and open it with its ▶, then
    // on to its delivery's ⇄.
    const wheelPageTo = async locator => {
      let r = null;
      for (let i = 0; i < 12; i++) {
        const b = await locator.boundingBox();
        r = b && { top: b.y, bottom: b.y + b.height, x: b.x + b.width / 2, y: b.y + b.height / 2 };
        if (r && r.top >= 120 && r.bottom <= 860) return r;
        await page.mouse.move(8, 450);
        await page.mouse.wheel(0, r && r.top < 120 ? -200 : 200);
        await settled(page);
      }
      return r;
    };
    const SPLIT_BTN = '#po-body button[onclick*="openSplitDelivery"]';
    const arrow = await wheelPageTo(page.locator('#po-body tr.po-head', { hasText: 'PO-0385' }).locator('td').first());
    await press(page, false, arrow.x, arrow.y);
    await page.waitForSelector(SPLIT_BTN);
    await sleep(200);
    const btn = await wheelPageTo(page.locator(SPLIT_BTN).first());
    await press(page, false, btn.x, btn.y);
    await page.waitForSelector('#split-dlg');
    await sleep(200);

    const fwd = await keyTrail(page, 'Tab', 8, '#split-dlg');
    ok('eight Tabs in the split dialog never put the focus on the page behind it (after every press)', offThePageBehind(fwd), fwd);

    // Into its first box, and Shift+Tab: before, the focus went to PO-0385's
    // Notes, under the dialog, and the quantity typed next went there.
    const first = await rectOf(page, '#split-dlg input[data-split-key]');
    await press(page, false, first.x, first.y);
    await sleep(120);
    const back = await keyTrail(page, 'Shift+Tab', 1, '#split-dlg');
    ok('Shift+Tab from its first box keeps the focus off the page behind it', back[0] === 'inside' || back[0] === 'none', back);
    const writes = net.writes.length;
    await page.keyboard.type('120');
    await sleep(1800);   // the page saves a typed field half a second after the last key
    const notes = (await storedOrders()).filter(p => p.notes).map(p => p.po_number + ': ' + p.notes);
    const onPage = await page.evaluate(() => purchaseOrders.filter(p => p.notes).map(p => p.po_number + ': ' + p.notes));
    ok('  and digits typed then change no order\'s Notes (read back from the database)', !notes.length && !onPage.length,
      { stored: notes, onPage, writesSent: net.writes.length - writes });

    const cancel = await rectOf(page, '#split-cancel');
    await press(page, false, cancel.x, cancel.y);
    await sleep(200);
    const onOpener = await page.evaluate(sel => !document.getElementById('split-dlg') && document.activeElement === document.querySelector(sel), SPLIT_BTN);
    ok('Cancel puts the focus back on the ⇄ that opened the dialog', onOpener, await focusAt(page, '#split-dlg'));

    // Escape: the way out of a dialog that keeps the keyboard inside it.
    // After a click on its text, which leaves the focus on the page's body.
    const reopen = async () => {
      // One left open (Escape did not close it before) is cancelled first.
      if (await page.$('#split-dlg')) {
        const c = await rectOf(page, '#split-cancel');
        await press(page, false, c.x, c.y);
        await sleep(200);
      }
      const b = await wheelPageTo(page.locator(SPLIT_BTN).first());
      await press(page, false, b.x, b.y);
      await page.waitForSelector('#split-dlg');
      await sleep(200);
    };
    await reopen();
    const title = await page.evaluate(() => {
      const t = [...document.querySelectorAll('#split-dlg div')].find(d => d.textContent.trim() === 'Split this delivery across jobs');
      const r = t.getBoundingClientRect();
      return { x: r.left + 20, y: (r.top + r.bottom) / 2 };
    });
    await press(page, false, title.x, title.y);
    await sleep(120);
    const before = await focusAt(page, '#split-dlg');
    await page.keyboard.press('Escape');
    await sleep(200);
    const esc = await page.evaluate(sel => ({ open: !!document.getElementById('split-dlg'), onOpener: document.activeElement === document.querySelector(sel) }), SPLIT_BTN);
    ok('Escape closes the split dialog, even after a click on its text, and puts the focus back on the ⇄', !esc.open && esc.onOpener, { before, ...esc });

    // Split delivery redraws the order: the delivery's new ⇄ takes the focus.
    await reopen();
    const even = await rectOf(page, '#split-even');
    await press(page, false, even.x, even.y);
    await sleep(120);
    const okBtn = await rectOf(page, '#split-ok');
    await press(page, false, okBtn.x, okBtn.y);
    await sleep(300);
    const after = await page.evaluate(sel => ({
      open: !!document.getElementById('split-dlg'),
      onTheDelivery: document.activeElement === document.querySelector(sel),
      focus: document.activeElement ? document.activeElement.tagName + (document.activeElement.title ? ' "' + document.activeElement.title.slice(0, 30) + '"' : '') : null,
    }), SPLIT_BTN);
    const split = await until(async () => {
      const po = (await storedOrders()).find(p => p.po_number === 'PO-0385');
      return po && (po.lines || []).length > 1 ? po : null;
    }, 6000);
    ok('after Split delivery the focus is on that delivery\'s ⇄ again, not the page\'s body, and the split is stored',
      !after.open && after.onTheDelivery && Boolean(split), { ...after, deliveriesStored: split ? split.lines.length : 0 });
  } finally {
    await ctx.close();
  }
}

(async () => {
  let browser = null;
  try {
    browser = await chromium.launch({ executablePath: CHROME });
  } catch (e) {
    console.log('Chromium could not be started — skipping browser checks (' + String(e && e.message || e).split('\n')[0] + ')');
    server.close();
    await pool.end().catch(() => {});
    process.exit(0);
  }
  const started = Date.now();
  // Each scenario starts from the twelve orders as seeded: some store an
  // order, and a thirteenth would push PO-0385 onto a second page. One that
  // throws is reported, and the rest still run.
  const step = async (name, fn) => {
    try { await seed(); await fn(); }
    catch (e) { failed++; console.log(`  ✗ ${name} stopped: ` + String(e && e.stack || e).split('\n').slice(0, 3).join(' | ')); }
  };
  try {
    await step('the Vendor list', () => scanListWithItsBox(browser));
    console.log('\n[a press on the backdrop beside the scan sheet, with a list open]');
    await step('desktop', () => pressBesideTheSheet(browser, 'desktop', { viewport: { width: 1280, height: 900 } }, false));
    await step('phone', () => pressBesideTheSheet(browser, 'phone', { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 }, true));
    await step('tablet', () => pressBesideTheSheet(browser, 'tablet', { viewport: { width: 810, height: 1080 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }, true));
    console.log('\n[a failed Create order: its toast and "Try again"]');
    // A phone at the supply counter whose connection dropped.
    await step('phone', () => failedSave(browser, 'a 390x844 phone', { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 }, true, 'abort'));
    // A desktop whose save meets a 503 carrying the text the handler answers
    // when its write throws (api/purchase-orders.js's catch-all).
    await step('desktop', () => failedSave(browser, 'a 1280x720 window', { viewport: { width: 1280, height: 720 } }, false,
      { error: 'Could not save the purchase order. Try again.' }));
    await step('the refusal', () => refusalGoesWithTheList(browser));
    await step('the order table', () => toastOverTheTable(browser));
    await step('the scan sheet', () => scanSheetFocus(browser));
    await step('the attachments sheet', () => attachmentsFocus(browser));
    await step('the split dialog', () => splitDialogFocus(browser));
    console.log('');
    ok('(control) no page raised a script error', allErrors.length === 0, allErrors);
  } catch (e) {
    failed++;
    console.log('  ✗ crashed: ' + (e && e.stack || e));
  } finally {
    await browser.close().catch(() => {});
    server.close();
    await cleanUp().catch(e => console.log('  (clean-up failed: ' + e.message + ')'));
    await pool.end().catch(() => {});
    console.log(`\n(${Math.round((Date.now() - started) / 1000)}s)`);
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
  }
})();
