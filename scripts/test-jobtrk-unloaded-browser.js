#!/usr/bin/env node
'use strict';
/**
 * The trucking entries, and the Scale of Economy's entries and unit settings,
 * on the three job pages (tracker.html, paving.html, kiewit-pinetree.html), in
 * a real browser over the real trucking, data, daily-row and bid-line handlers
 * and a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-jobtrk-unloaded-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser,
 *       PAGES=tracker.html,paving.html the pages — all three by default)
 *
 * Each page took a read of these lists that failed for an empty list: the
 * next entry added, job sent to Scale of Economy or unit set was saved over
 * every one stored. Checked here, on each page:
 *
 *   - a read that failed at load is not an empty list: this browser's copy of
 *     the trucking entries is left as it was, and an entry added, a job sent
 *     from Cost Tracking or a unit set is not sent — the page says why, and
 *     what is stored is as it was;
 *   - once a read lands (the page's own retry for the trucking entries, the
 *     data poll for the Scale of Economy), the same change is saved, and
 *     every stored entry is kept;
 *   - nothing here replaces a list on purpose: no save asks the server to
 *     let it drop what is stored (?force=1);
 *   - a tab that read 2 of each, while someone else stored 10 more: its next
 *     change is refused by the server, the page shows the server's words as
 *     they are (not that the edit was kept), sends nothing again, and shows
 *     the 12 stored;
 *   - an ordinary edit, delete and unit change on a loaded list still save.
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
const CO = 'TESTU1JOBTRK';

const PAGES = {
  'tracker.html':         { division: 'turf',   prefix: 'fct_',        local: 'fct_trucking' },
  'paving.html':          { division: 'paving', prefix: 'fct_paving_', local: 'fct_paving_trucking' },
  'kiewit-pinetree.html': { division: 'kiewit', prefix: 'fct_kiewit_', local: 'fct_kiewit_trucking' },
};
const ONLY = (process.env.PAGES || '').split(',').map(s => s.trim()).filter(Boolean);

const pool = new Pool({ connectionString: URL_, max: 4 });
// Neon's tagged template, and its sql(text, params) form.
const neonShim = () => (strings, ...vals) => {
  if (typeof strings === 'string') return pool.query(strings, vals[0] || []).then(r => r.rows);
  const text = strings.reduce((q, s, i) => q + s + (i < vals.length ? '$' + (i + 1) : ''), '');
  return pool.query(text, vals).then(r => r.rows);
};
const USER = { userId: 1, username: 'anna', name: 'Anna A', companyCode: CO, role: 'admin', isPlatformAdmin: false,
               divisionRoles: { turf: 'admin', paving: 'admin', kiewit: 'admin' }, allowedDivisions: ['turf', 'paving', 'kiewit'] };
const whoOf = r => String((r.headers && (r.headers.authorization || r.headers.Authorization)) || '').replace(/^Bearer\s+/, '') === 'anna' ? USER : null;
const AUTH = path.resolve(ROOT, 'api/lib/auth.js');
const SYNC = path.resolve(ROOT, 'api/lib/sync-normalized.js');
const realAuth = require(AUTH);
const authStub = Object.assign({}, realAuth, {
  requireAuth: async (r, res) => { const u = whoOf(r); if (!u) { res.status(401).json({ error: 'no' }); return null; } return u; },
  requireDivision: async (r, res) => {
    const u = whoOf(r); if (!u) { res.status(401).json({ error: 'no' }); return null; }
    return { payload: u, division: (r.query && r.query.division) || 'turf' };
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
const H = {
  data:     require(path.join(ROOT, 'api/data/[key].js')),
  trucking: require(path.join(ROOT, 'api/trucking.js')),
  rows:     require(path.join(ROOT, 'api/daily-rows.js')),
  bid:      require(path.join(ROOT, 'api/bid-items.js')),
};

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 500) : ''}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(cond, ms = 10000) { const end = Date.now() + ms; for (;;) { if (await cond()) return true; if (Date.now() > end) return false; await sleep(100); } }
const sameSet = (a, b) => a.length === b.length && [...a].sort().join('|') === [...b].sort().join('|');
// The same keys holding the same values (the database keeps an object's keys in its own order).
const sameMap = (a, b) => JSON.stringify(Object.entries(a || {}).sort()) === JSON.stringify(Object.entries(b || {}).sort());

const server = http.createServer((rq, res) => {
  const f = path.join(ROOT, decodeURIComponent(rq.url.split('?')[0]));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : 'text/html' });
  res.end(fs.readFileSync(f));
});

async function cleanUp() {
  await pool.query('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  for (const t of ['daily_tracking', 'trucking_entries', 'scale_manual_entries', 'bid_items', 'app_data_snapshots', 'companies']) {
    await pool.query(`DELETE FROM ${t} WHERE ${t === 'companies' ? 'code' : 'company_code'} = $1`, [CO]);
  }
}
const putKey = (key, value) => pool.query(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [CO + ':' + key, JSON.stringify(value)]);
const getKey = async key => { const r = await pool.query('SELECT value FROM app_data WHERE key = $1', [CO + ':' + key]); return r.rows.length ? r.rows[0].value : undefined; };
const day = n => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);
const addRow = (rowId, jobId, division, cc, sc, qty) => pool.query(
  `INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, employee, cost_code, sub_code, labor_hours, rate, quantity)
   VALUES ($1, $2, $3, $4, $5, 'Dale Hart', $6, $7, 8, 30, $8)`, [rowId, jobId, CO, division, day(5), cc, sc, qty]);

const LISTS = {
  employees: [{ name: 'Dale Hart', non_prevailing_rate: 30, prevailing_rate: 45, job_class: 'Laborer' }],
  job_classes: ['Laborer', 'Driver'], equipment: [{ name: 'Tri-Axle', unit_cost: 95 }], suppliers: [{ name: 'Acme', state: 'PA' }],
  field_types: ['Install'], cost_codes: [{ value: 'Turf', description: 'Turf' }, { value: 'Base', description: 'Base' }],
};
const JOB = (id, name) => ({ id, 'project-name': name, status: 'In Progress', 'contract-amount': '100000', 'start-date': day(200), 'end-date': day(-30),
  bidItems: [{ id: 'b1-' + id, cost_code: 'Turf', sub_code: 'Install', unit: 'SF', quantity: '1000', unit_cost: '5', change_orders: [] },
             { id: 'b2-' + id, cost_code: 'Base', sub_code: 'Stone', unit: 'TON', quantity: '400', unit_cost: '32', change_orders: [] }] });
const TR = (id, n) => ({ id, tr_number: 'TR-' + String(n).padStart(4, '0'), driver: 'Dale Hart', truck_type: 'Tri-Axle', project_id: '',
  date: day(10 + n), material_hauled: 'Stone', loads: '3', rate: '95', hours: '6', status: 'pending', notes: '', cost_code: '', sub_code: '' });
const MAN = (id, cc, sc, i) => { const qty = 20000 + i * 7500;
  return { id, label: 'Old job ' + id, cost_code: cc, sub_code: sc, run_qty: qty, total_cost: Math.round(qty * (5.2 - i * 0.11)),
           labor_hrs: 300 + i * 20, equip_hrs: 80 + i * 5, bid_qty: qty, bid_unit_cost: 5.5, created_at: day(400 - i * 20) }; };

/** Two jobs with bid lines and daily rows (Install on both, Stone on one), and the three lists as given. */
async function seed(cfg, { trucking, manual, units }) {
  await cleanUp();
  const P = cfg.prefix, DV = cfg.division;
  // The company, which the trucking entries' table (the handler's mirror of the list) refers to.
  await pool.query("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Test U1 trucking', $2)", [CO, ['turf', 'paving', 'kiewit']]);
  await putKey(P + 'lists', LISTS);
  await putKey(P + 'project_j1', JOB('j1', 'Job One'));
  await putKey(P + 'project_j2', JOB('j2', 'Job Two'));
  await putKey(P + 'projects_index', DV === 'turf' ? { ids: ['j1', 'j2'], archived: [], _ts: Date.now() - 5000 } : { ids: ['j1', 'j2'], _ts: Date.now() - 5000 });
  await addRow(`${CO}-${DV}-1`, 'j1', DV, 'Turf', 'Install', 300);
  await addRow(`${CO}-${DV}-2`, 'j2', DV, 'Turf', 'Install', 450);
  await addRow(`${CO}-${DV}-3`, 'j1', DV, 'Base', 'Stone', 60);
  await putKey('fct_trucking:' + DV, trucking);
  await putKey(P + 'scale_manual', manual);
  await putKey(P + 'soe_units', units);
}

/** A request handed to the real handler as the server would: its answer, for the page and the log. */
function viaHandler(handler, route, query, headers) {
  const rq = route.request();
  let body = {};
  try { body = rq.postData() ? JSON.parse(rq.postData()) : {}; } catch { body = {}; }
  return new Promise(resolve => {
    const vreq = { method: rq.method(), query, headers, body };
    const vres = { statusCode: 200, setHeader() {}, status(c) { this.statusCode = c; return this; },
      json(o) { resolve({ status: this.statusCode, body: o }); return this; }, end() { resolve({ status: this.statusCode, body: null }); return this; } };
    Promise.resolve(handler(vreq, vres)).catch(err => resolve({ status: 500, body: { error: err.message } }));
  }).then(out => {
    route.fulfill({ status: out.status, contentType: 'application/json', body: JSON.stringify(out.body) }).catch(() => {});
    return out;
  });
}

let browser = null, BASE = '';
/**
 * The page opened. `fail`: which reads fail while its flag is set (the test
 * clears it) — the trucking entries answered 503, the Scale of Economy
 * entries' connection dropped, its unit settings answered 500. `mark`: this
 * browser's copy of the trucking entries before the page opens.
 */
async function openPage(file, cfg, fail, mark) {
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 }, locale: 'en-US' });
  const page = await ctx.newPage();
  page.setDefaultTimeout(8000);   // a control that is not there fails the scenario soon
  const errors = [], log = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.accept().catch(() => {}));
  await page.addInitScript(({ user, division, local, mark }) => {
    localStorage.setItem('fct_token', user.username);
    localStorage.setItem('fct_user', JSON.stringify(user));
    localStorage.setItem('fct_division', division);
    if (mark) localStorage.setItem(local, mark);
    ['turf', 'paving', 'kiewit', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    // The polls are run by hand here.
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 60000 ? 0 : every(fn, ms, ...rest));
  }, { user: USER, division: cfg.division, local: cfg.local, mark: mark || null });
  const KM = cfg.prefix + 'scale_manual', KU = cfg.prefix + 'soe_units';
  await page.route('**/api/**', async route => {
    const rq = route.request(), url = new URL(rq.url()), p = url.pathname, m = rq.method();
    const q = Object.fromEntries(url.searchParams);
    const headers = Object.assign({}, rq.headers());
    const json = (b, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    const note = key => { const e = { m, key, t: Date.now(), force: q.force === '1', status: 0 }; log.push(e); return e; };
    const answered = (e, out) => { e.status = out.status; e.answer = out.body; e.done = Date.now(); };
    if (p === '/api/trucking') {
      const e = note('trucking');
      if (m === 'GET' && fail.trucking) { e.status = 503; e.done = Date.now(); return json({ error: 'Database error', detail: 'test: this read fails' }, 503); }
      return answered(e, await viaHandler(H.trucking, route, q, headers));
    }
    if (p.startsWith('/api/data/')) {
      const key = decodeURIComponent(p.slice('/api/data/'.length));
      const e = note(key);
      if (m === 'GET' && key === KM && fail.manual) { e.status = -1; e.done = Date.now(); return route.abort('failed').catch(() => {}); }
      if (m === 'GET' && key === KU && fail.units) { e.status = 500; e.done = Date.now(); return json({ error: 'Database error' }, 500); }
      return answered(e, await viaHandler(H.data, route, { ...q, key }, headers));
    }
    if (p === '/api/daily-rows') return answered(note('daily-rows'), await viaHandler(H.rows, route, q, headers));
    if (p === '/api/bid-items')  return answered(note('bid-items'), await viaHandler(H.bid, route, q, headers));
    if (p === '/api/purchase-orders') return json(m === 'GET' ? { purchaseOrders: [], updatedAt: null } : { ok: true });
    if (p === '/api/deadlines') return json(m === 'GET' ? { deadlines: [] } : { ok: true });
    if (p === '/api/job-overtime') return json({ jobs: {} });
    if (p === '/api/projects') return json(m === 'GET' ? { projects: [] } : { ok: true });
    return json({});
  });
  await page.goto(BASE + '/' + file, { timeout: 40000 });
  await page.waitForFunction(() => typeof _bootReady !== 'undefined', null, { timeout: 40000 });
  await page.evaluate(() => _bootReady.then(() => true, () => true));
  await quiet(log);
  return { ctx, page, errors, log, KM, KU };
}
// No request for 1.5 s: the load and its follow-ups are in.
async function quiet(log, ms = 1500) {
  let last = -1;
  await until(async () => { const n = log.length; const done = n === last; last = n; if (!done) await sleep(ms); return done; }, 60000);
}
const banner = page => page.evaluate(() => {
  const b = document.getElementById('save-error-banner');
  return b && b.style.display !== 'none' ? document.getElementById('save-error-msg').textContent : '';
});
const dismiss = page => page.evaluate(() => { const b = document.getElementById('save-error-banner'); if (b) b.style.display = 'none'; });
const puts = (log, key, since = 0) => log.slice(since).filter(e => e.m === 'PUT' && e.key === key);
const notLoaded = what => `⚠ The ${what} have not loaded from the server, so that change was not saved. The page is reading them again: make the change once they show.`;
const storedIds = async key => ((await getKey(key)) || []).map(e => e && e.id);

// The page's own controls.
const ADD_TR = '#trucking-root button[onclick="addTR()"]';
const trCell = (id, field) => `#trucking-root [data-tr-id="${id}"][data-tr-field="${field}"]`;
const trShown = page => page.$$eval('#trucking-root .del-btn[data-tab="trucking"][data-tr-id]', bs => [...new Set(bs.map(b => b.dataset.trId))]);
const held = (page, what) => page.evaluate(w => {
  try {
    if (w === 'trucking') return truckingEntries.map(t => t.id);
    if (w === 'manual') return scaleManualEntries.map(e => e.id);
    return Object.keys(soeUnitOverrides);
  } catch { return null; }
}, what);
async function openTab(page, tab) { await page.click(`.tab-btn[data-tab="${tab}"]`); await sleep(600); }
async function openSoe(page) { await page.evaluate(() => document.getElementById('analytics-item-scale').click()); await sleep(800); }
const sendBtn = sc => `#tab-cost button[title="Send to Scale of Economy"][data-sc="${sc}"]`;
/**
 * Cost Tracking: the ✦ of a sub code's row, then the popover's Send. Whether
 * that ✦ turns green (it does for a moment, once sent) is watched from then:
 * sentGreen() says.
 */
async function sendFromCost(page, sc) {
  await page.waitForSelector(sendBtn(sc), { timeout: 10000 });
  await page.click(sendBtn(sc));
  await page.waitForSelector('#soe-send-pop', { timeout: 5000 });
  await page.evaluate(() => {
    const btn = document.getElementById('soe-send-pop')._sourceBtn;
    window.__sentGreen = false;
    if (btn) new MutationObserver(() => { if (/74, 222, 128|4ade80/i.test(btn.style.color)) window.__sentGreen = true; })
      .observe(btn, { attributes: true, attributeFilter: ['style'] });
  });
  await page.click('#soe-send-pop button[onclick="_soeSendConfirm()"]');
}
const sentGreen = page => page.evaluate(() => window.__sentGreen === true);
const unitCell = (cc, sc) => `#tab-scale span[onclick^="_soeEditUnit('${cc}','${sc}'"]`;
/** A unit typed in the Scale of Economy table's cell, then Enter. */
async function setUnit(page, cc, sc, val) {
  await page.waitForSelector(unitCell(cc, sc), { timeout: 10000 });
  await page.click(unitCell(cc, sc));
  await page.keyboard.press('Control+A');
  if (val) await page.keyboard.type(val, { delay: 30 }); else await page.keyboard.press('Backspace');
  await page.keyboard.press('Enter');
  await sleep(400);
}
/** The ✕ of a sent entry on the Scale of Economy table (its row opened first, as a person has to), OK'd. */
async function delManual(page, id) {
  const ok = await page.evaluate(id => {
    const b = [...document.querySelectorAll('#tab-scale button')].find(x => (x.getAttribute('onclick') || '').includes(`_soeDeleteManual('${id}')`));
    if (!b) return false;
    const det = b.closest('tr[id^="soe-det-"]');
    if (det && det.style.display === 'none' && det.previousElementSibling) det.previousElementSibling.click();
    b.setAttribute('data-test-del', id);
    return true;
  }, id);
  if (ok) await page.click(`#tab-scale button[data-test-del="${id}"]`);
  return ok;
}
// The Scale of Economy table's unit editor commits twice (Enter, then the blur
// its own redraw causes), and the redraw inside the blur throws: so it was
// before this change, and is left as it was.
const KNOWN_ERROR = /Failed to set the 'innerHTML' property|no longer a child of this node/;

async function failedReads(file, cfg) {
  console.log(`\n[${file}: the reads fail at load, then land]`);
  const P = cfg.prefix, DV = cfg.division, TK = 'fct_trucking:' + DV;
  const T4 = [TR('t1', 1), TR('t2', 2), TR('t3', 3), TR('t4', 4)];
  const M4 = [MAN('m1', 'Turf', 'Install', 1), MAN('m2', 'Base', 'Stone', 2), MAN('m3', 'Drainage', 'Pipe', 3), MAN('m4', 'Base', 'Stone', 4)];
  const U4 = { 'Base||Stone': 'TON', 'Drainage||Pipe': 'LF', 'Turf||Grading': 'SF', 'Concrete||Curb': 'LF' };
  await seed(cfg, { trucking: T4, manual: M4, units: U4 });
  const MARK = JSON.stringify([{ id: 'this-browser-copy' }]);
  const fail = { trucking: true, manual: true, units: true };
  const { ctx, page, errors, log, KM, KU } = await openPage(file, cfg, fail, MARK);
  try {
    const failedAt = log.filter(e => e.m === 'GET' && (e.key === 'trucking' || e.key === KM || e.key === KU) && e.status !== 200).length;
    assert('the three reads failed as the page loaded', failedAt >= 3, failedAt);
    assert("this browser's copy of the trucking entries is left as it was", await page.evaluate(k => localStorage.getItem(k), cfg.local) === MARK,
      await page.evaluate(k => String(localStorage.getItem(k)).slice(0, 120), cfg.local));

    // (a) The trucking entries: + New Entry.
    await openTab(page, 'trucking');
    await page.waitForSelector(ADD_TR, { timeout: 10000 });
    let mark = log.length;
    await page.click(ADD_TR);
    await sleep(1200);
    assert('trucking, not loaded: + New Entry sends nothing', puts(log, 'trucking', mark).length === 0, JSON.stringify(puts(log, 'trucking', mark).map(e => e.status)));
    assert('… and the page says why', await banner(page) === notLoaded('trucking entries'), await banner(page));
    assert('… and holds no entry it could save later', (await held(page, 'trucking') || []).length === 0, JSON.stringify(await held(page, 'trucking')));
    assert('… and the stored entries are as they were', sameSet(await storedIds(TK), ['t1', 't2', 't3', 't4']), JSON.stringify(await storedIds(TK)));
    const truckingBack = log.length;
    fail.trucking = false;   // the page's own retry reads it from here on

    // (a) The Scale of Economy entries: Cost Tracking ✦, Send.
    await dismiss(page);
    await openTab(page, 'cost');
    mark = log.length;
    await sendFromCost(page, 'Stone');
    await sleep(1200);
    assert('Scale of Economy entries, not loaded: Send sends nothing', puts(log, KM, mark).length === 0, JSON.stringify(puts(log, KM, mark).map(e => e.status)));
    assert('… and the page says why', await banner(page) === notLoaded('Scale of Economy entries'), await banner(page));
    assert('… and the ✦ does not turn green', !(await sentGreen(page)));
    assert('… and the stored entries are as they were', sameSet(await storedIds(P + 'scale_manual'), ['m1', 'm2', 'm3', 'm4']), JSON.stringify(await storedIds(P + 'scale_manual')));

    // (a) The unit settings: a unit typed on the Scale of Economy table.
    await dismiss(page);
    await openSoe(page);
    mark = log.length;
    await setUnit(page, 'Turf', 'Install', 'SY');
    await sleep(1000);
    assert('unit settings, not loaded: a unit set sends nothing', puts(log, KU, mark).length === 0, JSON.stringify(puts(log, KU, mark).map(e => e.status)));
    assert("… nor the jobs' bid lines it would have changed", log.slice(mark).filter(e => e.m === 'PUT' && e.key.startsWith(P + 'project_')).length === 0);
    assert('… and the page says why', await banner(page) === notLoaded('Scale of Economy unit settings'), await banner(page));
    assert('… and the stored units are as they were', sameMap(await getKey(KU), U4), JSON.stringify(await getKey(KU)));

    // (b) The trucking entries load on the page's own retry; the same add saves.
    const retried = await until(() => log.slice(truckingBack).some(e => e.m === 'GET' && e.key === 'trucking' && e.status === 200), 25000);
    assert('trucking: the page reads the entries again by itself', retried);
    await dismiss(page);
    await openTab(page, 'trucking');
    assert('… and shows the 4 stored', await until(async () => sameSet(await trShown(page), ['t1', 't2', 't3', 't4']), 5000), JSON.stringify(await trShown(page)));
    mark = log.length;
    await page.click(ADD_TR);
    await until(() => puts(log, 'trucking', mark).some(e => e.done), 8000);
    const addPut = puts(log, 'trucking', mark);
    assert('… then + New Entry saves', addPut.length === 1 && addPut[0].status === 200, JSON.stringify(addPut.map(e => [e.status, e.answer])));
    const afterAdd = await storedIds(TK);
    assert('… keeping the 4 stored', afterAdd.length === 5 && ['t1', 't2', 't3', 't4'].every(id => afterAdd.includes(id)), JSON.stringify(afterAdd));

    // (b) The Scale of Economy loads on the data poll; the same Send and unit save.
    fail.manual = false; fail.units = false;
    mark = log.length;
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    const polled = await until(() => [KM, KU].every(k => log.slice(mark).some(e => e.m === 'GET' && e.key === k && e.status === 200)), 10000);
    assert('Scale of Economy: the poll reads the entries and the units', polled);
    await sleep(500);
    await openTab(page, 'cost');
    mark = log.length;
    await sendFromCost(page, 'Stone');
    await until(() => puts(log, KM, mark).some(e => e.done), 8000);
    const sendPut = puts(log, KM, mark);
    assert('… then Send saves', sendPut.length === 1 && sendPut[0].status === 200, JSON.stringify(sendPut.map(e => [e.status, e.answer])));
    const afterSend = await storedIds(P + 'scale_manual');
    assert('… keeping the 4 stored', afterSend.length === 5 && ['m1', 'm2', 'm3', 'm4'].every(id => afterSend.includes(id)), JSON.stringify(afterSend));
    assert('… and the ✦ turns green', await until(() => sentGreen(page), 3000));
    await openSoe(page);
    mark = log.length;
    await setUnit(page, 'Turf', 'Install', 'SY');
    await until(() => puts(log, KU, mark).length && puts(log, KU, mark).every(e => e.done), 8000);
    assert('… and a unit set saves', puts(log, KU, mark).length >= 1 && puts(log, KU, mark).every(e => e.status === 200), JSON.stringify(puts(log, KU, mark).map(e => e.status)));
    assert('… keeping the 4 stored', sameMap(await getKey(KU), Object.assign({}, U4, { 'Turf||Install': 'SY' })), JSON.stringify(await getKey(KU)));

    // (e) Ordinary changes on the loaded lists.
    await dismiss(page);
    await openTab(page, 'trucking');
    mark = log.length;
    await page.click(trCell('t2', 'notes'));
    await page.keyboard.press('Control+A');
    await page.keyboard.type('ok', { delay: 30 });
    await until(async () => ((await getKey(TK)) || []).some(t => t.id === 't2' && t.notes === 'ok'), 8000);
    assert('trucking: a note typed is saved', ((await getKey(TK)) || []).some(t => t.id === 't2' && t.notes === 'ok'));
    await page.evaluate(() => document.activeElement && document.activeElement.blur && document.activeElement.blur());
    await page.click('#trucking-root .del-btn[data-tab="trucking"][data-tr-id="t1"]');
    await page.click('.del-confirm .dc-yes');
    await until(async () => !(await storedIds(TK)).includes('t1'), 8000);
    await until(() => puts(log, 'trucking', mark).every(e => e.done), 8000);
    const afterDel = await storedIds(TK);
    assert('… an entry deleted is deleted, and only it', afterDel.length === 4 && !afterDel.includes('t1') && ['t2', 't3', 't4'].every(id => afterDel.includes(id)), JSON.stringify(afterDel));
    assert('… every trucking save landed', puts(log, 'trucking', mark).every(e => e.status === 200), JSON.stringify(puts(log, 'trucking', mark).map(e => e.status)));
    await openSoe(page);
    mark = log.length;
    assert('Scale of Economy: a sent entry deleted (✕, OK)', await delManual(page, 'm2'));
    await until(async () => !(await storedIds(P + 'scale_manual')).includes('m2'), 8000);
    const afterMdel = await storedIds(P + 'scale_manual');
    assert('… is deleted, and only it', afterMdel.length === 4 && !afterMdel.includes('m2') && ['m1', 'm3', 'm4'].every(id => afterMdel.includes(id)), JSON.stringify(afterMdel));
    await setUnit(page, 'Base', 'Stone', 'CY');
    await until(async () => ((await getKey(KU)) || {})['Base||Stone'] === 'CY', 8000);
    assert('… a unit changed is saved', ((await getKey(KU)) || {})['Base||Stone'] === 'CY', JSON.stringify(await getKey(KU)));
    await setUnit(page, 'Drainage', 'Pipe', '');
    await until(async () => !('Drainage||Pipe' in ((await getKey(KU)) || {})), 8000);
    const unitsNow = (await getKey(KU)) || {};
    assert('… a unit cleared is cleared, the rest kept', !('Drainage||Pipe' in unitsNow) && unitsNow['Turf||Grading'] === 'SF' && unitsNow['Concrete||Curb'] === 'LF' && unitsNow['Turf||Install'] === 'SY', JSON.stringify(unitsNow));
    await sleep(800);
    await until(() => [KM, KU].every(k => puts(log, k, mark).every(e => e.done)), 8000);
    assert('… every Scale of Economy save landed', [KM, KU].every(k => puts(log, k, mark).every(e => e.status === 200)), JSON.stringify(log.slice(mark).filter(e => e.m === 'PUT').map(e => [e.key, e.status])));
    assert('… and no error is shown', await banner(page) === '', await banner(page));

    assert('no save of these lists asked to drop what is stored (?force=1)', !log.some(e => e.m === 'PUT' && e.force), JSON.stringify(log.filter(e => e.force).map(e => e.key)));
    const odd = errors.filter(m => !KNOWN_ERROR.test(m));
    assert('no error on the page', odd.length === 0, [...new Set(odd)].join(' | '));
  } finally {
    await ctx.close();
  }
}

async function staleTab(file, cfg) {
  console.log(`\n[${file}: a tab that read 2 of each, while 10 more were stored]`);
  const P = cfg.prefix, DV = cfg.division, TK = 'fct_trucking:' + DV;
  const T2 = [TR('s1', 1), TR('s2', 2)];
  const M2 = [MAN('sm1', 'Drainage', 'Pipe', 1), MAN('sm2', 'Turf', 'Install', 2)];
  const U2 = { 'Base||Stone': 'TON', 'Turf||Grading': 'SF' };
  await seed(cfg, { trucking: T2, manual: M2, units: U2 });
  const { ctx, page, errors, log, KM, KU } = await openPage(file, cfg, {}, null);
  try {
    assert('the tab read 2 of each', (await held(page, 'trucking') || []).length === 2 && (await held(page, 'manual') || []).length === 2
      && (await held(page, 'units') || []).length === 2, JSON.stringify([await held(page, 'trucking'), await held(page, 'manual'), await held(page, 'units')]));
    // Someone else stores 10 more of each.
    const T12 = T2.concat(Array.from({ length: 10 }, (_, k) => TR('o' + (k + 1), 20 + k)));
    const M12 = M2.concat(Array.from({ length: 10 }, (_, k) => MAN('om' + (k + 1), 'Fence', 'Post ' + (k + 1), 3 + k)));
    const U12 = Object.assign({}, U2); for (let k = 1; k <= 10; k++) U12['Extra||K' + k] = 'EA';
    await putKey(TK, T12);
    await putKey(KM, M12);
    await putKey(KU, U12);
    const ids = list => list.map(e => e.id);

    // The trucking entries: + New Entry.
    await openTab(page, 'trucking');
    await page.waitForSelector(ADD_TR, { timeout: 10000 });
    let mark = log.length;
    await page.click(ADD_TR);
    await until(() => puts(log, 'trucking', mark).some(e => e.done), 8000);
    let first = puts(log, 'trucking', mark)[0] || {};
    assert('trucking: the server refuses the save', first.status === 409 && first.answer && first.answer.error === 'Reload' && !!first.answer.wipe, JSON.stringify([first.status, first.answer]));
    await until(async () => (await banner(page)) !== '', 3000);
    let shown = await banner(page);
    assert('… the page shows its words as they are', !!(first.answer && first.answer.detail) && shown === '⚠ ' + first.answer.detail, shown);
    assert('… not that the edit was kept', !/kept locally/i.test(shown), shown);
    await sleep(3000);
    assert('… and sends it no more', puts(log, 'trucking', mark).length === 1, JSON.stringify(puts(log, 'trucking', mark).map(e => e.status)));
    assert('… the 12 stored are as they were', sameSet(await storedIds(TK), ids(T12)), JSON.stringify(await storedIds(TK)));
    assert('… and the page holds them', await until(async () => sameSet(await held(page, 'trucking') || [], ids(T12)), 5000), JSON.stringify(await held(page, 'trucking')));
    assert('… and shows them', await until(async () => sameSet(await trShown(page), ids(T12)), 5000), JSON.stringify(await trShown(page)));

    // The Scale of Economy entries: Cost Tracking ✦, Send.
    await dismiss(page);
    await openTab(page, 'cost');
    mark = log.length;
    await sendFromCost(page, 'Stone');
    await until(() => puts(log, KM, mark).some(e => e.done), 8000);
    first = puts(log, KM, mark)[0] || {};
    assert('Scale of Economy entries: the server refuses the save', first.status === 409 && first.answer && first.answer.error === 'Reload' && !!first.answer.wipe, JSON.stringify([first.status, first.answer]));
    await until(async () => (await banner(page)) !== '', 3000);
    shown = await banner(page);
    assert('… the page shows its words as they are', !!(first.answer && first.answer.detail) && shown === '⚠ ' + first.answer.detail, shown);
    assert('… not that the edit was kept', !/kept locally/i.test(shown), shown);
    assert('… and the ✦ does not turn green', !(await sentGreen(page)));
    await sleep(3000);
    assert('… and sends it no more', puts(log, KM, mark).length === 1, JSON.stringify(puts(log, KM, mark).map(e => e.status)));
    assert('… the 12 stored are as they were', sameSet(await storedIds(KM), ids(M12)), JSON.stringify(await storedIds(KM)));
    assert('… and the page holds them', await until(async () => sameSet(await held(page, 'manual') || [], ids(M12)), 5000), JSON.stringify(await held(page, 'manual')));

    // The unit settings: a unit typed on the Scale of Economy table.
    await dismiss(page);
    await openSoe(page);
    mark = log.length;
    await setUnit(page, 'Drainage', 'Pipe', 'SY');
    await until(() => puts(log, KU, mark).length && puts(log, KU, mark).every(e => e.done), 8000);
    const unitPuts = puts(log, KU, mark);
    first = unitPuts[0] || {};
    assert('unit settings: the server refuses the save', unitPuts.length >= 1 && unitPuts.every(e => e.status === 409) && first.answer && first.answer.error === 'Reload' && !!first.answer.wipe,
      JSON.stringify(unitPuts.map(e => [e.status, e.answer])));
    await until(async () => (await banner(page)) !== '', 3000);
    shown = await banner(page);
    assert('… the page shows its words as they are', !!(first.answer && first.answer.detail) && shown === '⚠ ' + first.answer.detail, shown);
    assert('… not that the edit was kept', !/kept locally/i.test(shown), shown);
    // The table's unit editor commits a unit twice (Enter, then the blur its
    // redraw causes), as it did before: two saves of the one change, at once.
    const sentBy = puts(log, KU, mark).length;
    await sleep(3000);
    const unitAll = puts(log, KU, mark);
    assert('… and sends it no more', sentBy <= 2 && unitAll.length === sentBy && unitAll.every(e => e.status === 409), JSON.stringify(unitAll.map(e => e.status)));
    assert('… the 12 stored are as they were', sameMap(await getKey(KU), U12), JSON.stringify(await getKey(KU)));
    assert('… and the page holds them', await until(async () => sameSet(await held(page, 'units') || [], Object.keys(U12)), 5000), JSON.stringify(await held(page, 'units')));
    assert('… and shows no unit it did not save', await until(async () => (await page.$eval(unitCell('Drainage', 'Pipe'), s => s.textContent.trim()).catch(() => '')) === '—', 5000),
      await page.$eval(unitCell('Drainage', 'Pipe'), s => s.textContent.trim()).catch(e => e.message));

    assert('no save of these lists asked to drop what is stored (?force=1)', !log.some(e => e.m === 'PUT' && e.force), JSON.stringify(log.filter(e => e.force).map(e => e.key)));
    const odd = errors.filter(m => !KNOWN_ERROR.test(m));
    assert('no error on the page', odd.length === 0, [...new Set(odd)].join(' | '));
  } finally {
    await ctx.close();
  }
}

(async () => {
  BASE = await new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  try {
    for (const [file, cfg] of Object.entries(PAGES)) {
      if (ONLY.length && !ONLY.includes(file)) continue;
      for (const scenario of [failedReads, staleTab]) {
        try { await scenario(file, cfg); }
        catch (err) { failed++; console.error(`  ✗ ${file}: the scenario stopped: ${String(err && err.message || err).split('\n')[0]}`); }
      }
    }
  } finally {
    try { await browser.close(); } catch { /* closed */ }
    try { await cleanUp(); } catch (err) { console.error('cleanup failed:', err.message); }
    await pool.end();
    server.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
