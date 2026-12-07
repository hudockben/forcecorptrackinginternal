#!/usr/bin/env node
'use strict';
/**
 * The quarry page saves no list it failed to read: quarry.html in a real
 * browser over the real data handler and a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-quarry-unloaded-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser)
 *
 * The page reads each of its lists whole and saves each whole: the sales,
 * daily and crushing entries, the inventory, the Manage Lists items, the
 * royalty owners, the locked royalty months, the filed sales-tax periods, the
 * monthly fixed costs, the processing-loss percentages and the benchmark
 * settings. A read that failed left a list empty on screen, and the next
 * change saved that — one new entry — over everything stored. Checked here,
 * for each of them:
 *
 *   - its read fails at load: a change to it is not sent, nor when the tab is
 *     hidden; what is stored is as it was; the page says why;
 *   - the page reads it again by itself, or when its tab is opened again, and
 *     once a read has worked the same change is saved and keeps what is
 *     stored;
 *   - with the list loaded, adding, changing and deleting entries is saved as
 *     before, and so are Delete N Rows, a CSV import that adds and updates
 *     rows, the re-upload of a corrected file after Delete N Rows, an edit
 *     with a filter on, the Manage Lists changes, unlocking the last locked
 *     month, reopening the last filed period and Reset ranges;
 *   - a save the server refuses as a wipe — this page read 2 entries, another
 *     user stored 10 more, this page adds one: the page shows the server's
 *     words alone (not "kept locally"), does not send it again, reads the
 *     list again and shows the 12 stored (the nine lists the server counts;
 *     the loss % and the benchmarks it does not);
 *   - a save the server could not check (503): the page shows the server's
 *     words, and the next change is saved with it.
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
const CO = 'TESTQRYUNLOAD';

const pool = new Pool({ connectionString: URL_, max: 4 });
// The server's read of what is stored under this key fails once (the 503 check).
let failStoredRead = null;
// Neon's tagged template, and its sql(text, params) form.
const neonShim = () => (strings, ...vals) => {
  if (typeof strings === 'string') return pool.query(strings, vals[0] || []).then(r => r.rows);
  const text = strings.reduce((q, s, i) => q + s + (i < vals.length ? '$' + (i + 1) : ''), '');
  if (failStoredRead && vals[0] === failStoredRead && /^\s*SELECT value FROM app_data WHERE key = \$1\s*$/.test(text)) {
    failStoredRead = null;
    return Promise.reject(new Error('the database connection was lost (test)'));
  }
  return pool.query(text, vals).then(r => r.rows);
};
const USERS = {};
['office', 'peer'].forEach((u, i) => {
  USERS[u] = { userId: i + 1, username: u, name: u + ' user', companyCode: CO, companyName: 'Quarry Test Co', role: 'admin',
               isPlatformAdmin: false, divisionRoles: { quarry: 'admin' }, allowedDivisions: ['quarry'] };
});
const whoOf = r => USERS[String((r.headers && (r.headers.authorization || r.headers.Authorization)) || '').replace(/^Bearer\s+/, '')] || null;
const AUTH = path.resolve(ROOT, 'api/lib/auth.js');
const SYNC = path.resolve(ROOT, 'api/lib/sync-normalized.js');
const realAuth = require(AUTH);
const authStub = Object.assign({}, realAuth, {
  requireAuth: async (r, res) => { const u = whoOf(r); if (!u) { res.status(401).json({ error: 'no' }); return null; } return u; },
  requireDivision: async (r, res) => {
    const u = whoOf(r); if (!u) { res.status(401).json({ error: 'no' }); return null; }
    return { payload: u, division: (r.query && r.query.division) || 'quarry' };
  },
});
const orig = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === '@neondatabase/serverless') return { neon: neonShim };
  let resolved = null;
  try { resolved = Module._resolveFilename(request, parent, isMain); } catch { /* not a file */ }
  if (resolved === AUTH) return authStub;
  if (resolved === SYNC) return { syncForKey: async () => {} };
  return orig.apply(this, arguments);
};
process.env.DATABASE_URL = URL_;
const DATA = require(path.join(ROOT, 'api/data/[key].js'));

let passed = 0, failed = 0;
function check(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 500) : ''}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(cond, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) {
    try { if (await cond()) return true; } catch { /* not yet */ }
    if (Date.now() >= end) return false;
    await sleep(100);
  }
}
// A step that throws is a failed check, and the run goes on to the next one.
async function step(label, fn) {
  try { await fn(); }
  catch (err) { check(`${label} (ran to the end)`, false, err && err.message); }
}

const server = http.createServer((rq, res) => {
  const f = path.join(ROOT, decodeURIComponent(rq.url.split('?')[0]));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : f.endsWith('.css') ? 'text/css' : 'text/html' });
  res.end(fs.readFileSync(f));
});

// ── The stored lists ───────────────────────────────────────────────────────
const K = {
  sales: 'fct_quarry_sales', daily: 'fct_quarry_daily', crush: 'fct_quarry_crushing', inv: 'fct_quarry_inventory',
  lists: 'fct_quarry_lists', roy: 'fct_quarry_royalty', royP: 'fct_quarry_royalty_periods', stxP: 'fct_quarry_salestax_periods',
  fixed: 'fct_quarry_monthly_fixed', loss: 'fct_quarry_loss_pct', bench: 'fct_quarry_benchmarks',
};
// The page's own copy of each.
const HELD = {
  [K.sales]: 'salesRows', [K.daily]: 'dailyRows', [K.crush]: 'crushRows', [K.inv]: 'quarryInventory', [K.lists]: 'quarryLists',
  [K.roy]: 'quarryRoyalty', [K.royP]: 'royPeriods', [K.stxP]: 'stxPeriods', [K.fixed]: 'quarryMonthlyFixed',
  [K.loss]: 'quarryLossPct', [K.bench]: 'quarryBenchmarks',
};
const arr = v => (Array.isArray(v) ? v : []);
const obj = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
// The entries of a value, each named by its id or its key.
function entriesOf(key, v) {
  if (key === K.sales || key === K.daily || key === K.crush) return arr(v).map(r => String(r && r.id));
  if (key === K.inv) return [...arr(obj(v).openings).map(r => 'opening ' + r.id), ...arr(obj(v).adjustments).map(r => 'adjustment ' + r.id)];
  if (key === K.lists || key === K.roy) return Object.entries(obj(v)).flatMap(([k, a]) => arr(a).map(r => k + ' ' + r.id));
  if (key === K.fixed) return Object.entries(obj(v)).flatMap(([k, o]) => Object.keys(obj(o)).map(m => k + ' ' + m));
  if (key === K.bench) return [stable(obj(v).laborRate), stable(obj(obj(v).ranges).price)];
  return Object.keys(obj(v));
}
// JSON with each object's keys in order: the database hands them back sorted its own way.
function stable(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(stable).join(',') + ']';
  return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}';
}
const sorted = a => [...a].sort();
const sameEntries = (key, a, b) => JSON.stringify(sorted(entriesOf(key, a))) === JSON.stringify(sorted(entriesOf(key, b)));
// Every entry of `before`, and `added` more.
function keeps(key, now, before, added) {
  const n = entriesOf(key, now), b = entriesOf(key, before);
  const missing = b.filter(e => !n.includes(e));
  return { ok: missing.length === 0 && n.length === b.length + added, detail: `${n.length} stored (${b.length} before)${missing.length ? '; gone: ' + missing.join(', ') : ''}` };
}

const putKey = (key, value) => pool.query(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [CO + ':' + key, JSON.stringify(value)]);
const getKey = async key => { const r = await pool.query('SELECT value FROM app_data WHERE key = $1', [CO + ':' + key]); return r.rows.length ? r.rows[0].value : undefined; };
const cleanUp = () => pool.query('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);

const Y = new Date().getFullYear();
const ym = (y, m) => `${y}-${String(m).padStart(2, '0')}`;
const NORTH = { id: 'loc1', name: 'North Pit' }, RIVER = { id: 'loc2', name: 'River Pit' };
const LISTS = () => ({
  customer:  [{ id: 'c1', name: 'Alder Paving', taxable: true, taxRate: 6 }, { id: 'c2', name: 'Birch Concrete' }],
  product:   [{ id: 'p1', name: '2A Stone', royalty: true }, { id: 'p2', name: 'Screenings' }],
  equipment: [{ id: 'q1', name: 'Loader 980' }],
  tasks:     [{ id: 't1', name: 'Loading' }],
  employees: [{ id: 'e1', name: 'Dale Price', rate: 30 }, { id: 'e2', name: 'Ana Ruiz', rate: 28.5 }],
  location:  [NORTH, RIVER],
});
const sale = (id, y, m, loc, tons) => ({ id, date: `${ym(y, m)}-10`, locationId: loc.id, locationName: loc.name,
  employeeId: 'e1', employeeName: 'Dale Price', customerId: 'c1', customerName: 'Alder Paving',
  productId: 'p1', productName: '2A Stone', tons, payment: 'Credit', pricePerTon: 14 });
const daily = (id, y, m, loc, hours) => ({ id, date: `${ym(y, m)}-11`, locationId: loc.id, locationName: loc.name,
  employeeId: 'e1', employeeName: 'Dale Price', equipmentId: 'q1', equipmentName: 'Loader 980', taskId: 't1', taskName: 'Loading',
  hours, rate: 30, fuelGallons: 12, ppg: 3.9 });
const crush = (id, y, m, loc, loads) => ({ id, date: `${ym(y, m)}-12`, locationId: loc.id, locationName: loc.name,
  employeeId: 'e2', employeeName: 'Ana Ruiz', productId: 'p1', productName: '2A Stone', comments: '', hourlyRate: 28.5, hours: 8,
  fuelGallons: 40, fuelCost: 3.9, loadsToCrusher: loads, tonsPerLoad: 22, hoursCrushing: 6 });
// Inventory entries are dated last year, so one added today is the newest.
const opening = (id, loc, tons) => ({ id, locationId: loc.id, locationName: loc.name, productId: 'p1', productName: '2A Stone', tons, asOf: `${Y - 1}-01-01` });
const adjust = (id, day, tons) => ({ id, date: `${Y - 1}-06-${String(day).padStart(2, '0')}`, locationId: 'loc1', locationName: 'North Pit',
  productId: 'p1', productName: '2A Stone', tons, reason: 'Physical Count Correction', comments: '' });
const owner = (id, name, rate) => ({ id, name, rate, floor: 0 });
const BENCH = { laborRate: 33, ranges: { price: { lo: 12.5, hi: 18 }, crushing: { lo: 3, hi: 6 }, royalty: { lo: 8, hi: 14 }, contribution: { lo: 5, hi: 10 }, labor: { lo: 25, hi: 37 } } };
// A locked month and a filed period as the page stores them (made by the page, below).
let ROY_REC = { lockedAt: '2026-01-31T12:00:00.000Z', lockedBy: 'peer', rates: {}, data: { recipients: [], totals: { royalty: 0, tons: 0 } } };
let STX_REC = { lockedAt: '2026-01-31T12:00:00.000Z', lockedBy: 'peer', data: { totals: { count: 0, gross: 0, exempt: 0, taxable: 0, tax: 0 } } };

// The company as most checks find it: every list holds a few entries.
async function seedAll() {
  await cleanUp();
  await putKey(K.lists, LISTS());
  await putKey(K.sales, [sale('s01', Y, 1, NORTH, 20), sale('s02', Y, 2, NORTH, 22), sale('s03', Y, 3, RIVER, 18), sale('s04', Y, 4, RIVER, 25), sale('s05', Y - 1, 6, NORTH, 30)]);
  await putKey(K.daily, [daily('d01', Y, 1, NORTH, 8), daily('d02', Y, 2, RIVER, 7), daily('d03', Y, 3, NORTH, 9), daily('d04', Y - 1, 6, NORTH, 6)]);
  await putKey(K.crush, [crush('k01', Y, 1, NORTH, 20), crush('k02', Y, 2, RIVER, 18), crush('k03', Y, 3, NORTH, 22), crush('k04', Y - 1, 6, NORTH, 15)]);
  await putKey(K.inv, { basis: 'final', openings: [opening('o01', NORTH, 500), opening('o02', RIVER, 300)], adjustments: [adjust('a01', 1, 12), adjust('a02', 2, -4)] });
  await putKey(K.roy, { 'North Pit': [owner('own1', 'Hale Family Trust', 5)], 'River Pit': [owner('own2', 'River Estate', 4)] });
  await putKey(K.fixed, { 'North Pit': { [ym(Y, 1)]: 9000, [ym(Y, 2)]: 8500 } });
  await putKey(K.loss, { 'River Pit': 12.5 });
  await putKey(K.bench, BENCH);
  await putKey(K.royP, { [ym(Y, 1)]: ROY_REC, [ym(Y, 2)]: ROY_REC });
  await putKey(K.stxP, { [ym(Y, 1)]: STX_REC, [ym(Y, 2)]: STX_REC });
}

// ── The page ───────────────────────────────────────────────────────────────
function viaHandler(route, query, headers) {
  const rq = route.request();
  let body = {};
  try { body = rq.postData() ? JSON.parse(rq.postData()) : {}; } catch { body = {}; }
  return new Promise(resolve => {
    const vreq = { method: rq.method(), query, headers, body };
    const vres = { statusCode: 200, setHeader() {}, status(c) { this.statusCode = c; return this; },
      json(o) { resolve({ status: this.statusCode, body: o }); return this; }, end() { resolve({ status: this.statusCode, body: null }); return this; } };
    Promise.resolve(DATA(vreq, vres)).catch(err => resolve({ status: 500, body: { error: err.message } }));
  }).then(out => {
    route.fulfill({ status: out.status, contentType: 'application/json', body: JSON.stringify(out.body) }).catch(() => {});
    return out;
  });
}

let browser = null, BASE = '';
/**
 * quarry.html opened as the office user. Each read of a list named in
 * `fails` is answered 503, until the key is taken out of `T.fails`; every
 * request to /api/data is logged in T.log, with what a save carried and the
 * answer; every dialog in T.dialogs (each accepted: OK to a confirm).
 */
async function openPage(fails = []) {
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 }, locale: 'en-US', acceptDownloads: true });
  await ctx.route(u => u.hostname !== '127.0.0.1', r => r.abort());
  const page = await ctx.newPage();
  page.setDefaultTimeout(10000);
  const T = { ctx, page, errors: [], dialogs: [], log: [], fails: new Set(fails), busy: 0, last: Date.now() };
  page.on('pageerror', e => T.errors.push(e.message));
  page.on('dialog', d => { T.dialogs.push({ type: d.type(), text: d.message() }); d.accept().catch(() => {}); });
  await page.addInitScript(({ t, user }) => {
    localStorage.setItem('fct_token', t);
    localStorage.setItem('fct_user', JSON.stringify(user));
    localStorage.setItem('fct_division', 'quarry');
    ['quarry', 'trucking', 'dust', 'turf'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
  }, { t: 'office', user: USERS.office });
  await page.route('**/api/**', async route => {
    T.busy++; T.last = Date.now();
    try {
      const rq = route.request(), url = new URL(rq.url()), p = url.pathname, m = rq.method();
      const q = Object.fromEntries(url.searchParams);
      if (!p.startsWith('/api/data/')) { await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }).catch(() => {}); return; }
      const key = decodeURIComponent(p.slice('/api/data/'.length));
      const e = { m, key, force: q.force === '1', status: 0 };
      if (m === 'PUT') { try { e.value = JSON.parse(rq.postData() || '{}').value; } catch { /* none */ } }
      T.log.push(e);
      if (m === 'GET' && T.fails.has(key)) {
        e.status = 503;
        await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Service unavailable' }) }).catch(() => {});
        return;
      }
      const out = await viaHandler(route, { ...q, key }, rq.headers());
      e.status = out.status; e.answer = out.body;
    } finally { T.busy--; T.last = Date.now(); }
  });
  await page.goto(BASE + '/quarry.html');
  await page.waitForFunction(() => typeof listsLoaded !== 'undefined' && listsLoaded && salesLoaded && crushLoaded && dailyLoaded, null, { timeout: 30000 });
  await quiet(T);
  return T;
}
// No request out, and none for `ms`. A save a box starts reaches the route a
// moment after the box has its value: give it that moment first.
async function quiet(T, ms = 400) {
  await sleep(200);
  await until(() => T.busy === 0 && Date.now() - T.last >= ms, 15000);
}
const putsOf = (T, key, from) => T.log.slice(from).filter(e => e.m === 'PUT' && e.key === key);
const getsOf = (T, key, from) => T.log.slice(from).filter(e => e.m === 'GET' && e.key === key);
const said = (T, from) => T.dialogs.slice(from).map(d => d.text);
const held = async (T, key) => JSON.parse(await T.page.evaluate(`JSON.stringify(${HELD[key]})`));
const tab = async (T, name) => { await T.page.click(`button.tab-btn[data-tab="${name}"]`); await quiet(T); };
const subTab = async (T, name) => { await T.page.click(`button.rpt-subtab-btn[data-sub="${name}"]`); await quiet(T); };
async function setHidden(page, hidden) {
  await page.evaluate(h => {
    Object.defineProperty(Document.prototype, 'visibilityState', { configurable: true, get() { return h ? 'hidden' : 'visible'; } });
    Object.defineProperty(Document.prototype, 'hidden', { configurable: true, get() { return h; } });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}
// Type into a box and leave it (its change event).
async function setBox(T, loc, value) { await loc.fill(String(value)); await loc.press('Tab'); await quiet(T); }

// The three grids.
const GRID = {
  sales:    { key: K.sales, tab: 'sales',    tbody: '#salesTbody', add: '#salesAddBtn', rows: 'salesRows', what: 'sales',
              pfx: 'sales',    bulk: '#salesBulkBtn', del: '#salesDeleteFilteredBtn' },
  daily:    { key: K.daily, tab: 'daily',    tbody: '#dailyTbody', add: '#dailyAddBtn', rows: 'dailyRows', what: 'daily entries',
              pfx: 'daily',    bulk: '#dailyBulkBtn', del: '#dailyDeleteFilteredBtn' },
  crushing: { key: K.crush, tab: 'crushing', tbody: '#crushTbody', add: '#crushAddBtn', rows: 'crushRows', what: 'crushing entries',
              pfx: 'crushing', bulk: '#crushBulkBtn', del: '#crushingDeleteFilteredBtn' },
};
// A grid's row on screen, by the id of its entry.
async function rowOf(T, g, id) {
  const i = await T.page.evaluate(`${g.rows}.findIndex(r => String(r.id) === ${JSON.stringify(String(id))})`);
  return T.page.locator(`${g.tbody} tr[data-row="${i}"]`);
}
const gridShown = (T, g) => T.page.locator(`${g.tbody} tr[data-row]`).count();
const newestId = (T, g) => T.page.evaluate(`String(${g.rows}[0] && ${g.rows}[0].id)`);

// CSV in and out, as a spreadsheet would hand it back.
function parseCsv(text) {
  const rows = []; let row = [], cell = '', q = false;
  text = String(text).replace(/^﻿/, '');
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch; }
    else if (ch === '"') q = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.filter(r => r.some(c => c !== ''));
}
const toCsv = rows => rows.map(r => r.map(v => (/[",\r\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v))).join(',')).join('\n') + '\n';
async function downloadCsv(T, g) {
  const [dl] = await Promise.all([
    T.page.waitForEvent('download', { timeout: 10000 }),
    (async () => { await T.page.click(`#${g.pfx}ExportBtn`); await T.page.click(`#${g.pfx}ExportMenu button.export-opt:has-text("CSV")`); })(),
  ]);
  return fs.readFileSync(await dl.path(), 'utf8');
}
// Bulk Upload: choose the file, then Import once the preview is ready.
async function uploadCsv(T, g, text) {
  await T.page.click(g.bulk);
  await T.page.setInputFiles(`#${g.pfx}UploadFile`, { name: 'upload.csv', mimeType: 'text/csv', buffer: Buffer.from(text, 'utf8') });
  const btn = T.page.locator(`#${g.pfx}UploadConfirm`);
  await until(async () => !(await btn.isDisabled()), 8000);
  const label = (await btn.innerText()).trim();
  await btn.click();
  await quiet(T);
  // Still open when nothing was imported.
  await T.page.keyboard.press('Escape');
  return label;
}

const NOT_LOADED = what => new RegExp(`^The ${what} have not loaded from the server, so that change was not saved\\. Reload the page, then make it again\\.$`);
const WIPE_WORDS = /kept locally|contact an admin/i;

/**
 * A list whose read failed: `change` is the ordinary change, made on screen.
 * It is not sent, nor when the tab is hidden; the stored value stays as it
 * was; the page says why. Then reads work again: `again` 'auto' — the page
 * reads it by itself — or a function that opens its tab again. Once the page
 * holds what is stored, the same change is saved and keeps every entry.
 */
async function failedRead(T, c) {
  const before = await getKey(c.key);
  const mark = T.log.length, dmark = T.dialogs.length;
  await c.change();
  await quiet(T);
  check(`${c.name}: its read failed, and the change is not sent`, putsOf(T, c.key, mark).length === 0,
    JSON.stringify(putsOf(T, c.key, mark).map(e => [e.status, entriesOf(c.key, e.value).length])));
  check(`  the page says why: "The ${c.what} have not loaded…"`, said(T, dmark).some(t => NOT_LOADED(c.what).test(t)), JSON.stringify(said(T, dmark)));
  if (c.noConfirm) check('  and asks nothing first', !T.dialogs.slice(dmark).some(d => d.type === 'confirm'), JSON.stringify(T.dialogs.slice(dmark)));
  await setHidden(T.page, true); await sleep(300); await setHidden(T.page, false); await quiet(T);
  check('  nor when the tab is hidden', putsOf(T, c.key, mark).length === 0);
  check('  what is stored is as it was', JSON.stringify(await getKey(c.key)) === JSON.stringify(before));
  if (c.afterRefused) await c.afterRefused();

  T.fails.delete(c.key);
  const holds = async () => sameEntries(c.key, await held(T, c.key), before);
  if (c.again === 'auto') {
    // It reads again 2 s after the change it did not send, then 5 s after that.
    const got = await until(holds, 6500);
    check('  the page reads it again by itself, and then holds what is stored', got, JSON.stringify(entriesOf(c.key, await held(T, c.key))));
    if (!got) await c.reopen();
  } else {
    await c.again();
    check('  opening its tab again reads it, and the page holds what is stored', await until(holds, 6000), JSON.stringify(entriesOf(c.key, await held(T, c.key))));
  }
  if (c.shown) await c.shown();
  const mark2 = T.log.length;
  await c.change();
  await quiet(T);
  const sent = putsOf(T, c.key, mark2);
  check('  once read, the same change is saved', sent.length >= 1 && sent.every(e => e.status === 200), JSON.stringify(sent.map(e => e.status)));
  const now = await getKey(c.key);
  const k = c.kept ? c.kept(now, before) : keeps(c.key, now, before, 1);
  check('  and it keeps what is stored', k.ok, k.detail);
}

/**
 * A save the server refuses as a wipe. The page holds the 2 entries stored;
 * `others` stores 10 more straight into the database (another user's save);
 * `change` adds one on the page. The server refuses it (409, its counts), the
 * page shows the server's words and nothing of "kept locally", sends nothing
 * again, and reads the list again: it holds the 12 stored, and `shows` checks
 * the screen.
 */
async function refusedWipe(T, c) {
  const pageHad = await held(T, c.key);
  check(`${c.name}: (control) the page holds the 2 stored`, entriesOf(c.key, pageHad).length === 2 && sameEntries(c.key, pageHad, await getKey(c.key)),
    JSON.stringify(entriesOf(c.key, pageHad)));
  await putKey(c.key, c.others(await getKey(c.key)));
  const stored = await getKey(c.key);
  const mark = T.log.length, dmark = T.dialogs.length;
  await c.change();
  await quiet(T);
  await sleep(1200);   // time for a retry, were one to be sent
  await quiet(T);
  const sent = putsOf(T, c.key, mark);
  const ans = sent[0] && sent[0].answer;
  check('  the server refuses the save (409, "Reload": keeps 2 of 12, 1 new)', sent.length >= 1 && sent[0].status === 409 && ans && ans.error === 'Reload'
    && ans.wipe && ans.wipe.stored === 12 && ans.wipe.kept === 2 && ans.wipe.added === 1, JSON.stringify(sent.map(e => [e.status, e.answer])));
  const words = said(T, dmark);
  check('  the page shows the server\'s words, alone', Boolean(ans && ans.detail) && words.includes(ans.detail), JSON.stringify(words));
  check('  and nothing "kept locally" or "contact an admin"', !words.some(t => WIPE_WORDS.test(t)), JSON.stringify(words));
  check('  it does not send it again', sent.length === 1, sent.length + ' saves');
  check('  it reads the list again', getsOf(T, c.key, mark).length >= 1);
  check('  the page holds the 12 stored', await until(async () => sameEntries(c.key, await held(T, c.key), stored), 4000),
    JSON.stringify(entriesOf(c.key, await held(T, c.key)).length));
  if (c.shows) await c.shows();
  check('  what is stored is as the other user left it', JSON.stringify(await getKey(c.key)) === JSON.stringify(stored));
}

/** A save the server could not check (503, "Unavailable"): the page shows its words; the next change is saved, carrying the first. */
async function unchecked(T, c) {
  const before = await getKey(c.key);
  failStoredRead = CO + ':' + c.key;
  const mark = T.log.length, dmark = T.dialogs.length;
  await c.first();
  await quiet(T);
  failStoredRead = null;
  const sent = putsOf(T, c.key, mark);
  const ans = sent[0] && sent[0].answer;
  check(`${c.name}: the server could not check the save (503, "Unavailable")`, sent.length === 1 && sent[0].status === 503 && ans && ans.error === 'Unavailable',
    JSON.stringify(sent.map(e => [e.status, e.answer])));
  const words = said(T, dmark);
  check('  the page shows the server\'s words', Boolean(ans && ans.detail) && words.includes(ans.detail), JSON.stringify(words));
  check('  nothing was stored', JSON.stringify(await getKey(c.key)) === JSON.stringify(before));
  const mark2 = T.log.length;
  await c.next();
  await quiet(T);
  const sent2 = putsOf(T, c.key, mark2);
  check('  the next change is saved', sent2.length >= 1 && sent2.every(e => e.status === 200), JSON.stringify(sent2.map(e => e.status)));
  const k = c.kept(await getKey(c.key), before);
  check('  with the first one', k.ok, k.detail);
}

// ── Manage Lists, the Break-Even boxes, Reports ─────────────────────────────
const openLists = async T => { await T.page.click('button.btn-manage-lists'); await quiet(T); };
const closeLists = async T => { await T.page.keyboard.press('Escape'); await quiet(T); };
async function addListItem(T, list, name) {
  await T.page.click(`.ml-subtab-btn[data-list="${list}"]`);
  await T.page.fill(`#ml-input-${list}`, name);
  await T.page.press(`#ml-input-${list}`, 'Enter');
  await quiet(T);
}
const listItem = (T, list, name) => T.page.locator(`#ml-${list} .ml-item`).filter({ has: T.page.locator('.ml-item-name', { hasText: new RegExp(`^${name}$`) }) });
const lossBox = (T, pit) => T.page.locator(`#analyticsLossEditor input[data-loc="${pit}"]`);
const benchBox = (T, bench, bound) => T.page.locator(`input.be-bench-input[data-bench="${bench}"][data-bound="${bound}"]`);
async function fixedBox(T, pit, month) {
  await T.page.selectOption('#beMonthlyLocFilter', pit);
  await quiet(T, 200);
  return T.page.locator(`#beMonthlyBody input.be-fixed-input[data-month="${month}"]`);
}
async function ownersOf(T, pit) { await T.page.click(`button.be-royalty-btn[data-loc="${pit}"]`); await quiet(T, 200); }
const closeOwners = async T => { await T.page.keyboard.press('Escape'); await quiet(T, 200); };
const addOwner = async T => { await T.page.click('#royaltyOwnersBody button.btn-add-row'); await quiet(T); };
async function lockMonth(T, month) { await T.page.selectOption('#royaltyMonthSelect', month); await T.page.click('#royLockBtn'); await quiet(T); }
async function fileMonth(T, month) { await T.page.selectOption('#stxPeriodSelect', month); await T.page.click('#stxLockBtn'); await quiet(T); }
const optionsMarked = (T, sel, mark) => T.page.evaluate(([s, m]) => [...document.querySelectorAll(s + ' option')].filter(o => o.textContent.includes(m)).length, [sel, mark]);

(async () => {
  BASE = await new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  const t0 = Date.now();
  try {
    // ── 1. Every list loaded: ordinary changes and the deliberate ones are saved ──
    console.log('\n[every list loaded: changes are saved as before]');
    await seedAll();
    await putKey(K.royP, {}); await putKey(K.stxP, {});
    let T = await openPage();
    // A locked month and a filed period as the page itself records them, for the checks below.
    await step('records', async () => {
      const recs = await T.page.evaluate(mk => ({
        roy: { lockedAt: new Date().toISOString(), lockedBy: 'peer', rates: JSON.parse(JSON.stringify(quarryRoyalty)), data: computeRoyaltyMonth(mk) },
        stx: { lockedAt: new Date().toISOString(), lockedBy: 'peer', data: computeSalesTaxPeriod(mk) },
      }), ym(Y, 1));
      if (recs && recs.roy && recs.roy.data) ROY_REC = recs.roy;
      if (recs && recs.stx && recs.stx.data) STX_REC = recs.stx;
    });
    check('(control) the page loaded with no errors', T.errors.length === 0, T.errors.join(' | '));

    for (const [name, g, edit] of [
      ['Sales', GRID.sales, { cell: 'td.col-num input', value: '25', field: 'tons', want: 25 }],
      ['Daily', GRID.daily, { cell: 'td.col-num input', value: '9.5', field: 'hours', want: 9.5 }],
      ['Crushing', GRID.crushing, { cell: 'td.col-comments input', value: 'screen changed', field: 'comments', want: 'screen changed' }],
    ]) {
      await step(name, async () => {
        await tab(T, g.tab);
        const before = await getKey(g.key);
        let mark = T.log.length;
        await T.page.click(g.add); await quiet(T);
        const id = await newestId(T, g);
        let now = await getKey(g.key);
        check(`${name}: + Add Row is saved, with every stored entry`, putsOf(T, g.key, mark).every(e => e.status === 200) && putsOf(T, g.key, mark).length >= 1
          && keeps(g.key, now, before, 1).ok && entriesOf(g.key, now).includes(id), keeps(g.key, now, before, 1).detail);
        mark = T.log.length;
        await (await rowOf(T, g, id)).locator(edit.cell).first().fill(edit.value); await quiet(T);
        now = await getKey(g.key);
        const row = arr(now).find(r => String(r.id) === id);
        check(`  a change to it is saved (${edit.field})`, putsOf(T, g.key, mark).length >= 1 && putsOf(T, g.key, mark).every(e => e.status === 200)
          && row && row[edit.field] === edit.want && keeps(g.key, now, before, 1).ok, JSON.stringify(row));
        mark = T.log.length;
        await (await rowOf(T, g, id)).locator('button.row-del-btn').click(); await quiet(T);
        now = await getKey(g.key);
        check('  deleting it is saved', putsOf(T, g.key, mark).length >= 1 && putsOf(T, g.key, mark).every(e => e.status === 200)
          && sameEntries(g.key, now, before), JSON.stringify(entriesOf(g.key, now)));
      });
    }

    await step('Inventory', async () => {
      await tab(T, 'inventory');
      const before = await getKey(K.inv);
      let mark = T.log.length;
      await T.page.click('#invAdjAddBtn'); await quiet(T);
      let now = await getKey(K.inv);
      check('Inventory: + Add Row (adjustment) is saved, with every stored entry', putsOf(T, K.inv, mark).length >= 1 && putsOf(T, K.inv, mark).every(e => e.status === 200)
        && keeps(K.inv, now, before, 1).ok, keeps(K.inv, now, before, 1).detail);
      mark = T.log.length;
      await T.page.locator('#invAdjTbody tr').first().locator('td.col-comments input').fill('recount'); await quiet(T);
      now = await getKey(K.inv);
      check('  a change to it is saved', arr(obj(now).adjustments).some(a => a.comments === 'recount') && keeps(K.inv, now, before, 1).ok, JSON.stringify(obj(now).adjustments));
      mark = T.log.length;
      await T.page.locator('#invAdjTbody tr').first().locator('button.row-del-btn').click(); await quiet(T);
      now = await getKey(K.inv);
      check('  deleting it is saved', putsOf(T, K.inv, mark).length >= 1 && sameEntries(K.inv, now, before), JSON.stringify(entriesOf(K.inv, now)));
    });

    await step('Manage Lists', async () => {
      await openLists(T);
      const before = await getKey(K.lists);
      let mark = T.log.length;
      await addListItem(T, 'customer', 'Fern Hill Farms');
      let now = await getKey(K.lists);
      check('Manage Lists: adding a customer is saved, with every stored item', putsOf(T, K.lists, mark).length >= 1 && putsOf(T, K.lists, mark).every(e => e.status === 200)
        && keeps(K.lists, now, before, 1).ok && arr(obj(now).customer).some(c => c.name === 'Fern Hill Farms'), keeps(K.lists, now, before, 1).detail);
      await T.page.click('.ml-subtab-btn[data-list="employees"]');
      await setBox(T, listItem(T, 'employees', 'Dale Price').locator('.ml-rate-input'), '31.25');
      await T.page.click('.ml-subtab-btn[data-list="product"]');
      await listItem(T, 'product', 'Screenings').locator('.ml-royalty-wrap input').check(); await quiet(T);
      await T.page.click('.ml-subtab-btn[data-list="customer"]');
      await listItem(T, 'customer', 'Birch Concrete').locator('.ml-tax-wrap input').check(); await quiet(T);
      now = await getKey(K.lists);
      const L = obj(now);
      check('  a rate, a royalty tick and a taxable tick are saved', arr(L.employees).find(e => e.id === 'e1')?.rate === 31.25
        && arr(L.product).find(p => p.id === 'p2')?.royalty === true && arr(L.customer).find(c => c.id === 'c2')?.taxable === true
        && keeps(K.lists, now, before, 1).ok, JSON.stringify([arr(L.employees)[0], arr(L.product)[1], arr(L.customer)[1]]));
      mark = T.log.length;
      await T.page.click('.ml-subtab-btn[data-list="customer"]');
      await listItem(T, 'customer', 'Fern Hill Farms').locator('button.btn-del').click(); await quiet(T);
      await listItem(T, 'customer', 'Birch Concrete').locator('button.btn-del').click(); await quiet(T);
      now = await getKey(K.lists);
      check('  deleting two customers is saved, and only those go', putsOf(T, K.lists, mark).length >= 1 && putsOf(T, K.lists, mark).every(e => e.status === 200)
        && entriesOf(K.lists, now).length === entriesOf(K.lists, before).length - 1 && !arr(obj(now).customer).some(c => c.id === 'c2'),
        JSON.stringify(entriesOf(K.lists, now)));
      await closeLists(T);
    });

    await step('Royalty owners', async () => {
      await tab(T, 'breakeven');
      const before = await getKey(K.roy);
      let mark = T.log.length;
      await ownersOf(T, 'North Pit');
      await addOwner(T);
      let now = await getKey(K.roy);
      check('Royalty owners: + Add owner is saved, with every stored owner', putsOf(T, K.roy, mark).length >= 1 && putsOf(T, K.roy, mark).every(e => e.status === 200)
        && keeps(K.roy, now, before, 1).ok, keeps(K.roy, now, before, 1).detail);
      await setBox(T, T.page.locator('#royaltyOwnersBody .ro-row').last().locator('input.ro-num').first(), '3');
      now = await getKey(K.roy);
      check('  a change to it is saved', arr(obj(now)['North Pit']).some(o => o.id !== 'own1' && o.rate === 3), JSON.stringify(obj(now)['North Pit']));
      mark = T.log.length;
      await T.page.locator('#royaltyOwnersBody .ro-row').last().locator('button.btn-del').click(); await quiet(T);
      now = await getKey(K.roy);
      check('  deleting it is saved', putsOf(T, K.roy, mark).length >= 1 && sameEntries(K.roy, now, before), JSON.stringify(entriesOf(K.roy, now)));
      await closeOwners(T);
    });

    await step('Monthly fixed costs', async () => {
      const before = await getKey(K.fixed);
      const m3 = ym(Y, 3);
      let mark = T.log.length;
      await setBox(T, await fixedBox(T, 'North Pit', m3), '7000');
      let now = await getKey(K.fixed);
      check('Monthly fixed costs: a month\'s cost entered is saved, with every stored month', putsOf(T, K.fixed, mark).length >= 1 && putsOf(T, K.fixed, mark).every(e => e.status === 200)
        && obj(obj(now)['North Pit'])[m3] === 7000 && keeps(K.fixed, now, before, 1).ok, JSON.stringify(now));
      await setBox(T, await fixedBox(T, 'North Pit', m3), '7200');
      now = await getKey(K.fixed);
      check('  a change to it is saved', obj(obj(now)['North Pit'])[m3] === 7200 && keeps(K.fixed, now, before, 1).ok, JSON.stringify(now));
      mark = T.log.length;
      await setBox(T, await fixedBox(T, 'North Pit', m3), '');
      now = await getKey(K.fixed);
      check('  clearing it is saved', putsOf(T, K.fixed, mark).length >= 1 && sameEntries(K.fixed, now, before), JSON.stringify(now));
    });

    await step('Benchmarks', async () => {
      let mark = T.log.length;
      await setBox(T, benchBox(T, 'price', 'lo'), '13');
      let now = await getKey(K.bench);
      check('Benchmarks: a range changed is saved, the rest kept', putsOf(T, K.bench, mark).length >= 1 && putsOf(T, K.bench, mark).every(e => e.status === 200)
        && obj(now).laborRate === 33 && obj(obj(obj(now).ranges).price).lo === 13 && obj(obj(obj(now).ranges).price).hi === 18, JSON.stringify(now));
      mark = T.log.length;
      await T.page.click('button.be-bench-reset'); await quiet(T);
      now = await getKey(K.bench);
      check('  Reset ranges (confirmed) is saved: the industry defaults', putsOf(T, K.bench, mark).length >= 1 && putsOf(T, K.bench, mark).every(e => e.status === 200)
        && obj(now).laborRate === 30 && obj(obj(obj(now).ranges).price).lo === 11, JSON.stringify(now));
      await putKey(K.bench, BENCH);
    });

    await step('Loss %', async () => {
      await tab(T, 'analytics');
      const before = await getKey(K.loss);
      let mark = T.log.length;
      await setBox(T, lossBox(T, 'North Pit'), '8');
      let now = await getKey(K.loss);
      check('Loss %: a pit\'s figure entered is saved, the other kept', putsOf(T, K.loss, mark).length >= 1 && putsOf(T, K.loss, mark).every(e => e.status === 200)
        && obj(now)['North Pit'] === 8 && obj(now)['River Pit'] === 12.5, JSON.stringify(now));
      await setBox(T, lossBox(T, 'North Pit'), '8.5');
      now = await getKey(K.loss);
      check('  a change to it is saved', obj(now)['North Pit'] === 8.5 && obj(now)['River Pit'] === 12.5, JSON.stringify(now));
      mark = T.log.length;
      await setBox(T, lossBox(T, 'North Pit'), '');
      now = await getKey(K.loss);
      check('  clearing it is saved', putsOf(T, K.loss, mark).length >= 1 && JSON.stringify(now) === JSON.stringify(before), JSON.stringify(now));
    });

    await step('Locked royalty months', async () => {
      await tab(T, 'reports');
      await subTab(T, 'royalties');
      const m1 = ym(Y, 1), m2 = ym(Y, 2);
      let mark = T.log.length;
      await lockMonth(T, m1);
      await lockMonth(T, m2);
      let now = await getKey(K.royP);
      check('Royalty months: locking two months is saved', putsOf(T, K.royP, mark).length >= 2 && putsOf(T, K.royP, mark).every(e => e.status === 200)
        && sorted(Object.keys(obj(now))).join(' ') === [m1, m2].join(' '), JSON.stringify(Object.keys(obj(now))));
      await lockMonth(T, m2);
      now = await getKey(K.royP);
      check('  unlocking one is saved', Object.keys(obj(now)).join(' ') === m1, JSON.stringify(Object.keys(obj(now))));
      mark = T.log.length;
      await lockMonth(T, m1);
      now = await getKey(K.royP);
      check('  unlocking the last locked month is saved', putsOf(T, K.royP, mark).length === 1 && putsOf(T, K.royP, mark)[0].status === 200
        && Object.keys(obj(now)).length === 0, JSON.stringify(putsOf(T, K.royP, mark).map(e => [e.status, e.answer])) + ' ' + JSON.stringify(now));
    });

    await step('Filed sales-tax periods', async () => {
      await subTab(T, 'salestax');
      const m1 = ym(Y, 1), m2 = ym(Y, 2);
      let mark = T.log.length;
      await fileMonth(T, m1);
      await fileMonth(T, m2);
      let now = await getKey(K.stxP);
      check('Sales tax: marking two periods filed is saved', putsOf(T, K.stxP, mark).length >= 2 && putsOf(T, K.stxP, mark).every(e => e.status === 200)
        && sorted(Object.keys(obj(now))).join(' ') === [m1, m2].join(' '), JSON.stringify(Object.keys(obj(now))));
      await fileMonth(T, m2);
      now = await getKey(K.stxP);
      check('  reopening one is saved', Object.keys(obj(now)).join(' ') === m1, JSON.stringify(Object.keys(obj(now))));
      mark = T.log.length;
      await fileMonth(T, m1);
      now = await getKey(K.stxP);
      check('  reopening the last filed period is saved', putsOf(T, K.stxP, mark).length === 1 && putsOf(T, K.stxP, mark)[0].status === 200
        && Object.keys(obj(now)).length === 0, JSON.stringify(putsOf(T, K.stxP, mark).map(e => [e.status, e.answer])) + ' ' + JSON.stringify(now));
    });

    await step('Sales, a filter on', async () => {
      await tab(T, 'sales');
      const before = await getKey(K.sales);
      await T.page.click('#salesLocationFilter .ms-toggle');
      await T.page.locator('#salesLocationFilter .ms-menu input[value="North Pit"]').check();
      await T.page.keyboard.press('Escape'); await quiet(T);
      check('(control) the filter shows North Pit\'s sales of this year alone', await gridShown(T, GRID.sales) === 2, String(await gridShown(T, GRID.sales)));
      const mark = T.log.length;
      await (await rowOf(T, GRID.sales, 's01')).locator('td.col-num input').first().fill('21'); await quiet(T);
      const now = await getKey(K.sales);
      check('Sales: an edit made with a filter on is saved, and every entry the filter hides is kept', putsOf(T, K.sales, mark).length >= 1
        && putsOf(T, K.sales, mark).every(e => e.status === 200) && sameEntries(K.sales, now, before) && arr(now).find(r => r.id === 's01')?.tons === 21,
        JSON.stringify(entriesOf(K.sales, now)));
      await T.page.click('#salesLocationFilter .ms-toggle');
      await T.page.locator('#salesLocationFilter .ms-menu .ms-all input').check();
      await T.page.keyboard.press('Escape'); await quiet(T);
    });

    await step('Sales, CSV import', async () => {
      const before = await getKey(K.sales);
      const csv = toCsv([['Date', 'Location', 'Employee', 'Customer', 'Product', 'Tons', 'Payment', 'Price / Ton', 'Row ID'],
        [`${ym(Y, 2)}-10`, 'North Pit', 'Dale Price', 'Alder Paving', '2A Stone', '23', 'Credit', '14', 's02'],
        [`${ym(Y, 5)}-10`, 'River Pit', 'Ana Ruiz', 'Birch Concrete', 'Screenings', '12', 'Cash', '9', '']]);
      const mark = T.log.length;
      const label = await uploadCsv(T, GRID.sales, csv);
      const now = await getKey(K.sales);
      check(`Sales: a CSV import that updates a row and adds one is saved ("${label}")`, putsOf(T, K.sales, mark).length >= 1
        && putsOf(T, K.sales, mark).every(e => e.status === 200) && keeps(K.sales, now, before, 1).ok
        && arr(now).find(r => r.id === 's02')?.tons === 23 && arr(now).some(r => r.productName === 'Screenings' && r.tons === 12),
        keeps(K.sales, now, before, 1).detail);
    });

    for (const [name, g, fix] of [
      ['Sales', GRID.sales, { id: 's01', col: 'Tons', to: '19.5', field: 'tons', want: 19.5 }],
      ['Daily', GRID.daily, { id: 'd01', col: 'Hours', to: '7.5', field: 'hours', want: 7.5 }],
      ['Crushing', GRID.crushing, { id: 'k01', col: 'Comments', to: 'corrected', field: 'comments', want: 'corrected' }],
    ]) {
      await step(`${name}, Delete N Rows and the corrected file back`, async () => {
        await tab(T, g.tab);
        const before = await getKey(g.key);
        const thisYear = arr(before).filter(r => String(r.date).startsWith(String(Y))).map(r => String(r.id));
        const text = await downloadCsv(T, g);
        let mark = T.log.length;
        await T.page.click(g.del); await quiet(T);
        let now = await getKey(g.key);
        check(`${name}: Delete N Rows (${thisYear.length} of ${arr(before).length}) is saved, and takes only those`,
          putsOf(T, g.key, mark).length === 1 && putsOf(T, g.key, mark)[0].status === 200 && !putsOf(T, g.key, mark)[0].force
          && entriesOf(g.key, now).length === arr(before).length - thisYear.length && !entriesOf(g.key, now).some(id => thisYear.includes(id)),
          JSON.stringify(putsOf(T, g.key, mark).map(e => [e.status, e.answer])) + ' ' + JSON.stringify(entriesOf(g.key, now)));
        const rows = parseCsv(text);
        const head = rows[0] || [], idCol = head.indexOf('Row ID'), col = head.indexOf(fix.col);
        const line = rows.find(r => r[idCol] === fix.id);
        if (line) line[col] = fix.to;
        check('  (control) the downloaded file holds the rows deleted, with their Row IDs', idCol >= 0 && col >= 0 && Boolean(line)
          && thisYear.every(id => rows.some(r => r[idCol] === id)), JSON.stringify(head));
        mark = T.log.length;
        const label = await uploadCsv(T, g, toCsv(rows));
        now = await getKey(g.key);
        const row = arr(now).find(r => String(r.id) === fix.id);
        check(`  the corrected file uploaded again is saved ("${label}"): every row back, the correction made`,
          putsOf(T, g.key, mark).length >= 1 && putsOf(T, g.key, mark).every(e => e.status === 200) && sameEntries(g.key, now, before)
          && row && row[fix.field] === fix.want, JSON.stringify(entriesOf(g.key, now)) + ' ' + JSON.stringify(row));
      });
    }
    check('no page errors', T.errors.length === 0, T.errors.join(' | '));
    await T.ctx.close();

    // ── 2. The entries' reads fail at load ───────────────────────────────────
    console.log('\n[the reads of the sales, daily, crushing and inventory entries fail at load]');
    await seedAll();
    T = await openPage([K.sales, K.daily, K.crush, K.inv]);
    for (const [name, g, again] of [['Sales', GRID.sales, 'auto'], ['Daily', GRID.daily, 'auto'], ['Crushing', GRID.crushing, 'tab']]) {
      await step(name, async () => {
        await tab(T, g.tab);
        const note = (await T.page.locator(g.tbody).innerText()).trim();
        check(`${name}: the table says the ${g.what} did not load (not "No … yet")`, /did not load from the server/.test(note), note);
        const reopen = async () => { await tab(T, 'home'); await tab(T, g.tab); };
        await failedRead(T, {
          name, key: g.key, what: g.what,
          change: async () => { await T.page.click(g.add); await quiet(T); },
          again: again === 'auto' ? 'auto' : reopen, reopen,
          shown: async () => {
            const n = arr(await getKey(g.key)).filter(r => String(r.date).startsWith(String(Y))).length;
            check(`  the table shows the ${n} stored this year`, await until(async () => await gridShown(T, g) === n, 3000), String(await gridShown(T, g)));
          },
        });
      });
    }
    await step('Inventory', async () => {
      await tab(T, 'inventory');
      await failedRead(T, {
        name: 'Inventory', key: K.inv, what: 'inventory entries',
        change: async () => { await T.page.click('#invAdjAddBtn'); await quiet(T); },
        again: 'auto', reopen: async () => { await tab(T, 'home'); await tab(T, 'inventory'); },
      });
    });
    check('no page errors', T.errors.length === 0, T.errors.join(' | '));
    await T.ctx.close();

    // ── 3. The Break-Even and Analytics settings' reads fail at load ─────────
    console.log('\n[the reads of the loss %, benchmarks, monthly fixed costs and royalty owners fail at load]');
    await seedAll();
    T = await openPage([K.loss, K.bench, K.fixed, K.roy]);
    await step('Loss %', async () => {
      await tab(T, 'analytics');
      await failedRead(T, {
        name: 'Loss %', key: K.loss, what: 'processing-loss percentages',
        change: async () => { await setBox(T, lossBox(T, 'North Pit'), '8'); },
        again: async () => { await tab(T, 'home'); await tab(T, 'analytics'); },
        kept: now => ({ ok: obj(now)['North Pit'] === 8 && obj(now)['River Pit'] === 12.5, detail: JSON.stringify(now) }),
      });
    });
    await step('Benchmarks', async () => {
      await tab(T, 'breakeven');
      await failedRead(T, {
        name: 'Benchmarks', key: K.bench, what: 'benchmark settings',
        change: async () => { await setBox(T, benchBox(T, 'price', 'lo'), '13'); },
        // Reset ranges, while they have not loaded: said before it is asked.
        afterRefused: async () => {
          const mark = T.log.length, dmark = T.dialogs.length;
          await T.page.click('button.be-bench-reset'); await quiet(T);
          check('  Reset ranges is not sent either', putsOf(T, K.bench, mark).length === 0);
          check('  and the page says why, without asking first', said(T, dmark).some(t => NOT_LOADED('benchmark settings').test(t))
            && !T.dialogs.slice(dmark).some(d => d.type === 'confirm'), JSON.stringify(T.dialogs.slice(dmark)));
        },
        again: async () => { await tab(T, 'home'); await tab(T, 'breakeven'); },
        kept: now => ({ ok: obj(now).laborRate === 33 && obj(obj(obj(now).ranges).price).lo === 13 && obj(obj(obj(now).ranges).price).hi === 18
          && obj(obj(obj(now).ranges).labor).hi === 37, detail: JSON.stringify(now) }),
      });
    });
    await step('Royalty owners', async () => {
      await failedRead(T, {
        name: 'Royalty owners', key: K.roy, what: 'royalty owners',
        change: async () => { await ownersOf(T, 'North Pit'); await addOwner(T); await closeOwners(T); },
        again: 'auto', reopen: async () => { await tab(T, 'home'); await tab(T, 'breakeven'); },
      });
    });
    await step('Monthly fixed costs', async () => {
      await failedRead(T, {
        name: 'Monthly fixed costs', key: K.fixed, what: 'monthly fixed costs',
        change: async () => { await setBox(T, await fixedBox(T, 'North Pit', ym(Y, 3)), '7000'); },
        again: 'auto', reopen: async () => { await tab(T, 'home'); await tab(T, 'breakeven'); },
        kept: (now, before) => { const k = keeps(K.fixed, now, before, 1); return { ok: k.ok && obj(obj(now)['North Pit'])[ym(Y, 3)] === 7000, detail: k.detail }; },
      });
    });
    check('no page errors', T.errors.length === 0, T.errors.join(' | '));
    await T.ctx.close();

    // ── 4. The Manage Lists read fails at load ───────────────────────────────
    console.log('\n[the read of the lists fails at load]');
    await seedAll();
    T = await openPage([K.lists]);
    await step('Manage Lists', async () => {
      await openLists(T);
      await failedRead(T, {
        name: 'Manage Lists', key: K.lists, what: 'lists',
        change: async () => { await addListItem(T, 'customer', 'Walk-in'); },
        // A CSV import names list items: before the lists load, nothing of it is imported.
        afterRefused: async () => {
          await closeLists(T);
          await tab(T, 'sales');
          const sales = await getKey(K.sales);
          const mark = T.log.length, dmark = T.dialogs.length;
          await uploadCsv(T, GRID.sales, toCsv([['Date', 'Customer', 'Product', 'Tons', 'Price / Ton'], [`${ym(Y, 5)}-10`, 'New Customer', '2A Stone', '10', '14']]));
          check('  a CSV import meanwhile sends nothing — not the sales, not the lists', putsOf(T, K.sales, mark).length === 0 && putsOf(T, K.lists, mark).length === 0,
            JSON.stringify(T.log.slice(mark).filter(e => e.m === 'PUT').map(e => e.key)));
          check('  and the page says why', said(T, dmark).some(t => NOT_LOADED('lists').test(t)), JSON.stringify(said(T, dmark)));
          check('  the stored sales are as they were', JSON.stringify(await getKey(K.sales)) === JSON.stringify(sales));
          await openLists(T);
        },
        again: 'auto', reopen: async () => { await closeLists(T); await openLists(T); },
      });
      await closeLists(T);
    });
    check('no page errors', T.errors.length === 0, T.errors.join(' | '));
    await T.ctx.close();

    // ── 5. The locked months' and filed periods' reads fail ──────────────────
    console.log('\n[the reads of the locked royalty months and filed sales-tax periods fail]');
    await seedAll();
    T = await openPage([K.royP, K.stxP]);
    await step('Locked royalty months', async () => {
      await tab(T, 'reports');
      await subTab(T, 'royalties');
      await failedRead(T, {
        name: 'Royalty months', key: K.royP, what: 'locked royalty months', noConfirm: true,
        change: async () => { await lockMonth(T, ym(Y, 3)); },
        again: 'auto', reopen: async () => { await subTab(T, 'salestax'); await subTab(T, 'royalties'); },
      });
    });
    await step('Filed sales-tax periods', async () => {
      await subTab(T, 'salestax');
      await failedRead(T, {
        name: 'Sales tax periods', key: K.stxP, what: 'filed sales-tax periods', noConfirm: true,
        change: async () => { await fileMonth(T, ym(Y, 3)); },
        again: async () => { await subTab(T, 'royalties'); await subTab(T, 'salestax'); },
      });
    });
    check('no page errors', T.errors.length === 0, T.errors.join(' | '));
    await T.ctx.close();

    // ── 6. Another user saved more: the server refuses the page's save ───────
    console.log('\n[the page read 2 entries, another user stored 10 more, the page adds one]');
    await cleanUp();
    await putKey(K.lists, { customer: [], product: [{ id: 'p1', name: '2A Stone', royalty: true }], equipment: [], tasks: [], employees: [], location: [NORTH] });
    await putKey(K.sales, [sale('h01', Y, 1, NORTH, 20), sale('h02', Y, 2, NORTH, 22)]);
    await putKey(K.daily, [daily('h01', Y, 1, NORTH, 8), daily('h02', Y, 2, NORTH, 7)]);
    await putKey(K.crush, [crush('h01', Y, 1, NORTH, 20), crush('h02', Y, 2, NORTH, 18)]);
    await putKey(K.inv, { basis: 'final', openings: [opening('o01', NORTH, 500)], adjustments: [adjust('a01', 1, 12)] });
    await putKey(K.roy, { 'North Pit': [owner('own1', 'Hale Family Trust', 5), owner('own2', 'County Land Co', 2)] });
    await putKey(K.fixed, { 'North Pit': { [ym(Y, 1)]: 9000, [ym(Y, 2)]: 8500 } });
    await putKey(K.royP, { [ym(Y, 1)]: ROY_REC, [ym(Y, 2)]: ROY_REC });
    await putKey(K.stxP, { [ym(Y, 1)]: STX_REC, [ym(Y, 2)]: STX_REC });
    await putKey(K.bench, BENCH);
    T = await openPage();
    const ten = (fn) => Array.from({ length: 10 }, (_, i) => fn(i));
    for (const [name, g, mk] of [
      ['Sales', GRID.sales, i => sale('x' + (i + 1), Y, i + 3, NORTH, 10 + i)],
      ['Daily', GRID.daily, i => daily('x' + (i + 1), Y, i + 3, NORTH, 5 + i % 4)],
      ['Crushing', GRID.crushing, i => crush('x' + (i + 1), Y, i + 3, NORTH, 12 + i)],
    ]) {
      await step(name, async () => {
        await tab(T, g.tab);
        await refusedWipe(T, {
          name, key: g.key,
          others: v => [...arr(v), ...ten(mk)],
          change: async () => { await T.page.click(g.add); },
          shows: async () => check('  the table shows the 12', await until(async () => await gridShown(T, g) === 12, 3000), String(await gridShown(T, g))),
        });
      });
    }
    await step('Inventory', async () => {
      await tab(T, 'inventory');
      await refusedWipe(T, {
        name: 'Inventory', key: K.inv,
        others: v => ({ ...obj(v), adjustments: [...arr(obj(v).adjustments), ...ten(i => adjust('b' + (i + 1), 10 + i, 5))] }),
        change: async () => { await T.page.click('#invAdjAddBtn'); },
        shows: async () => {
          const n = async () => (await T.page.locator('#invAdjTbody tr:has(button.row-del-btn)').count()) + (await T.page.locator('#invOpenTbody tr:has(button.row-del-btn)').count());
          check('  the tables show the 12', await until(async () => await n() === 12, 3000), String(await n()));
        },
      });
    });
    await step('Manage Lists', async () => {
      await openLists(T);
      await refusedWipe(T, {
        name: 'Manage Lists', key: K.lists,
        others: v => ({ ...obj(v), customer: [...arr(obj(v).customer), ...ten(i => ({ id: 'cc' + (i + 1), name: 'Customer ' + (i + 1) }))] }),
        change: async () => { await addListItem(T, 'customer', 'Walk-in'); },
        shows: async () => {
          const n = () => T.page.locator('#manageListsBackdrop .ml-item').count();
          check('  the dialog shows the 12', await until(async () => await n() === 12, 3000), String(await n()));
        },
      });
      await closeLists(T);
    });
    await step('Royalty owners', async () => {
      await tab(T, 'breakeven');
      await refusedWipe(T, {
        name: 'Royalty owners', key: K.roy,
        others: v => ({ ...obj(v), 'River Pit': ten(i => owner('rv' + (i + 1), 'River owner ' + (i + 1), 1)) }),
        change: async () => { await ownersOf(T, 'North Pit'); await addOwner(T); },
        shows: async () => {
          const n = () => T.page.locator('#royaltyOwnersBody .ro-row').count();
          check('  the dialog shows North Pit\'s 2 owners again', await until(async () => await n() === 2, 3000), String(await n()));
        },
      });
      await closeOwners(T);
    });
    await step('Monthly fixed costs', async () => {
      await refusedWipe(T, {
        name: 'Monthly fixed costs', key: K.fixed,
        others: v => ({ ...obj(v), 'River Pit': Object.fromEntries(ten(i => [ym(Y, i + 1), 1000 + i])) }),
        change: async () => { await setBox(T, await fixedBox(T, 'North Pit', ym(Y, 3)), '7000'); },
        shows: async () => check('  the box shows no cost for the month again', await until(async () => (await (await fixedBox(T, 'North Pit', ym(Y, 3))).inputValue()) === '', 3000)),
      });
    });
    await step('Locked royalty months', async () => {
      await tab(T, 'reports');
      await subTab(T, 'royalties');
      await refusedWipe(T, {
        name: 'Royalty months', key: K.royP,
        others: v => ({ ...obj(v), ...Object.fromEntries(ten(i => [ym(Y - 1, i + 1), ROY_REC])) }),
        change: async () => { await lockMonth(T, ym(Y, 3)); },
        shows: async () => check('  the month picker shows the 12 locked', await until(async () => await optionsMarked(T, '#royaltyMonthSelect', '— locked') === 12, 3000),
          String(await optionsMarked(T, '#royaltyMonthSelect', '— locked'))),
      });
    });
    await step('Filed sales-tax periods', async () => {
      await subTab(T, 'salestax');
      await refusedWipe(T, {
        name: 'Sales tax periods', key: K.stxP,
        others: v => ({ ...obj(v), ...Object.fromEntries(ten(i => [ym(Y - 1, i + 1), STX_REC])) }),
        change: async () => { await fileMonth(T, ym(Y, 3)); },
        shows: async () => check('  the period picker shows the 12 filed', await until(async () => await optionsMarked(T, '#stxPeriodSelect', '— filed') === 12, 3000),
          String(await optionsMarked(T, '#stxPeriodSelect', '— filed'))),
      });
    });

    // ── 7. The server could not check a save ─────────────────────────────────
    console.log('\n[the server could not read what is stored to check a save (503)]');
    await step('Sales', async () => {
      await tab(T, 'sales');
      let id = null;
      await unchecked(T, {
        name: 'Sales', key: K.sales,
        first: async () => { await T.page.click(GRID.sales.add); },
        next: async () => { id = await newestId(T, GRID.sales); await (await rowOf(T, GRID.sales, id)).locator('td.col-num input').first().fill('5'); },
        kept: (now, before) => { const k = keeps(K.sales, now, before, 1); return { ok: k.ok && arr(now).find(r => String(r.id) === id)?.tons === 5, detail: k.detail }; },
      });
    });
    await step('Manage Lists', async () => {
      await openLists(T);
      await unchecked(T, {
        name: 'Manage Lists', key: K.lists,
        first: async () => { await addListItem(T, 'customer', 'Quarry Walk-in'); },
        next: async () => { await addListItem(T, 'customer', 'Second Walk-in'); },
        kept: (now, before) => keeps(K.lists, now, before, 2),
      });
      await closeLists(T);
    });
    await step('Monthly fixed costs', async () => {
      await tab(T, 'breakeven');
      await unchecked(T, {
        name: 'Monthly fixed costs', key: K.fixed,
        first: async () => { await setBox(T, await fixedBox(T, 'North Pit', ym(Y, 4)), '5000'); },
        next: async () => { await setBox(T, await fixedBox(T, 'North Pit', ym(Y, 5)), '5100'); },
        kept: (now, before) => keeps(K.fixed, now, before, 2),
      });
    });
    check('no page errors', T.errors.length === 0, T.errors.join(' | '));
    await T.ctx.close();
  } finally {
    failStoredRead = null;
    await cleanUp().catch(() => {});
    await browser.close().catch(() => {});
    server.close();
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed  (${Math.round((Date.now() - t0) / 1000)} s)`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
