#!/usr/bin/env node
'use strict';
/**
 * A failed read of a job's daily rows is not the job's history: the purchase
 * order syncs, in a real browser, on Turf (tracker.html) and Paving
 * (paving.html), which run the same PO code.
 *
 * Run: node scripts/test-po-failed-read-browser.js
 *      (skips cleanly when playwright is not installed: npm i --no-save playwright;
 *       PW_CHROMIUM=/path/to/chrome points it at a different Chromium)
 *
 * A delivery on a purchase order is a row in its job's Daily Tracking. The
 * page reads the last 90 days of rows first and the older ones a moment later
 * (the backfill), so a delivery older than that can be missing when a PM edits
 * it on the Purchase Orders tab. The PO syncs (_syncPOLineToRow,
 * _syncPOHeaderToLines) then read the job's rows (?projectId=) before they
 * touch the row. When that read failed (drGetAll's `failed` mark, or a throw)
 * they took it as the job's whole history. The job was marked loaded
 * (_drFullLoaded) and was never read again. _syncPOLineToRow then built a
 * stand-in under the stored row's id, from defaultDailyRow's blanks and the
 * order's codes. The backfill's merge kept the stand-in, because it adds only
 * rows not in hand. The foreman's next edit to the row in Daily Tracking PUT
 * the stand-in whole, and the PUT is a full upsert (api/daily-rows.js). It
 * wrote blanks over the stored row's job class and installed quantity, and the
 * order's sub code over a supervisor's re-code.
 *
 * The book. Hempfield North was completed in 2025. It has a delivery on
 * PO-0007 dated 2025-06-10. The order's code is 200 / Sod, but a supervisor
 * re-coded the row to 200 / Topsoil; it is stored with job class Foreman and
 * installed quantity 40. California Sod is in progress, with a crew day
 * dated ten days ago.
 *
 * The fake API keeps the rows in the form the server stores them, and answers
 * as api/daily-rows.js does (its PUT is a full upsert). An order's save writes
 * the order's columns of the rows its edits touch, as writeTabRows in
 * api/lib/po-sync.js does, and leaves the rest of each row as stored.
 *
 * For each page:
 *
 *  1. The backfill and the job's own read answer 503. The PM changes the
 *     delivery's Qty to 42 on the Purchase Orders tab (click, type, Tab). The
 *     job is not marked loaded, and no row with the delivery's id is put in
 *     hand. Once the service answers, the backfill's next try brings the row
 *     as stored, with the order's 42. Later the foreman keys 45 into the row's
 *     Quantity in Daily Tracking. The PUT carries the stored row with the new
 *     quantity: job class Foreman and sub code Topsoil kept, on the server
 *     too.
 *  2. The same outage, and the PM first retitles the order. The header sync's
 *     failed read leaves the job unmarked as well, so the Qty edit after it
 *     reads the job's rows again and builds no stand-in. The row arrives with
 *     the backfill as stored, under the new title.
 *  3. (control) The backfill fails but the job's own read works. The row comes
 *     in with that read, the edit lands on it, the job is marked loaded, and
 *     the foreman's edit PUTs the stored row with the new quantity. This
 *     worked the same before the fix.
 */

const http = require('http');
const fs   = require('fs');
const path = require('path');

let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
// The server's own line math and keys (a delivery's cost with its tax).
const poSync = require('../api/lib/po-sync');

const ROOT   = path.resolve(__dirname, '..');
const CHROME = process.env.PW_CHROMIUM || '/opt/pw-browsers/chromium-1194/chrome-linux/chrome';

const server = http.createServer((req, res) => {
  const f = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  const ct = f.endsWith('.js') ? 'text/javascript' : f.endsWith('.css') ? 'text/css' : f.endsWith('.html') ? 'text/html' : 'application/octet-stream';
  res.writeHead(200, { 'Content-Type': ct });
  res.end(fs.readFileSync(f));
});
const BASE = new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));

let passed = 0, failed = 0;
const ok = (label, cond, detail) => {
  if (cond) { passed++; console.log('  ✓ ' + label); }
  else { failed++; console.log('  ✗ ' + label + (detail !== undefined && detail !== '' ? '  — ' + detail : '')); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
// Polls a condition. Other test runs share the machine, so waits are long.
async function until(fn, ms = 30000, step = 100) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try { if (await fn()) return true; } catch { /* the page is busy or navigating */ }
    await sleep(step);
  }
  return false;
}

const PAGES = [
  { file: 'tracker.html', division: 'turf',   lists: 'fct_lists',        index: 'fct_projects_index',        project: 'fct_project_' },
  { file: 'paving.html',  division: 'paving', lists: 'fct_paving_lists', index: 'fct_paving_projects_index', project: 'fct_paving_project_' },
];

// ── The book ────────────────────────────────────────────────────────────────
const isoDaysAgo = n => { const d = new Date(Date.now() - n * 86400000); return d.toISOString().slice(0, 10); };
const job = (id, name, status, start, end) => ({
  id, 'project-name': name, status, 'contract-value': '80000', 'start-date': start, 'end-date': end,
  bidItems: [{ id: 'b-' + id, cost_code: '200', sub_code: 'Sod', quantity: 1, unit_cost: 40000, unit: 'LS', change_orders: [] }],
});
const PROJECTS = [
  job('hn', 'Hempfield North', 'Complete', '2025-04-03', '2025-06-20'),
  job('cs', 'California Sod', 'In Progress', isoDaysAgo(40), isoDaysAgo(-150)),
];
const ROW_ID = 'row-old-1';
// The delivery's row as a supervisor left it: re-coded to Topsoil, with the
// job class and installed quantity of their own. None of these is the order's.
const OLD_ROW = { id: ROW_ID, _projectId: 'hn', date: '2025-06-10', field_type: 'Material', employee: '',
  cost_code: '200', sub_code: 'Topsoil', job_class: 'Foreman', rate: '', labor_hours: '', equipment: '',
  equip_unit_cost: '', equip_hours: '', material: 'Topsoil blend', supplier: 'Acme', po_num: 'PO-0007',
  units_purchased: '40', unit_cost: '25', material_cost: '1000', quantity: '40' };
const crew = (id, pid, date) => ({ id, _projectId: pid, date, field_type: 'Labor', employee: 'Crew',
  cost_code: '200', sub_code: 'Sod', job_class: 'Laborer', rate: '30', labor_hours: '8', quantity: '1' });
const ROWS = [OLD_ROW, crew('hn-crew-1', 'hn', '2025-05-20'), crew('cs-crew-1', 'cs', isoDaysAgo(10))];
const PO = { id: 'po1', po_number: 'PO-0007', title: 'Topsoil blend', supplier: 'Acme', project_id: 'hn',
  cost_code: '200', sub_code: 'Sod', status: 'pending', date_created: '2025-06-01',
  lines: [{ id: 'l1', po_row_id: ROW_ID, date: '2025-06-10', qty: '40', unit_cost: '25', tax_pct: '', tax: '',
            employee: '', invoice_num: 'INV-88' }] };

// ── The fake API ────────────────────────────────────────────────────────────
// A row as daily_tracking stores it (api/daily-rows.js): money and quantities
// NOT NULL DEFAULT 0, text NULL when blank, a date always. A GET answers with
// the page's form of it (dbRowToFrontend).
const NUM = ['rate', 'labor_hours', 'equip_unit_cost', 'equip_hours', 'units_purchased', 'unit_cost', 'material_cost', 'quantity'];
const TXT = ['field_type', 'employee', 'cost_code', 'sub_code', 'job_class', 'equipment', 'material', 'supplier', 'po_num'];
const num0 = v => { if (v === '' || v == null) return 0; const f = parseFloat(v); return isNaN(f) ? 0 : f; };
const TODAY = new Date().toISOString().slice(0, 10);
const toDb = (id, projectId, r, seq) => ({
  row_id: String(id), project_id: projectId, date: String(r.date || '').trim() || TODAY,
  ...Object.fromEntries(TXT.map(k => [k, r[k] || null])),
  ...Object.fromEntries(NUM.map(k => [k, num0(r[k])])),
  timesheet_entry_id: null, seq,
});
const toPage = d => ({
  id: d.row_id, _projectId: d.project_id, timesheet_entry_id: null, date: d.date,
  ...Object.fromEntries(TXT.map(k => [k, d[k] == null ? '' : String(d[k])])),
  ...Object.fromEntries(NUM.map(k => [k, String(d[k])])),
});

function newStore() {
  const S = {
    db: new Map(), seq: 0,
    blobs: Object.fromEntries(PROJECTS.map(p => [p.id, JSON.parse(JSON.stringify(p))])),
    pos: [JSON.parse(JSON.stringify(PO))], poAt: '2026-01-01T00:00:00.000Z',
    down: new Set(),                      // the reads that answer 503: 'full', 'job', 'recent'
    reads: { recent: 0, full: 0, job: 0 },
    fullOk: 0,                            // full reads answered with rows
    failedWarns: 0,                       // "[daily-rows] GET failed: 503" seen in the page
    rowPuts: [],                          // { id, row } as the page sent them
    poPuts: [],                           // what each order save said it changed
  };
  ROWS.forEach(r => S.db.set(r.id, toDb(r.id, r._projectId, r, ++S.seq)));
  return S;
}

// writeTabRows (api/lib/po-sync.js), for an order on one job. It writes what
// the tab's save changed to the rows, from the order as sent. A delivery whose
// figures changed gets the order's columns, and a row is created when absent.
// The order's title, supplier or number go to every row it raised. Its codes
// go only when the codes are what changed. The job class, the installed
// quantity and a supervisor's codes stay as stored.
function writeTabRows(S, po, headerKeys, lineKeys) {
  const h = new Set(headerKeys || []);
  const codes = h.has('cost_code') || h.has('sub_code');
  const named = h.has('title') || h.has('supplier') || h.has('po_number');
  for (const line of po.lines || []) {
    if (!line || !line.po_row_id || line.source === 'daily' || !po.project_id) continue;
    const keys = new Set((lineKeys && lineKeys[line.id]) || []);
    const figures = poSync.LINE_ROW_KEYS.some(k => keys.has(k));
    const id = String(line.po_row_id);
    const was = S.db.get(id);
    const own = was && was.project_id === po.project_id;
    const newCodes = codes ? { cost_code: po.cost_code || null, sub_code: po.sub_code || null } : {};
    if (figures && poSync.lineHasCost(line)) {
      const cols = { date: line.date || po.date_created || TODAY, employee: line.employee || null,
        material: po.title || null, supplier: po.supplier || null, po_num: po.po_number || null,
        units_purchased: num0(line.qty), unit_cost: poSync.lineUnitCostWithTax(line),
        material_cost: poSync.lineAmt(line) + poSync.lineTax(line) };
      if (own) Object.assign(was, cols, newCodes);
      else if (!was) S.db.set(id, { ...toDb(id, po.project_id, { field_type: 'Material', cost_code: po.cost_code, sub_code: po.sub_code }, ++S.seq), ...cols });
    } else if (figures) {
      if (own) Object.assign(was, { units_purchased: 0, unit_cost: 0, material_cost: 0, date: line.date || was.date, employee: line.employee || null });
    } else if ((codes || named) && own) {
      Object.assign(was, { material: po.title || null, supplier: po.supplier || null, po_num: po.po_number || null }, newCodes);
    }
  }
}

async function handle(route, cfg, S) {
  const req = route.request();
  const u = new URL(req.url());
  const p = u.pathname, m = req.method();
  const json = (b, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
  let body = null;
  try { body = req.postData() ? JSON.parse(req.postData()) : null; } catch { body = null; }

  if (p === '/api/daily-rows') {
    if (m === 'GET') {
      if (u.searchParams.get('trucking')) return json({ rows: [], hasMore: false });
      const since = u.searchParams.get('since') || '';
      const pid = u.searchParams.get('projectId') || '';
      const limit = Math.min(Math.max(parseInt(u.searchParams.get('limit'), 10) || 10000, 1), 50000);
      const offset = Math.max(parseInt(u.searchParams.get('offset'), 10) || 0, 0);
      const kind = pid ? 'job' : since ? 'recent' : 'full';
      S.reads[kind]++;
      if (S.down.has(kind)) return json({ error: 'Service unavailable' }, 503);
      let rows = [...S.db.values()];
      if (pid) rows = rows.filter(r => r.project_id === pid);
      if (since) rows = rows.filter(r => r.date >= since);
      // ORDER BY [project_id,] date, created_at — as the server's queries do.
      rows.sort((a, b) => (pid ? 0 : String(a.project_id).localeCompare(String(b.project_id)))
        || a.date.localeCompare(b.date) || a.seq - b.seq);
      const pg = rows.slice(offset, offset + limit);
      if (kind === 'full') S.fullOk++;
      return json({ rows: pg.map(toPage), hasMore: pg.length === limit });
    }
    if (m === 'POST') {
      // INSERT … ON CONFLICT (row_id) DO NOTHING
      const list = (body && (body.rows || (body.row ? [body.row] : []))) || [];
      list.forEach(r => { const id = String(r.id); if (!S.db.has(id)) S.db.set(id, toDb(id, body.projectId, r, ++S.seq)); });
      return json({ ok: true, inserted: list.length, skipped: 0 });
    }
    if (m === 'PUT') {
      const id = String(u.searchParams.get('id') || '');
      const row = body && body.row;
      if (!id || !row) return json({ error: 'id and row required' }, 400);
      S.rowPuts.push({ id, row: JSON.parse(JSON.stringify(row)) });
      const was = S.db.get(id);
      // With a projectId: INSERT … ON CONFLICT (row_id) DO UPDATE SET every
      // column but the job. Without: UPDATE every column of a row that exists.
      if (body.projectId || was) S.db.set(id, toDb(id, was ? was.project_id : body.projectId, row, was ? was.seq : ++S.seq));
      return json({ ok: true });
    }
    if (m === 'DELETE') { S.db.delete(String(u.searchParams.get('id') || '')); return json({ ok: true }); }
    return json({ ok: true });
  }
  if (p === '/api/purchase-orders') {
    if (m === 'GET') return json({ purchaseOrders: JSON.parse(JSON.stringify(S.pos)), updatedAt: S.poAt });
    if (m === 'PUT' && body && Array.isArray(body.purchaseOrders)) {
      S.pos = JSON.parse(JSON.stringify(body.purchaseOrders));
      S.poAt = new Date(Date.parse(S.poAt) + 1000).toISOString();
      const fields = body.editedFields || {}, lines = body.editedLineFields || {};
      S.pos.forEach(po => { if (po && (fields[po.id] || lines[po.id])) writeTabRows(S, po, fields[po.id], lines[po.id]); });
      S.poPuts.push({ fields, lines });
      // A current server's answer: the orders that came out different (none).
      return json({ ok: true, updatedAt: S.poAt, merged: 0, mergedOrders: 0, mergedLines: 0, mergedLinks: 0,
        mergedFields: 0, mergedLineFigures: 0, derived: [], orders: [] });
    }
    return json({ ok: true, changed: 0 });  // the reconcile POST: nothing to record
  }
  if (p === '/api/deadlines') return json(m === 'GET' ? { deadlines: [] } : { ok: true });
  if (p === '/api/board') return json(m === 'GET' ? { posts: [] } : { ok: true });
  if (p === '/api/data/_batch') {
    const keys = (u.searchParams.get('keys') || '').split(',');
    const values = {};
    keys.forEach(k => {
      if (k.startsWith(cfg.project) && S.blobs[k.slice(cfg.project.length)]) values[k] = JSON.parse(JSON.stringify(S.blobs[k.slice(cfg.project.length)]));
    });
    if (keys.includes(cfg.lists)) values[cfg.lists] = { equipment: [], employees: [{ name: 'Crew' }], suppliers: [{ name: 'Acme' }] };
    return json({ values });
  }
  if (p === '/api/data/_keys') return json({ ids: Object.keys(S.blobs) });
  if (p === '/api/data/' + cfg.index) {
    if (m === 'PUT') return json({ ok: true });
    return json({ value: { ids: PROJECTS.map(x => x.id), _ts: 7000 } });
  }
  if (p.startsWith('/api/data/')) {
    const key = decodeURIComponent(p.slice('/api/data/'.length));
    const id = key.startsWith(cfg.project) ? key.slice(cfg.project.length) : null;
    if (m === 'PUT') { if (id && body && body.value) S.blobs[id] = body.value; return json({ ok: true }); }
    return json({ value: id && S.blobs[id] ? S.blobs[id] : null });
  }
  return json({});
}

// ── The page ────────────────────────────────────────────────────────────────
async function openPage(browser, cfg, down) {
  const S = newStore();
  down.forEach(k => S.down.add(k));
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 950 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.dismiss().catch(() => {}));
  // drGetAll's own word that a read failed — what a sync's await comes back to.
  page.on('console', msg => { if (msg.type() === 'warning' && /\[daily-rows\] GET failed: 503/.test(msg.text())) S.failedWarns++; });
  await page.addInitScript(({ division }) => {
    try {
      localStorage.setItem('fct_token', 'a.b.c');
      localStorage.setItem('fct_user', JSON.stringify({ id: 9, username: 'pm', role: 'admin', companyCode: 'POFR',
        isPlatformAdmin: true, allowedDivisions: ['turf', 'paving', 'kiewit'] }));
      localStorage.setItem('fct_division', division);
      ['turf', 'paving', 'kiewit', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    } catch { /* no storage */ }
  }, { division: cfg.division });
  await page.route('**/api/**', route => handle(route, cfg, S));
  await page.goto((await BASE) + '/' + cfg.file);
  await page.waitForFunction(() => typeof projectsList !== 'undefined' && projectsList.length === 2,
    null, { timeout: 60000, polling: 100 });
  return { ctx, page, errors, S };
}

// The job, and the delivery's row as the page holds it.
const inHand = page => page.evaluate(id => {
  const p = projectsList.find(x => x.id === 'hn');
  return {
    full: p._drFullLoaded === true,
    rows: p.dailyRows.filter(r => String(r.id) === id).map(r => ({ cc: r.cost_code, sub: r.sub_code, cls: r.job_class,
      qty: String(r.quantity), units: String(r.units_purchased), mat: r.material })),
  };
}, ROW_ID);
const stored = S => { const d = S.db.get(ROW_ID); return d && { cc: d.cost_code, sub: d.sub_code, cls: d.job_class, qty: d.quantity, units: d.units_purchased, mat: d.material, cost: d.material_cost }; };
const isStored = (r, title) => Boolean(r) && r.cc === '200' && r.sub === 'Topsoil' && r.cls === 'Foreman'
  && String(r.qty) === '40' && String(r.units) === '42' && r.mat === title;
const J = v => JSON.stringify(v);

async function bootFailed(page) {
  // The backfill's first try, about 2 s after the jobs load, fails.
  await page.waitForFunction(() => _drBackfillFailed === true, null, { timeout: 60000, polling: 100 });
}

async function openOrder(page) {
  await page.locator('.tab-btn[data-tab="po"]').click();
  await page.waitForFunction(() => { const r = document.getElementById('po-root'); return Boolean(r && /PO-0007/.test(r.textContent)); },
    null, { timeout: 30000, polling: 100 });
  if (!(await page.locator('#po-lines-po1').isVisible().catch(() => false))) await page.locator('#po-arrow-po1').click();
  await page.locator('#po-lines-po1').waitFor({ state: 'visible', timeout: 15000 });
}

async function typeInto(box, value) {
  await box.scrollIntoViewIfNeeded();
  await box.click();
  await box.fill(value);
  await box.press('Tab');
}

// An edit on the PO tab that may read the job's rows: what it read, and
// whether that read came back failed, once the order's save is stored.
async function poEdit(o, box, value, { expectRead = true } = {}) {
  const { S } = o;
  const reads = S.reads.job, warns = S.failedWarns, saves = S.poPuts.length;
  await typeInto(box, value);
  const asked = await until(() => S.reads.job > reads, expectRead ? 20000 : 6000);
  // The answer reached the sync: drGetAll warns before it returns.
  const failedBack = asked && S.down.has('job') ? await until(() => S.failedWarns > warns, 20000) : false;
  const saved = await until(() => S.poPuts.length > saves, 20000);
  return { asked, failedBack, saved };
}

// The service answers again: wait for the backfill's next try to land.
async function serviceBack(o) {
  const { page, S } = o;
  S.down.clear();
  const fullOk = S.fullOk;
  return until(async () => S.fullOk > fullOk
    && await page.evaluate(() => !_drBackfillFailed && projectsList.every(p => _drHistoryIn(p))), 120000, 250);
}

// The foreman opens the job's Daily Tracking and keys a quantity into the row.
async function foremanKeys(o, qty) {
  const { page, S } = o;
  await page.locator('.tab-btn[data-tab="info"]').click();
  await page.waitForSelector('#pcard-hn', { timeout: 30000 });
  const btn = page.locator('#pcard-hn button:has-text("Daily Tracking")');
  await btn.scrollIntoViewIfNeeded();
  await btn.click();
  await page.waitForSelector('#daily-fullscreen', { state: 'visible', timeout: 20000 });
  const i = await page.evaluate(id => projectsList.find(x => x.id === 'hn').dailyRows.findIndex(r => String(r.id) === id), ROW_ID);
  if (i < 0) return { i, shown: null, puts: [] };
  const box = page.locator(`#daily-fullscreen input[data-proj="hn"][data-i="${i}"][data-f="quantity"]`);
  const shown = await box.inputValue();
  const before = S.rowPuts.length;
  await typeInto(box, qty);
  await until(() => S.rowPuts.slice(before).some(x => x.id === ROW_ID && String(x.row.quantity) === qty), 20000);
  // Any write still owed for the row goes out too (the debounce).
  await until(() => page.evaluate(() => Object.keys(_drSaveTimers).length === 0), 10000);
  return { i, shown, puts: S.rowPuts.slice(before).filter(x => x.id === ROW_ID).map(x => x.row) };
}
const putKeeps = (row, qty) => row && String(row.quantity) === qty && row.job_class === 'Foreman'
  && row.cost_code === '200' && row.sub_code === 'Topsoil' && String(row.units_purchased) === '42';
const pickPut = r => r && { qty: r.quantity, cls: r.job_class, cc: r.cost_code, sub: r.sub_code, units: r.units_purchased };

// ── 1. The backfill and the job's own read fail; the PM corrects the Qty ──
async function lineSyncOutage(browser, cfg) {
  console.log(`\n[${cfg.file}] the backfill and the job's own read answer 503; the PM corrects a 2025 delivery's Qty`);
  const o = await openPage(browser, cfg, ['full', 'job']);
  const { page, S } = o;
  try {
    await bootFailed(page);
    const pre = await inHand(page);
    ok('(control) the backfill failed, and the 2025 delivery is not in hand yet', !pre.full && !pre.rows.length, J(pre));

    await openOrder(page);
    const ed = await poEdit(o, page.locator('#po-lines-po1 input[data-line-id="l1"][data-line-field="qty"]'), '42');
    ok('(control) the Qty edit asked for the job\'s rows, and that read failed', ed.asked && ed.failedBack, J(ed));
    const mid = await inHand(page);
    console.log('    after the edit:', J(mid));
    ok('the failed read is not taken as the job\'s whole history (_drFullLoaded stays off)', !mid.full, J(mid));
    ok('no row is put in hand under the delivery\'s id (no stand-in with the order\'s codes and blanks)', !mid.rows.length, J(mid.rows));
    ok('(control) the order\'s save wrote the 42 to the stored row, and its codes, job class and quantity stayed',
      ed.saved && isStored(stored(S), 'Topsoil blend'), J(stored(S)));

    const landed = await serviceBack(o);
    ok('(control) once the service answers, the backfill\'s next try lands', landed);
    const after = await inHand(page);
    console.log('    once the backfill landed:', J(after.rows));
    ok('the backfill brings the row as stored: 200 / Topsoil, job class Foreman, quantity 40, the order\'s 42',
      after.rows.length === 1 && isStored(after.rows[0], 'Topsoil blend'), J(after.rows));

    const fk = await foremanKeys(o, '45');
    ok('(control) the row is in the job\'s Daily Tracking', fk.i >= 0, J(fk));
    ok('Daily Tracking shows the row\'s installed quantity, 40 (not a blank)', fk.shown === '40', J(fk.shown));
    ok('the foreman\'s edit PUTs the stored row with the new quantity: job class Foreman, 200 / Topsoil, the order\'s 42',
      fk.puts.length > 0 && fk.puts.every(r => putKeeps(r, '45')), J(fk.puts.map(pickPut)));
    const s = stored(S);
    ok('and the server keeps them: quantity 45, Foreman, 200 / Topsoil, 42 purchased',
      s && s.qty === 45 && s.cls === 'Foreman' && s.cc === '200' && s.sub === 'Topsoil' && s.units === 42, J(s));
    ok('(control) no page errors', !o.errors.length, o.errors.join(' | '));
  } finally { await o.ctx.close(); }
}

// ── 2. The same outage; the PM retitles the order first ─────────────────────
async function headerSyncOutage(browser, cfg) {
  console.log(`\n[${cfg.file}] the same outage; the PM retitles the order, then corrects the Qty`);
  const o = await openPage(browser, cfg, ['full', 'job']);
  const { page, S } = o;
  const TITLE = 'Topsoil blend, screened';
  try {
    await bootFailed(page);
    await openOrder(page);
    const ed = await poEdit(o, page.locator('#po-root input[data-po-id="po1"][data-po-field="title"]'), TITLE);
    ok('(control) the retitle asked for the job\'s rows, and that read failed', ed.asked && ed.failedBack, J(ed));
    const mid = await inHand(page);
    console.log('    after the retitle:', J(mid));
    ok('the header sync\'s failed read leaves the job unmarked (_drFullLoaded off)', !mid.full, J(mid));
    ok('(control) the header sync puts no row in hand', !mid.rows.length, J(mid.rows));
    const s1 = stored(S);
    ok('(control) the order\'s save carried the new title to the stored row; codes, job class and quantity stayed',
      ed.saved && s1 && s1.mat === TITLE && s1.cc === '200' && s1.sub === 'Topsoil' && s1.cls === 'Foreman' && s1.qty === 40, J(s1));

    const ed2 = await poEdit(o, page.locator('#po-lines-po1 input[data-line-id="l1"][data-line-field="qty"]'), '42', { expectRead: false });
    ok('a Qty edit after it reads the job\'s rows again (the job was not marked loaded)', ed2.asked, J(ed2));
    const mid2 = await inHand(page);
    console.log('    after the Qty edit:', J(mid2));
    ok('and, that read failing too, puts no row in hand', !mid2.rows.length && !mid2.full, J(mid2));

    const landed = await serviceBack(o);
    ok('(control) once the service answers, the backfill lands', landed);
    const after = await inHand(page);
    console.log('    once the backfill landed:', J(after.rows));
    ok('the row arrives with the backfill as stored, under the new title: 200 / Topsoil, Foreman, quantity 40, 42 purchased',
      after.rows.length === 1 && isStored(after.rows[0], TITLE), J(after.rows));
    ok('(control) no page errors', !o.errors.length, o.errors.join(' | '));
  } finally { await o.ctx.close(); }
}

// ── 3. (control) The backfill fails, the job's own read works ───────────────
async function jobReadWorks(browser, cfg) {
  console.log(`\n[${cfg.file}] (control) the backfill fails, the job's own read works`);
  const o = await openPage(browser, cfg, ['full']);
  const { page, S } = o;
  try {
    await bootFailed(page);
    await openOrder(page);
    const ed = await poEdit(o, page.locator('#po-lines-po1 input[data-line-id="l1"][data-line-field="qty"]'), '42');
    const came = await until(async () => (await inHand(page)).rows.length > 0, 20000);
    ok('(control) the Qty edit\'s read of the job brings the row in', ed.asked && came, J(ed));
    const mid = await inHand(page);
    console.log('    after the edit:', J(mid));
    ok('(control) the row in hand keeps 200 / Topsoil, Foreman and quantity 40, and shows the order\'s 42',
      mid.rows.length === 1 && isStored(mid.rows[0], 'Topsoil blend'), J(mid.rows));
    ok('(control) and the job is marked loaded (_drFullLoaded)', mid.full, J(mid));
    ok('(control) the order\'s save wrote the 42 to the stored row', ed.saved && isStored(stored(S), 'Topsoil blend'), J(stored(S)));

    const fk = await foremanKeys(o, '45');
    ok('(control) the foreman\'s edit PUTs the stored row with the new quantity: Foreman, 200 / Topsoil, 42 kept',
      fk.puts.length > 0 && fk.puts.every(r => putKeeps(r, '45')), J(fk.puts.map(pickPut)));
    const s = stored(S);
    ok('(control) and the server keeps them',
      s && s.qty === 45 && s.cls === 'Foreman' && s.cc === '200' && s.sub === 'Topsoil' && s.units === 42, J(s));
    ok('(control) no page errors', !o.errors.length, o.errors.join(' | '));
  } finally { await o.ctx.close(); }
}

(async () => {
  const browser = await chromium.launch(fs.existsSync(CHROME) ? { executablePath: CHROME } : {});
  try {
    for (const cfg of PAGES) {
      for (const run of [lineSyncOutage, headerSyncOutage, jobReadWorks]) {
        try { await run(browser, cfg); }
        catch (e) { ok(`${cfg.file}: ${run.name} ran to the end`, false, e && e.message); }
      }
    }
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
