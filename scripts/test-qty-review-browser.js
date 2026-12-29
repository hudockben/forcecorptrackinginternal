#!/usr/bin/env node
'use strict';
/**
 * The phone days review list in real Chromium, on every job page, at desk
 * width (1500 x 1000) and on a phone (390 x 844, touch), against the real
 * handlers (api/data, api/bid-items, api/daily-rows, api/trucking) over a
 * real Postgres. Invented data only.
 *
 * Two days stored before the phone form's fix: Sample Field Job A's crew of
 * three each holding 100 SY (Running Qty 300 for 100 put down), and job B's
 * crew of two each holding 40 SY.
 *   - level 3 at the desk: Cost Tracking's notice, "2 phone days may be
 *     counted more than once — Review"; the list; the confirm card's words;
 *     Confirm: stored 100 / 0 / 0, Running Qty 100 on the page at once, and
 *     Cost Tracking's Grade row drawn again at once (Avg Qty 190.00 to
 *     90.00, the sub code still open to its jobs) on every page; a level 2
 *     tab left open on the Schedule tab and a level 3 tab left open on Bid
 *     Items over Cost Tracking take it from one read of the live rows feed,
 *     drawn, no reload; Undo, after its own confirm card: 300 again, stored
 *     and on the page; every button of the list the app's green;
 *   - admin on the phone: Daily Tracking of job B, its notice under the
 *     header, the list (job B first) and the confirm card inside the screen;
 *     Confirm: stored 40 / 0, Running Qty 40;
 *   - level 3 on the phone and admin at the desk: the notice and list for
 *     the day left; admin fixes it, and the notice goes;
 *   - level 1 and level 2 (desk and phone) and sales (Turf and Paving; the
 *     Kiewit pages have no sales level): no notice, no list, nothing asked.
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/<db>_test node scripts/test-qty-review-browser.js
 *      (PW_CHROMIUM picks the browser; skips when playwright is not installed;
 *      QTY_PAGES=turf,paving to run some pages; QR_SHOTS=<dir> keeps screenshots)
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
process.env.JWT_SECRET = 'qty-review-browser-secret';
process.env.DATABASE_URL = 'postgresql://stub/neondb';
const SHOTS = process.env.QR_SHOTS || '';

const pool = new Pool({ connectionString: URL_, max: 8 });
const makeSql = () => {
  const f = (strings, ...values) => {
    if (typeof strings === 'string') return pool.query(strings, values[0] || []).then(r => r.rows);
    let text = '';
    strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
    return pool.query(text, values).then(r => r.rows);
  };
  f.query = (t, v) => pool.query(t, v || []).then(r => r.rows);
  return f;
};
const SYNC = path.resolve(ROOT, 'api/lib/sync-normalized.js');
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === '@neondatabase/serverless') return { neon: makeSql };
  let resolved = null;
  try { resolved = Module._resolveFilename(request, parent, isMain); } catch { /* */ }
  if (resolved === SYNC) return { syncForKey: async () => {} };
  return origLoad.apply(this, arguments);
};
const jwt = require('jsonwebtoken');
const H = {
  data:     require(path.join(ROOT, 'api/data/[key].js')),
  bid:      require(path.join(ROOT, 'api/bid-items.js')),
  rows:     require(path.join(ROOT, 'api/daily-rows.js')),
  trucking: require(path.join(ROOT, 'api/trucking.js')),
};

const PAGES = {
  turf:   { file: 'tracker.html',         division: 'turf',   pre: 'fct_' },
  paving: { file: 'paving.html',          division: 'paving', pre: 'fct_paving_' },
  kiewit: { file: 'kiewit-pinetree.html', division: 'kiewit', pre: 'fct_kiewit_' },
  mansio: { file: 'kiewit-mansio.html',   division: 'mansio', pre: 'fct_mansio_' },
};
const WANT = (process.env.QTY_PAGES || 'turf,paving,kiewit,mansio').split(',').map(s => s.trim()).filter(s => PAGES[s]);
const CO = 'QAQREVBRW';
const CREW = ['Test Foreman One', 'Test Laborer Two', 'Test Laborer Three'];
const LEVELS = ['level1', 'level2', 'level3', 'admin', 'sales'];

let passed = 0, failed = 0, PG = '';
const ok = (l, c, d) => {
  if (c) { passed++; console.log(`  ✓ [${PG}] ${l}`); }
  else   { failed++; console.log(`  ✗ [${PG}] ${l}` + (d !== undefined ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 700) : '')); }
};
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(cond, ms = 15000) { const end = Date.now() + ms; while (Date.now() < end) { if (await cond()) return true; await sleep(100); } return false; }

const U = {};
async function wipe() {
  await q('DELETE FROM daily_tracking WHERE company_code = $1', [CO]);
  await q('DELETE FROM record_tombstones WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM users WHERE company_code = $1', [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}
async function setup() {
  await wipe();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Qty Review Browser Co', $2)`, [CO, Object.keys(PAGES)]);
  for (const X of Object.keys(PAGES)) for (const lvl of LEVELS) {
    const roles = { [PAGES[X].division]: lvl };
    const username = ('qa_qrb_' + X + '_' + lvl).toLowerCase();
    const [row] = await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles) VALUES ($1, $2, 'x', 'level1', $3::jsonb) RETURNING id`,
      [username, CO, JSON.stringify(roles)]);
    U[X + ':' + lvl] = {
      token: jwt.sign({ userId: row.id, username, companyCode: CO, role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' }),
      user: { id: row.id, username, name: username, companyCode: CO, role: lvl, divisionRoles: roles, allowedDivisions: [PAGES[X].division], isPlatformAdmin: false },
    };
  }
}
const putKey = (key, value) => q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [CO + ':' + key, JSON.stringify(value)]);
const jobId = (X, w) => 'qaqr' + w.toLowerCase() + X;
const job = (X, w) => ({ id: jobId(X, w), 'project-name': 'Sample Field Job ' + w, 'job-number': 'QR-' + X + w, status: 'In Progress',
  'contract-amount': '9000', 'start-date': '2026-12-01', 'end-date': '2027-01-29',
  bidItems: [{ id: 'bi' + w + X, cost_code: 'Site', sub_code: 'Grade', description: 'Fine grade', unit: 'SY', quantity: '1000', unit_cost: '5', change_orders: [] }] });
let T0 = Date.UTC(2026, 11, 10, 15, 0, 0), SEQ = 0;
const uid = t => t.toString(36) + ('b' + (++SEQ).toString(36) + 'q0z').slice(0, 6);
/** A day as the old phone form stored it: each crew member's row holding the crew's quantity. */
async function storeDay(X, w, crew, qty) {
  const t = (T0 += 3600e3), ids = [];
  for (let i = 0; i < crew.length; i++) {
    const id = uid(t + i);
    ids.push(id);
    await q(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, field_type, employee, cost_code, sub_code,
        job_class, rate, labor_hours, equip_unit_cost, equip_hours, units_purchased, unit_cost, material_cost, quantity, created_at, updated_at)
      VALUES ($1, $2, $3, $4, '2026-12-10', '', $5, 'Site', 'Grade', 'Laborer', 30, 8, 0, 0, 0, 0, 0, $6, NOW() - interval '18 days', NOW() - interval '18 days')`,
      [id, jobId(X, w), CO, PAGES[X].division, crew[i], qty]);
  }
  return ids;
}
async function seed(X) {
  const pre = PAGES[X].pre;
  for (const w of ['A', 'B']) await putKey(pre + 'project_' + jobId(X, w), job(X, w));
  await putKey(pre + 'projects_index', { ids: ['A', 'B'].map(w => jobId(X, w)), _ts: 1000 });
  await putKey(pre + 'lists', {
    employees: CREW.map((name, i) => ({ name, non_prevailing_rate: 30 + i, prevailing_rate: 45, job_class: 'Laborer' })),
    equipment: [], suppliers: [], job_classes: ['Laborer'],
    cost_codes: [{ value: 'Site' }], sub_codes: [{ cost_code: 'Site', value: 'Grade' }], field_types: [],
  });
  return { a: await storeDay(X, 'A', CREW, 100), b: await storeDay(X, 'B', CREW.slice(0, 2), 40) };
}
const stored = ids => q(`SELECT row_id, quantity::float8 AS qty FROM daily_tracking WHERE row_id = ANY($1)`, [ids])
  .then(rs => ids.map(id => (rs.find(r => r.row_id === id) || { qty: null }).qty));

let BASE = '';
const server = http.createServer((rq, res) => {
  const rel = decodeURIComponent(rq.url.split('?')[0]).replace(/^\//, '');
  const f = path.join(ROOT, rel);
  if (!f.startsWith(ROOT + path.sep) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': /\.js$/.test(f) ? 'text/javascript' : /\.css$/.test(f) ? 'text/css' : 'text/html' });
  res.end(fs.readFileSync(f));
});
let chain = Promise.resolve();
function viaHandler(handler, route, query) {
  const rq = route.request();
  let body = {};
  try { body = rq.postData() ? JSON.parse(rq.postData()) : {}; } catch { body = {}; }
  const run = () => new Promise(resolve => {
    const vreq = { method: rq.method(), query, headers: rq.headers(), body };
    const vres = { statusCode: 200, setHeader() {}, status(c) { this.statusCode = c; return this; },
      json(o) { resolve({ status: this.statusCode, body: o }); return this; }, end() { resolve({ status: this.statusCode, body: null }); return this; } };
    const w = console.warn; console.warn = () => {};
    Promise.resolve(handler(vreq, vres)).catch(err => resolve({ status: 500, body: { error: err.message } })).finally(() => { console.warn = w; });
  });
  const p = rq.method() === 'GET' ? run() : (chain = chain.then(run, run));
  return p.then(({ status, body: out }) => {
    route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(out) }).catch(() => {});
    return status;
  });
}
let browser;
async function openTab(X, lvl, opts = {}) {
  const phone = Boolean(opts.phone);
  // opts.ctx: another tab of the same browser (it shares its BroadcastChannel).
  const ctx = opts.ctx || await browser.newContext(phone
    ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3, locale: 'en-US', timezoneId: 'America/New_York' }
    : { viewport: { width: 1500, height: 1000 }, locale: 'en-US', timezoneId: 'America/New_York' });
  const page = await ctx.newPage();
  const errors = [], log = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => { errors.push('dialog: ' + d.message()); d.dismiss().catch(() => {}); });
  const who = U[X + ':' + lvl];
  if (!opts.ctx) await page.addInitScript(({ t, user, division }) => {
    if (sessionStorage.getItem('qa_booted')) return;
    sessionStorage.setItem('qa_booted', '1');
    localStorage.setItem('fct_token', t);
    localStorage.setItem('fct_user', JSON.stringify(user));
    localStorage.setItem('fct_division', division);
    ['turf', 'paving', 'kiewit', 'mansio', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 60000 ? 0 : every(fn, ms, ...rest));
  }, { t: who.token, user: who.user, division: PAGES[X].division });
  await page.route('**/api/**', async route => {
    const rq = route.request(), url = new URL(rq.url()), p = url.pathname, m = rq.method();
    const qy = Object.fromEntries(url.searchParams);
    const json = (b, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    const e = { m, p, url: url.search }; log.push(e);
    if (p === '/api/data/fct_presence') { e.status = 200; return json(m === 'GET' ? { value: {}, version: null } : { ok: true }); }
    if (p.startsWith('/api/data/')) { e.status = await viaHandler(H.data, route, { ...qy, key: decodeURIComponent(p.slice('/api/data/'.length)) }); return; }
    if (p === '/api/bid-items') { e.status = await viaHandler(H.bid, route, qy); return; }
    if (p === '/api/daily-rows') { e.status = await viaHandler(H.rows, route, qy); return; }
    if (p === '/api/trucking') { e.status = await viaHandler(H.trucking, route, qy); return; }
    e.status = 200;
    if (p === '/api/purchase-orders') return json(m === 'GET' ? { purchaseOrders: [], updatedAt: null } : { ok: true });
    if (p === '/api/deadlines') return json(m === 'GET' ? { deadlines: [] } : { ok: true });
    if (p === '/api/job-overtime') return json({ jobs: {} });
    if (p === '/api/projects') return json(m === 'GET' ? { projects: [] } : { ok: true });
    return json({});
  });
  await page.goto(`${BASE}/${PAGES[X].file}`);
  await page.waitForFunction(() => typeof _projectsLoaded !== 'undefined' && _projectsLoaded, null, { timeout: 60000 });
  // The jobs' whole history in hand (a merge waits for it until then, as the feed's do).
  await page.waitForFunction(() => _drJobs().every(p => _drHistoryIn(p)), null, { timeout: 60000 });
  await quiet(log);
  return { ctx, page, errors, log, phone };
}
async function quiet(log, ms = 700) {
  let last = -1;
  await until(async () => {
    const n = log.length, open = log.some(e => e.status === undefined);
    const done = n === last && !open; last = n; if (!done) await sleep(ms); return done;
  }, 60000);
  await chain;
}
const reviews = tab => tab.log.filter(e => /qtyReview=1/.test(e.url));
const running = (tab, id) => tab.page.evaluate(id => runningQtyForBidItem(getProj(id).bidItems[0], id), id);
async function tapOrClick(tab, locator) { if (tab.phone) await locator.tap(); else await locator.click(); }
/** The confirm card ready: its Confirm offered (a list read more than 5 s
 *  before reads the day again first). */
const cardReady = tab => tab.page.waitForSelector('#qr-confirm-ok:not([disabled])', { timeout: 15000 });
/** Cost Tracking's Grade sub code row as drawn: its Avg Qty, and whether it is open to its jobs. */
const costGrade = tab => tab.page.evaluate(() => {
  const tr = [...document.querySelectorAll('#cost-tbody tr.cost-group-hdr')].find(r => r.cells[0] && /\bGrade\b/.test(r.cells[0].textContent));
  return tr ? { avg: tr.cells[4].innerText.trim(), open: tr.dataset.collapsed === '0' } : null;
});
const openGrade = tab => tab.page.evaluate(() => {
  const tr = [...document.querySelectorAll('#cost-tbody tr.cost-group-hdr')].find(r => r.cells[0] && /\bGrade\b/.test(r.cells[0].textContent));
  if (tr && tr.dataset.collapsed === '1') tr.click();
});
/** The open Bid Items' Grade line: its Running Qty as drawn. */
const bidRunning = (tab, id) => tab.page.evaluate(id => {
  const tb = document.getElementById('btbody-' + id); if (!tb) return null;
  const cells = tr => [...tr.children].map(td => (td.querySelector('input') ? td.querySelector('input').value : td.innerText).replace(/\s+/g, ' ').trim());
  const tr = [...tb.querySelectorAll('tr')].find(r => cells(r)[1] === 'Grade');
  return tr ? cells(tr)[4] : null;
}, id);
/** The Schedule tab for a job as drawn: "300.0 SY 30.0%". */
const schedFor = tab => tab.page.evaluate(() => {
  const b = document.getElementById('sched-body'); if (!b) return null;
  const m = b.innerText.replace(/\s+/g, ' ').match(/SY\s+([\d,.]+) SY\s+([\d.]+)%/);
  return m ? `${m[1]} SY ${m[2]}%` : null;
});
async function openSched(tab, id) {
  await tab.page.evaluate(() => { if (typeof schedulesSwitchTab === 'function') schedulesSwitchTab('schedule'); else document.querySelector('.tab-btn[data-tab="schedule"]').click(); });
  await sleep(400);
  await tab.page.evaluate(id => { const sel = document.getElementById('sched-proj-select'); sel.value = id; return renderScheduleTab(); }, id);
  await quiet(tab.log, 300);
}
const said = (tab, id) => tab.page.evaluate(id => { const el = document.getElementById(id);
  return el && el.style.display !== 'none' ? `${el.querySelector('span').textContent.trim()} ${el.querySelector('button').textContent.trim()}` : null; }, id);
/** Inside what the phone shows (its visual viewport), left to right: no
 *  sideways scroll needed to read it or reach its buttons. */
const inside = (tab, sel) => tab.page.evaluate(sel => {
  const el = document.querySelector(sel); if (!el) return null;
  const r = el.getBoundingClientRect(), vv = window.visualViewport || { offsetLeft: 0, width: innerWidth, scale: 1 };
  return { left: Math.round(r.left), right: Math.round(r.right), innerWidth, vv: [vv.offsetLeft, vv.width, vv.scale], scrollW: document.documentElement.scrollWidth,
    fits: r.left >= vv.offsetLeft - 0.5 && r.right <= vv.offsetLeft + vv.width + 0.5 };
}, sel);
async function shot(tab, name) { if (SHOTS) await tab.page.screenshot({ path: path.join(SHOTS, `${PG}-${name}.png`) }).catch(() => {}); }
const WORDS_A = X => `Keep 100 SY on ${CREW[0]}'s row and set ${CREW[1]}'s and ${CREW[2]}'s rows to 0. Running Qty for Site / Grade on Sample Field Job A goes from 300 to 100.`;
const WORDS_B = `Keep 40 SY on ${CREW[0]}'s row and set ${CREW[1]}'s row to 0. Running Qty for Site / Grade on Sample Field Job B goes from 80 to 40.`;
async function feedUntil(tab, id, want) {
  let last = null;
  await until(async () => {
    await tab.page.evaluate(() => { if (document.activeElement) document.activeElement.blur(); return _pollDailyRows(); });
    await quiet(tab.log, 300);
    last = await running(tab, id);
    return last === want;
  }, 20000);
  return last;
}

(async () => {
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  BASE = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ executablePath: fs.existsSync(CHROME) ? CHROME : undefined, args: ['--no-sandbox'] });
  try {
    await setup();
    for (const X of WANT) {
      PG = X;
      console.log(`\n[${PAGES[X].file}]`);
      const days = await seed(X);
      const A = jobId(X, 'A'), B = jobId(X, 'B');

      // A level 2 tab, open before anything is fixed, on the Schedule tab for job A.
      const l2 = await openTab(X, 'level2');
      ok('level 2 (desk): Running Qty 300 as stored', (await running(l2, A)) === 300);
      await openSched(l2, A);
      ok('  its Schedule tab for job A: 300.0 SY, 30.0%', (await schedFor(l2)) === '300.0 SY 30.0%', await schedFor(l2));
      // A level 3 window, open before: Cost Tracking, the Grade sub code open,
      // and job A's Bid Items over it.
      const w3 = await openTab(X, 'level3');
      await w3.page.locator('.tab-btn[data-tab="cost"]').click();
      await quiet(w3.log, 300);
      await openGrade(w3);
      await w3.page.evaluate(id => openBidView(id), A);
      await quiet(w3.log, 300);
      ok('a level 3 window left open: Bid Items for job A, Running Qty 300; Cost Tracking under it, Avg Qty 190.00', (await bidRunning(w3, A)) === '300'
        && JSON.stringify(await costGrade(w3)) === JSON.stringify({ avg: '190.00', open: true }), [await bidRunning(w3, A), await costGrade(w3)]);

      // ── Level 3 at the desk ─────────────────────────────────────────────
      const d3 = await openTab(X, 'level3');
      // A second tab of the same browser, on Home.
      const d3b = await openTab(X, 'level3', { ctx: d3.ctx });
      ok('level 3 (desk): nothing asked for at load', reviews(d3).length === 0, reviews(d3));
      await d3.page.locator('.tab-btn[data-tab="cost"]').click();
      await until(async () => (await said(d3, 'qr-notice-cost')) !== null, 15000);
      ok('Cost Tracking: "2 phone days may be counted more than once — Review"', (await said(d3, 'qr-notice-cost')) === '2 phone days may be counted more than once — Review',
        await said(d3, 'qr-notice-cost'));
      const look = await d3.page.evaluate(() => { const el = document.getElementById('qr-notice-cost'); const cs = getComputedStyle(el);
        const b = getComputedStyle(el.querySelector('button'));
        return { bg: cs.backgroundColor, color: cs.color, above: el.previousElementSibling && el.previousElementSibling.id, button: b.backgroundColor, text: b.color,
          pageGreen: getComputedStyle(document.getElementById('daily-fs-add')).backgroundColor }; });
      // The app's green on every page, whatever the page's own btn-green is
      // drawn in (blue on Paving, yellow on the Kiewit pages).
      ok('  slate under the price-preview strip, its Review button the app\'s green with white letters', look.bg === 'rgb(51, 65, 85)' && look.above === 'pv-cost-banner'
        && look.button === 'rgb(22, 163, 74)' && look.text === 'rgb(255, 255, 255)', look);
      await openGrade(d3);
      ok('  Cost Tracking\'s Grade sub code: Avg Qty 190.00 (300 on job A, 80 on job B), opened to its jobs', JSON.stringify(await costGrade(d3)) === JSON.stringify({ avg: '190.00', open: true }), await costGrade(d3));
      await shot(d3, 'desk-l3-cost-notice');
      await d3.page.locator('#qr-notice-cost button', { hasText: 'Review' }).click();
      await d3.page.waitForSelector('#qr-list [data-qr-key]');
      const keys = await d3.page.$$eval('#qr-list [data-qr-key]', els => els.map(e => e.dataset.qrKey));
      ok('the list: both days, by job', JSON.stringify(keys) === JSON.stringify([days.a[0], days.b[0]]), keys);
      await shot(d3, 'desk-l3-list');
      const cover = await d3.page.evaluate(() => { const r = document.getElementById('qr-list').getBoundingClientRect(); return [r.left, r.top, r.width, r.height, innerWidth, innerHeight].map(Math.round); });
      ok('  the list\'s backdrop covers the whole window at the desk', cover[0] === 0 && cover[1] === 0 && cover[2] >= cover[4] - 20 && cover[3] >= cover[5] - 20, cover);
      await d3.page.locator(`#qr-list [data-qr-key="${days.a[0]}"] button`, { hasText: 'Fix this day' }).click();
      await d3.page.waitForSelector('#qr-confirm');
      await cardReady(d3);
      ok('the confirm card says exactly what will change', (await d3.page.textContent('#qr-confirm-words')).trim() === WORDS_A(X), await d3.page.textContent('#qr-confirm-words'));
      const greens = await d3.page.evaluate(() => [...document.querySelectorAll('#qr-list button, #qr-confirm button')].filter(b => /^(Fix this day|Confirm)$/.test(b.textContent.trim()))
        .map(b => getComputedStyle(b).backgroundColor));
      ok('  Fix this day and Confirm in the app\'s green', greens.length >= 3 && greens.every(c => c === 'rgb(22, 163, 74)'), greens);
      ok('  nothing changed before Confirm', JSON.stringify(await stored(days.a)) === '[100,100,100]');
      await shot(d3, 'desk-l3-confirm');
      await d3.page.locator('#qr-confirm-ok').click();
      await until(async () => !(await d3.page.$('#qr-confirm')), 15000);
      await quiet(d3.log);
      ok('Confirm: stored 100 / 0 / 0', JSON.stringify(await stored(days.a)) === '[100,0,0]', await stored(days.a));
      ok('  Running Qty 100 on the page at once, no reload', (await running(d3, A)) === 100, await running(d3, A));
      ok('  the notice: 1 day', (await said(d3, 'qr-notice-cost')) === '1 phone day may be counted more than once — Review', await said(d3, 'qr-notice-cost'));
      let grade = null;
      await until(async () => { grade = await costGrade(d3); return grade && grade.avg === '90.00'; }, 5000);
      ok('  Cost Tracking drawn again at once: the Grade row\'s Avg Qty 90.00, still open to its jobs', JSON.stringify(grade) === JSON.stringify({ avg: '90.00', open: true }), grade);
      ok('  the list: the day gone, its Undo offered', !(await d3.page.$(`#qr-list [data-qr-key="${days.a[0]}"]`)) && (await d3.page.locator('#qr-list button', { hasText: 'Undo' }).count()) === 1);
      await shot(d3, 'desk-l3-fixed');
      const sibling = await until(async () => (await running(d3b, A)) === 100, 15000);
      ok('the same browser\'s other tab: Running Qty 100 without a reload or a poll of its own (the page\'s "daily" message)', sibling, await running(d3b, A));
      const fed = await feedUntil(l2, A, 100);
      ok('the level 2 tab left open: Running Qty 100 from one read of the live rows feed, no reload', fed === 100, fed);
      let sched = null;
      await until(async () => (sched = await schedFor(l2)) === '100.0 SY 10.0%', 5000);
      ok('  its Schedule tab drawn again: 100.0 SY, 10.0%', sched === '100.0 SY 10.0%', sched);
      const fed3 = await feedUntil(w3, A, 100);
      let w3Now = null;
      await until(async () => { w3Now = [await bidRunning(w3, A), await costGrade(w3)]; return w3Now[0] === '100' && w3Now[1] && w3Now[1].avg === '90.00'; }, 5000);
      ok('the level 3 window left open: from one feed read, Bid Items drawn again (100) and Cost Tracking under it (90.00, still open)', fed3 === 100
        && JSON.stringify(w3Now) === JSON.stringify(['100', { avg: '90.00', open: true }]), w3Now);
      ok('  no page errors (level 3 window)', w3.errors.length === 0, w3.errors.slice(0, 3));
      await w3.ctx.close();
      await d3.page.locator('#qr-list button', { hasText: 'Undo' }).click();
      await d3.page.waitForSelector('#qr-confirm');
      ok('Undo: its own confirm card first, nothing changed yet', /Undo this fix\?/.test(await d3.page.textContent('#qr-confirm'))
        && (await d3.page.textContent('#qr-confirm-words')).trim() === `Put 100 SY back on ${CREW[1]}'s and ${CREW[2]}'s rows. Running Qty for Site / Grade on Sample Field Job A goes up by 200.`
        && JSON.stringify(await stored(days.a)) === '[100,0,0]', await d3.page.textContent('#qr-confirm'));
      await d3.page.locator('#qr-confirm-ok').click();
      await until(async () => JSON.stringify(await stored(days.a)) === '[100,100,100]', 15000);
      await quiet(d3.log);
      ok('Undo: stored 100 / 100 / 100 again, Running Qty 300 on the page', JSON.stringify(await stored(days.a)) === '[100,100,100]' && (await running(d3, A)) === 300, [await stored(days.a), await running(d3, A)]);
      ok('  the day listed again', Boolean(await d3.page.$(`#qr-list [data-qr-key="${days.a[0]}"]`)));
      ok('  no page errors (level 3, level 2)', d3.errors.length === 0 && l2.errors.length === 0, d3.errors.concat(l2.errors).slice(0, 3));
      await d3.ctx.close();
      await l2.ctx.close();

      // ── Admin on the phone: Daily Tracking of job B ─────────────────────
      const pa = await openTab(X, 'admin', { phone: true });
      await pa.page.evaluate(id => openDailyView(id), B);
      await until(async () => (await said(pa, 'qr-notice-daily')) !== null, 15000);
      ok('admin (phone): Daily Tracking\'s notice under its header', (await said(pa, 'qr-notice-daily')) === '2 phone days may be counted more than once — Review'
        && (await pa.page.evaluate(() => document.getElementById('qr-notice-daily').previousElementSibling.id)) === 'pv-banner', await said(pa, 'qr-notice-daily'));
      ok('  its words and Review inside what the phone shows', (await inside(pa, '#qr-notice-daily span')).fits && (await inside(pa, '#qr-notice-daily button')).fits,
        [await inside(pa, '#qr-notice-daily span'), await inside(pa, '#qr-notice-daily button')]);
      await shot(pa, 'phone-admin-daily-notice');
      await tapOrClick(pa, pa.page.locator('#qr-notice-daily button', { hasText: 'Review' }));
      await pa.page.waitForSelector('#qr-list [data-qr-key]');
      const pkeys = await pa.page.$$eval('#qr-list [data-qr-key]', els => els.map(e => e.dataset.qrKey));
      ok('  the list, the open job (B) first', JSON.stringify(pkeys) === JSON.stringify([days.b[0], days.a[0]]), pkeys);
      ok('  the list inside the screen', (await inside(pa, '#qr-list-card')).fits, await inside(pa, '#qr-list-card'));
      await shot(pa, 'phone-admin-list');
      await tapOrClick(pa, pa.page.locator(`#qr-list [data-qr-key="${days.b[0]}"] button`, { hasText: 'Fix this day' }));
      await pa.page.waitForSelector('#qr-confirm');
      await cardReady(pa);
      ok('  the confirm card\'s words', (await pa.page.textContent('#qr-confirm-words')).trim() === WORDS_B, await pa.page.textContent('#qr-confirm-words'));
      const cardFits = await pa.page.evaluate(() => { const c = document.querySelector('#qr-confirm > div').getBoundingClientRect(); const okb = document.getElementById('qr-confirm-ok').getBoundingClientRect();
        return { fits: c.left >= 0 && c.right <= innerWidth + 0.5 && okb.right <= innerWidth && okb.bottom <= innerHeight, c: [c.left, c.right], ok: [okb.right, okb.bottom] }; });
      ok('  the card and its Confirm inside the screen', cardFits.fits, cardFits);
      await shot(pa, 'phone-admin-confirm');
      await tapOrClick(pa, pa.page.locator('#qr-confirm-ok'));
      await until(async () => !(await pa.page.$('#qr-confirm')), 15000);
      await quiet(pa.log);
      ok('Confirm: stored 40 / 0, Running Qty 40 on the page at once', JSON.stringify(await stored(days.b)) === '[40,0]' && (await running(pa, B)) === 40, [await stored(days.b), await running(pa, B)]);
      const dailyQty = await pa.page.evaluate(id => (getProj(id).dailyRows || []).map(r => Number(r.quantity)).sort((a, b) => b - a), B);
      ok('  the Daily Tracking rows 40 / 0 (drawn from the rows held)', JSON.stringify(dailyQty) === '[40,0]', dailyQty);
      ok('  no page errors', pa.errors.length === 0, pa.errors.slice(0, 3));
      await pa.ctx.close();

      // ── Level 3 on the phone: the day left ──────────────────────────────
      const p3 = await openTab(X, 'level3', { phone: true });
      await p3.page.evaluate(id => openDailyView(id), A);
      await until(async () => (await said(p3, 'qr-notice-daily')) !== null, 15000);
      ok('level 3 (phone): "1 phone day may be counted more than once — Review"', (await said(p3, 'qr-notice-daily')) === '1 phone day may be counted more than once — Review', await said(p3, 'qr-notice-daily'));
      await tapOrClick(p3, p3.page.locator('#qr-notice-daily button', { hasText: 'Review' }));
      await p3.page.waitForSelector('#qr-list [data-qr-key]');
      await tapOrClick(p3, p3.page.locator(`#qr-list [data-qr-key="${days.a[0]}"] button`, { hasText: 'Fix this day' }));
      await p3.page.waitForSelector('#qr-confirm');
      await cardReady(p3);
      ok('  the confirm card\'s words, inside the screen', (await p3.page.textContent('#qr-confirm-words')).trim() === WORDS_A(X)
        && (await inside(p3, '#qr-confirm > div')).fits, await inside(p3, '#qr-confirm > div'));
      await tapOrClick(p3, p3.page.locator('#qr-confirm button', { hasText: 'Cancel' }));
      ok('  Cancel: nothing changed', !(await p3.page.$('#qr-confirm')) && JSON.stringify(await stored(days.a)) === '[100,100,100]');
      await p3.ctx.close();

      // ── Admin at the desk fixes it ──────────────────────────────────────
      const da = await openTab(X, 'admin');
      await da.page.locator('.tab-btn[data-tab="cost"]').click();
      await until(async () => (await said(da, 'qr-notice-cost')) !== null, 15000);
      ok('admin (desk): Cost Tracking\'s notice, 1 day', (await said(da, 'qr-notice-cost')) === '1 phone day may be counted more than once — Review', await said(da, 'qr-notice-cost'));
      await da.page.locator('#qr-notice-cost button', { hasText: 'Review' }).click();
      await da.page.waitForSelector(`#qr-list [data-qr-key="${days.a[0]}"]`);
      await da.page.locator(`#qr-list [data-qr-key="${days.a[0]}"] button`, { hasText: 'Fix this day' }).click();
      await da.page.waitForSelector('#qr-confirm');
      await cardReady(da);
      await da.page.locator('#qr-confirm-ok').click();
      await until(async () => !(await da.page.$('#qr-confirm')), 15000);
      await quiet(da.log);
      ok('  Confirm: stored 100 / 0 / 0, Running Qty 100, the notice gone', JSON.stringify(await stored(days.a)) === '[100,0,0]' && (await running(da, A)) === 100
        && (await said(da, 'qr-notice-cost')) === null, [await stored(days.a), await running(da, A), await said(da, 'qr-notice-cost')]);
      ok('  "No phone days to review."', /No phone days to review\./.test(await da.page.textContent('#qr-list')));
      ok('  no page errors', da.errors.length === 0, da.errors.slice(0, 3));
      await da.ctx.close();

      // ── Nothing below level 3, nor for sales ────────────────────────────
      await q(`UPDATE daily_tracking SET quantity = 100, updated_at = NOW() WHERE row_id = ANY($1)`, [days.a]);
      const below = ['level1', 'level2'].concat(X === 'turf' || X === 'paving' ? ['sales'] : []);
      for (const lvl of below) {
        for (const phone of [false, true]) {
          const t = await openTab(X, lvl, { phone });
          const cost = t.page.locator('.tab-btn[data-tab="cost"]');
          if (await cost.isVisible()) await cost.click();
          await t.page.evaluate(id => { try { openDailyView(id); } catch (_) { /* not for this level */ } }, A);
          await sleep(600);
          await quiet(t.log);
          const seen = await t.page.evaluate(() => ['qr-notice-cost', 'qr-notice-daily', 'qr-list'].filter(id => document.getElementById(id)));
          ok(`${lvl} (${phone ? 'phone' : 'desk'}): no notice, no list, nothing asked for`, reviews(t).length === 0 && seen.length === 0, [reviews(t).length, seen]);
          await t.ctx.close();
        }
      }
    }
  } catch (e) {
    failed++;
    console.log('  ✗ the run stopped: ' + (e && e.stack || e));
  } finally {
    await browser.close().catch(() => {});
    server.close();
    await wipe().catch(() => {});
    await pool.end().catch(() => {});
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
