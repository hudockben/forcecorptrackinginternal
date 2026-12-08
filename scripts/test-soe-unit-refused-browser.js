#!/usr/bin/env node
'use strict';
/**
 * A unit set on the Scale of Economy table, on the three job pages
 * (tracker.html, paving.html, kiewit-pinetree.html), in a real browser over
 * the real data, daily-row and bid-line handlers and a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-soe-unit-refused-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser,
 *       PAGES=tracker.html,paving.html the pages — all three by default)
 *
 * A unit set there is saved twice: in the unit settings, and on the bid lines
 * of every job with that cost code and sub code. The bid lines were changed
 * and saved at once, whatever became of the units' save: when the server
 * refused it (the tab's units were out of date) or could not check it, the
 * jobs were saved with a unit the settings did not hold. Checked:
 *
 *   - a tab that read 2 units, after someone else stored 10 more: its unit is
 *     refused by the server, and no job is saved — each job's stored bid line
 *     keeps its unit; the banner shows the server's words while the page reads
 *     the 12 again, and goes once the same unit, set again, is saved — the
 *     jobs' bid lines with it;
 *   - (Turf) a unit save the server could not check (503): the banner shows
 *     its words and that the change is still on the page and goes with the
 *     next save, and no job is saved;
 *     the same unit set once the server answers is saved, the jobs with it;
 *   - a unit whose saves failed on the network, carried by the save of the
 *     next unit set: once that lands, the jobs' bid lines take both units,
 *     not only the one just set;
 *   - a unit whose saves failed, put back by the poll (or refused, and put
 *     back by the read that follows), then another unit set: the first
 *     code's bid lines keep their unit. Carried as the unit stored for it —
 *     none — that change emptied them.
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
const CO = 'TESTU1FJBSOEUNIT';

// `full`: every check (Turf); Paving and Kiewit share the code and run a part.
const PAGES = {
  'tracker.html':         { division: 'turf',   prefix: 'fct_',        full: true },
  'paving.html':          { division: 'paving', prefix: 'fct_paving_', full: false },
  'kiewit-pinetree.html': { division: 'kiewit', prefix: 'fct_kiewit_', full: false },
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
// What the server answers when it could not check a save against what is
// stored (api/lib/wipe-guard.js), word for word.
const UNCHECKED = (() => {
  const { refuseUnchecked } = require(path.join(ROOT, 'api/lib/wipe-guard.js'));
  const out = {}, quiet = console.error;
  console.error = () => {};
  try { refuseUnchecked({ status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; } }, 'soe_units'); }
  finally { console.error = quiet; }
  return out;
})();

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 500) : ''}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(cond, ms = 10000) {
  const end = Date.now() + ms;
  for (;;) {
    try { if (await cond()) return true; } catch { /* not there yet */ }
    if (Date.now() > end) return false;
    await sleep(100);
  }
}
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
  job_classes: ['Laborer'], equipment: [{ name: 'Tri-Axle', unit_cost: 95 }], suppliers: [{ name: 'Acme', state: 'PA' }],
  field_types: ['Install'], cost_codes: [{ value: 'Turf', description: 'Turf' }, { value: 'Base', description: 'Base' }],
};
const JOB = (id, name) => ({ id, 'project-name': name, status: 'In Progress', 'contract-amount': '100000', 'start-date': day(200), 'end-date': day(-30),
  bidItems: [{ id: 'b1-' + id, cost_code: 'Turf', sub_code: 'Install', unit: 'SF', quantity: '1000', unit_cost: '5', change_orders: [] },
             { id: 'b2-' + id, cost_code: 'Base', sub_code: 'Stone', unit: 'TON', quantity: '400', unit_cost: '32', change_orders: [] }] });
const MAN = (id, cc, sc, i) => { const qty = 20000 + i * 7500;
  return { id, label: 'Old job ' + id, cost_code: cc, sub_code: sc, run_qty: qty, total_cost: Math.round(qty * (5.2 - i * 0.11)),
           labor_hrs: 300 + i * 20, equip_hrs: 80 + i * 5, bid_qty: qty, bid_unit_cost: 5.5, created_at: day(400 - i * 20) }; };
// The units the tab reads: none for the two sub codes the jobs' bid lines name.
const U2 = { 'Turf||Grading': 'SF', 'Concrete||Curb': 'LF' };

/** Two jobs whose bid lines name Turf/Install (SF) and Base/Stone (TON), with daily rows on them, and the units given. */
async function seed(cfg, units) {
  await cleanUp();
  const P = cfg.prefix, DV = cfg.division;
  await pool.query("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Test U1 units', $2)", [CO, ['turf', 'paving', 'kiewit']]);
  await putKey(P + 'lists', LISTS);
  await putKey(P + 'project_j1', JOB('j1', 'Job One'));
  await putKey(P + 'project_j2', JOB('j2', 'Job Two'));
  await putKey(P + 'projects_index', DV === 'turf' ? { ids: ['j1', 'j2'], archived: [], _ts: Date.now() - 5000 } : { ids: ['j1', 'j2'], _ts: Date.now() - 5000 });
  await addRow(`${CO}-${DV}-1`, 'j1', DV, 'Turf', 'Install', 300);
  await addRow(`${CO}-${DV}-2`, 'j2', DV, 'Turf', 'Install', 450);
  await addRow(`${CO}-${DV}-3`, 'j1', DV, 'Base', 'Stone', 60);
  await addRow(`${CO}-${DV}-4`, 'j2', DV, 'Base', 'Stone', 75);
  await putKey('fct_trucking:' + DV, []);
  await putKey(P + 'scale_manual', [MAN('m1', 'Turf', 'Install', 1), MAN('m2', 'Base', 'Stone', 2)]);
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
 * The page opened. `ctl.answerPut[key]`: saves of that data key answered so
 * (until removed) instead of stored. `ctl.dropPut[key]`: saves of it lost on
 * the network (until removed).
 */
async function openPage(file, cfg, ctl) {
  ctl.answerPut = ctl.answerPut || {};
  ctl.dropPut = ctl.dropPut || {};
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 }, locale: 'en-US' });
  const page = await ctx.newPage();
  page.setDefaultTimeout(8000);   // a control that is not there fails the scenario soon
  const errors = [], log = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.accept().catch(() => {}));
  await page.addInitScript(({ user, division }) => {
    localStorage.setItem('fct_token', user.username);
    localStorage.setItem('fct_user', JSON.stringify(user));
    localStorage.setItem('fct_division', division);
    ['turf', 'paving', 'kiewit', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    // The polls are run by hand here.
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 60000 ? 0 : every(fn, ms, ...rest));
  }, { user: USER, division: cfg.division });
  await page.route('**/api/**', async route => {
    const rq = route.request(), url = new URL(rq.url()), p = url.pathname, m = rq.method();
    const q = Object.fromEntries(url.searchParams);
    const headers = Object.assign({}, rq.headers());
    const json = (b, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    const note = key => { const e = { m, key, t: Date.now(), force: q.force === '1', status: 0 }; log.push(e); return e; };
    const answered = (e, out) => { e.status = out.status; e.answer = out.body; e.done = Date.now(); };
    if (p.startsWith('/api/data/')) {
      const key = decodeURIComponent(p.slice('/api/data/'.length));
      const e = note(key);
      if (m === 'PUT' && ctl.answerPut[key]) { const a = ctl.answerPut[key]; e.status = a.status; e.answer = a.body; e.done = Date.now(); return json(a.body, a.status); }
      if (m === 'PUT' && ctl.dropPut[key]) { e.status = 'network error'; e.done = Date.now(); return route.abort('failed').catch(() => {}); }
      return answered(e, await viaHandler(H.data, route, { ...q, key }, headers));
    }
    if (p === '/api/trucking') return answered(note('trucking'), await viaHandler(H.trucking, route, q, headers));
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
  return { ctx, page, errors, log };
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
const puts = (log, key, since = 0) => log.slice(since).filter(e => e.m === 'PUT' && e.key === key);
// The jobs' saves: the job record, or a bid line on its own.
const jobSaves = (log, P, since = 0) => log.slice(since).filter(e => (e.m === 'PUT' && e.key.startsWith(P + 'project_')) || (e.key === 'bid-items' && e.m !== 'GET'));
async function openSoe(page) { await page.evaluate(() => document.getElementById('analytics-item-scale').click()); await sleep(800); }
const unitCell = (cc, sc) => `#tab-scale span[onclick^="_soeEditUnit('${cc}','${sc}'"]`;
const unitShown = (page, cc, sc) => page.$eval(unitCell(cc, sc), s => s.textContent.trim()).catch(() => '(no cell)');
/** A unit typed in the Scale of Economy table's cell, then Enter. */
async function setUnit(page, cc, sc, val) {
  await page.waitForSelector(unitCell(cc, sc), { timeout: 10000 });
  await page.click(unitCell(cc, sc));
  await page.keyboard.press('Control+A');
  await page.keyboard.type(val, { delay: 30 });
  await page.keyboard.press('Enter');
  await sleep(400);
}
/** Once the unit's saves are answered, and the jobs' 600 ms save delay is well past. */
async function unitSettled(log, KU, mark) {
  await until(() => puts(log, KU, mark).length > 0 && puts(log, KU, mark).every(e => e.done), 8000);
  await sleep(2500);
}
/** Each stored job's unit on its bid line for cc/sc. */
async function storedBidUnits(P, cc, sc) {
  const out = [];
  for (const j of ['j1', 'j2']) {
    const rec = await getKey(P + 'project_' + j);
    out.push(((rec && rec.bidItems) || []).filter(b => b.cost_code === cc && b.sub_code === sc).map(b => b.unit).join(','));
  }
  return out;
}
const heldBidUnits = (page, cc, sc) => page.evaluate(({ cc, sc }) => projectsList.filter(p => p.id === 'j1' || p.id === 'j2')
  .map(p => (p.bidItems || []).filter(b => b.cost_code === cc && b.sub_code === sc).map(b => b.unit).join(',')), { cc, sc });
// The Scale of Economy table's unit editor commits twice (Enter, then the blur
// its own redraw causes), and the redraw inside the blur throws: so it was
// before this change, and is left as it was.
const KNOWN_ERROR = /Failed to set the 'innerHTML' property|no longer a child of this node/;

async function staleUnits(file, cfg) {
  console.log(`\n[${file}: a unit set from a tab that read 2 units, while 10 more were stored]`);
  const P = cfg.prefix, KU = P + 'soe_units';
  await seed(cfg, U2);
  const { ctx, page, errors, log } = await openPage(file, cfg, {});
  try {
    await openSoe(page);
    assert('(control) the table shows Turf / Install in SF, from the jobs\' bid lines', await unitShown(page, 'Turf', 'Install') === 'SF', await unitShown(page, 'Turf', 'Install'));
    const U12 = Object.assign({}, U2);
    for (let k = 1; k <= 10; k++) U12['Extra||K' + k] = 'EA';
    await putKey(KU, U12);

    let mark = log.length;
    await setUnit(page, 'Turf', 'Install', 'SY');
    await unitSettled(log, KU, mark);
    const refused = puts(log, KU, mark);
    const first = refused[0] || {};
    assert('(control) the server refuses the unit (409, as a wipe)', refused.every(e => e.status === 409) && first.answer && !!first.answer.wipe,
      JSON.stringify(refused.map(e => [e.status, e.answer && e.answer.error])));
    assert('no job is saved', jobSaves(log, P, mark).length === 0, JSON.stringify(jobSaves(log, P, mark).map(e => [e.key, e.status])));
    assert('… each job\'s stored bid line keeps its unit (SF)', JSON.stringify(await storedBidUnits(P, 'Turf', 'Install')) === '["SF","SF"]',
      JSON.stringify(await storedBidUnits(P, 'Turf', 'Install')));
    assert('… and so do the jobs the page holds', JSON.stringify(await heldBidUnits(page, 'Turf', 'Install')) === '["SF","SF"]',
      JSON.stringify(await heldBidUnits(page, 'Turf', 'Install')));
    assert('… the stored units are as the other person left them', sameMap(await getKey(KU), U12), JSON.stringify(await getKey(KU)));
    assert('the page reads the 12 units again', await until(() => page.evaluate(() => Object.keys(soeUnitOverrides).length).then(n => n === 12), 5000));
    assert('… and the banner still shows the server\'s words: the unit is still not saved',
      !!(first.answer && first.answer.detail) && await banner(page) === '⚠ ' + first.answer.detail, await banner(page));

    mark = log.length;
    await setUnit(page, 'Turf', 'Install', 'SY');
    await unitSettled(log, KU, mark);
    assert('the same unit, set again, is saved', puts(log, KU, mark).every(e => e.status === 200)
      && sameMap(await getKey(KU), Object.assign({}, U12, { 'Turf||Install': 'SY' })), JSON.stringify([puts(log, KU, mark).map(e => e.status), await getKey(KU)]));
    await until(async () => JSON.stringify(await storedBidUnits(P, 'Turf', 'Install')) === '["SY","SY"]', 5000);
    assert('… and the jobs\' bid lines with it', JSON.stringify(await storedBidUnits(P, 'Turf', 'Install')) === '["SY","SY"]',
      JSON.stringify(await storedBidUnits(P, 'Turf', 'Install')));
    assert('… the other bid lines as they were', JSON.stringify(await storedBidUnits(P, 'Base', 'Stone')) === '["TON","TON"]',
      JSON.stringify(await storedBidUnits(P, 'Base', 'Stone')));
    assert('… and the banner is gone', await banner(page) === '', await banner(page));
    assert('no save asked to drop what is stored (?force=1)', !log.some(e => e.m === 'PUT' && e.force), JSON.stringify(log.filter(e => e.force).map(e => e.key)));
    const odd = errors.filter(m => !KNOWN_ERROR.test(m));
    assert('no error on the page', odd.length === 0, [...new Set(odd)].join(' | '));
  } finally {
    await ctx.close();
  }
}

async function uncheckedUnits(file, cfg) {
  console.log(`\n[${file}: a unit save the server could not check]`);
  const P = cfg.prefix, KU = P + 'soe_units';
  await seed(cfg, U2);
  const ctl = {};
  const { ctx, page, errors, log } = await openPage(file, cfg, ctl);
  try {
    await openSoe(page);
    ctl.answerPut[KU] = UNCHECKED;
    let mark = log.length;
    await setUnit(page, 'Base', 'Stone', 'CY');
    await unitSettled(log, KU, mark);
    assert('(control) the unit\'s saves are answered 503', puts(log, KU, mark).length >= 1 && puts(log, KU, mark).every(e => e.status === 503),
      JSON.stringify(puts(log, KU, mark).map(e => e.status)));
    assert('the banner shows the server\'s words, and that the change is still on the page and goes with the next save',
      await banner(page) === '⚠ ' + UNCHECKED.body.detail.replace(/\s*Try again in a moment\.?\s*$/, '') + ' The change is still on this page and goes with the next save; if the page stops showing it, make it again.', await banner(page));
    assert('no job is saved', jobSaves(log, P, mark).length === 0, JSON.stringify(jobSaves(log, P, mark).map(e => [e.key, e.status])));
    assert('… each job\'s stored bid line keeps its unit (TON)', JSON.stringify(await storedBidUnits(P, 'Base', 'Stone')) === '["TON","TON"]',
      JSON.stringify(await storedBidUnits(P, 'Base', 'Stone')));
    assert('… the stored units are as they were', sameMap(await getKey(KU), U2), JSON.stringify(await getKey(KU)));

    delete ctl.answerPut[KU];
    mark = log.length;
    await setUnit(page, 'Base', 'Stone', 'CY');
    await unitSettled(log, KU, mark);
    assert('the same unit, set once the server answers, is saved', puts(log, KU, mark).every(e => e.status === 200)
      && sameMap(await getKey(KU), Object.assign({}, U2, { 'Base||Stone': 'CY' })), JSON.stringify([puts(log, KU, mark).map(e => e.status), await getKey(KU)]));
    await until(async () => JSON.stringify(await storedBidUnits(P, 'Base', 'Stone')) === '["CY","CY"]', 5000);
    assert('… and the jobs\' bid lines with it', JSON.stringify(await storedBidUnits(P, 'Base', 'Stone')) === '["CY","CY"]',
      JSON.stringify(await storedBidUnits(P, 'Base', 'Stone')));
    assert('… and the banner is gone', await banner(page) === '', await banner(page));
    const odd = errors.filter(m => !KNOWN_ERROR.test(m));
    assert('no error on the page', odd.length === 0, [...new Set(odd)].join(' | '));
  } finally {
    await ctx.close();
  }
}

async function failedThenCarried(file, cfg) {
  console.log(`\n[${file}: a unit whose saves failed, carried by the save of the next unit set]`);
  const P = cfg.prefix, KU = P + 'soe_units';
  await seed(cfg, U2);
  const ctl = {};
  const { ctx, page, errors, log } = await openPage(file, cfg, ctl);
  try {
    await openSoe(page);
    ctl.dropPut[KU] = true;
    let mark = log.length;
    await setUnit(page, 'Turf', 'Install', 'CY');
    await unitSettled(log, KU, mark);
    assert('(control) the unit\'s saves are lost on the network', puts(log, KU, mark).length >= 1 && puts(log, KU, mark).every(e => e.status === 'network error'),
      JSON.stringify(puts(log, KU, mark).map(e => e.status)));
    assert('(control) no job is saved, and the stored units are as they were', jobSaves(log, P, mark).length === 0 && sameMap(await getKey(KU), U2),
      JSON.stringify([jobSaves(log, P, mark).map(e => [e.key, e.status]), await getKey(KU)]));

    delete ctl.dropPut[KU];
    mark = log.length;
    await setUnit(page, 'Base', 'Stone', 'TN');
    await unitSettled(log, KU, mark);
    assert('the next unit set is saved (200), carrying both units', puts(log, KU, mark).length >= 1 && puts(log, KU, mark).every(e => e.status === 200)
      && sameMap(await getKey(KU), Object.assign({}, U2, { 'Turf||Install': 'CY', 'Base||Stone': 'TN' })),
      JSON.stringify([puts(log, KU, mark).map(e => e.status), await getKey(KU)]));
    await until(async () => JSON.stringify(await storedBidUnits(P, 'Turf', 'Install')) === '["CY","CY"]'
      && JSON.stringify(await storedBidUnits(P, 'Base', 'Stone')) === '["TN","TN"]', 5000);
    assert('… the jobs\' bid lines take the unit just set (TN)', JSON.stringify(await storedBidUnits(P, 'Base', 'Stone')) === '["TN","TN"]',
      JSON.stringify(await storedBidUnits(P, 'Base', 'Stone')));
    assert('… and the one whose own saves failed (CY), as the units now stored hold', JSON.stringify(await storedBidUnits(P, 'Turf', 'Install')) === '["CY","CY"]',
      JSON.stringify(await storedBidUnits(P, 'Turf', 'Install')));
    assert('… and so do the jobs the page holds', JSON.stringify(await heldBidUnits(page, 'Turf', 'Install')) === '["CY","CY"]'
      && JSON.stringify(await heldBidUnits(page, 'Base', 'Stone')) === '["TN","TN"]',
      JSON.stringify([await heldBidUnits(page, 'Turf', 'Install'), await heldBidUnits(page, 'Base', 'Stone')]));
    const odd = errors.filter(m => !KNOWN_ERROR.test(m));
    assert('no error on the page', odd.length === 0, [...new Set(odd)].join(' | '));
  } finally {
    await ctx.close();
  }
}

async function failedThenPutBack(file, cfg) {
  for (const how of ['poll', 'refused']) {
    console.log(`\n[${file}: a unit whose saves ${how === 'poll' ? 'failed, put back by the poll' : 'were refused, put back by the read that follows'}; then another unit set]`);
    const P = cfg.prefix, KU = P + 'soe_units';
    await seed(cfg, U2);
    const ctl = {};
    const { ctx, page, errors, log } = await openPage(file, cfg, ctl);
    try {
      await openSoe(page);
      let mark = log.length;
      if (how === 'poll') {
        ctl.dropPut[KU] = true;
        await setUnit(page, 'Turf', 'Install', 'CY');
        await unitSettled(log, KU, mark);
        delete ctl.dropPut[KU];
        // The minute's poll (run by hand here) puts back the units stored.
        const stored = await getKey(KU);
        await page.evaluate(u => { soeUnitOverrides = u; renderScaleOfEconomy(); }, stored);
      } else {
        // Ten more units stored meanwhile: the tab's save is refused as a
        // wipe, and the page reads the 12.
        const U12 = Object.assign({}, U2);
        for (let k = 1; k <= 10; k++) U12['Extra||K' + k] = 'EA';
        await putKey(KU, U12);
        await setUnit(page, 'Turf', 'Install', 'CY');
        await unitSettled(log, KU, mark);
        await until(() => page.evaluate(() => Object.keys(soeUnitOverrides).length).then(n => n === 12), 5000);
      }
      await sleep(300);
      assert('(control) CY is not stored, no job is saved, and the table shows Turf / Install in SF again',
        !('Turf||Install' in (await getKey(KU))) && jobSaves(log, P, mark).length === 0 && await unitShown(page, 'Turf', 'Install') === 'SF',
        JSON.stringify([await getKey(KU), jobSaves(log, P, mark).map(e => [e.key, e.status]), await unitShown(page, 'Turf', 'Install')]));
      mark = log.length;
      await setUnit(page, 'Base', 'Stone', 'TN');
      await unitSettled(log, KU, mark);
      const after = await getKey(KU);
      assert('the next unit set (TN) is saved, and nothing for Turf / Install with it', puts(log, KU, mark).length >= 1 && puts(log, KU, mark).every(e => e.status === 200)
        && after['Base||Stone'] === 'TN' && !('Turf||Install' in after), JSON.stringify([puts(log, KU, mark).map(e => e.status), after]));
      await until(async () => JSON.stringify(await storedBidUnits(P, 'Base', 'Stone')) === '["TN","TN"]', 5000);
      assert('… the jobs\' bid lines take TN', JSON.stringify(await storedBidUnits(P, 'Base', 'Stone')) === '["TN","TN"]',
        JSON.stringify(await storedBidUnits(P, 'Base', 'Stone')));
      assert('… and the Turf / Install bid lines keep their unit (SF), stored and on the page',
        JSON.stringify(await storedBidUnits(P, 'Turf', 'Install')) === '["SF","SF"]' && JSON.stringify(await heldBidUnits(page, 'Turf', 'Install')) === '["SF","SF"]',
        JSON.stringify([await storedBidUnits(P, 'Turf', 'Install'), await heldBidUnits(page, 'Turf', 'Install')]));
      const odd = errors.filter(m => !KNOWN_ERROR.test(m));
      assert('no error on the page', odd.length === 0, [...new Set(odd)].join(' | '));
    } finally {
      await ctx.close();
    }
  }
}

(async () => {
  BASE = await new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  try {
    for (const [file, cfg] of Object.entries(PAGES)) {
      if (ONLY.length && !ONLY.includes(file)) continue;
      for (const scenario of cfg.full ? [staleUnits, uncheckedUnits, failedThenCarried, failedThenPutBack] : [staleUnits, failedThenCarried, failedThenPutBack]) {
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
