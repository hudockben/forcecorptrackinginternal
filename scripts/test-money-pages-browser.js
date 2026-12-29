#!/usr/bin/env node
'use strict';
/**
 * Build 4 of the job pages below level 3: what they send and keep of job
 * money, in a real browser, over the real handlers and a real Postgres,
 * signed in with real tokens.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-money-pages-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser)
 *
 * Below level 3 a job page draws no job money, and from build 4 it sends and
 * keeps none either, so the server can stop sending it (bid prices, rates,
 * daily-row money): the page draws from what the server says instead — a bid
 * line's priced mark and its weight in percent complete, a Daily Tracking
 * row's "no price" flags, the rates a trucking save stored. Checked on
 * tracker.html, paving.html and kiewit-pinetree.html at level 2:
 *
 *   - a Daily Tracking row goes without its rate, machine price, unit cost,
 *     cost or the import totals, and says costFree, from every way one is
 *     written: added, the cells edited (the page's own handler), copied (the
 *     copy names its source: copyOf), added several at once, filled by the
 *     drag, an edit still waiting when the page closes, and Daily Entry on a
 *     phone, whose form holds no machine price; the write-ahead log keeps the
 *     row as sent. The server prices them from the lists, or from the source;
 *   - the browser's copy of the jobs holds no bid price and no year's bid
 *     budget (a priced line is marked priced), whatever an older build left
 *     in it: the cached copy the page first draws from is without them too;
 *   - no read of the inventory, the Scale of Economy entries or the
 *     financial settings;
 *   - a pin is a partial update of the job ({ pinned }), no bid sent;
 *   - Trucking: a truck type picked clears the entry's rate, and the rate the
 *     server filled comes back on the entry and the screen.
 *
 * At level 3 every one of those sends what build 3 sent, request for request
 * (build 3's pages read from git). Level 1 (Daily Entry) and the sales level
 * (what the page reads and keeps) on Turf. Then, with what the server sends
 * below level 3 since it holds the prices back (the job read without them,
 * each line with its share of the bid: api/lib/money-redact.js redactJob):
 *
 *   - percent complete, on a job of about 200 bid lines with a cost code
 *     made only of lines under 0.1% of the bid, reads within a point of
 *     level 3's, for the job and for every cost code;
 *   - level 3 setting a line's quantity, or a change order on it, drops the
 *     quantity the server kept for the line's weight (pctBasis), on all
 *     three pages, so the weight below level 3 follows;
 *   - the priced mark and the weights a bid line's save, or a job's save
 *     (a change order), is answered with are taken on, without a reload;
 *   - the "No price on file" flags a daily write is answered with are taken
 *     on, and drawn (stood in for in the first check);
 *   - and on all three pages, as the server sends them (S11): the rows are
 *     read without their money, each with its flags, so an entry stored at no
 *     rate shows "No price on file" even where its employee has one on the
 *     list now; an hours edit keeps it (the stored rate is kept), and the
 *     employee changed to one on the list clears it, from the write's answer.
 *
 * Only this test's company (S8MONEYPG) is written, and it is taken off.
 */
let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
const path   = require('path');
const http   = require('http');
const fs     = require('fs');
const Module = require('module');
const { execFileSync } = require('child_process');
const { Pool } = require('pg');

const ROOT   = path.resolve(__dirname, '..');
const CHROME = process.env.PW_CHROMIUM || '/opt/pw-browsers/chromium';
const URL_   = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }
process.env.JWT_SECRET = process.env.JWT_SECRET || 'money-pages-secret';
process.env.DATABASE_URL = URL_;
const CO = 'S8MONEYPG';

// ── The builds: 4 as in this checkout, 3 the last one before it ──────────
const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
function commitOf(ref) { try { return git('rev-parse', '--verify', '--quiet', ref + '^{commit}').trim(); } catch { return ''; } }
function firstWith(text) {
  try { return git('log', '--format=%H', '-S' + text, '--', 'tracker.html').trim().split('\n').filter(Boolean).pop() || ''; }
  catch { return ''; }
}
const fileCache = new Map();
function fileAt(sha, rel) {
  const k = sha + ':' + rel;
  if (!fileCache.has(k)) {
    let body = null;
    try { body = execFileSync('git', ['show', k], { cwd: ROOT, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { body = null; }
    fileCache.set(k, body);
  }
  return fileCache.get(k);
}
const FOUR  = firstWith("const FCT_PAGE_REV = '4';");
const THREE = FOUR ? commitOf(FOUR + '^') : commitOf('HEAD');
if (!THREE || !/const FCT_PAGE_REV = '3';/.test(String(fileAt(THREE, 'tracker.html') || ''))) {
  console.log('SKIP: the build 3 pages are not in this clone\'s history (git fetch --deepen=300, then run again)');
  process.exit(1);
}

// ── The server: the real handlers on Postgres ────────────────────────────
const pool = new Pool({ connectionString: URL_, max: 6 });
const neonShim = () => (strings, ...vals) => {
  if (typeof strings === 'string') return pool.query(strings, vals[0] || []).then(r => r.rows);
  const text = strings.reduce((q, s, i) => q + s + (i < vals.length ? '$' + (i + 1) : ''), '');
  return pool.query(text, vals).then(r => r.rows);
};
const SYNC = path.resolve(ROOT, 'api/lib/sync-normalized.js');
const orig = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === '@neondatabase/serverless') return { neon: neonShim };
  let resolved = null;
  try { resolved = Module._resolveFilename(request, parent, isMain); } catch { /* not a file */ }
  if (resolved === SYNC) return { syncForKey: async () => {} };
  return orig.apply(this, arguments);
};
const jwt = require('jsonwebtoken');
const H = {
  data:     require(path.join(ROOT, 'api/data/[key].js')),
  bid:      require(path.join(ROOT, 'api/bid-items.js')),
  rows:     require(path.join(ROOT, 'api/daily-rows.js')),
  trucking: require(path.join(ROOT, 'api/trucking.js')),
};

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 700) : ''}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(cond, ms = 10000) { const end = Date.now() + ms; while (Date.now() < end) { if (await cond()) return true; await sleep(100); } return false; }
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
// Two stored values alike, whatever order Postgres keeps their keys in.
const canon = v => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object'
  ? Object.keys(v).sort().reduce((o, k) => { o[k] = canon(v[k]); return o; }, {}) : v);
const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));

// The three pages, and the keys each keeps its division's records under.
const PAGES = {
  T: { name: 'Turf', file: 'tracker.html', division: 'turf', pre: 'fct_' },
  P: { name: 'Paving', file: 'paving.html', division: 'paving', pre: 'fct_paving_' },
  K: { name: 'Kiewit', file: 'kiewit-pinetree.html', division: 'kiewit', pre: 'fct_kiewit_' },
};
// Build 10's pages (PR 6 G5) save a trucking ticket one op at a time (POST
// /api/trucking, the TICKET OPS block), not the whole list: their truck type
// pick is a `set` of that ticket.
const opsOn = X => fs.readFileSync(path.join(ROOT, PAGES[X].file), 'utf8').includes('/* ══ TICKET OPS: begin');
const keysOf = X => {
  const p = PAGES[X].pre;
  return { job: p + 'project_', index: p + 'projects_index', lists: p + 'lists', inventory: p + 'inventory', scale: p + 'scale_manual',
    fin: p + 'fin_settings', cost: p + 'cost_rows', trucking: 'fct_trucking:' + PAGES[X].division };
};
// Money a Daily Tracking row may not carry from a page below level 3
// (unit_cost and material_cost only with a purchase order).
const ROW_MONEY = ['rate', 'equip_unit_cost', 'equip_total_override', 'total_cost', 'unit_cost', 'material_cost', 'noPrice'];
const PRICE_KEYS = ['unit_cost', 'unitCost', 'bid_item_cost', 'bidItemCost'];

const PEOPLE = {
  T3: { turf: 'level3' }, T2: { turf: 'level2' }, T1: { turf: 'level1' }, TS: { turf: 'sales' },
  P3: { paving: 'level3' }, P2: { paving: 'level2' }, K3: { kiewit: 'level3' }, K2: { kiewit: 'level2' },
};
const U = {};
async function teardown() {
  await q('DELETE FROM daily_tracking WHERE company_code = $1', [CO]);
  await q('DELETE FROM trucking_entries WHERE company_code = $1', [CO]);
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM users WHERE company_code = $1', [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}
async function setup() {
  await teardown();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Money Pages Test', $2)`, [CO, ['turf', 'paving', 'kiewit', 'mansio']]);
  for (const [name, roles] of Object.entries(PEOPLE)) {
    const username = 's8money_' + name.toLowerCase();
    const [row] = await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles) VALUES ($1, $2, 'x', 'level1', $3::jsonb) RETURNING id`,
      [username, CO, JSON.stringify(roles)]);
    const level = Object.values(roles)[0];
    U[name] = {
      token: jwt.sign({ userId: row.id, username, companyCode: CO, role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' }),
      user: { id: row.id, username, name: username, companyCode: CO, role: level, divisionRoles: roles,
              allowedDivisions: Object.keys(roles), isPlatformAdmin: false },
    };
  }
}
const putKey = (key, value) => q(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [CO + ':' + key, JSON.stringify(value)]);
const getKey = async key => { const r = await q('SELECT value FROM app_data WHERE key = $1', [CO + ':' + key]); return r.length ? r[0].value : undefined; };
const storedRow = async id => (await q(`SELECT row_id, employee, rate::float8 AS rate, labor_hours::float8 AS labor_hours, equipment,
    equip_unit_cost::float8 AS equip, equip_hours::float8 AS equip_hours, quantity::float8 AS quantity
  FROM daily_tracking WHERE company_code = $1 AND row_id = $2`, [CO, String(id)]))[0];

const JOB = 'mpjob';
const LISTS = () => ({
  equipment: [{ name: 'Tri-Axle 12', unit_cost: 95 }, { name: 'Excavator 320', unit_cost: 85 }],
  employees: [{ name: 'Ann', non_prevailing_rate: 31, prevailing_rate: 52.5, job_class: 'Laborer' },
              { name: 'Dale', non_prevailing_rate: 30, prevailing_rate: 45, job_class: 'Trucking' }],
  suppliers: [],
});
const JOB_RECORD = () => ({ id: JOB, 'project-name': 'Money Job', status: 'In Progress', 'contract-amount': '50000',
  'start-date': '2026-03-01', 'end-date': '2027-06-30',
  'contract-years': { rest: '2027', years: [{ year: '2026', amount: '30000', bid: '6000' }] },
  bidItems: [
    { id: 'b1', cost_code: 'Site', sub_code: 'Grade', unit: 'SY', quantity: '1000', unit_cost: '5', change_orders: [] },
    { id: 'b2', cost_code: 'Site', sub_code: 'Stone', unit: 'TN', quantity: '500', unit_cost: '2', change_orders: [] },
    { id: 'b3', cost_code: 'Site', sub_code: 'Extra', unit: 'LS', quantity: '1', change_orders: [] },
  ] });
const TR = (id, extra) => Object.assign({ id, tr_number: 'TR-' + id, driver: 'Dale', truck_type: 'Excavator 320', project_id: '',
  date: '2026-12-10', material_hauled: 'Stone', loads: '3', rate: '100', hours: '8', status: 'pending', notes: '', cost_code: '', sub_code: '' }, extra || {});
async function seed(X) {
  const k = keysOf(X);
  await q('DELETE FROM daily_tracking WHERE company_code = $1', [CO]);
  await q('DELETE FROM trucking_entries WHERE company_code = $1', [CO]);
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await putKey(k.job + JOB, JOB_RECORD());
  await putKey(k.index, { ids: [JOB], _ts: 1000 });
  await putKey(k.lists, LISTS());
  await putKey(k.inventory, [{ id: 'n1', inv_number: 'INV-0001', project_id: '', date: '2026-12-10', rubber_type: 'SBR', bags_produced: '20', unit_cost: '12.5' }]);
  await putKey(k.scale, [{ id: 's1', job: 'Old Field', total_cost: '45000' }]);
  await putKey(k.fin, { overhead: '12' });
  await putKey(k.trucking, [TR('t1')]);
  await q(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, employee, job_class, cost_code, sub_code,
             rate, labor_hours, equipment, equip_unit_cost, equip_hours, quantity)
           VALUES ('d1', $1, $2, $3, '2026-12-10', 'Ann', 'Laborer', 'Site', 'Grade', 31, 8, 'Excavator 320', 85, 2, 10)`, [JOB, CO, PAGES[X].division]);
}

// ── The pages ────────────────────────────────────────────────────────────
let BASE = '';
const server = http.createServer((rq, res) => {
  const m = /^\/b([34])\/(.*)$/.exec(decodeURIComponent(rq.url.split('?')[0]));
  let body = null;
  if (m && m[1] === '4') {
    const f = path.join(ROOT, m[2]);
    if (f.startsWith(ROOT + path.sep) && fs.existsSync(f) && !fs.statSync(f).isDirectory()) body = fs.readFileSync(f);
  } else if (m) body = fileAt(THREE, m[2]);
  if (!body) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': /\.js$/.test(m[2]) ? 'text/javascript' : /\.css$/.test(m[2]) ? 'text/css' : 'text/html' });
  res.end(body);
});

// Each write is handed to its handler in the order the page sent it, one at
// a time. `after(out)` may add to an answer (what a later server will say).
let chain = Promise.resolve();
function viaHandler(handler, route, query, after) {
  const rq = route.request();
  let body = {};
  try { body = rq.postData() ? JSON.parse(rq.postData()) : {}; } catch { body = {}; }
  const run = () => new Promise(resolve => {
    const vreq = { method: rq.method(), query, headers: rq.headers(), body };
    const vres = { statusCode: 200, setHeader() {}, status(c) { this.statusCode = c; return this; },
      json(o) { resolve({ status: this.statusCode, body: o }); return this; }, end() { resolve({ status: this.statusCode, body: null }); return this; } };
    Promise.resolve(handler(vreq, vres)).catch(err => resolve({ status: 500, body: { error: err.message } }));
  });
  const p = rq.method() === 'GET' ? run() : (chain = chain.then(run, run));
  return p.then(({ status, body: out }) => {
    const sent = after ? after(status, out, body) : out;
    route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(sent) }).catch(() => {});
    return status;
  });
}

let browser = null;
/**
 * A tab of `build` (3 or 4) of page X, signed in as `who`. opts.answer(kind,
 * key, status, out, body): what the server says, changed (stand-ins for a
 * later server). opts.holdIndex: the job index's first read waits for
 * tab.release(), so what the page draws from its cached copy can be read.
 * opts.storage: localStorage set before the page loads.
 */
async function openTab(build, who, X, opts = {}) {
  const ctx = opts.ctx || await browser.newContext({ viewport: { width: 1500, height: 1000 }, locale: 'en-US' });
  const page = await ctx.newPage();
  const errors = [], log = [];
  let release = () => {};
  const held = opts.holdIndex ? new Promise(r => { release = r; }) : null;
  let heldOnce = false;
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.dismiss().catch(() => {}));
  await page.addInitScript(({ t, user, division, storage }) => {
    localStorage.setItem('fct_token', t);
    localStorage.setItem('fct_user', JSON.stringify(user));
    localStorage.setItem('fct_division', division);
    Object.entries(storage || {}).forEach(([k, v]) => { if (!sessionStorage.getItem('s8_storage_set')) localStorage.setItem(k, v); });
    sessionStorage.setItem('s8_storage_set', '1');
    ['turf', 'paving', 'kiewit', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 60000 ? 0 : every(fn, ms, ...rest));
  }, { t: U[who].token, user: U[who].user, division: PAGES[X].division, storage: opts.storage || null });
  const answer = opts.answer || null;
  await page.route('**/api/**', async route => {
    const rq = route.request(), url = new URL(rq.url()), p = url.pathname, m = rq.method();
    const qy = Object.fromEntries(url.searchParams);
    let body = null;
    try { body = rq.postData() ? JSON.parse(rq.postData()) : null; } catch { body = null; }
    const json = (b, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    const note = (kind, key) => { const e = { m, kind, key, keys: qy.keys || qy.prefix || '', body, named: rq.headers()['x-fct-page-rev'] }; log.push(e); return e; };
    const after = kind => (answer ? (status, out, sent) => answer(kind, qy.key || '', status, out, sent, m) : null);
    if (p.startsWith('/api/data/')) {
      const key = decodeURIComponent(p.slice('/api/data/'.length));
      const e = note('data', key);
      if (held && !heldOnce && m === 'GET' && key === keysOf(X).index) { heldOnce = true; await held; }
      e.status = await viaHandler(H.data, route, { ...qy, key }, answer ? (status, out, sent) => answer('data', key, status, out, sent, m) : null);
      return;
    }
    if (p === '/api/bid-items') { const e = note('bid-items', qy.id || ''); e.status = await viaHandler(H.bid, route, qy, after('bid-items')); return; }
    if (p === '/api/daily-rows') { const e = note('daily-rows', qy.id || ''); e.status = await viaHandler(H.rows, route, qy, after('daily-rows')); return; }
    if (p === '/api/trucking') { const e = note('trucking', ''); e.status = await viaHandler(H.trucking, route, qy, after('trucking')); return; }
    if (p === '/api/purchase-orders') return json(m === 'GET' ? { purchaseOrders: [], updatedAt: null } : { ok: true });
    if (p === '/api/deadlines') return json(m === 'GET' ? { deadlines: [] } : { ok: true });
    if (p === '/api/job-overtime') return json({ jobs: {} });
    if (p === '/api/projects') return json(m === 'GET' ? { projects: [] } : { ok: true });
    return json({});
  });
  await page.goto(`${BASE}/b${build}/${PAGES[X].file}`);
  const tab = { ctx, page, errors, log, release: () => release() };
  if (held) return tab;
  await page.waitForFunction(() => typeof _projectsLoaded !== 'undefined' && _projectsLoaded, null, { timeout: 30000 });
  await quiet(log);
  return tab;
}
// No request for 1.5 s, and none still being answered.
async function quiet(log, ms = 1500) {
  let last = -1;
  await until(async () => {
    const n = log.length, open = log.some(e => e.status === undefined && e.kind !== 'beacon');
    const done = n === last && !open; last = n; if (!done) await sleep(ms); return done;
  }, 60000);
  await chain;
}
const saveError = page => page.evaluate(() => {
  const b = document.getElementById('save-error-banner');
  return b && b.style.display !== 'none' ? document.getElementById('save-error-msg').textContent : '';
});
// The rows a daily write sent, each as sent.
const rowsSent = entries => entries.filter(e => e.kind === 'daily-rows' && (e.m === 'POST' || e.m === 'PUT') && e.body)
  .flatMap(e => (Array.isArray(e.body.rows) ? e.body.rows : e.body.row ? [e.body.row] : []));
const moneyIn = row => ROW_MONEY.filter(k => Object.prototype.hasOwnProperty.call(row || {}, k)
  && !((k === 'unit_cost' || k === 'material_cost') && String(row.po_num == null ? '' : row.po_num).trim() !== ''));
const since = (log, n) => log.slice(n);
// A Daily Tracking cell edited as the page takes it: a picker commits its
// value (input, then change); a typed box sends input, then change on blur.
const dailySet = (page, i, f, value) => page.evaluate(({ job, i, f, value }) => {
  const el = document.querySelector(`#daily-tbody-${job} [data-f="${f}"][data-i="${i}"]`);
  if (!el) throw new Error('no ' + f + ' cell on row ' + i);
  el.value = value;
  if (el.classList.contains('cb-input')) return cbCommitInput(el);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}, { job: JOB, i, f, value });
const rowIndex = (page, id) => page.evaluate(({ job, id }) => (getProj(job).dailyRows || []).findIndex(r => String(r.id) === String(id)), { job: JOB, id });
const pickTR = (page, id, field, value) => page.evaluate(({ id, field, value }) => {
  const el = document.querySelector(`#trucking-root [data-tr-id="${id}"][data-tr-field="${field}"]`);
  if (!el) throw new Error('no ' + field + ' box for ' + id);
  el.value = value;
  el.dispatchEvent(new Event('change', { bubbles: true }));
  const tr = truckingEntries.find(t => t.id === id);
  const rate = document.querySelector(`#trucking-root input[data-tr-id="${id}"][data-tr-field="rate"]`);
  return { rate: tr.rate, shown: rate ? rate.value : null };
}, { id, field, value });

/**
 * The same steps on any tab: Daily Tracking opened from the job card, a row
 * added and its cells edited, the stored row copied, two added at once, a
 * value dragged down, an edit left waiting as the page closes; Daily Entry;
 * a pin; a truck type picked on a new Trucking entry. Returns what each step
 * sent, and what the write-ahead log held as the row was added.
 */
async function stepsOn(tab, opts = {}) {
  const { page, log } = tab;
  const out = {};
  const step = async (name, fn) => { const n = log.length; const r = await fn(); await quiet(log); out[name] = { sent: since(log, n), r }; return r; };

  await page.evaluate(job => openDailyView(job), JOB);
  await page.waitForFunction(job => !!document.getElementById('daily-tbody-' + job), JOB, { timeout: 15000 });
  await quiet(log);
  await step('add', () => page.evaluate(job => {
    addDailyRow(job);
    const p = getProj(job), row = p.dailyRows[p.dailyRows.length - 1];
    const wal = JSON.parse(localStorage.getItem(_WAL_KEY) || '{}');
    return { id: String(row.id), wal: wal['post_' + row.id] || null };
  }, JOB));
  const added = out.add.r.id;
  await step('edit', async () => {
    const i = await rowIndex(page, added);
    await dailySet(page, i, 'employee', 'Ann');
    await dailySet(page, i, 'labor_hours', '6');
    await dailySet(page, i, 'equipment', 'Excavator 320');
    await dailySet(page, i, 'equip_hours', '2');
    await dailySet(page, i, 'quantity', '5');
    return page.evaluate(({ job, id }) => { const r = getProj(job).dailyRows.find(x => String(x.id) === id); return { rate: r.rate, equip: r.equip_unit_cost }; }, { job: JOB, id: added });
  });
  await step('copy', async () => {
    const i = await rowIndex(page, 'd1');
    return page.evaluate(({ job, i }) => { copyDailyRow(job, i); const p = getProj(job); return String(p.dailyRows[p.dailyRows.length - 1].id); }, { job: JOB, i });
  });
  await step('mass', () => page.evaluate(job => {
    const input = document.getElementById('daily-mass-count');
    input.value = '2';
    massAddDailyRows(job);
    return getProj(job).dailyRows.slice(-2).map(r => String(r.id));
  }, JOB));
  await step('drag', () => page.evaluate(job => {
    const tbody = document.getElementById('daily-tbody-' + job);
    const at = [...tbody.children].map(tr => { const m = tr.querySelector(`[data-proj="${job}"][data-f]`); return m ? parseInt(m.dataset.i, 10) : NaN; }).filter(n => !isNaN(n));
    _fillDrag = { projId: job, field: 'quantity', srcIdx: at[0], endIdx: at[2], value: '12' };
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    return [at[1], at[2]].map(i => String(getProj(job).dailyRows[i].id));
  }, JOB));
  await step('unload', () => page.evaluate(job => {
    const r = getProj(job).dailyRows.find(x => String(x.id) === 'd1');
    r.quantity = '14';
    drPutDebounced(r.id, r);
    window.dispatchEvent(new Event('beforeunload'));
    return String(r.id);
  }, JOB));
  if (opts.mobile !== false) {
    await page.evaluate(() => document.querySelector('.tab-btn[data-tab="mob-entry"]').click());
    await page.waitForFunction(() => !!document.getElementById('mob-project') && !!document.querySelector('#mob-equip-blocks .mob-eq-sel'), null, { timeout: 15000 });
    out.mobileForm = await page.evaluate(() => ({
      priced: document.querySelectorAll('#mob-entry-root [data-uc]').length,
      machines: document.querySelectorAll('#mob-equip-blocks .mob-eq-sel option[value="Excavator 320"]').length,
    }));
    await step('mobile', () => page.evaluate(job => {
      document.getElementById('mob-project').value = job;
      document.getElementById('mob-emp-Ann').checked = true;
      document.querySelector('.mob-hrs-inp[data-block="0"]').value = '7';
      const eq = document.querySelector('#mob-equip-blocks .mob-eq-sel');
      eq.value = 'Excavator 320';
      eq.dispatchEvent(new Event('change', { bubbles: true }));
      document.querySelector('#mob-equip-blocks .mob-eq-hrs').value = '3';
      document.querySelector('#mob-equip-blocks .mob-eq-op').value = 'Ann';
      return submitMobileEntry().then(() => String(getProj(job).dailyRows.slice(-1)[0].id));
    }, JOB));
  }
  // The pin's whole-job save, at level 3, is held a moment (saveProject).
  await step('pin', async () => { const v = await page.evaluate(job => { togglePin(job); return getProj(job).pinned; }, JOB); await sleep(2500); return v; });
  if (opts.trucking !== false) {
    await page.evaluate(() => document.querySelector('.tab-btn[data-tab="trucking"]').click());
    await page.waitForFunction(() => !!document.getElementById('trucking-root'), null, { timeout: 15000 });
    await quiet(log);
    const id = await page.evaluate(() => { addTR(); renderTruckingTab(); return truckingEntries[truckingEntries.length - 1].id; });
    await quiet(log);
    await step('truck', async () => {
      const atPick = await pickTR(page, id, 'truck_type', 'Tri-Axle 12');
      return { id, atPick };
    });
    out.truck.after = await page.evaluate(id => {
      const tr = truckingEntries.find(t => t.id === id);
      const rate = document.querySelector(`#trucking-root input[data-tr-id="${id}"][data-tr-field="rate"]`);
      const local = JSON.parse(localStorage.getItem(PAGE_TRUCKING_KEY()) || '[]').find(t => t && t.id === id) || {};
      return { rate: tr.rate, shown: rate ? rate.value : null, local: local.rate };
      function PAGE_TRUCKING_KEY() { return ({ turf: 'fct_trucking', paving: 'fct_paving_trucking', kiewit: 'fct_kiewit_trucking' })[DIVISION]; }
    }, id);
  }
  return out;
}

// What a request was, for comparing two builds: what it did and to what, and
// for a daily row the fields it carried (ids and times differ run to run).
function shapeOf(e) {
  const rows = e.kind === 'daily-rows' && e.body ? (Array.isArray(e.body.rows) ? e.body.rows : e.body.row ? [e.body.row] : []) : [];
  const fields = rows.map(r => Object.keys(r).filter(k => k !== 'id').sort().join(',')).sort().join(' | ');
  const what = e.kind === 'daily-rows' ? (e.key ? 'row' : 'rows') : e.kind === 'bid-items' ? 'line' : e.key;
  const keys = e.kind === 'data' && e.body && e.body.fields ? Object.keys(e.body.fields).sort().join(',') : '';
  return `${e.m} ${e.kind} ${what}${keys ? ' {' + keys + '}' : ''}${fields ? ' [' + fields + ']' : ''}${e.body && e.body.costFree ? ' costFree' : ''}`;
}
// Who is on the page (fct_presence) is read and written on its own clock: left out.
const shapes = entries => entries.filter(e => e.key !== 'fct_presence').map(shapeOf).sort();

// A bid line's dollars, as level 3 weighs it in percent complete (the fixture's control).
const effQty = b => (parseFloat(b.quantity) || 0) + (b.change_orders || []).reduce((s, co) => s + (parseFloat(co.qty_delta) || 0), 0);
const lineDollars = b => Math.abs(effQty(b) * (parseFloat(b.unit_cost) || 0));

(async () => {
  BASE = await new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  try {
    await setup();

    // ── Level 2, on each page: nothing money is sent or kept ────────────────
    for (const X of ['T', 'P', 'K']) {
      const P = PAGES[X], k = keysOf(X);
      console.log(`\n[${P.name}, level 2, build 4: no job money sent or kept]`);
      await seed(X);
      const tab = await openTab(4, X + '2', X);
      const boot = tab.log.slice();
      const read = re => boot.filter(e => e.m === 'GET' && e.kind === 'data' && (re.test(e.key) || String(e.keys).split(',').some(x => re.test(x))));
      // Build 10 on every page: its job saves carry versions (build 5), its
      // lists are changed one entry at a time (build 6), the CRM's records
      // too (build 7), the templates, Scale of Economy entries and unit
      // settings (build 8), other people's daily entries are read and one
      // is deleted in one call (build 9), a trucking ticket is saved at a
      // time (build 10), and an inventory entry (build 11).
      assert('the page is build 11', await tab.page.evaluate(() => FCT_PAGE_REV) === '11');
      assert('no read of the inventory, the Scale of Economy entries or the financial settings',
        read(/inventory$|scale_manual$|fin_settings$/).length === 0, JSON.stringify(read(/inventory$|scale_manual$|fin_settings$/).map(e => e.key)));
      const copy = await tab.page.evaluate(() => JSON.parse(localStorage.getItem(PROJECTS_KEY) || '[]'));
      const cj = copy.find(p => p && p.id === JOB) || {};
      const lines = cj.bidItems || [];
      assert('the browser\'s copy of the jobs holds no bid price', lines.length === 3 && lines.every(b => PRICE_KEYS.every(key => !(key in b))), JSON.stringify(lines));
      assert('  a priced line marked priced, the unpriced one not', lines.filter(b => b.priced === true).map(b => b.id).join(' ') === 'b1 b2', JSON.stringify(lines.map(b => [b.id, b.priced])));
      assert('  and no year\'s bid budget', Array.isArray((cj['contract-years'] || {}).years) && cj['contract-years'].years.every(y => !('bid' in y) && y.amount === '30000'),
        JSON.stringify(cj['contract-years']));

      const s = await stepsOn(tab);
      const all = ['add', 'edit', 'copy', 'mass', 'drag', 'unload', 'mobile'];
      for (const name of all) {
        const rows = rowsSent(s[name].sent);
        assert(`${name}: its rows sent without money, each saying costFree`, rows.length > 0 && rows.every(r => moneyIn(r).length === 0 && r.costFree === true),
          JSON.stringify(rows.map(r => [moneyIn(r), r.costFree])));
      }
      assert('add: the write-ahead log keeps the row as sent', s.add.r.wal && s.add.r.wal.row && moneyIn(s.add.r.wal.row).length === 0 && s.add.r.wal.row.costFree === true,
        JSON.stringify(s.add.r.wal));
      assert('edit: (control) the page itself still worked the row out (in hand, not sent)', s.edit.r.rate !== undefined, JSON.stringify(s.edit.r));
      // Ann on the Excavator 320 with labour hours: Kiewit's operator rate (75,
      // api/lib/operator-rate.js) there, her list's 31 on Turf and Paving.
      const annRate = P.division === 'kiewit' || P.division === 'mansio' ? 75 : 31;
      const editStored = await storedRow(s.add.r.id);
      assert(`edit: stored priced from the lists: Ann at ${annRate}, the machine at 85`, editStored && editStored.rate === annRate && editStored.equip === 85 && editStored.labor_hours === 6,
        JSON.stringify(editStored));
      const copySent = rowsSent(s.copy.sent)[0] || {};
      assert('copy: the copy names its source (copyOf d1)', copySent.copyOf === 'd1', JSON.stringify(copySent));
      const copyStored = await storedRow(s.copy.r);
      assert('copy: stored with its source\'s money', copyStored && copyStored.rate === annRate && copyStored.equip === 85, JSON.stringify(copyStored));
      assert('mass: two rows in one write', rowsSent(s.mass.sent).length === 2, JSON.stringify(s.mass.sent.map(shapeOf)));
      assert('drag: each row it filled written', rowsSent(s.drag.sent).length === 2 && rowsSent(s.drag.sent).every(r => r.quantity === '12'), JSON.stringify(rowsSent(s.drag.sent)));
      assert('unload: the waiting edit sent as the page closed', rowsSent(s.unload.sent).length === 1 && rowsSent(s.unload.sent)[0].quantity === '14',
        JSON.stringify(s.unload.sent.map(shapeOf)));
      const d1 = await storedRow('d1');
      assert('unload: the stored row keeps its money, the quantity taken', d1 && d1.rate === annRate && d1.equip === 85 && d1.quantity === 14, JSON.stringify(d1));
      assert('Daily Entry: the form holds no machine price', s.mobileForm.priced === 0 && s.mobileForm.machines >= 1, JSON.stringify(s.mobileForm));
      const mob = await storedRow(s.mobile.r);
      assert(`Daily Entry: stored priced from the lists: Ann at ${annRate} for 7 hours, the machine at 85 for 3`, mob && mob.rate === annRate && mob.labor_hours === 7 && mob.equip === 85 && mob.equip_hours === 3,
        JSON.stringify(mob));
      const pinWrites = s.pin.sent.filter(e => e.m !== 'GET');
      const patchE = pinWrites.find(e => e.m === 'PATCH');
      assert('pin: a partial update of { pinned }, no bid sent, no whole-job save',
        patchE && patchE.key === k.job + JOB && JSON.stringify(Object.keys(patchE.body.fields)) === '["pinned"]' && patchE.body.fields.pinned === true
        && !pinWrites.some(e => e.m === 'PUT' && e.key === k.job + JOB), JSON.stringify(pinWrites.map(shapeOf)));
      const job = await getKey(k.job + JOB);
      assert('pin: stored pinned, the bid prices and year budgets as they were', job.pinned === true
        && same(job.bidItems, JOB_RECORD().bidItems) && job['contract-years'].years[0].bid === '6000', JSON.stringify(job).slice(0, 400));
      assert('pin: the job list\'s stamp moved, so other pages read again', pinWrites.some(e => e.m === 'PUT' && e.key === k.index), JSON.stringify(pinWrites.map(shapeOf)));
      if (s.truck) {
        assert('Trucking: a truck type picked clears the entry\'s rate, on screen too', s.truck.r.atPick.rate === '' && s.truck.r.atPick.shown === '', JSON.stringify(s.truck.r.atPick));
        if (opsOn(X)) {
          // One `set` of that ticket naming the type alone: no rate, no whole list.
          const sets = s.truck.sent.filter(e => e.kind === 'trucking' && e.m === 'POST' && e.body && e.body.op === 'set' && e.body.id === s.truck.r.id);
          assert('  and the change goes as one set of the type, without a rate', sets.length === 1 && JSON.stringify(sets[0].body.fields) === '{"truck_type":"Tri-Axle 12"}'
            && !s.truck.sent.some(e => e.kind === 'trucking' && e.m === 'PUT'), JSON.stringify(s.truck.sent.filter(e => e.kind === 'trucking').map(e => [e.m, e.body])));
        } else {
          const sentTR = (s.truck.sent.find(e => e.kind === 'trucking' && e.m === 'PUT') || {}).body || {};
          const mineSent = (sentTR.truckingEntries || []).find(t => t.id === s.truck.r.id) || {};
          assert('  and the save goes without one', mineSent.truck_type === 'Tri-Axle 12' && mineSent.rate === '', JSON.stringify(mineSent));
        }
        const stored = ((await getKey(k.trucking)) || []).find(t => t.id === s.truck.r.id) || {};
        assert('  the server filled the list\'s rate, 95', stored.rate === '95', JSON.stringify(stored));
        assert('  and the answer put it on the entry, the screen and the browser\'s copy', s.truck.after.rate === '95' && s.truck.after.shown === '95' && s.truck.after.local === '95',
          JSON.stringify(s.truck.after));
      }
      assert('no save error shown, no page error', (await saveError(tab.page)) === '' && tab.errors.length === 0, (await saveError(tab.page)) + ' ' + tab.errors.join(' | '));
      await tab.ctx.close();
    }

    // ── The cached copy an older build left is drawn without its prices ─────
    console.log('\n[Turf, level 2: the browser\'s copy left by build 3, with prices, read at boot]');
    {
      await seed('T');
      const key = '@' + encodeURIComponent(CO) + '/' + encodeURIComponent(U.T2.user.username);
      const priced = JSON.stringify([JOB_RECORD()]);
      const tab = await openTab(4, 'T2', 'T', { holdIndex: true, storage: { ['fct_projects' + key]: priced } });
      await tab.page.waitForFunction(job => typeof projectsList !== 'undefined' && projectsList.some(p => p.id === job), JOB, { timeout: 30000 });
      const drawn = await tab.page.evaluate(job => { const p = getProj(job); return { loaded: _projectsLoaded, lines: p.bidItems, cy: p['contract-years'] }; }, JOB);
      assert('(control) the page drew the job from its copy before the server answered', drawn.loaded === false, JSON.stringify(drawn.loaded));
      assert('the job as drawn from the copy holds no bid price, a priced line marked priced', drawn.lines.every(b => PRICE_KEYS.every(k => !(k in b)))
        && drawn.lines.filter(b => b.priced).map(b => b.id).join(' ') === 'b1 b2', JSON.stringify(drawn.lines));
      assert('  and no year\'s bid budget', drawn.cy.years.every(y => !('bid' in y)), JSON.stringify(drawn.cy));
      tab.release();
      await tab.page.waitForFunction(() => _projectsLoaded, null, { timeout: 30000 });
      await quiet(tab.log);
      const copy = await tab.page.evaluate(() => localStorage.getItem(PROJECTS_KEY));
      assert('once loaded, the copy is written again without them', !/unit_cost/.test(copy) && /"priced":true/.test(copy), copy.slice(0, 300));
      assert('no page error', tab.errors.length === 0, tab.errors.join(' | '));
      await tab.ctx.close();
    }

    // ── Level 3: what build 3 sent, request for request ────────────────────
    for (const X of ['T', 'P', 'K']) {
      const P = PAGES[X];
      console.log(`\n[${P.name}, level 3: build 4 sends what build 3 sent]`);
      const runs = {};
      for (const build of [3, 4]) {
        await seed(X);
        const tab = await openTab(build, X + '3', X);
        const boot = tab.log.slice();
        runs[build] = { boot, steps: await stepsOn(tab), errors: tab.errors.slice(), banner: await saveError(tab.page) };
        await tab.ctx.close();
      }
      const reads = b => shapes(runs[b].boot.filter(e => e.m === 'GET' && e.kind === 'data' && /inventory$|scale_manual$|fin_settings$|lists$|_index$/.test(e.key)));
      // (Paving keeps no inventory.)
      assert(`the page reads what build 3 read (the Scale of Economy entries, the lists, the job index${X === 'T' ? ', the inventory' : ''})`,
        JSON.stringify(reads(3)) === JSON.stringify(reads(4)) && (X !== 'T' || reads(4).some(s => /inventory/.test(s))) && reads(4).some(s => /scale_manual/.test(s)),
        JSON.stringify({ 3: reads(3), 4: reads(4) }));
      for (const name of Object.keys(runs[4].steps).filter(n => runs[4].steps[n] && runs[4].steps[n].sent)) {
        const a = shapes(runs[3].steps[name].sent), b = shapes(runs[4].steps[name].sent);
        if (name === 'truck' && opsOn(X)) {
          // Build 10: one `set` of the ticket with the type and the list's
          // rate, in place of build 3's whole list (and its row's PUT).
          const tr = runs[4].steps.truck.sent.filter(e => e.kind === 'trucking' && e.m !== 'GET');
          assert('truck: one set of the ticket, the type with the list\'s rate, no whole list', tr.length === 1 && tr[0].m === 'POST' && tr[0].body.op === 'set'
            && JSON.stringify(tr[0].body.fields) === '{"truck_type":"Tri-Axle 12","rate":"95"}' && JSON.stringify(a).includes('PUT trucking'),
            JSON.stringify({ 3: a, 4: tr.map(e => [e.m, e.body]) }));
          continue;
        }
        assert(`${name}: the same requests as build 3's`, a.length > 0 && JSON.stringify(a) === JSON.stringify(b), JSON.stringify({ 3: a, 4: b }));
      }
      const rows = rowsSent(runs[4].steps.edit.sent);
      assert('(control) and they carry the money as build 3\'s do, without costFree', rows.length > 0 && rows.every(r => 'rate' in r && r.costFree === undefined), JSON.stringify(rows[0]));
      assert('(control) the phone form holds the machine price', runs[4].steps.mobileForm.priced > 0, JSON.stringify(runs[4].steps.mobileForm));
      {
        assert('(control) Trucking: the truck type\'s rate filled on the pick, as before', runs[4].steps.truck.r.atPick.rate === '95' && runs[4].steps.truck.r.atPick.shown === '95',
          JSON.stringify(runs[4].steps.truck.r.atPick));
      }
      // Build 3 is old at every level now (the server's floor is build 5):
      // its saves are refused with the reload line, never taken.
      assert('no save error shown on this build, build 3\'s saves refused with the reload line, no page error',
        /out of date/.test(runs[3].banner) && !runs[4].banner && !runs[3].errors.length && !runs[4].errors.length,
        JSON.stringify([runs[3].banner, runs[4].banner, runs[3].errors, runs[4].errors]));
    }

    // ── Turf level 1: Daily Entry; sales: what the page reads and keeps ─────
    console.log('\n[Turf, level 1: Daily Entry]');
    {
      await seed('T');
      const tab = await openTab(4, 'T1', 'T');
      await tab.page.evaluate(() => document.querySelector('.tab-btn[data-tab="mob-entry"]').click());
      await tab.page.waitForFunction(() => !!document.getElementById('mob-project') && !!document.querySelector('#mob-equip-blocks .mob-eq-sel'), null, { timeout: 15000 });
      assert('the form holds no machine price', await tab.page.evaluate(() => document.querySelectorAll('#mob-entry-root [data-uc]').length === 0));
      const n = tab.log.length;
      const id = await tab.page.evaluate(job => {
        document.getElementById('mob-project').value = job;
        document.getElementById('mob-emp-Ann').checked = true;
        document.querySelector('.mob-hrs-inp[data-block="0"]').value = '8';
        return submitMobileEntry().then(() => String(getProj(job).dailyRows.slice(-1)[0].id));
      }, JOB);
      await quiet(tab.log);
      const rows = rowsSent(since(tab.log, n));
      assert('the row sent without money, saying costFree', rows.length === 1 && moneyIn(rows[0]).length === 0 && rows[0].costFree === true, JSON.stringify(rows));
      const st = await storedRow(id);
      assert('stored at Ann\'s list rate, 31', st && st.rate === 31 && st.labor_hours === 8, JSON.stringify(st));
      assert('no read of the inventory or the Scale of Economy entries', !tab.log.some(e => e.m === 'GET' && /inventory$|scale_manual$/.test(e.key)));
      assert('no page error', tab.errors.length === 0, tab.errors.join(' | '));
      await tab.ctx.close();
    }
    console.log('\n[Turf, sales: what the page reads and keeps]');
    {
      await seed('T');
      const tab = await openTab(4, 'TS', 'T');
      const copy = await tab.page.evaluate(() => localStorage.getItem(PROJECTS_KEY) || '');
      assert('the browser\'s copy of the jobs holds no bid price or year budget', /"priced":true/.test(copy) && !/unit_cost|"bid":/.test(copy), copy.slice(0, 300));
      assert('no read of the inventory or the Scale of Economy entries', !tab.log.some(e => e.m === 'GET' && /inventory$|scale_manual$/.test(e.key)));
      assert('no page error', tab.errors.length === 0, tab.errors.join(' | '));
      await tab.ctx.close();
    }

    // ── Percent complete from the weights the server sends ──────────────────
    console.log('\n[Turf: percent complete, level 2 reading the job without its prices, against level 3]');
    {
      await seed('T');
      // About 200 lines: nine cost codes, the lines of each worth more than
      // the last's (Code0's $1,000 to $3,000 each, Code8's nine times that)
      // and further along, and one ("Small") made only of lines under 0.1%
      // of the bid. So the lines' dollars tell: counted alike, the job would
      // read about 50% done; weighed by dollars, about 67%.
      const lines = [];
      let seedN = 7;
      const rnd = () => { seedN = (seedN * 16807) % 2147483647; return seedN / 2147483647; };
      for (let g = 0; g < 9; g++) {
        for (let i = 0; i < 21; i++) {
          const qty = 100 + Math.round(rnd() * 900);
          const price = (g + 1) * (1000 + Math.round(rnd() * 2000)) / qty;
          lines.push({ id: `w${g}-${i}`, cost_code: 'Code' + g, sub_code: 'S' + i, unit: 'SF', quantity: String(qty), unit_cost: price.toFixed(4), change_orders: [] });
        }
      }
      for (let i = 0; i < 10; i++) lines.push({ id: 'sm-' + i, cost_code: 'Small', sub_code: 'T' + i, unit: 'EA', quantity: '50', unit_cost: '8', change_orders: [] });
      const total = lines.reduce((s, b) => s + lineDollars(b), 0);
      assert('(control) the fixture: ~200 lines, the Small lines each under 0.1% of the bid', lines.length === 199 && lines.filter(b => b.cost_code === 'Small').every(b => lineDollars(b) / total < 0.001),
        `${lines.length} ${(400 / total * 100).toFixed(3)}%`);
      await putKey('fct_project_' + JOB, Object.assign(JOB_RECORD(), { bidItems: lines }));
      // Work done: Code0 not begun, Code8 about done, the Small lines half.
      const values = [];
      lines.forEach((b, n) => {
        const g = b.cost_code === 'Small' ? 4 : Number(b.cost_code.slice(4));
        const done = Math.round(Number(b.quantity) * Math.min(1, g / 8 * (0.8 + rnd() * 0.2)));
        values.push(`('w${n}', '${JOB}', '${CO}', 'turf', '2026-11-${String(1 + (n % 28)).padStart(2, '0')}', '${b.cost_code}', '${b.sub_code}', ${done})`);
      });
      await q(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, cost_code, sub_code, quantity) VALUES ${values.join(',')}`);
      const figures = page => page.evaluate(job => {
        const p = getProj(job);
        const groups = {};
        p.bidItems.forEach(b => { (groups[b.cost_code] = groups[b.cost_code] || []).push(b); });
        const out = { job: bidProjectPct(job).pct, groups: {} };
        Object.entries(groups).forEach(([cc, items]) => { out.groups[cc] = bidGroupPct(items, job).pct; });
        return out;
      }, JOB);
      const l3 = await openTab(4, 'T3', 'T');
      const at3 = await figures(l3.page);
      await l3.ctx.close();
      const l2 = await openTab(4, 'T2', 'T');
      const read = await l2.page.evaluate(job => getProj(job).bidItems, JOB);
      assert('(control) level 2 read the job as the server sends it: no price, a weight on each line', read.length === 199
        && read.every(b => !PRICE_KEYS.some(k => k in b) && typeof b.pctWeight === 'number' && b.priced === true), JSON.stringify(read.slice(0, 3)));
      const at2 = await figures(l2.page);
      assert('the job\'s percent complete within a point of level 3\'s', Math.abs(at2.job - at3.job) <= 1, `${at2.job} vs ${at3.job}`);
      const off = Object.keys(at3.groups).filter(cc => !(Math.abs(at2.groups[cc] - at3.groups[cc]) <= 1));
      assert('every cost code\'s within a point of level 3\'s', off.length === 0, JSON.stringify(off.map(cc => [cc, at2.groups[cc], at3.groups[cc]])));
      assert('the cost code made only of lines under 0.1% reads its percent, not nothing', at2.groups.Small > 0 && Math.abs(at2.groups.Small - at3.groups.Small) <= 1,
        `${at2.groups.Small} vs ${at3.groups.Small}`);
      const unweighted = await l2.page.evaluate(job => {
        const p = getProj(job); const kept = p.bidItems.map(b => b.pctWeight);
        p.bidItems.forEach(b => { delete b.pctWeight; });
        const pct = bidProjectPct(job).pct;
        p.bidItems.forEach((b, i) => { b.pctWeight = kept[i]; });
        return pct;
      }, JOB);
      assert('(control) without the weights the job reads more than a point off: the fixture tells them apart', Math.abs(unweighted - at3.job) > 1, `${unweighted} vs ${at3.job}`);
      assert('no page error', l2.errors.length === 0, l2.errors.join(' | '));
      await l2.ctx.close();
    }

    // ── Level 3 sets a quantity: the line is weighed at it from then on ─────
    // A line whose quantity a level 2 changed keeps the quantity it had for
    // its weight below level 3 (pctBasis). Level 3 reads it, and its page
    // drops it where it sets the line's quantity or a change order, so the
    // weight follows. Saved with it, the weight would stay at the old figure.
    for (const X of ['T', 'P', 'K']) {
      console.log(`\n[${PAGES[X].name}, level 3: a quantity or a change order set drops the quantity kept for the weight]`);
      await seed(X);
      const rec = JOB_RECORD();
      rec.bidItems[0].quantity = '1200'; rec.bidItems[0].pctBasis = { quantity: '1000', change_orders: [] };
      rec.bidItems[1].quantity = '2000'; rec.bidItems[1].pctBasis = { quantity: '500', change_orders: [] };
      await putKey(keysOf(X).job + JOB, rec);
      const tab = await openTab(4, X + '3', X);
      const bases = () => tab.page.evaluate(job => getProj(job).bidItems.map(b => [b.id, b.pctBasis ? b.pctBasis.quantity : null]), JOB);
      assert('(control) level 3 read each line\'s kept quantity as stored', JSON.stringify(await bases()) === JSON.stringify([['b1', '1000'], ['b2', '500'], ['b3', null]]),
        JSON.stringify(await bases()));
      // The Bid Items view's quantity box on b2: 3,000 TN.
      let n = tab.log.length;
      await tab.page.evaluate(job => updateBidItem(job, 'b2', 'quantity', '3000'), JOB);
      await sleep(1500); await quiet(tab.log);
      const lineSave = since(tab.log, n).find(e => e.kind === 'bid-items' && e.m === 'PUT');
      assert('(control) the quantity went as a bid line\'s save, with its price', lineSave && lineSave.status === 200
        && lineSave.body.bidItem && lineSave.body.bidItem.unit_cost === '2', JSON.stringify(lineSave && lineSave.body));
      let stored = await getKey(keysOf(X).job + JOB);
      assert('b2 stored at 3,000 without a kept quantity: weighed at 3,000 below level 3 from now on',
        Number(stored.bidItems[1].quantity) === 3000 && !('pctBasis' in stored.bidItems[1]), JSON.stringify(stored.bidItems[1]));
      assert('(control) b1, not set, keeps its kept quantity', stored.bidItems[0].pctBasis && stored.bidItems[0].pctBasis.quantity === '1000',
        JSON.stringify(stored.bidItems[0]));
      // A change order on b1 (its dialog): +100 SY. The job is saved whole.
      n = tab.log.length;
      await tab.page.evaluate(job => {
        showCOModal(job, 'b1');
        document.getElementById('co-qty-b1').value = '100';
        document.getElementById('co-note-b1').value = 'Added scope';
        _addCO(job, 'b1');
        const m = document.getElementById('co-modal'); if (m) m.remove();
      }, JOB);
      await sleep(2500); await quiet(tab.log);
      const jobSave = since(tab.log, n).find(e => e.kind === 'data' && e.m === 'PUT' && e.key === keysOf(X).job + JOB);
      assert('(control) the change order went as the job\'s save', jobSave && jobSave.status === 200, JSON.stringify(jobSave && jobSave.body).slice(0, 300));
      stored = await getKey(keysOf(X).job + JOB);
      assert('b1 stored with its change order and without a kept quantity', stored.bidItems[0].change_orders.length === 1
        && Number(stored.bidItems[0].change_orders[0].qty_delta) === 100 && !('pctBasis' in stored.bidItems[0]), JSON.stringify(stored.bidItems[0]));
      assert('(control) the prices as stored, no line with a kept quantity', Number(stored.bidItems[0].unit_cost) === 5 && Number(stored.bidItems[1].unit_cost) === 2
        && stored.bidItems.every(b => !('pctBasis' in b)), JSON.stringify(stored.bidItems));
      assert('no save error shown, no page error', (await saveError(tab.page)) === '' && tab.errors.length === 0, (await saveError(tab.page)) + ' ' + tab.errors.join(' | '));
      await tab.ctx.close();
    }

    // ── What a save's answer says, taken on ─────────────────────────────────
    console.log('\n[Turf, level 2: the priced mark and the weights a save is answered with, without a reload]');
    {
      await seed('T');
      const tab = await openTab(4, 'T2', 'T');
      const marks = () => tab.page.evaluate(job => getProj(job).bidItems.map(b => [b.id, b.priced === true, b.pctWeight]), JOB);
      const before = await marks();
      // 5,000 and 1,000 of 6,000, in one cost code: 833 and 166 whole tenths, the one left spread
      // evenly; b3, with no price, 0.001 (never a share worked from the 6,000).
      assert('(control) the job read with its marks and weights (5,000 and 1,000 of 6,000)', JSON.stringify(before) === JSON.stringify([['b1', true, 83.35], ['b2', true, 16.65], ['b3', false, 0.001]]), JSON.stringify(before));
      const reads = () => tab.log.filter(e => e.m === 'GET' && e.key === 'fct_project_' + JOB).length;
      const readsBefore = reads();
      // A bid line's quantity (the Bid Items view's box): b2 now 2,000 TN. Its weight stays at the
      // 500 TN level 3 left it at (api/lib/money-redact.js pctBasis).
      let n = tab.log.length;
      await tab.page.evaluate(job => { const p = getProj(job); p.bidItems[1].quantity = '2000'; patchBidItem(job, 'b2'); }, JOB);
      await quiet(tab.log);
      const lineSave = since(tab.log, n).find(e => e.kind === 'bid-items' && e.m === 'PUT');
      assert('(control) the line went as a bid line\'s save, without its price, saying costFree', lineSave && lineSave.status === 200 && lineSave.body.costFree === true
        && !PRICE_KEYS.some(k => k in lineSave.body.bidItem), JSON.stringify(lineSave && lineSave.body));
      const afterLine = await marks();
      assert('a bid line\'s save: the weights it is answered with, as they were (b2 weighed at its 500 TN)',
        JSON.stringify(afterLine) === JSON.stringify(before), JSON.stringify(afterLine));
      // Meanwhile a level 3 prices b1 at 10: 10,000 and 1,000 of 11,000.
      const cur = await getKey('fct_project_' + JOB);
      cur.bidItems[0].unit_cost = '10';
      await putKey('fct_project_' + JOB, cur);
      // A change order on b1 (its dialog): -500 SY. The job is saved whole, and answered with the bid as it now stands.
      n = tab.log.length;
      await tab.page.evaluate(job => {
        showCOModal(job, 'b1');
        document.getElementById('co-qty-b1').value = '-500';
        document.getElementById('co-note-b1').value = 'Scope cut';
        _addCO(job, 'b1');
        const m = document.getElementById('co-modal'); if (m) m.remove();
      }, JOB);
      await sleep(2500); await quiet(tab.log);
      // Level 3's price went in after this page read the job: the save meets
      // a Conflict, reads the job and is sent again on its version — as the
      // one line it changed, where that is all it changed. Every try goes
      // without prices, saying costFree; the last is taken.
      const jobSaves = since(tab.log, n).filter(e => e.m === 'PUT' && ((e.kind === 'data' && e.key === 'fct_project_' + JOB) || e.kind === 'bid-items'));
      const jobSave = jobSaves[jobSaves.length - 1];
      const conflicts = jobSaves.filter(e => e.status === 409).length;
      assert('(control) the change order went as the job\'s save, without prices, saying costFree', jobSave && jobSave.status === 200 && jobSaves[0].kind === 'data'
        && jobSaves.every(e => e.body.costFree === true && !PRICE_KEYS.some(k => JSON.stringify(e.body).includes('"' + k + '"'))),
        JSON.stringify(jobSaves.map(e => [e.status, JSON.stringify(e.body).slice(0, 300)])));
      const afterCO = await marks();
      assert('a change order\'s save: every line takes the weight it is answered with, level 3\'s price in it (b1 90.95, b2 9.05), no reload',
        JSON.stringify(afterCO) === JSON.stringify([['b1', true, 90.95], ['b2', true, 9.05], ['b3', false, 0.001]])
        && reads() === readsBefore + conflicts, JSON.stringify(afterCO) + ` reads ${readsBefore} -> ${reads()} (${conflicts} for a Conflict)`);
      const pct = await tab.page.evaluate(job => bidProjectPct(job).pct, JOB);
      await tab.page.reload();
      await tab.page.waitForFunction(() => typeof _projectsLoaded !== 'undefined' && _projectsLoaded, null, { timeout: 30000 });
      await quiet(tab.log);
      const reread = await marks();
      const pctReread = await tab.page.evaluate(job => bidProjectPct(job).pct, JOB);
      assert('(control) the weights it took are those it reads after a reload, its percent the same',
        JSON.stringify(reread) === JSON.stringify(afterCO) && pctReread === pct, JSON.stringify(reread) + ` ${pct} vs ${pctReread}`);
      await tab.page.evaluate(job => { getProj(job)['contract-amount'] = '51000'; saveProject(job); }, JOB);
      await sleep(2500); await quiet(tab.log);
      const stored = await getKey('fct_project_' + JOB);
      assert('(control) stored: the contract as typed, b2\'s quantity, b1\'s change order, the prices as level 3 left them, no mark or weight', stored['contract-amount'] === '51000'
        // (b2's quantity as the server keeps it: the re-applied copy leaves a
        // field this page did not change as it read it.)
        && stored.bidItems[0].unit_cost === '10' && stored.bidItems[1].unit_cost === '2' && Number(stored.bidItems[1].quantity) === 2000
        && stored.bidItems[0].change_orders.length === 1 && Number(stored.bidItems[0].change_orders[0].qty_delta) === -500
        && stored.bidItems.every(b => !('priced' in b) && !('pctWeight' in b)), JSON.stringify(stored.bidItems));
      assert('no save error shown, no page error', (await saveError(tab.page)) === '' && tab.errors.length === 0, (await saveError(tab.page)) + ' ' + tab.errors.join(' | '));
      await tab.ctx.close();
    }

    // ── "No price on file", from a daily write's answer ─────────────────────
    console.log('\n[Turf, level 2: the "no price" flags a daily write is answered with]');
    {
      await seed('T');
      let flags = null;
      const tab = await openTab(4, 'T2', 'T', {
        answer: (kind, key, status, out, sent, m) => (kind === 'daily-rows' && m === 'PUT' && status === 200 && flags ? Object.assign({}, out, { noPrice: flags }) : out),
      });
      await tab.page.evaluate(job => openDailyView(job), JOB);
      await tab.page.waitForFunction(job => !!document.getElementById('daily-tbody-' + job), JOB, { timeout: 15000 });
      await quiet(tab.log);
      const i = await rowIndex(tab.page, 'd1');
      const chips = () => tab.page.evaluate(({ job, i }) => {
        const cell = document.querySelector(`#daily-tbody-${job} [data-i="${i}"]`);
        const tr = cell && cell.closest('tr');
        return tr ? [...tr.querySelectorAll('.dr-np[data-np]')].filter(s => s.textContent.trim()).map(s => s.dataset.np).sort().join(' ') : null;
      }, { job: JOB, i });
      assert('(control) the stored row shows no "No price on file"', (await chips()) === '', await chips());
      flags = { d1: { labor: true, equip: false, material: false } };
      await dailySet(tab.page, i, 'quantity', '11');
      await quiet(tab.log);
      await until(async () => (await chips()) === 'labor', 3000);
      assert('a PUT answered with the row\'s flags: the row takes them, its labor marked "No price on file"', (await chips()) === 'labor'
        && await tab.page.evaluate(job => JSON.stringify(getProj(job).dailyRows.find(r => String(r.id) === 'd1').noPrice) === '{"labor":true,"equip":false,"material":false}', JOB),
        await chips());
      flags = { d1: { labor: false, equip: false, material: false } };
      await dailySet(tab.page, i, 'quantity', '12');
      await quiet(tab.log);
      await until(async () => (await chips()) === '', 3000);
      assert('  and the next answer clears it', (await chips()) === '', await chips());
      const rows = rowsSent(tab.log);
      assert('  the flags are never sent back', rows.length > 0 && rows.every(r => !('noPrice' in r)), JSON.stringify(rows.map(r => Object.keys(r))));
      assert('no page error', tab.errors.length === 0, tab.errors.join(' | '));
      await tab.ctx.close();
    }

    // ── "No price on file", as the server sends it (S11) ────────────────────
    const HELD_MONEY = ['rate', 'equip_unit_cost', 'equip_total_override', 'total_cost', 'unit_cost', 'material_cost'];
    for (const X of ['T', 'P', 'K']) {
      console.log(`\n[${PAGES[X].name}, level 2: the rows read without their money, with the server's "no price" flags]`);
      await seed(X);
      // Ann's entry stored with no rate (before the list had hers): the list
      // has one now, but what is stored adds nothing to the job's cost.
      await q(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, employee, job_class, cost_code, sub_code,
                 rate, labor_hours, quantity)
               VALUES ('d0', $1, $2, $3, '2026-12-11', 'Ann', 'Laborer', 'Site', 'Grade', 0, 8, 4)`, [JOB, CO, PAGES[X].division]);
      const tab = await openTab(4, X + '2', X);
      await tab.page.evaluate(job => openDailyView(job), JOB);
      await tab.page.waitForFunction(job => !!document.getElementById('daily-tbody-' + job), JOB, { timeout: 15000 });
      await quiet(tab.log);
      const chipsOf = id => tab.page.evaluate(({ job, id }) => {
        const i = (getProj(job).dailyRows || []).findIndex(r => String(r.id) === id);
        const cell = document.querySelector(`#daily-tbody-${job} [data-i="${i}"]`);
        const tr = cell && cell.closest('tr');
        return tr ? [...tr.querySelectorAll('.dr-np[data-np]')].filter(s => s.textContent.trim()).map(s => s.dataset.np).sort().join(' ') : null;
      }, { job: JOB, id });
      const held = await tab.page.evaluate(({ job, keys }) => (getProj(job).dailyRows || []).map(r => ({
        id: String(r.id), money: keys.filter(k => Object.prototype.hasOwnProperty.call(r, k)), noPrice: r.noPrice ? JSON.stringify(r.noPrice) : null,
        hours: r.labor_hours })), { job: JOB, keys: HELD_MONEY });
      const h0 = held.find(r => r.id === 'd0'), h1 = held.find(r => r.id === 'd1');
      assert('the rows are held without their money (as read)', held.length === 2 && held.every(r => r.money.length === 0), JSON.stringify(held));
      assert('  each with the server\'s flags: the entry stored at no rate has labor unpriced, the priced one none',
        h0 && h0.noPrice === '{"labor":true,"equip":false,"material":false}' && h1 && h1.noPrice === '{"labor":false,"equip":false,"material":false}', JSON.stringify(held));
      assert('  drawn: "No price on file" on its labor, though its employee is on the list with a rate now; none on the priced row',
        (await chipsOf('d0')) === 'labor' && (await chipsOf('d1')) === '', `${await chipsOf('d0')} / ${await chipsOf('d1')}`);
      const nothingDrawn = await tab.page.evaluate(job => /undefined|NaN/.test(document.getElementById('daily-tbody-' + job).innerText), JOB);
      assert('  nothing in the table reads "undefined" or "NaN"', !nothingDrawn);

      const n = tab.log.length;
      await dailySet(tab.page, await rowIndex(tab.page, 'd0'), 'labor_hours', '9');
      await quiet(tab.log);
      let st = await storedRow('d0');
      assert('its hours edited: stored with the new hours and the rate it had (0), no rate sent',
        st && st.labor_hours === 9 && st.rate === 0 && rowsSent(since(tab.log, n)).length > 0 && rowsSent(since(tab.log, n)).every(r => moneyIn(r).length === 0),
        JSON.stringify({ st, sent: rowsSent(since(tab.log, n)) }));
      assert('  still "No price on file" (from the write\'s answer)', (await chipsOf('d0')) === 'labor', await chipsOf('d0'));

      await dailySet(tab.page, await rowIndex(tab.page, 'd0'), 'employee', 'Dale');
      await quiet(tab.log);
      await until(async () => (await chipsOf('d0')) === '', 3000);
      st = await storedRow('d0');
      assert('its employee changed to one on the list: the server prices it (30) and the marker goes, without a reload',
        st && st.employee === 'Dale' && st.rate === 30 && (await chipsOf('d0')) === ''
        && await tab.page.evaluate(job => JSON.stringify(getProj(job).dailyRows.find(r => String(r.id) === 'd0').noPrice) === '{"labor":false,"equip":false,"material":false}', JOB),
        JSON.stringify({ st, chips: await chipsOf('d0') }));
      // The employee pick fills the rate from the page's own list, which has
      // none below level 3: whatever that leaves is no figure, and not sent.
      const held2 = await tab.page.evaluate(({ job, keys }) => (getProj(job).dailyRows || [])
        .flatMap(r => keys.filter(k => Object.prototype.hasOwnProperty.call(r, k)).map(k => ({ id: String(r.id), k, v: r[k] }))), { job: JOB, keys: HELD_MONEY });
      assert('  still no figure of money held on any row (30 is the server\'s alone)', held2.every(e => !(parseFloat(e.v) > 0)), JSON.stringify(held2));
      assert('no save error shown, no page error', (await saveError(tab.page)) === '' && tab.errors.length === 0, (await saveError(tab.page)) + ' ' + tab.errors.join(' | '));
      await tab.ctx.close();
    }
  } finally {
    await teardown().catch(() => {});
    await browser.close().catch(() => {});
    server.close();
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
