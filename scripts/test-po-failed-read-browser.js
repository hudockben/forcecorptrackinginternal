#!/usr/bin/env node
'use strict';
/**
 * A failed read of a job's daily rows is not the job's history: the purchase
 * order syncs, in a real browser, on Turf (tracker.html) and Paving
 * (paving.html), which run the same PO code. And a job's rows read while an
 * order's save was owed follow that order once the save lands.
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
 * The same mark came back two more ways. Saved with the job's record
 * (_projBlob), it was read back on the next load before anything had been read,
 * and a read that stopped at a page (hasMore: a job with more rows than one
 * answer holds) was taken as the whole history too.
 *
 * And a row read while an order's save was owed (by the backfill, or the job's
 * Reload in Daily Tracking) held the figures that save replaced: the save
 * landed "stored as sent", nothing brought its figures to the row in hand, and
 * the next edit of the row in Daily Tracking PUT the old figures back over the
 * row and, through the server's row-to-order sync, over the order.
 *
 * The book. Hempfield North was completed in 2025. It has a delivery on
 * PO-0007 dated 2025-06-10. The order's code is 200 / Sod, but a supervisor
 * re-coded the row to 200 / Topsoil; it is stored with job class Foreman and
 * installed quantity 40, and 40 purchased at $25 ($1,000). California Sod is
 * in progress, with a crew day dated ten days ago.
 *
 * The fake API keeps the rows in the form the server stores them, and answers
 * as api/daily-rows.js does (its PUT is a full upsert, and carries the row's
 * figures to the order delivery that raised it: applyRowsToOrders in
 * api/lib/po-sync.js, the server's own code, run here; the PUT answers with
 * the orders it changed). An order's save writes the order's columns of the
 * rows its edits touch, as writeTabRows in api/lib/po-sync.js does, and leaves
 * the rest of each row as stored; it answers as a current server does, with
 * the orders that came out different from what was sent (none here). The
 * reads and the order's save can each be made to answer 503.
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
 *  4. The job's reads and the order's save all answer 503. The PM changes the
 *     Qty to 42. The reads come back first: the backfill brings the row as
 *     stored, 40 at $1,000, the save not having landed. Then the save lands
 *     (the page sends the save it owes when its connection blinks back, its
 *     'online' handler; the minute's poll sends it as well): the server
 *     writes 42 / $1,050 to the row. The row in hand follows the order:
 *     42 / $1,050, and Daily Tracking shows it. The foreman's later edit of
 *     the row PUTs 42 / $1,050, job class Foreman and 200 / Topsoil kept, so
 *     the order keeps the PM's 42.
 *  5. The reads work; only the order's save answers 503. The PM changes the
 *     Qty to 42 (the row in hand shows it at once). In Daily Tracking the
 *     job's Reload, pressed while the save is owed, brings the row back as
 *     stored: 40. Then the save lands: the row in hand and Daily Tracking
 *     follow to 42 / $1,050, the foreman's edit PUTs 42, and the order keeps
 *     it.
 *  6. Hempfield North's record is stored with the mark (_drFullLoaded: true),
 *     as pages before this one saved it, and the backfill and the job's read
 *     answer 503. After boot the job is not marked, so the PM's Qty edit reads
 *     the job's rows and builds no stand-in; the backfill brings the row as
 *     stored once the service answers. Then an edit of the job's record (its
 *     Job Number) saves it without the mark, here and in this browser's copy.
 *  7. The job has more rows than one answer holds: 10,000 crew days before the
 *     delivery. The backfill answers 503; the job's own read answers its first
 *     page, with hasMore. The job is not marked, no stand-in is built under the
 *     delivery's id (its row is on the server, past that page), and the
 *     backfill brings the row as stored once the service answers.
 */

const http = require('http');
const fs   = require('fs');
const path = require('path');

let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
// The server's own line math and keys (a delivery's cost with its tax), and
// its row-to-order sync.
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
// A full page of the server's answer (api/daily-rows.js: LIMIT 10000).
const PAGE_ROWS = 10000;
// Crew days on Hempfield North before the delivery, enough to fill that page.
const MANY = Array.from({ length: PAGE_ROWS }, (_, i) =>
  crew('hn-day-' + i, 'hn', new Date(Date.UTC(2025, 3, 3) + (i % 60) * 86400000).toISOString().slice(0, 10)));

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

// `opts.mark`: Hempfield North's record stored with _drFullLoaded, as pages
// before this one saved it. `opts.rows`: more rows on the server.
function newStore(opts = {}) {
  const S = {
    db: new Map(), seq: 0,
    blobs: Object.fromEntries(PROJECTS.map(p => [p.id, JSON.parse(JSON.stringify(p))])),
    pos: [JSON.parse(JSON.stringify(PO))], poAt: '2026-01-01T00:00:00.000Z',
    down: new Set(),                      // what answers 503: the reads 'full', 'job', 'recent'; 'poPut', the order's save
    reads: { recent: 0, full: 0, job: 0 },
    jobAnswers: [],                       // each job read answered: { rows, hasMore }
    fullOk: 0,                            // full reads answered with rows
    failedWarns: 0,                       // "[daily-rows] GET failed: 503" seen in the page
    rowPuts: [],                          // { id, row } as the page sent them
    poTries: 0,                           // order saves received, stored or not
    poPuts: [],                           // what each order save that was stored said it changed
    blobPuts: [],                         // job records saved: { id, value }
  };
  if (opts.mark) S.blobs.hn._drFullLoaded = true;
  ROWS.concat(opts.rows || []).forEach(r => S.db.set(r.id, toDb(r.id, r._projectId, r, ++S.seq)));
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
      const limit = Math.min(Math.max(parseInt(u.searchParams.get('limit'), 10) || PAGE_ROWS, 1), 50000);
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
      if (kind === 'job') S.jobAnswers.push({ rows: pg.length, hasMore: pg.length === limit });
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
      const namesPO = v => String(v == null ? '' : v).trim() !== '';
      const named = namesPO(was && was.po_num) || namesPO(row.po_num);
      // With a projectId: INSERT … ON CONFLICT (row_id) DO UPDATE SET every
      // column but the job. Without: UPDATE every column of a row that exists.
      if (body.projectId || was) S.db.set(id, toDb(id, was ? was.project_id : body.projectId, row, was ? was.seq : ++S.seq));
      // The orders follow the row (syncOrders → applyRowsToOrders): a delivery
      // an order raised takes the row's figures, date and employee. The answer
      // carries the orders that changed, and the list's version.
      if (named && S.db.has(id)) {
        const changed = poSync.applyRowsToOrders(S.pos, new Map([[id, S.db.get(id)]]), [id]);
        if (changed.size) {
          S.poAt = new Date(Date.parse(S.poAt) + 1000).toISOString();
          return json({ ok: true, po: { orders: JSON.parse(JSON.stringify(S.pos.filter(po => changed.has(po.id)))), updatedAt: S.poAt } });
        }
      }
      return json({ ok: true });
    }
    if (m === 'DELETE') { S.db.delete(String(u.searchParams.get('id') || '')); return json({ ok: true }); }
    return json({ ok: true });
  }
  if (p === '/api/purchase-orders') {
    if (m === 'GET') return json({ purchaseOrders: JSON.parse(JSON.stringify(S.pos)), updatedAt: S.poAt });
    if (m === 'PUT' && body && Array.isArray(body.purchaseOrders)) {
      S.poTries++;
      if (S.down.has('poPut')) return json({ error: 'Service unavailable' }, 503);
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
    if (m === 'PUT') {
      if (id && body && body.value) {
        S.blobs[id] = body.value;
        S.blobPuts.push({ id, value: JSON.parse(JSON.stringify(body.value)) });
      }
      return json({ ok: true });
    }
    return json({ value: id && S.blobs[id] ? S.blobs[id] : null });
  }
  return json({});
}

// ── The page ────────────────────────────────────────────────────────────────
async function openPage(browser, cfg, down, opts) {
  const S = newStore(opts);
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
    count: p.dailyRows.length,
    rows: p.dailyRows.filter(r => String(r.id) === id).map(r => ({ cc: r.cost_code, sub: r.sub_code, cls: r.job_class,
      qty: String(r.quantity), units: String(r.units_purchased), mat: r.material, cost: String(r.material_cost) })),
  };
}, ROW_ID);
const stored = S => { const d = S.db.get(ROW_ID); return d && { cc: d.cost_code, sub: d.sub_code, cls: d.job_class, qty: d.quantity, units: d.units_purchased, mat: d.material, cost: d.material_cost }; };
const isStored = (r, title) => Boolean(r) && r.cc === '200' && r.sub === 'Topsoil' && r.cls === 'Foreman'
  && String(r.qty) === '40' && String(r.units) === '42' && r.mat === title;
// The order's delivery as the server holds it.
const storedLine = S => { const po = S.pos.find(x => x && x.id === 'po1'); const l = po && (po.lines || []).find(x => x && x.id === 'l1'); return l ? { qty: l.qty, unit_cost: l.unit_cost } : null; };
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
const qtyBox = page => page.locator('#po-lines-po1 input[data-line-id="l1"][data-line-field="qty"]');

async function typeInto(box, value) {
  await box.scrollIntoViewIfNeeded();
  await box.click();
  await box.fill(value);
  await box.press('Tab');
}

// An edit on the PO tab that may read the job's rows: what it read, and
// whether that read came back failed, once the order's save is stored — or,
// with the save answering 503, once it has been tried and is owed.
async function poEdit(o, box, value, { expectRead = true } = {}) {
  const { S, page } = o;
  const reads = S.reads.job, warns = S.failedWarns, saves = S.poPuts.length, tries = S.poTries;
  await typeInto(box, value);
  const asked = await until(() => S.reads.job > reads, expectRead ? 20000 : 6000);
  // The answer reached the sync: drGetAll warns before it returns.
  const failedBack = asked && S.down.has('job') ? await until(() => S.failedWarns > warns, 20000) : false;
  if (S.down.has('poPut')) {
    const owed = await until(async () => S.poTries > tries && await page.evaluate(() => _poSaveFailed && !_poSaving), 20000);
    return { asked, failedBack, owed };
  }
  const saved = await until(() => S.poPuts.length > saves, 20000);
  return { asked, failedBack, saved };
}

// The PM clicks away from the boxes (the page's top edge): a box with the
// focus holds a poll's reload back (_isEditing), and Tab leaves it in one.
async function clickAway(page) {
  await page.mouse.click(5, 5);
  await until(() => page.evaluate(() => { const el = document.activeElement; return !el || !/^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName); }), 3000);
}

// A failed save's banner sits over the top of the page: the user dismisses it.
async function dismissBanner(page) {
  const b = page.locator('#save-error-banner');
  if (await b.isVisible().catch(() => false)) await b.locator('button:has-text("Dismiss")').click();
}

// The service answers again (by default every read): wait for the
// backfill's next try to land.
async function serviceBack(o, kinds = ['full', 'job', 'recent']) {
  const { page, S } = o;
  kinds.forEach(k => S.down.delete(k));
  const fullOk = S.fullOk;
  return until(async () => S.fullOk > fullOk
    && await page.evaluate(() => !_drBackfillFailed && projectsList.every(p => _drHistoryIn(p))), 120000, 250);
}

// The order's save is stored again. The page sends the save it owes when its
// connection blinks back (its 'online' handler) — as it does on the minute's
// poll, which would take up to a minute to come round.
async function saveLands(o) {
  const { page, S, ctx } = o;
  S.down.delete('poPut');
  const n = S.poPuts.length;
  for (let i = 0; i < 4 && S.poPuts.length === n; i++) {
    await until(() => page.evaluate(() => !_poSaving), 10000);
    await ctx.setOffline(true);
    await ctx.setOffline(false);
    await until(() => S.poPuts.length > n, 8000);
  }
  return S.poPuts.length > n && until(() => page.evaluate(() => !_poSaveFailed && !_poSaving), 20000);
}

// The job's Daily Tracking, opened from its card on the Project Dashboard.
async function openDaily(o) {
  const { page } = o;
  if (await page.locator('#daily-fullscreen').isVisible().catch(() => false)) return;
  await dismissBanner(page);
  await page.locator('.tab-btn[data-tab="info"]').click();
  await page.waitForSelector('#pcard-hn', { timeout: 30000 });
  const btn = page.locator('#pcard-hn button:has-text("Daily Tracking")');
  await btn.scrollIntoViewIfNeeded();
  await btn.click();
  await page.waitForSelector('#daily-fullscreen', { state: 'visible', timeout: 20000 });
}

// What Daily Tracking shows for the delivery's row.
async function dailyShows(o) {
  const { page } = o;
  const i = await page.evaluate(id => projectsList.find(x => x.id === 'hn').dailyRows.findIndex(r => String(r.id) === id), ROW_ID);
  if (i < 0) return { i };
  const box = f => page.locator(`#daily-fullscreen input[data-proj="hn"][data-i="${i}"][data-f="${f}"]`).inputValue().catch(() => null);
  return { i, qty: await box('quantity'), units: await box('units_purchased'),
    cost: await page.locator(`#daily-mat-hn-${i}`).textContent().catch(() => null) };
}

// The foreman keys a quantity into the row in the job's Daily Tracking.
async function keyQuantity(o, qty) {
  const { page, S } = o;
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

// The foreman opens the job's Daily Tracking and keys a quantity into the row.
async function foremanKeys(o, qty) {
  await openDaily(o);
  return keyQuantity(o, qty);
}
const putKeeps = (row, qty) => row && String(row.quantity) === qty && row.job_class === 'Foreman'
  && row.cost_code === '200' && row.sub_code === 'Topsoil' && String(row.units_purchased) === '42';
const pickPut = r => r && { qty: r.quantity, cls: r.job_class, cc: r.cost_code, sub: r.sub_code, units: r.units_purchased, cost: r.material_cost };
// The order's figures: 42 at $25, $1,050.
const at42 = r => Boolean(r) && String(r.units) === '42' && Number(r.cost) === 1050;
const at40 = r => Boolean(r) && String(r.units) === '40' && Number(r.cost) === 1000;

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
    const ed = await poEdit(o, qtyBox(page), '42');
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

    const ed2 = await poEdit(o, qtyBox(page), '42', { expectRead: false });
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
    const ed = await poEdit(o, qtyBox(page), '42');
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

// After the order's save landed: the row in hand, Daily Tracking, the
// foreman's edit of the row, and what the server keeps (scenarios 4 and 5).
async function afterSaveLanded(o) {
  const { page, S } = o;
  const after = await inHand(page);
  console.log('    once the save landed, the row in hand:', J(after.rows));
  ok('the row in hand follows the order the save carried: 42 purchased, $1,050 (not the 40 / $1,000 it replaced)',
    after.rows.length === 1 && at42(after.rows[0]), J(after.rows));
  ok('(control) keeping its job class, codes and installed quantity as stored: Foreman, 200 / Topsoil, 40',
    after.rows.length === 1 && after.rows[0].cls === 'Foreman' && after.rows[0].cc === '200'
    && after.rows[0].sub === 'Topsoil' && after.rows[0].qty === '40', J(after.rows));

  await openDaily(o);
  const dt = await dailyShows(o);
  console.log('    Daily Tracking shows:', J(dt));
  ok('Daily Tracking shows the order\'s figures on the row: 42 purchased, $1,050',
    dt.units === '42' && /1,050/.test(dt.cost || ''), J(dt));

  const fk = await keyQuantity(o, '45');
  ok('(control) the row is in the job\'s Daily Tracking, its installed quantity 40', fk.i >= 0 && fk.shown === '40', J(fk));
  ok('the foreman\'s edit PUTs the row with the order\'s 42 / $1,050: quantity 45, job class Foreman, 200 / Topsoil',
    fk.puts.length > 0 && fk.puts.every(r => putKeeps(r, '45') && Number(r.material_cost) === 1050), J(fk.puts.map(pickPut)));
  const line = storedLine(S);
  ok('the order keeps the PM\'s 42: the server\'s row-to-order sync finds nothing to change',
    line && String(line.qty) === '42', J(line));
  const s = stored(S);
  ok('and the stored row keeps 42 purchased at $1,050, with the foreman\'s 45, Foreman and 200 / Topsoil',
    s && s.units === 42 && s.cost === 1050 && s.qty === 45 && s.cls === 'Foreman' && s.cc === '200' && s.sub === 'Topsoil', J(s));
  ok('(control) no page errors', !o.errors.length, o.errors.join(' | '));
}

// ── 4. The reads and the order's save fail; the reads come back first ───────
async function saveOwedBackfill(browser, cfg) {
  console.log(`\n[${cfg.file}] the job's reads and the order's save answer 503; the reads come back first, then the save`);
  const o = await openPage(browser, cfg, ['full', 'job', 'poPut']);
  const { page, S } = o;
  try {
    await bootFailed(page);
    await openOrder(page);
    const ed = await poEdit(o, qtyBox(page), '42');
    ok('(control) the Qty edit asked for the job\'s rows, that read failed, and the order\'s save did not land (owed)',
      ed.asked && ed.failedBack && ed.owed, J(ed));
    await clickAway(page);

    const landed = await serviceBack(o, ['full', 'job']);
    const before = await inHand(page);
    console.log('    once the backfill landed (the save still owed):', J(before.rows));
    ok('(control) the reads come back first: the backfill brings the row as stored, 40 purchased at $1,000, the save still owed',
      landed && before.rows.length === 1 && at40(before.rows[0]) && await page.evaluate(() => _poSaveFailed), J(before.rows));

    const saved = await saveLands(o);
    ok('(control) the order\'s save lands, and the server writes its 42 / $1,050 to the stored row',
      saved && at42(stored(S)) && stored(S).cls === 'Foreman', J(stored(S)));
    await afterSaveLanded(o);
  } finally { await o.ctx.close(); }
}

// ── 5. The job's Reload while the order's save is owed ──────────────────────
async function saveOwedReload(browser, cfg) {
  console.log(`\n[${cfg.file}] the order's save answers 503; the job's Reload in Daily Tracking while it is owed`);
  const o = await openPage(browser, cfg, ['poPut']);
  const { page, S } = o;
  try {
    const came = await until(async () => (await inHand(page)).rows.length === 1
      && await page.evaluate(() => !_drBackfillFailed && projectsList.every(p => _drHistoryIn(p))), 60000, 250);
    const pre = await inHand(page);
    ok('(control) the backfill brings the 2025 delivery in: 40 purchased at $1,000', came && at40(pre.rows[0]), J(pre.rows));

    await openOrder(page);
    const ed = await poEdit(o, qtyBox(page), '42', { expectRead: false });
    const mid = await inHand(page);
    ok('(control) the Qty edit shows 42 / $1,050 on the row in hand at once, and the order\'s save is owed',
      ed.owed && mid.rows.length === 1 && at42(mid.rows[0]), J({ ed, rows: mid.rows }));
    await clickAway(page);

    await openDaily(o);
    const reads = S.reads.job;
    await page.locator('#daily-fs-reload').click();
    const reloaded = await until(async () => S.reads.job > reads && at40((await inHand(page)).rows[0])
      && await page.evaluate(() => !document.getElementById('daily-fs-reload').disabled), 20000);
    const back = await dailyShows(o);
    console.log('    after the Reload (the save still owed):', J((await inHand(page)).rows), J(back));
    ok('(control) the job\'s Reload, the save still owed, brings the row back as stored: 40 at $1,000, in Daily Tracking too',
      reloaded && back.units === '40' && await page.evaluate(() => _poSaveFailed), J(back));

    const saved = await saveLands(o);
    ok('(control) the order\'s save lands, and the server writes its 42 / $1,050 to the stored row',
      saved && at42(stored(S)), J(stored(S)));
    await afterSaveLanded(o);
  } finally { await o.ctx.close(); }
}

// ── 6. A job record stored with the mark, as older pages saved it ───────────
async function storedMark(browser, cfg) {
  console.log(`\n[${cfg.file}] Hempfield North's record is stored with _drFullLoaded; the backfill and the job's read answer 503`);
  const o = await openPage(browser, cfg, ['full', 'job'], { mark: true });
  const { page, S } = o;
  try {
    await bootFailed(page);
    const pre = await inHand(page);
    ok('(control) the record on the server carries the mark, and the backfill failed', S.blobs.hn._drFullLoaded === true && !pre.rows.length, J(pre));
    ok('read from storage, the job is not marked: none of its rows has been read here (_drFullLoaded off)', !pre.full, J(pre));

    await openOrder(page);
    const ed = await poEdit(o, qtyBox(page), '42');
    const mid = await inHand(page);
    console.log('    after the edit:', J(mid), J(ed));
    ok('so the Qty edit reads the job\'s rows (and that read fails)', ed.asked && ed.failedBack, J(ed));
    ok('and builds no stand-in under the delivery\'s id', !mid.rows.length && !mid.full, J(mid));

    const landed = await serviceBack(o);
    const after = await inHand(page);
    console.log('    once the backfill landed:', J(after.rows));
    ok('once the service answers, the backfill brings the row as stored: 200 / Topsoil, Foreman, quantity 40, the order\'s 42',
      landed && after.rows.length === 1 && isStored(after.rows[0], 'Topsoil blend'), J(after.rows));
    ok('(control) and the job is marked loaded in hand now', after.full, J(after));

    // The PM gives the job its number on the Project Dashboard.
    await clickAway(page);
    await page.locator('.tab-btn[data-tab="info"]').click();
    await page.waitForSelector('#pcard-hn', { timeout: 30000 });
    const box = page.locator('#pcard-hn input[placeholder="e.g. 2025-014"]');
    if (!(await box.isVisible().catch(() => false))) await page.locator('#pcard-hn .proj-card-name').click();
    await box.waitFor({ state: 'visible', timeout: 15000 });
    const puts = S.blobPuts.length;
    await typeInto(box, '2025-014');
    await until(() => S.blobPuts.slice(puts).some(x => x.id === 'hn' && x.value['job-number'] === '2025-014'), 20000);
    const sent = S.blobPuts.slice(puts).filter(x => x.id === 'hn').map(x => x.value);
    const local = await page.evaluate(() => { try { const l = JSON.parse(localStorage.getItem(PROJECTS_KEY)); const p = (l || []).find(x => x && x.id === 'hn'); return p ? { mark: '_drFullLoaded' in p, number: p['job-number'] } : null; } catch { return null; } });
    console.log('    the record saved:', J(sent.map(v => ({ number: v['job-number'], mark: v._drFullLoaded }))), ' this browser\'s copy:', J(local));
    ok('(control) the edit saves the job\'s record with its new number', sent.length > 0 && sent[sent.length - 1]['job-number'] === '2025-014', J(sent.length));
    ok('the record saved leaves the mark out (_projBlob): it is this page\'s state, not the job\'s',
      sent.length > 0 && sent.every(v => !('_drFullLoaded' in v)), J(sent.map(v => v._drFullLoaded)));
    ok('and so does this browser\'s copy of the job list', Boolean(local) && local.number === '2025-014' && !local.mark, J(local));
    ok('(control) no page errors', !o.errors.length, o.errors.join(' | '));
  } finally { await o.ctx.close(); }
}

// ── 7. A job with more rows than one answer holds ───────────────────────────
async function pageReadStops(browser, cfg) {
  console.log(`\n[${cfg.file}] Hempfield North has ${PAGE_ROWS + 2} rows; the backfill answers 503, the job's read its first page`);
  const o = await openPage(browser, cfg, ['full'], { rows: MANY });
  const { page, S } = o;
  try {
    await bootFailed(page);
    await openOrder(page);
    const ed = await poEdit(o, qtyBox(page), '42');
    const mid = await inHand(page);
    const answer = S.jobAnswers[S.jobAnswers.length - 1];
    console.log('    after the edit:', J({ full: mid.full, count: mid.count, rows: mid.rows }), ' the job\'s read answered:', J(answer));
    ok('(control) the Qty edit read the job\'s rows, which answered a full page with more to come (hasMore)',
      ed.asked && answer && answer.rows === PAGE_ROWS && answer.hasMore === true, J({ ed, answer }));
    ok('(control) and the rows of that page are in hand', mid.count >= PAGE_ROWS, String(mid.count));
    ok('a read that stopped at a page is not the job\'s whole history (_drFullLoaded stays off)', !mid.full, J(mid.full));
    ok('and no stand-in is built under the delivery\'s id: its row is on the server, past that page', !mid.rows.length, J(mid.rows));

    const landed = await serviceBack(o);
    const after = await inHand(page);
    console.log('    once the backfill landed:', J(after.rows), after.count);
    ok('once the service answers, the backfill brings the row as stored: 200 / Topsoil, Foreman, quantity 40, the order\'s 42',
      landed && after.rows.length === 1 && isStored(after.rows[0], 'Topsoil blend'), J(after.rows));
    ok('(control) no page errors', !o.errors.length, o.errors.join(' | '));
  } finally { await o.ctx.close(); }
}

(async () => {
  const browser = await chromium.launch(fs.existsSync(CHROME) ? { executablePath: CHROME } : {});
  try {
    for (const cfg of PAGES) {
      for (const run of [lineSyncOutage, headerSyncOutage, jobReadWorks, saveOwedBackfill, saveOwedReload, storedMark, pageReadStops]) {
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
