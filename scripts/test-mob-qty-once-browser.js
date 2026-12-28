#!/usr/bin/env node
'use strict';
/**
 * The phone Daily Entry form, in real Chromium at 390 x 844 (touch), on every
 * job page, against the real handlers (api/data, api/bid-items,
 * api/daily-rows, api/trucking) over a real Postgres. Invented data only.
 *
 * A crew of three (Test Foreman One, Test Laborer Two, Test Laborer Three)
 * each 8 h on Site / Grade, the crew putting down 100 SY:
 *   - at level 2, level 3 and admin, tapped in on the phone: stored 100 / 0 / 0
 *     (it was 300), the message names Test Foreman One's row, and the job's
 *     Running Qty reads 100 SY (10% of the 1,000 SY line);
 *   - a phone still on the old form (its submitMobileEntry put back in place
 *     of the page's, as a tab loaded before the fix runs it): its save, every
 *     row carrying 100, is stored 100 / 0 / 0 too, the answer saying so; the
 *     tab itself, holding 100 on every row, takes the 0s from one read of the
 *     live rows feed, no reload (Running Qty 100);
 *   - the page itself as it stood before the fix (git show of BASE_SHA,
 *     its own form, drPostBulk, _drOut and feed): the same, stored 100 / 0 /
 *     0 and the tab's own Running Qty 100 after one feed read, no reload
 *     (skipped, said so, where the history does not hold that commit);
 *   - the old form's save that did not land, kept on the phone and sent
 *     again one row at a time as the page loads: 100 / 0 / 0, once;
 *   - level 1 sees the Daily Entry form with no Submit; the sales level (Turf
 *     and Paving; Kiewit's pages have none) has no Daily Entry tab on the
 *     phone (the tab bar's hide used to drop the !important that keeps the
 *     phone stylesheet from showing it).
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/<db>_test node scripts/test-mob-qty-once-browser.js
 *      (PW_CHROMIUM picks the browser; skips when playwright is not installed;
 *      QTY_PAGES=turf,paving to run some pages)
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
process.env.JWT_SECRET = 'qty-once-browser-secret';
process.env.DATABASE_URL = 'postgresql://stub/neondb';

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
const OLD_FORM = require('./fixtures/old-phone-form-cb7223c.js').source;

const PAGES = {
  turf:   { file: 'tracker.html',         division: 'turf',   pre: 'fct_' },
  paving: { file: 'paving.html',          division: 'paving', pre: 'fct_paving_' },
  kiewit: { file: 'kiewit-pinetree.html', division: 'kiewit', pre: 'fct_kiewit_' },
  mansio: { file: 'kiewit-mansio.html',   division: 'mansio', pre: 'fct_mansio_' },
};
const WANT = (process.env.QTY_PAGES || 'turf,paving,kiewit,mansio').split(',').map(s => s.trim()).filter(s => PAGES[s]);
const CO = 'QAQTYBRW';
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
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Qty Browser Co', $2)`, [CO, Object.keys(PAGES)]);
  for (const X of Object.keys(PAGES)) for (const lvl of LEVELS) {
    const roles = { [PAGES[X].division]: lvl };
    const username = ('qa_qb_' + X + '_' + lvl).toLowerCase();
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
const JOBS = ['A', 'B', 'C', 'D', 'E', 'F'];
// The job pages as they stood before the fix: a phone tab loaded then runs them.
const BASE_SHA = 'cb7223c70fd3521a02d914ca99021d37e54a1b1d';
const OLD_PAGES = {};
for (const X of Object.keys(PAGES)) {
  try {
    OLD_PAGES[PAGES[X].file] = require('child_process').execFileSync('git', ['show', `${BASE_SHA}:${PAGES[X].file}`],
      { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch { /* not in this history: that context is skipped */ }
}
const jobId = (X, w) => 'qaqb' + w.toLowerCase() + X;
const job = (X, w) => ({ id: jobId(X, w), 'project-name': 'Sample Field Job ' + w, 'job-number': 'QA-' + X + w, status: 'In Progress',
  'contract-amount': '9000', 'start-date': '2026-12-01', 'end-date': '2027-01-29',
  bidItems: [{ id: 'bi' + w + X, cost_code: 'Site', sub_code: 'Grade', description: 'Fine grade', unit: 'SY', quantity: '1000', unit_cost: '5', change_orders: [] }] });
async function seed(X) {
  const pre = PAGES[X].pre;
  for (const w of JOBS) await putKey(pre + 'project_' + jobId(X, w), job(X, w));
  await putKey(pre + 'projects_index', { ids: JOBS.map(w => jobId(X, w)), _ts: 1000 });
  await putKey(pre + 'lists', {
    employees: [
      { name: CREW[0], non_prevailing_rate: 40, prevailing_rate: 60, job_class: 'Foreman' },
      { name: CREW[1], non_prevailing_rate: 30, prevailing_rate: 45, job_class: 'Laborer' },
      { name: CREW[2], non_prevailing_rate: 30, prevailing_rate: 45, job_class: 'Laborer' },
    ],
    equipment: [], suppliers: [], job_classes: ['Foreman', 'Laborer'],
    cost_codes: [{ value: 'Site' }], sub_codes: [{ cost_code: 'Site', value: 'Grade' }], field_types: [],
  });
}

let BASE = '';
const server = http.createServer((rq, res) => {
  let rel = decodeURIComponent(rq.url.split('?')[0]).replace(/^\//, '');
  // /old/<page>: the page as it stood before the fix; anything else under
  // /old/ is today's file (nothing but the pages and the server changed).
  if (rel.startsWith('old/')) {
    rel = rel.slice(4);
    if (OLD_PAGES[rel]) { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(OLD_PAGES[rel]); }
  }
  const f = path.join(ROOT, rel);
  if (!f.startsWith(ROOT + path.sep) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': /\.js$/.test(f) ? 'text/javascript' : /\.css$/.test(f) ? 'text/css' : 'text/html' });
  res.end(fs.readFileSync(f));
});
let chain = Promise.resolve();
function viaHandler(handler, route, query, seen) {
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
    if (seen) seen.push({ method: rq.method(), body, status, answer: out });
    route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(out) }).catch(() => {});
    return status;
  });
}
let browser;
async function openTab(X, lvl, opts = {}) {
  const phone = opts.phone !== false;
  const ctx = await browser.newContext(phone
    ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3, locale: 'en-US', timezoneId: 'America/New_York' }
    : { viewport: { width: 1500, height: 1000 }, locale: 'en-US', timezoneId: 'America/New_York' });
  const page = await ctx.newPage();
  const errors = [], log = [], posts = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => { errors.push('dialog: ' + d.message()); d.dismiss().catch(() => {}); });
  const who = U[X + ':' + lvl];
  await page.addInitScript(({ t, user, division, wal }) => {
    if (sessionStorage.getItem('qa_booted')) return;
    sessionStorage.setItem('qa_booted', '1');
    localStorage.setItem('fct_token', t);
    localStorage.setItem('fct_user', JSON.stringify(user));
    localStorage.setItem('fct_division', division);
    if (wal) localStorage.setItem(wal.key, JSON.stringify(wal.value));
    ['turf', 'paving', 'kiewit', 'mansio', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 60000 ? 0 : every(fn, ms, ...rest));
  }, { t: who.token, user: who.user, division: PAGES[X].division, wal: opts.wal || null });
  await page.route('**/api/**', async route => {
    const rq = route.request(), url = new URL(rq.url()), p = url.pathname, m = rq.method();
    const qy = Object.fromEntries(url.searchParams);
    const json = (b, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    const e = { m, p }; log.push(e);
    // Who is online: each test login would add a face to the header, and a
    // run signs in twenty; the header then runs past the phone's width.
    if (p === '/api/data/fct_presence') { e.status = 200; return json(m === 'GET' ? { value: {}, version: null } : { ok: true }); }
    if (p.startsWith('/api/data/')) { e.status = await viaHandler(H.data, route, { ...qy, key: decodeURIComponent(p.slice('/api/data/'.length)) }); return; }
    if (p === '/api/bid-items') { e.status = await viaHandler(H.bid, route, qy); return; }
    if (p === '/api/daily-rows') { e.status = await viaHandler(H.rows, route, qy, m === 'POST' ? posts : null); return; }
    if (p === '/api/trucking') { e.status = await viaHandler(H.trucking, route, qy); return; }
    e.status = 200;
    if (p === '/api/purchase-orders') return json(m === 'GET' ? { purchaseOrders: [], updatedAt: null } : { ok: true });
    if (p === '/api/deadlines') return json(m === 'GET' ? { deadlines: [] } : { ok: true });
    if (p === '/api/job-overtime') return json({ jobs: {} });
    if (p === '/api/projects') return json(m === 'GET' ? { projects: [] } : { ok: true });
    return json({});
  });
  await page.goto(`${BASE}/${opts.old ? 'old/' : ''}${PAGES[X].file}`);
  await page.waitForFunction(() => typeof _projectsLoaded !== 'undefined' && _projectsLoaded, null, { timeout: 60000 });
  await quiet(log);
  return { ctx, page, errors, log, posts };
}
async function quiet(log, ms = 900) {
  let last = -1;
  await until(async () => {
    const n = log.length, open = log.some(e => e.status === undefined);
    const done = n === last && !open; last = n; if (!done) await sleep(ms); return done;
  }, 60000);
  await chain;
}
const DAY = () => new Date(Date.now() - 5 * 3600e3).toISOString().slice(0, 10);   // the page's own day (New York)
const storedRows = id => q(`SELECT row_id, employee, labor_hours::float8 AS hrs, quantity::float8 AS qty
  FROM daily_tracking WHERE company_code = $1 AND project_id = $2 ORDER BY created_at, id`, [CO, id]);

async function openEntry(page) {
  const btn = page.locator('.tab-btn[data-tab="mob-entry"]');
  const visible = await btn.isVisible();
  if (visible) await btn.tap();
  await page.waitForSelector('#mob-project', { timeout: 15000 });
  return visible;
}
async function tapEntry(tab, id) {
  const { page } = tab;
  await page.selectOption('#mob-project', id);
  await page.fill('#mob-date', DAY());
  await page.dispatchEvent('#mob-date', 'change');
  for (const n of CREW) await page.locator(`.mob-emp-cb[value="${n}"]`).tap();
  await page.selectOption('.mob-cc-sel[data-block="0"]', 'Site');
  await page.selectOption('.mob-sc-sel[data-block="0"]', 'Grade');
  await page.fill('.mob-hrs-inp[data-block="0"]', '8');
  await page.fill('.mob-qty-inp[data-block="0"]', '100');
  // At level 3 and admin the header's buttons run past 390 px on some pages,
  // so the phone shows the page a little zoomed out; Playwright's tap then
  // misjudges what is under the button. The button is pressed all the same.
  const wide = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth || innerWidth > 392);
  if (wide) {
    console.log(`    (note: the page is ${await page.evaluate(() => innerWidth)} px wide on the 390 px phone here; Submit pressed without a tap)`);
    await page.locator('.mob-submit-btn').dispatchEvent('click');
  }
  else await page.locator('.mob-submit-btn').tap();
  await page.waitForSelector('.mob-success-banner', { timeout: 15000 });
  const banner = await page.evaluate(() => (document.querySelector('.mob-success-banner') || {}).textContent || '');
  await quiet(tab.log);
  return banner;
}
const want = [[CREW[0], 100], [CREW[1], 0], [CREW[2], 0]];
/** What a tab holds for a job: each row's quantity and the job's Running Qty. */
const heldBy = (tab, id) => tab.page.evaluate(id => {
  const p = getProj(id);
  let rq = null; try { rq = runningQtyForBidItem(p.bidItems[0], id); } catch (e) { rq = 'err ' + e.message; }
  return { qty: (p.dailyRows || []).map(r => Number(r.quantity) || 0), rq };
}, id);
const sum = a => a.reduce((x, y) => x + y, 0);
/** The live rows feed read by hand (its minute's read), nothing focused, until the tab holds `want` for the job's quantities. */
async function feedUntil(tab, id, wantSum) {
  let last = null;
  await until(async () => {
    await tab.page.evaluate(() => { if (document.activeElement) document.activeElement.blur(); return _pollDailyRows(); });
    await quiet(tab.log, 300);
    last = await heldBy(tab, id);
    return sum(last.qty) === wantSum;
  }, 20000);
  return last;
}
const shape = rows => rows.map(r => [r.employee, r.qty]).sort((a, b) => CREW.indexOf(a[0]) - CREW.indexOf(b[0]));

(async () => {
  BASE = await new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  try {
    await setup();
    for (const X of WANT) {
      PG = X;
      console.log(`\n[${PAGES[X].file}]`);
      await seed(X);

      // The old form's save that did not land, kept on this phone (job E):
      // sent again one row at a time as the page loads (_walReplay).
      const walKey = 'fct_dr_wal_' + PAGES[X].division + '@' + encodeURIComponent(CO);
      const t0 = Date.now() - 60000;
      const walValue = {};
      CREW.forEach((n, i) => {
        const id = (t0 + i).toString(36) + 'qaold' + i + 'x9';
        walValue['post_' + id] = { method: 'POST', projectId: jobId(X, 'E'), rowId: id, _ts: Date.now(), row: {
          id, date: DAY(), field_type: '', employee: n, cost_code: 'Site', sub_code: 'Grade', job_class: '', labor_hours: 8,
          equipment: '', equip_hours: 0, material: '', supplier: '', po_num: '', units_purchased: 0, quantity: 100, num_laborers: 0, notes: '', costFree: true } };
      });

      // Level 2 on the phone: job A as the form is now, job D as the old form.
      const l2 = await openTab(X, 'level2', { wal: { key: walKey, value: walValue } });
      ok('level 2: the Daily Entry tab is on the phone\'s tab bar', await openEntry(l2.page));
      const label = await l2.page.evaluate(() => [...document.querySelectorAll('#mob-code-blocks .mob-form-label')].map(x => x.textContent.trim()).find(t => /^Quantity/.test(t)));
      ok('level 2: the label reads "Quantity (whole crew, this code)"', label === 'Quantity (whole crew, this code)', label);
      await until(async () => (await storedRows(jobId(X, 'E'))).length === 3);
      await quiet(l2.log);
      ok('the old form\'s save kept on the phone, sent again row by row as the page loads: 100 / 0 / 0',
        JSON.stringify(shape(await storedRows(jobId(X, 'E')))) === JSON.stringify(want), await storedRows(jobId(X, 'E')));
      const bannerA = await tapEntry(l2, jobId(X, 'A'));
      ok('level 2: tapped in, the message names Test Foreman One\'s row', /3 rows added — 3 emp · Site 8h · 100 SY on Test Foreman One's row/.test(bannerA), bannerA);
      ok('level 2: stored 100 / 0 / 0 (it was 300)', JSON.stringify(shape(await storedRows(jobId(X, 'A')))) === JSON.stringify(want), await storedRows(jobId(X, 'A')));
      const lastA = l2.posts.filter(p => p.body && Array.isArray(p.body.rows)).slice(-1)[0];
      ok('level 2:   its save said qtyOnce and was stored as sent', lastA && lastA.body.qtyOnce === true && lastA.status === 200 && !lastA.answer.qtyCorrected, lastA && lastA.answer);
      // A phone still on the old form: its own submitMobileEntry.
      await l2.page.evaluate(src => { window.submitMobileEntry = (0, eval)('(' + src + ')'); }, OLD_FORM);
      await tapEntry(l2, jobId(X, 'D'));
      const lastD = l2.posts.filter(p => p.body && Array.isArray(p.body.rows)).slice(-1)[0];
      ok('a phone on the old form sends every row with 100 and no marker', lastD && !('qtyOnce' in lastD.body) && lastD.body.rows.every(r => Number(r.quantity) === 100), lastD && lastD.body);
      ok('  stored 100 / 0 / 0, the answer saying so', JSON.stringify(shape(await storedRows(jobId(X, 'D')))) === JSON.stringify(want)
        && lastD.answer.qtyCorrected && lastD.answer.qtyCorrected.zeroed.length === 2, [await storedRows(jobId(X, 'D')), lastD && lastD.answer]);
      const sentD = await heldBy(l2, jobId(X, 'D'));
      const fedD = await feedUntil(l2, jobId(X, 'D'), 100);
      ok('  the tab that sent it (100 on every row) takes the 0s from the rows feed, no reload: Running Qty 100',
        sum(sentD.qty) === 300 && sum(fedD.qty) === 100 && fedD.rq === 100, [sentD, fedD]);
      ok('level 2: no page error', l2.errors.length === 0, l2.errors);
      await l2.ctx.close();

      // The page as it stood before the fix (its own form, save and feed),
      // level 2 on the phone, job F.
      if (OLD_PAGES[PAGES[X].file]) {
        const old = await openTab(X, 'level2', { old: true });
        await openEntry(old.page);
        const oldLabel = await old.page.evaluate(() => [...document.querySelectorAll('#mob-code-blocks .mob-form-label')].map(x => x.textContent.trim()).find(t => /^Quantity/.test(t)));
        ok('the page before the fix: its own old form ("Quantity (optional)")', oldLabel === 'Quantity (optional)', oldLabel);
        await tapEntry(old, jobId(X, 'F'));
        const lastF = old.posts.filter(p => p.body && Array.isArray(p.body.rows)).slice(-1)[0];
        ok('  its own save sends every row with 100, no marker; stored 100 / 0 / 0, the answer saying so',
          lastF && !('qtyOnce' in lastF.body) && lastF.body.rows.every(r => Number(r.quantity) === 100) && lastF.status === 200
          && lastF.answer.qtyCorrected && JSON.stringify(shape(await storedRows(jobId(X, 'F')))) === JSON.stringify(want), [lastF && lastF.answer, await storedRows(jobId(X, 'F'))]);
        const sentF = await heldBy(old, jobId(X, 'F'));
        const fedF = await feedUntil(old, jobId(X, 'F'), 100);
        ok('  the old tab takes the 0s from its own rows feed, no reload: Running Qty 300 → 100',
          sum(sentF.qty) === 300 && sentF.rq === 300 && sum(fedF.qty) === 100 && fedF.rq === 100, [sentF, fedF]);
        ok('  the old tab: no page error', old.errors.length === 0, old.errors);
        await old.ctx.close();
      } else {
        console.log(`    (note: ${BASE_SHA.slice(0, 8)} is not in this history: the page before the fix not run)`);
      }

      // Level 3 (job B) and admin (job C) on the phone.
      for (const [lvl, w] of [['level3', 'B'], ['admin', 'C']]) {
        const t = await openTab(X, lvl);
        await openEntry(t.page);
        const banner = await tapEntry(t, jobId(X, w));
        ok(`${lvl}: tapped in, the message names Test Foreman One's row`, /100 SY on Test Foreman One's row/.test(banner), banner);
        ok(`${lvl}: stored 100 / 0 / 0`, JSON.stringify(shape(await storedRows(jobId(X, w)))) === JSON.stringify(want), await storedRows(jobId(X, w)));
        ok(`${lvl}: no page error`, t.errors.length === 0, t.errors);
        await t.ctx.close();
      }

      // Level 1: the form, no Submit. Sales: no Daily Entry tab.
      const l1 = await openTab(X, 'level1');
      const l1Tab = await openEntry(l1.page);
      ok('level 1: the Daily Entry form is there with no Submit', l1Tab && (await l1.page.locator('.mob-submit-btn').count()) === 0
        && (await l1.page.locator('.mob-qty-inp').count()) === 1);
      await l1.ctx.close();
      if (X === 'turf' || X === 'paving') {   // Kiewit's pages have no sales level (a sales grant reads as level 1 there)
      const sales = await openTab(X, 'sales');
      const salesTab = await sales.page.evaluate(() => {
        const b = document.querySelector('.tab-btn[data-tab="mob-entry"]');
        return { role: perm.role, shown: Boolean(b && b.offsetParent !== null && getComputedStyle(b).display !== 'none'), display: b && getComputedStyle(b).display, inline: b && b.getAttribute('style') };
      });
      ok('sales: no Daily Entry tab on the phone', salesTab.role === 'sales' && !salesTab.shown, salesTab);
      await sales.ctx.close();
      }

      // The figures, read back fresh at level 3.
      const r = await openTab(X, 'level3', { phone: false });
      const fig = await r.page.evaluate(ids => ids.map(id => {
        const p = getProj(id), b = p.bidItems[0];
        let pct = null; try { pct = bidGroupPct([b], id).pct; } catch (e) { pct = 'err ' + e.message; }
        return { id, runningQty: runningQtyForBidItem(b, id), pct };
      }), JOBS.map(w => jobId(X, w)));
      ok('read back at level 3: every job\'s Running Qty is 100 SY, 10% of the line (it was 300, 30%)',
        fig.every(f => f.runningQty === 100 && Math.abs(f.pct - 10) < 1e-6), fig);
      await r.ctx.close();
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
