#!/usr/bin/env node
'use strict';
/**
 * Scan Receipt takes a PDF, in the Purchase Orders page (docs8 group H).
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-receipt-scan-pdf-browser.js
 *      (schema applied: auth-schema.sql then neon-schema.sql)
 *
 * purchase-orders.html in Chromium, served from this checkout, with its order
 * writes going to the real api/purchase-orders.js on this pool (as
 * test-po-central-sheets-browser.js does). The receipt reader is faked at the
 * network: no model is called; what the page sends it is recorded, and its
 * answer is scripted. File storage and the document endpoints are recorded
 * fakes, so what the one attach call carries can be checked byte for byte.
 *
 * Covers: choosing a PDF (the chip with its name, size and pages, Open the PDF
 * as an application/pdf blob in a new tab, the form filled, the words while it
 * reads), nothing written before Save, Save attaching the PDF itself under its
 * own name to the new delivery, a PDF dropped on Scan Receipt and on an
 * order's own Scan button, "Without the file" keeping the order alone, a PDF
 * over 3 MB never sent, a refusal that offers no second read and a failure
 * that does (and a second read refused in its turn offers no third), a photo
 * refused for this login's level offering no second read either, the
 * server's sentence shown as a sentence (never ".)."), the reader's note
 * shown as text, a server from before PDFs answered in plain words, the
 * pages with no text named, at most 400 supplier names sent with a PDF, an
 * HTML file named .pdf treated as a photo (nothing sent, nothing opened), a
 * photo still read as a photo, and the chip on a phone.
 *
 * The checks marked (control) pass on the page before this change too.
 *
 * Company DEMOPDFB, login demo.admin; every id starts "demopdfb-"; every row
 * stored under DEMOPDFB is deleted at the end. All names and figures are made
 * up (Acme Stone Co., Job 1001 Maple Park Fields).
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

process.env.JWT_SECRET = 'receipt-scan-pdf-browser-secret';
const pool = new Pool({ connectionString: URL_, max: 6 });
const makeSql = c => (strings, ...values) => {
  let text = '';
  strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
  return c.query(text, values).then(r => r.rows);
};
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') return { neon: () => makeSql(pool) };
  if (request === '@anthropic-ai/sdk') throw new Error('no model in this test');
  return origLoad.apply(this, arguments);
};
const jwt = require('jsonwebtoken');
const PDFLib = require(path.join(ROOT, 'vendor', 'pdf-lib.min.js'));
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

// ── The company, its login, and two orders ──────────────────────────────────
const CO = 'DEMOPDFB';
const USER = 'demo.admin';
const P = 'demopdfb-';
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

const CODES = [{ cost_code: 'Landscaping', sub_code: 'Stone', description: 'Stone base' }];
const CATALOG = {
  divisions: [{ division: 'turf', label: 'Turf Management', projects: [
    { id: 'j1001', name: 'Maple Park Fields', jobNumber: '1001', site: 'Maple Park', codes: CODES, done: false }] }],
  vendors: ['Acme Stone Co.', 'Northfield Builders Supply'].map(name => ({ name })),
  employees: [{ name: 'Sam Example' }],
  truncated: [],
};
const RECEIPT = { vendor: 'Acme Stone Co.', description: '57 stone', date: '2026-12-01', invoice_number: 'INV-1000',
  qty: 10, unit_cost: 30, tax_pct: 0, total: 300, confidence: 'high' };
const ORDERS = [1, 2].map(n => ({
  id: P + 'po' + n, po_number: 'PO-100' + n, title: 'Stone base, load ' + n, supplier: 'Acme Stone Co.', status: 'pending',
  notes: '', date_created: '2026-11-0' + n, project_id: 'j1001', cost_code: 'Landscaping', sub_code: 'Stone', origin: 'purchasing',
  created_at: `2026-11-0${n}T15:00:00.000Z`, created_by: USER,
  lines: [{ id: P + 'l' + n, invoice_num: 'INV-90' + n, date: '2026-11-0' + n, qty: '10', unit_cost: '30', tax: '', tax_pct: '',
    employee: '', po_row_id: null }],
}));
async function seed() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Receipt scan PDF browser', '{turf,purchase_orders}')", [CO]);
  const roles = { turf: 'admin' };
  const id = (await q("INSERT INTO users (username, company_code, password_hash, role, division_roles) VALUES ($1, $2, 'x', 'admin', $3) RETURNING id",
    [USER, CO, JSON.stringify(roles)]))[0].id;
  TOKEN = jwt.sign({ userId: id, username: USER, name: 'Demo Admin', companyCode: CO, role: 'admin', divisionRoles: roles }, process.env.JWT_SECRET);
  for (const po of ORDERS) {
    const r = await callApi('POST', '/api/purchase-orders?division=turf', { purchaseOrder: po });
    if (!r.body || !r.body.ok) throw new Error('seed failed: ' + r.statusCode + ' ' + JSON.stringify(r.body));
  }
}

// ── The files ───────────────────────────────────────────────────────────────
async function invoicePdf() {
  const doc = await PDFLib.PDFDocument.create();
  const font = await doc.embedFont(PDFLib.StandardFonts.Helvetica);
  const page = doc.addPage([612, 792]);
  ['Acme Stone Co.', 'Invoice INV-1000', 'Job 1001 Maple Park Fields', '57 stone  10 ton @ 30.00  300.00', 'Total 300.00']
    .forEach((l, i) => page.drawText(l, { x: 50, y: 740 - i * 16, size: 11, font }));
  return Buffer.from(await doc.save());
}
function receiptPng(w = 300, h = 450) {
  const crcT = [];
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crcT[n] = c >>> 0; }
  const crc = b => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8;
  const raw = Buffer.alloc((w + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw[y * (w + 1) + 1 + x] = (y % 30 < 5 && x > 20 && x < w - 20) ? 60 : 235;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const PHOTO = receiptPng();
const HTML_AS_PDF = Buffer.from('<!doctype html><html><body><script>window.opener && (window.opener.location = "about:blank")</script>Totally a receipt</body></html>');

// ── The page ────────────────────────────────────────────────────────────────
const server = http.createServer((req, res) => {
  const f = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : 'text/html' });
  res.end(fs.readFileSync(f));
});
const BASE = new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));

const allErrors = [];
/**
 * The page as a turf administrator. `net` records and scripts:
 *   scans     every request to the receipt reader (its parsed body)
 *   answer    what the reader says: { status, body } (default the receipt, read as text)
 *   hold      a promise the reader waits on before answering
 *   uploads   every PUT to file storage (its bytes and content type)
 *   tickets   every upload-ticket request (its body); `ticketFails` makes them a 400
 *   filed     every document registered (its body)
 *   writes    every order write
 */
async function openPage(browser, contextOptions) {
  const ctx = await browser.newContext(contextOptions);
  const page = await ctx.newPage();
  const errors = [], dialogs = [];
  const net = { scans: [], answer: null, hold: null, uploads: [], tickets: [], filed: [], writes: [], ticketFails: false };
  page.on('pageerror', e => { errors.push(e.message); allErrors.push(e.message); });
  page.on('dialog', d => { dialogs.push(d.type() + ': ' + d.message()); d.dismiss().catch(() => {}); });
  await page.addInitScript(({ co, user }) => {
    localStorage.setItem('fct_token', 'x.y.z');
    localStorage.setItem('fct_user', JSON.stringify({ id: 7, username: user, name: 'Demo Admin', companyCode: co,
      divisionRoles: { turf: 'admin' }, allowedDivisions: ['turf'] }));
    localStorage.setItem('fct_division', 'purchase_orders');
  }, { co: CO, user: USER });
  const base = await BASE;
  await page.route('**/upload/**', route => {
    const req = route.request();
    net.uploads.push({ bytes: req.postDataBuffer() || Buffer.alloc(0), type: req.headers()['content-type'] });
    return route.fulfill({ status: 200, body: '' }).catch(() => {});
  });
  await page.route('**/api/**', async route => {
    const req = route.request();
    const u = new URL(req.url());
    const p = u.pathname, m = req.method();
    let body = null;
    try { body = req.postData() ? JSON.parse(req.postData()) : null; } catch { body = null; }
    const send = (status, b) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    if (p === '/api/po-catalog') return send(200, CATALOG);
    if (p === '/api/purchase-orders') {
      if (u.searchParams.get('division') !== 'turf') return send(200, { purchaseOrders: [] });
      if (m !== 'GET') net.writes.push({ m, id: body && body.purchaseOrder && body.purchaseOrder.id });
      const r = await callApi(m, u.pathname + u.search, body);
      return send(r.statusCode, r.body);
    }
    if (p === '/api/ai/receipt-scan') {
      net.scans.push(body);
      if (net.hold) await net.hold;
      const a = net.answer || { status: 200, body: { receipt: RECEIPT, read: 'text', pages: 1 } };
      return send(a.status, a.body);
    }
    if (p === '/api/documents') {
      if (m === 'GET') return send(200, { counts: {}, documents: [] });
      if (m === 'PUT') return send(200, { folders: [{ id: 'f1', slug: 'purchase-orders' }] });
      if (m === 'POST') net.filed.push(body);
      return send(200, {});
    }
    if (p === '/api/document-upload-url') {
      if (m === 'POST') {
        net.tickets.push(body);
        if (net.ticketFails) return send(400, { error: 'Uploads are switched off in this test.' });
        const pdf = /\.pdf$/i.test((body && body.filename) || '');
        return send(200, { uploadUrl: base + '/upload/r', contentType: pdf ? 'application/pdf' : 'image/jpeg', storageKey: 'k-' + net.tickets.length,
          documentId: 'd-' + net.tickets.length, expiresIn: 900 });
      }
      return send(200, {});
    }
    return send(200, {});
  });
  await page.goto(base + '/purchase-orders.html');
  await page.waitForFunction(n => typeof purchaseOrders !== 'undefined' && purchaseOrders.length === n
    && typeof catalog !== 'undefined' && catalog && (catalog.vendors || []).length > 0
    && document.querySelectorAll('#po-body tr.po-head').length === n, ORDERS.length, { timeout: 15000 });
  await sleep(300);
  return { ctx, page, errors, dialogs, net };
}

/** Choose a file through Scan Receipt, as a tap and the phone's picker would. */
async function choose(page, file) {
  const chooser = page.waitForEvent('filechooser');
  await page.click('#scan-btn');
  await (await chooser).setFiles(file);
}
/** Drop a file on an element, as a file dragged from the desktop. */
const dropOn = (page, sel, file) => page.evaluate(({ sel, b64, name, type }) => {
  const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
  const dt = new DataTransfer();
  dt.items.add(new File([bytes], name, { type }));
  const el = document.querySelector(sel);
  const over = new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt });
  el.dispatchEvent(over);
  el.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
  return { overAllowed: over.defaultPrevented };
}, { sel, b64: file.buffer.toString('base64'), name: file.name, type: file.mimeType });

const sheet = page => page.evaluate(() => {
  const s = document.getElementById('scan-sheet');
  const open = document.getElementById('scan-backdrop').classList.contains('open');
  const a = document.getElementById('sc-open-pdf');
  const v = id => (document.getElementById(id) || {}).value;
  return {
    open, text: s ? s.innerText : '',
    chip: Boolean(s && s.querySelector('.scan-file')),
    name: ((s && s.querySelector('.scan-file-name')) || {}).textContent || null,
    meta: ((s && s.querySelector('.scan-file-meta')) || {}).textContent || null,
    img: Boolean(s && s.querySelector('img.receipt-preview')),
    link: a ? { href: a.getAttribute('href'), target: a.getAttribute('target'), rel: a.getAttribute('rel'), text: a.textContent } : null,
    reread: [...(s ? s.querySelectorAll('button') : [])].some(b => /Read (it|the photo) again/.test(b.textContent)),
    save: Boolean(document.getElementById('sc-save')),
    vendor: v('sc-vendor'), description: v('sc-title'), invoice: v('sc-invoice'), qty: v('sc-qty'), total: v('sc-total'),
  };
});
// Waits that do not throw: on the page before this change the PDF never gets
// this far, and each check below then fails on its own instead of the run
// stopping at the first.
const waitForm = page => page.waitForSelector('#sc-save', { timeout: 15000 }).then(() => true, () => false);
const waitText = (page, re) => page.waitForFunction(src => new RegExp(src).test((document.getElementById('scan-sheet') || {}).innerText || ''),
  re.source, { timeout: 15000 }).then(() => true, () => false);
const tap = (page, sel) => page.click(sel, { timeout: 5000 }).then(() => true, () => false);

let PDF = null;
const pdfFile = (name = 'Acme Stone Invoice 1000.pdf', buffer = PDF) => ({ name, mimeType: 'application/pdf', buffer });

// ── 1. Choosing a PDF, and Save ─────────────────────────────────────────────
async function chooseAndSave(browser) {
  console.log('\n[a PDF chosen through Scan Receipt, then saved]');
  const { ctx, page, net } = await openPage(browser, { viewport: { width: 1280, height: 900 } });
  try {
    const accept = await page.getAttribute('#receipt-capture', 'accept');
    ok('the picker offers PDFs as well as photos', accept === 'image/*,application/pdf,.pdf', accept);

    let release;
    net.hold = new Promise(r => { release = r; });
    await choose(page, pdfFile());
    await until(() => net.scans.length === 1);
    const waiting = await sheet(page);
    ok('while it reads: "Reading the PDF…", and the words say the file stays here, not that anything is saved',
      waiting.open && /Reading the PDF…/.test(waiting.text) && /The file stays here/.test(waiting.text) && !/saved/i.test(waiting.text),
      waiting.text);
    release();
    net.hold = null;
    await waitForm(page);

    const s = await sheet(page);
    const sent = net.scans[0] || {};
    ok('the reader is sent the PDF itself (pdfBase64, application/pdf) and the supplier names, and no photo',
      sent.pdfBase64 === PDF.toString('base64') && sent.mediaType === 'application/pdf' && !('imageBase64' in sent)
        && JSON.stringify(sent.vendors) === JSON.stringify(['Acme Stone Co.', 'Northfield Builders Supply']),
      Object.keys(sent));
    const kb = Math.max(1, Math.round(PDF.length / 1024)) + ' KB';
    ok('the sheet shows the PDF: its cleaned name, "PDF · ' + kb + ' · 1 page" (KB, never "0.0 MB"), and no photo preview',
      s.chip && s.name === 'Acme-Stone-Invoice-1000.pdf' && s.meta === 'PDF · ' + kb + ' · 1 page' && !s.img, s);
    ok('Open the PDF: a blob link, in a new tab, with noopener',
      s.link && /^blob:/.test(s.link.href) && s.link.target === '_blank' && s.link.rel === 'noopener' && s.link.text === 'Open the PDF', s.link);
    const blob = s.link && /^blob:/.test(s.link.href) ? await page.evaluate(h => fetch(h).then(r => r.arrayBuffer().then(b => ({ type: r.headers.get('content-type'), size: b.byteLength }))), s.link.href) : null;
    ok('  which holds the PDF\'s own bytes, typed application/pdf', blob && blob.type === 'application/pdf' && blob.size === PDF.length, blob);
    ok('the form is filled from the read, and says it was read from the PDF\'s text',
      s.vendor === RECEIPT.vendor && s.description === RECEIPT.description && s.invoice === RECEIPT.invoice_number
        && s.qty === '10' && s.total === '300' && /Read from the PDF's text: check it against the PDF\./.test(s.text), s);
    ok('the PDF read and the form up, nothing is written before Save: no order, no upload, no document',
      s.save && s.chip && net.scans.length === 1
        && net.writes.length === 0 && net.tickets.length === 0 && net.uploads.length === 0 && net.filed.length === 0,
      { save: s.save, chip: s.chip, writes: net.writes.length, tickets: net.tickets.length });

    await tap(page, '#sc-save');
    await until(async () => net.filed.length === 1 && !(await sheet(page)).open, 15000);
    const after = await sheet(page);
    const toast = await page.textContent('#toast');
    const mine = (await storedOrders()).filter(p => !ORDERS.some(o => o.id === p.id));
    const po = mine[0] || {};
    const line = (po.lines || [])[0] || {};
    ok('Save makes the order from the figures', mine.length === 1 && po.supplier === 'Acme Stone Co.' && line.invoice_num === 'INV-1000',
      mine.map(p => [p.po_number, p.supplier]));
    const t = net.tickets[0] || {}, up = net.uploads[0] || {}, f = net.filed[0] || {};
    ok('  and attaches the PDF: its name, its size, its bytes, as application/pdf',
      t.filename === 'Acme-Stone-Invoice-1000.pdf' && t.sizeBytes === PDF.length && Buffer.compare(up.bytes || Buffer.alloc(0), PDF) === 0
        && up.type === 'application/pdf' && f.filename === 'Acme-Stone-Invoice-1000.pdf', { ticket: t, type: up.type, filed: f.filename });
    ok('  on the delivery the scan made, as a scanned receipt', f.poId === po.id && f.poLineId === line.id && f.note === 'Scanned receipt',
      { filed: f, line: line.id });
    ok('  then the sheet closes with "with the receipt attached"', !after.open && /with the receipt attached/.test(toast), toast);
    ok('  and the PDF\'s link is let go', s.link && /^blob:/.test(s.link.href) && await page.evaluate(h => fetch(h).then(() => 'still', () => 'gone'), s.link.href) === 'gone');
  } finally {
    await ctx.close();
  }
}

// ── 2. Dropped on Scan Receipt, and on an order's own Scan ──────────────────
async function dropped(browser) {
  console.log('\n[a PDF dropped on a Scan button]');
  const { ctx, page, net } = await openPage(browser, { viewport: { width: 1280, height: 900 } });
  try {
    const d = await dropOn(page, '#scan-btn', pdfFile('Acme ticket.pdf'));
    await waitForm(page);
    const s = await sheet(page);
    ok('dropped on Scan Receipt: the drop is taken, the PDF read, and a new order offered',
      d.overAllowed && net.scans.length === 1 && net.scans[0].pdfBase64 === PDF.toString('base64') && s.chip
        && s.name === 'Acme-ticket.pdf' && /New purchase order/.test(s.text), { d, scans: net.scans.length, s: s.text.slice(0, 120) });
    await page.evaluate(() => closeScan());

    await page.evaluate(id => { expanded.add(id); render(); }, ORDERS[0].id);
    const sel = '#po-body button[title][ondrop*="' + ORDERS[0].id + '"]';
    const there = await page.waitForSelector(sel, { timeout: 8000 }).then(() => true, () => false);
    if (there) await dropOn(page, sel, pdfFile('Load two.pdf'));
    await waitForm(page);
    const s2 = await sheet(page);
    ok('dropped on an order\'s "Scan a receipt into this order": the PDF goes to that order',
      net.scans.length === 2 && /Add to PO-1001/.test(s2.text) && /From a receipt PDF\./.test(s2.text) && s2.name === 'Load-two.pdf', s2.text.slice(0, 160));
    ok('  and with both PDFs read, still nothing is written', net.scans.length === 2 && net.writes.length === 0 && net.tickets.length === 0);
  } finally {
    await ctx.close();
  }
}

// ── 3. The attach fails: "Without the file" ─────────────────────────────────
async function withoutTheFile(browser) {
  console.log('\n[the PDF does not attach: "Without the file"]');
  const { ctx, page, net } = await openPage(browser, { viewport: { width: 1280, height: 900 } });
  try {
    net.ticketFails = true;
    await choose(page, pdfFile());
    await waitForm(page);
    await tap(page, '#sc-save');
    await waitText(page, /did not attach/);
    const s = await sheet(page);
    const buttons = await page.$$eval('#scan-sheet .sheet-actions button', bs => bs.map(b => b.textContent));
    ok('the order is saved and the sheet says the PDF did not attach, showing the PDF (no Open link there)',
      /— the PDF did not attach/.test(s.text) && s.chip && !s.link && !s.img, s.text.slice(0, 200));
    ok('  offering "Without the file" and "Try the file again"', JSON.stringify(buttons) === JSON.stringify(['Without the file', 'Try the file again']), buttons);
    await tap(page, '#scan-sheet .sheet-actions button:has-text("Without the file")');
    await until(async () => !(await sheet(page)).open);
    const mine = (await storedOrders()).filter(p => !ORDERS.some(o => o.id === p.id));
    const toast = await page.textContent('#toast');
    ok('"Without the file" keeps the order alone, and nothing was filed', mine.length === 1 && net.filed.length === 0 && net.uploads.length === 0
      && /Order kept without the receipt/.test(toast), { orders: mine.length, filed: net.filed.length, toast });
  } finally {
    await ctx.close();
  }
}

// ── 4. Not read: too big, refused, failed ───────────────────────────────────
async function notRead(browser) {
  console.log('\n[a PDF Scan does not read]');
  const { ctx, page, net } = await openPage(browser, { viewport: { width: 1280, height: 900 } });
  try {
    const big = Buffer.concat([PDF, Buffer.alloc(Math.round(3.2 * 1048576) - PDF.length, 0x20)]);
    await choose(page, pdfFile('Big statement.pdf', big));
    await waitForm(page);
    let s = await sheet(page);
    ok('over 3 MB: never sent, said in plain words, the form open to type into with the PDF still there',
      net.scans.length === 0 && /This PDF is 3\.2 MB\. Scan reads PDFs up to 3 MB: type the figures in — the PDF still attaches/.test(s.text)
        && s.chip && s.save && !s.reread, { scans: net.scans.length, text: s.text.slice(0, 300) });
    await page.evaluate(() => closeScan());

    net.answer = { status: 429, body: { error: 'Scan has read 100 PDFs for you today. Type the figures in — the PDF still attaches.' } };
    await choose(page, pdfFile());
    await waitForm(page);
    s = await sheet(page);
    ok('the day\'s limit: the server\'s sentence, and no second read offered', /Scan has read 100 PDFs for you today/.test(s.text) && !s.reread && s.chip,
      s.text.slice(0, 300));
    await page.evaluate(() => closeScan());

    net.answer = { status: 503, body: { error: 'Scan could not read this PDF in time. Type the figures in — the PDF still attaches.' } };
    await choose(page, pdfFile());
    await waitForm(page);
    s = await sheet(page);
    ok('a read that failed: "Read it again" is offered', s.reread && /could not read this PDF in time/.test(s.text), s.text.slice(0, 300));
    net.answer = null;
    let release;
    net.hold = new Promise(r => { release = r; });
    const before = net.scans.length;
    await tap(page, '#scan-sheet button:has-text("Read it again")');
    await until(() => net.scans.length === before + 1);
    const again = await sheet(page);
    ok('  and reads the same PDF again: "Second attempt", the PDF sent, no photo',
      /Second attempt\./.test(again.text) && /Reading the PDF…/.test(again.text) && net.scans[before].pdfBase64 === PDF.toString('base64')
        && !('imageBase64' in net.scans[before]), again.text.slice(0, 200));
    release();
    net.hold = null;
    await waitForm(page);
    s = await sheet(page);
    ok('  then fills the form', s.vendor === RECEIPT.vendor && s.chip && net.writes.length === 0, s);
  } finally {
    await ctx.close();
  }
}

// ── 4b. What the sheet says when a read fails, or reads only text ───────────
async function sheetWords(browser) {
  console.log('\n[what the sheet says]');
  const { ctx, page, net } = await openPage(browser, { viewport: { width: 1280, height: 900 } });
  const fresh = async (file) => {
    await page.evaluate(() => closeScan());
    await choose(page, file || pdfFile());
    await waitForm(page);
    return sheet(page);
  };
  try {
    // A failure the reader may not repeat, then a refusal on the second read.
    net.answer = { status: 503, body: { error: 'Could not reach the reader just now. Try the PDF again, or type the figures in.' } };
    let s = await fresh();
    ok('a reader that could not be reached: "Read it again" offered', s.reread, s.text.slice(0, 300));
    net.answer = { status: 429, body: { error: 'Scan has read 100 PDFs for you today. Type the figures in — the PDF still attaches.' } };
    await tap(page, '#scan-sheet button:has-text("Read it again")');
    await waitText(page, /Scan has read 100 PDFs for you today/);
    s = await sheet(page);
    ok('…and when that second read is refused (the day\'s limit reached meanwhile), no third read is offered', !s.reread && s.chip && s.save, s.text.slice(0, 300));

    // The server's sentence is its own sentence: never ".)."
    net.answer = { status: 422, body: { error: 'This PDF has 6 pages. Scan reads up to 5 pages: type the figures in — the PDF still attaches.' } };
    s = await fresh();
    ok('a refusal reads as sentences: "Could not read the PDF automatically. This PDF has 6 pages. …", with no ".)." and no "Try again"',
      /Could not read the PDF automatically\. This PDF has 6 pages\. Scan reads up to 5 pages: type the figures in — the PDF still attaches\./.test(s.text)
        && !/\.\)/.test(s.text) && !/Try again/.test(s.text) && !s.reread, s.text.slice(0, 300));
    net.answer = { status: 422, body: { error: 'That PDF was too long to read in one go. Type the figures in — the PDF still attaches.' } };
    s = await fresh();
    ok('the PDF the model stopped on (now a 422): no second read', !s.reread && /too long to read in one go/.test(s.text), s.text.slice(0, 300));

    // A server from before PDFs (a deploy rolled back) asks for a photo.
    net.answer = { status: 400, body: { error: 'imageBase64 is required' } };
    s = await fresh();
    ok('a server that cannot read PDFs ("imageBase64 is required") is said in plain words, with the form open',
      /Scan cannot read PDFs just now\. Type the figures in — the PDF still attaches\./.test(s.text) && !/imageBase64/.test(s.text) && s.save && !s.reread,
      s.text.slice(0, 300));

    // The reader's note is shown as text, never as markup.
    net.answer = { status: 200, body: { receipt: Object.assign({}, RECEIPT, { notes: '<img src=x onerror="window.__noteRan=1">Total smudged' }), read: 'pdf', pages: 1 } };
    s = await fresh();
    const ran = await page.evaluate(() => ({ ran: window.__noteRan === 1, imgs: document.querySelectorAll('#scan-sheet .scan-status img').length }));
    ok('the reader\'s note is shown as text: "Reader\'s note: <img …>Total smudged", nothing in it runs',
      /Reader's note: <img src=x onerror="window\.__noteRan=1">Total smudged/.test(s.text) && !ran.ran && ran.imgs === 0, { ran, text: s.text.slice(0, 300) });
    ok('a PDF read whole: "Read from the PDF. Check the figures against it, then save."',
      /Read from the PDF\. Check the figures against it, then save\./.test(s.text), s.text.slice(0, 200));

    // Read as text, with pages that had none.
    net.answer = { status: 200, body: { receipt: RECEIPT, read: 'text', pages: 7, textless: [6, 7] } };
    s = await fresh();
    ok('a PDF read as its text names the pages with no text: "Pages 6 and 7 have little or no text, so Scan could not read them"',
      /Read from the PDF's text: check it against the PDF\./.test(s.text)
        && /Pages 6 and 7 have little or no text, so Scan could not read them: check them against the PDF\./.test(s.text)
        && /^PDF · \d+ KB · 7 pages$/.test(s.meta), { text: s.text.slice(0, 400), meta: s.meta });

    // A photo this login may no longer scan (its level lowered since the tab
    // signed in): the server's sentence, and no second read that would only
    // be refused again.
    net.answer = { status: 403, body: { error: 'Scanning receipts takes level 2 or above on a purchase-order list.' } };
    s = await fresh({ name: 'receipt.png', mimeType: 'image/png', buffer: PHOTO });
    ok('a photo refused for this login\'s level: the sentence, no "Read the photo again", no promise the photo attaches',
      /Could not read the receipt automatically\. Scanning receipts takes level 2 or above on a purchase-order list\./.test(s.text)
        && !s.reread && !/still gets attached/.test(s.text) && !/\.\)/.test(s.text), s.text.slice(0, 300));
    net.answer = { status: 503, body: { error: 'Could not reach the reader just now. Try the photo again, or type the figures in.' } };
    s = await fresh({ name: 'receipt.png', mimeType: 'image/png', buffer: PHOTO });
    ok('(control) a photo the reader could not be reached for: "Read the photo again" still offered', s.reread && s.img, s.text.slice(0, 300));
    net.answer = { status: 422, body: { error: 'That photo could not be processed. Take a picture of the receipt itself and try again.' } };
    s = await fresh({ name: 'receipt.png', mimeType: 'image/png', buffer: PHOTO });
    ok('a photo refused (422): no second read of the same photo, and the form still says the photo attaches',
      !s.reread && /Fill it in below — the photo still gets attached\./.test(s.text), s.text.slice(0, 300));
    net.answer = null;

    // At most 400 supplier names go with a PDF: what the endpoint reads, and
    // what the 4.5 MB request was measured with.
    const names = await page.evaluate(async () => {
      catalog.vendors = Array.from({ length: 450 }, (_, i) => ({ name: 'Made Up Supply ' + i }));
      const b = await pdfScanBody({ blob: new Blob(['%PDF-1.4'], { type: 'application/pdf' }) });
      return { n: b.vendors.length, first: b.vendors[0], last: b.vendors[b.vendors.length - 1] };
    });
    ok('a PDF is sent with at most 400 supplier names, the first 400', names.n === 400 && names.first === 'Made Up Supply 0' && names.last === 'Made Up Supply 399', names);
  } finally {
    await ctx.close();
  }
}

// ── 5. An HTML file named .pdf, and a photo ─────────────────────────────────
async function notAPdf(browser) {
  console.log('\n[a file is a PDF by its bytes, not its name]');
  const { ctx, page, net } = await openPage(browser, { viewport: { width: 1280, height: 900 } });
  try {
    await choose(page, { name: 'receipt.pdf', mimeType: 'application/pdf', buffer: HTML_AS_PDF });
    await waitText(page, /Could not read that photo/);
    const s = await sheet(page);
    ok('(control) an HTML file named receipt.pdf is not taken for a PDF: nothing sent, no PDF shown, no link, no new tab',
      net.scans.length === 0 && !s.chip && !s.link && ctx.pages().length === 1, { scans: net.scans.length, pages: ctx.pages().length, text: s.text.slice(0, 120) });
    await page.evaluate(() => closeScan());

    await choose(page, { name: 'receipt.png', mimeType: 'image/png', buffer: PHOTO });
    await waitForm(page);
    const p = await sheet(page);
    const sent = net.scans[0] || {};
    ok('(control) a photo is still read as a photo: imageBase64 (a JPEG), the preview, its own words',
      sent.imageBase64 && sent.mediaType === 'image/jpeg' && !('pdfBase64' in sent) && p.img && !p.chip
        && /Read from the photo\. Check the figures, then save\./.test(p.text), { keys: Object.keys(sent), text: p.text.slice(0, 160) });
  } finally {
    await ctx.close();
  }
}

// ── 6. On a phone ───────────────────────────────────────────────────────────
async function onAPhone(browser) {
  console.log('\n[the PDF on a phone]');
  const { ctx, page } = await openPage(browser, { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 });
  try {
    await choose(page, pdfFile('A very long supplier statement name for the Acme Stone Co yard delivery tickets December.pdf'));
    await waitForm(page);
    const m = await page.evaluate(() => {
      const chip = document.querySelector('#scan-sheet .scan-file');
      const a = document.getElementById('sc-open-pdf');
      if (!chip || !a) return { chip: Boolean(chip), link: Boolean(a) };
      const s = document.getElementById('scan-sheet');
      const c = chip.getBoundingClientRect(), b = a.getBoundingClientRect(), r = s.getBoundingClientRect();
      return { linkH: b.height, chipRight: c.right, sheetRight: r.right, linkRight: b.right, overflow: s.scrollWidth - s.clientWidth };
    });
    ok('Open the PDF is a full 44 px to tap, and the chip stays inside the sheet with a long name',
      m.linkH >= 44 && m.chipRight <= m.sheetRight + 0.5 && m.linkRight <= m.sheetRight + 0.5 && m.overflow <= 0, m);
  } finally {
    await ctx.close();
  }
}

(async () => {
  let browser;
  try {
    PDF = await invoicePdf();
    await seed();
    browser = await chromium.launch({ executablePath: CHROME });
  } catch (e) {
    console.log('Chromium could not be started — skipping browser checks (' + String(e && e.message || e).split('\n')[0] + ')');
    server.close();
    await cleanUp().catch(() => {});
    await pool.end().catch(() => {});
    process.exit(0);
  }
  const started = Date.now();
  const step = async (name, fn) => {
    try { await seed(); await fn(); }
    catch (e) { failed++; console.log('  ✗ ' + name + ' crashed: ' + (e && e.stack || e)); }
  };
  try {
    await step('choose and save', () => chooseAndSave(browser));
    await step('dropped', () => dropped(browser));
    await step('without the file', () => withoutTheFile(browser));
    await step('not read', () => notRead(browser));
    await step('sheet words', () => sheetWords(browser));
    await step('not a PDF', () => notAPdf(browser));
    await step('phone', () => onAPhone(browser));
    console.log('');
    ok('(control) no page raised a script error', allErrors.length === 0, allErrors);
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
