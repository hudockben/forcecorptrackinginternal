#!/usr/bin/env node
'use strict';
/**
 * The Scheduler's saves racing each other, its reads and the tab, in a real
 * browser: scheduler.html over the real data and board handlers and a real
 * Postgres.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-sched-save-races-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser)
 *
 * The board saves its bookings and site times (fct_scheduler_assignments) and
 * its crews (fct_scheduler_crews) whole. Checked here:
 *
 *   - a change made while the bookings had not loaded is not offered for Undo
 *     once they have. Undone, the board from before they loaded — none of the
 *     stored bookings — was saved with the read time of the read that loaded
 *     them, so the server let it through, and every booking stored was gone;
 *   - a change made while the last save is on its way is saved too, a booking
 *     or a crew. It was marked saved with that save, never sent, and the page
 *     said Saved;
 *   - a save that failed (answered Conflict, or its connection dropped) goes
 *     again with this page's own changes only. What its first read brought in
 *     — another scheduler's Clear — looked like this page's own deletion and
 *     went out over that scheduler's Undo;
 *   - a scheduler working alone is never told another scheduler's changes were
 *     merged (the server hands the bookings back with their keys in another
 *     order, and the page took that for a change); a real merge still says so;
 *   - a Clear and the tab hidden at once: the save sent as the tab hides goes
 *     without a read, and is refused as a wipe. The page saves the Clear in an
 *     ordinary save and says nothing of a board that did not load; refused
 *     while an ordinary save of it is on its way, the board and the server
 *     agree;
 *   - a change sent as the tab hides, and answered while the page is open, is
 *     saved: the copy kept in this browser is marked saved, closing the tab
 *     sends nothing more, and the next visit puts nothing back over bookings
 *     another scheduler deleted since;
 *   - lists that could not be read are read again: every minute once the first
 *     retries are spent, and at once when the browser is back online or the
 *     tab is shown, the crews once each time.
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
const CO = 'TESTSCHEDRACE';
const ASSIGN = 'fct_scheduler_assignments', CREWS = 'fct_scheduler_crews';

const pool = new Pool({ connectionString: URL_, max: 4 });
// Neon's tagged template, and its sql(text, params) form.
const neonShim = () => (strings, ...vals) => {
  if (typeof strings === 'string') return pool.query(strings, vals[0] || []).then(r => r.rows);
  const text = strings.reduce((q, s, i) => q + s + (i < vals.length ? '$' + (i + 1) : ''), '');
  return pool.query(text, vals).then(r => r.rows);
};
const USERS = {};
['sched', 'peer'].forEach((u, i) => {
  USERS[u] = { userId: i + 1, username: u, name: u + ' user', companyCode: CO, role: 'admin', isPlatformAdmin: false,
               divisionRoles: { scheduler: 'admin', turf: 'admin' }, allowedDivisions: ['scheduler', 'turf'] };
});
const whoOf = r => USERS[String((r.headers && (r.headers.authorization || r.headers.Authorization)) || '').replace(/^Bearer\s+/, '')] || null;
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
  data:  require(path.join(ROOT, 'api/data/[key].js')),
  board: require(path.join(ROOT, 'api/scheduler/board.js')),
  truck: require(path.join(ROOT, 'api/scheduler/trucking.js')),
};

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + String(detail).slice(0, 600) : ''}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(cond, ms = 10000) { const end = Date.now() + ms; while (Date.now() < end) { if (await cond()) return true; await sleep(100); } return false; }

const server = http.createServer((rq, res) => {
  const f = path.join(ROOT, decodeURIComponent(rq.url.split('?')[0]));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : 'text/html' });
  res.end(fs.readFileSync(f));
});

// ── The company ─────────────────────────────────────────────────────────────
const EMPS = ['Dale Adams', 'Earl Brown', 'Frank Cole', 'Gus Dean', 'Hank Ellis', 'Ivan Ford', 'Jack Gray', 'Ken Hill',
  'Leo Irwin', 'Max Jones', 'Ned King', 'Otto Lane', 'Pete Moss', 'Ray Nash', 'Sam Oakes', 'Ted Price', 'Vic Quinn',
  'Walt Reed', 'Al Stone', 'Bo Tate', 'Cy Underwood', 'Don Vance', 'Ed Walsh', 'Fred Young', 'Gil Zane', 'Hal Abbot',
  'Ike Burns', 'Jim Crane', 'Kip Dunn', 'Lou Eaton', 'Mo Fisk', 'Nat Gold'];
const JOBS = { j1: 'Hempfield Field 1', j2: 'Hempfield Field 2', j3: 'Penn Manor Stadium' };
// A date this many days from today, as the page writes it (local time).
const day = n => { const d = new Date(); d.setHours(12, 0, 0, 0); d.setDate(d.getDate() + n);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
const D0 = day(0), D1 = day(1), D2 = day(2), D3 = day(3), D4 = day(4);
const bk = (id, who, job, extra) => Object.assign({ id, resource: who, kind: 'emp', division: 'turf', jobId: job, jobName: JOBS[job], costCode: '', half: false }, extra || {});
// [[date, booking], ...] as the board stores them: by date.
const plan = list => { const out = {}; for (const [d, b] of list) (out[d] = out[d] || []).push(b); return out; };
const crewsN = (n, from = 1) => Array.from({ length: n }, (_, i) => ({ id: 'c' + (from + i), name: 'Crew ' + (from + i),
  members: [{ name: EMPS[(from + i - 1) % EMPS.length], kind: 'emp' }] }));

async function cleanUp() {
  await pool.query('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await pool.query('DELETE FROM employees WHERE company_code = $1', [CO]);
  await pool.query('DELETE FROM equipment_list WHERE company_code = $1', [CO]);
  await pool.query('DELETE FROM companies WHERE code = $1', [CO]);
}
// Saved straight into the database, as another scheduler's save would leave it.
const putKey = (key, value) => pool.query(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [CO + ':' + key, JSON.stringify(value)]);
const getKey = async key => { const r = await pool.query('SELECT value FROM app_data WHERE key = $1', [CO + ':' + key]); return r.rows.length ? r.rows[0].value : undefined; };
async function seedBoard() {
  await pool.query('INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, $2, $3)', [CO, 'Scheduler race test company', ['turf', 'scheduler']]);
  for (const [i, n] of EMPS.entries()) {
    await pool.query('INSERT INTO employees (company_code, name, sort_order, active, is_driver) VALUES ($1, $2, $3, true, false)', [CO, n, i]);
  }
  await putKey('fct_projects_index', { ids: Object.keys(JOBS), _ts: Date.now() });
  let num = 2601;
  for (const [id, name] of Object.entries(JOBS)) {
    await putKey('fct_project_' + id, { id, 'project-name': name, 'job-number': String(num++), status: 'In Progress',
      'start-date': day(-10), 'target-completion': day(30),
      bidItems: [{ id: 'b1', cost_code: 'Turf', sub_code: 'Install', unit: 'SF', quantity: '1000', unit_cost: '5', change_orders: [] }] });
  }
}

// What a stored value holds, order aside.
const flat = v => { const out = []; const a = (v && v.assignments) || {}; for (const d of Object.keys(a)) for (const x of (a[d] || [])) out.push(Object.assign({ _d: d }, x)); return out; };
const idsOf = v => flat(v).map(x => x.id).sort();
const crewNames = v => ((v && v.crews) || []).map(c => c.id + ':' + c.name).sort();
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const storedIds = async () => idsOf(await getKey(ASSIGN));

// ── The page ────────────────────────────────────────────────────────────────
// A request handed to the real handler, and its answer back to the page.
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
const ALL = [];                       // every data request of the run
const COPY_KEY = 'fct_sched_cache:' + CO + ':sched';
/**
 * The board opened as `who`. `ctl.failReads`: keys whose reads are answered
 * 503. `ctl.putReply[key]`: answers given, in turn, to that key's saves in
 * place of the server's ({ abort: true } drops the connection).
 * `ctl.putDelay[key]`: the next save of it is held this long before it
 * reaches the server. `ctl.beforePut[key]`: run once before the next save of
 * it reaches the server. `opts.ctx`: a browser context of an earlier visit,
 * with this browser's copy in it. `opts.clock`: the page's clock starts at
 * this time, and is moved on by the test.
 */
async function openPage(who, opts = {}) {
  const ctx = opts.ctx || await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'en-US' });
  const page = await ctx.newPage();
  const errors = [], log = [], toasts = [], statuses = [];
  const ctl = { failReads: new Set(opts.failReads || []), putReply: {}, putDelay: {}, beforePut: {}, closed: false };
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.accept().catch(() => {}));
  await page.exposeFunction('__toastSeen', s => toasts.push(s));
  await page.exposeFunction('__statusSeen', s => { if (!statuses.length || statuses[statuses.length - 1].s !== s) statuses.push({ s, at: Date.now() }); });
  if (opts.clock) await page.clock.install({ time: opts.clock });
  await page.addInitScript(({ t, user }) => {
    localStorage.setItem('fct_token', t);
    localStorage.setItem('fct_user', JSON.stringify(user));
    localStorage.setItem('fct_division', 'scheduler');
    ['turf', 'paving', 'kiewit', 'personal', 'scheduler'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    // Every toast and every word of the save status, as the page shows them.
    const watch = () => {
      const t = document.getElementById('toast'), st = document.getElementById('saveStatus');
      if (!t || !st) return setTimeout(watch, 20);
      new MutationObserver(() => { if (t.textContent) window.__toastSeen(t.textContent); }).observe(t, { childList: true, characterData: true, subtree: true });
      new MutationObserver(() => window.__statusSeen(st.textContent)).observe(st, { childList: true, characterData: true, subtree: true });
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', watch); else watch();
  }, { t: who, user: USERS[who] });
  await page.route('**/api/**', async route => {
    const rq = route.request(), url = new URL(rq.url()), p = url.pathname, m = rq.method();
    const q = Object.fromEntries(url.searchParams);
    const headers = Object.assign({}, rq.headers());
    const json = (b, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    if (ctl.closed) return json({ error: 'closed' }, 503);
    if (p.startsWith('/api/data/')) {
      const key = decodeURIComponent(p.slice('/api/data/'.length));
      let body = null;
      try { body = rq.postData() ? JSON.parse(rq.postData()) : null; } catch { body = null; }
      const e = { m, key, at: Date.now(), force: q.force === '1', base: body ? body.baseUpdatedAt : undefined, value: body ? body.value : undefined };
      log.push(e); ALL.push(e);
      if (m === 'GET' && ctl.failReads.has(key)) { e.status = 503; e.done = Date.now(); return json({ error: 'Service Unavailable' }, 503); }
      if (m !== 'GET') {
        const canned = ctl.putReply[key] && ctl.putReply[key].shift();
        if (canned && canned.abort) { e.status = 'dropped'; e.done = Date.now(); return route.abort('connectionreset').catch(() => {}); }
        if (canned) { e.status = canned.status; e.res = canned.body; e.done = Date.now(); return json(canned.body, canned.status); }
        if (ctl.putDelay[key]) { const ms = ctl.putDelay[key]; delete ctl.putDelay[key]; e.held = ms; await sleep(ms); }
        if (ctl.beforePut[key]) { const f = ctl.beforePut[key]; delete ctl.beforePut[key]; await f(e); }
      }
      const out = await viaHandler(H.data, route, { ...q, key }, headers);
      e.status = out.status; e.res = out.body; e.done = Date.now();
      return;
    }
    if (p === '/api/scheduler/board') { await viaHandler(H.board, route, q, headers); return; }
    if (p === '/api/scheduler/trucking') { log.push({ m, key: 'trucking' }); await viaHandler(H.truck, route, q, headers); return; }
    return json({});
  });
  await page.goto(BASE + '/scheduler.html');
  await boardUp(page);
  return { ctx, page, errors, log, toasts, statuses, ctl,
    close: async () => {
      if (opts.ctx) { await page.close({ runBeforeUnload: true }).catch(() => {}); await sleep(300); ctl.closed = true; }
      else { ctl.closed = true; await ctx.close().catch(() => {}); }
    } };
}
const boardUp = async page => {
  await page.waitForFunction(() => typeof state !== 'undefined' && !!state.board && !!state.weekAnchor, null, { timeout: 30000 });
  await sleep(400);
};
const puts = (log, key) => log.filter(e => e.m === 'PUT' && e.key === key);
const gets = (log, key) => log.filter(e => e.m === 'GET' && e.key === key);
const putsText = list => JSON.stringify(list.map(e => [e.status, e.res && e.res.error, e.base ? 'base' : 'no base', e.key === ASSIGN ? idsOf(e.value).length : crewNames(e.value).length]));
const pageIds = page => page.evaluate(() => { const a = ownRows(state.assignments), out = []; for (const d in a) for (const x of a[d]) out.push(x.id); return out.sort(); });
const pageCrewNames = page => page.evaluate(() => state.crews.map(c => c.id + ':' + c.name).sort());
const statusOf = page => page.evaluate(() => { const el = document.getElementById('saveStatus'); return { text: el.textContent, title: el.title }; });
const saved = page => until(async () => (await statusOf(page)).text === '✓ Saved', 6000);
const localCopy = page => page.evaluate(k => { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch { return null; } }, COPY_KEY);
const setVisibility = (page, s) => page.evaluate(st => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => st });
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => st === 'hidden' });
  document.dispatchEvent(new Event('visibilitychange'));
}, s);
// A man put on a job for a day the way the assign dialog does it. His booking's id.
const addBooking = (page, who, job, date, hide) => page.evaluate(([who, job, date, hide]) => {
  openAssignJob('turf', job, '', date); pickAdd(who, 'emp'); closeAssign();
  const a = (state.assignments[date] || []).find(x => x.resource === who && x.jobId === job);
  // Hidden at once, before the save waiting half a second has gone: the save
  // made as the tab is hidden goes instead.
  if (hide) {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    document.dispatchEvent(new Event('visibilitychange'));
  }
  return a ? a.id : null;
}, [who, job, date, !!hide]);
// A crew made in the crews dialog and saved; one renamed there.
const addCrew = (page, name, members) => page.evaluate(([name, members]) => {
  openCrewsModal(); newCrew(); members.forEach(m => addCrewMember(m, 'emp'));
  document.getElementById('crewName').value = name; onCrewName(); saveCrewEdit(); closeCrews();
}, [name, members]);
const renameCrew = (page, id, name) => page.evaluate(([id, name]) => {
  openCrewsModal(); editCrew(id); document.getElementById('crewName').value = name; onCrewName(); saveCrewEdit(); closeCrews();
}, [id, name]);
// Clear on a job's cell for a day, as the assign dialog's Clear does it.
const clearCellOf = (page, job, date) => page.evaluate(([job, d]) => { openAssignJob('turf', job, '', d); clearCell(); closeAssign(); }, [job, date]);
const MERGED = /Merged another scheduler/;
const NOT_LOADED = /may not have loaded|Not saved/;

// Boards used below. Every man is on one job a day, so nothing is tidied away
// as a duplicate when the board opens.
const Q24 = Array.from({ length: 24 }, (_, i) => [[D0, D1, D2, D3][i % 4], bk('q' + (i + 1), EMPS[i], ['j1', 'j2', 'j3'][i % 3])]);
const S24 = { version: 1, assignments: plan(Q24), siteTimes: {} };
const CELL16 = Array.from({ length: 16 }, (_, i) => [D0, bk('cl' + (i + 1), EMPS[i], 'j1')]);

(async () => {
  BASE = await new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  let T = null;
  const pageErrors = [];
  const open = [];
  const done = async () => { if (T) { pageErrors.push(...T.errors); await T.close(); T = null; } };
  const fresh = async () => { await done(); await cleanUp(); await seedBoard(); await putKey(CREWS, { version: 1, crews: crewsN(3) }); };
  try {
    // ── a) Undo of a change made before the bookings loaded ─────────────────
    console.log('\n[a change made before the bookings loaded is not undone over them]');
    await fresh();
    await putKey(ASSIGN, S24);
    T = await openPage('sched', { failReads: [ASSIGN] });
    const st0 = await statusOf(T.page);
    assert('the board opens with the bookings\' read answered 503: Not loaded', st0.text === '⚠ Not loaded', JSON.stringify(st0));
    const u1 = await addBooking(T.page, EMPS[24], 'j1', D1);
    await until(async () => T.toasts.some(s => /saved once they load/.test(s)), 5000);
    assert('  a booking added: kept here, to be saved once they load', T.toasts.some(s => /saved once they load/.test(s)), JSON.stringify(T.toasts));
    T.ctl.failReads.delete(ASSIGN);
    const want25 = idsOf(S24).concat([u1]).sort();
    await until(async () => same(await storedIds(), want25), 15000);
    await saved(T.page);
    assert('the bookings read again: the booking saved beside the 24 stored, and the page says Saved',
      same(await storedIds(), want25) && (await statusOf(T.page)).text === '✓ Saved', (await storedIds()).length + ' ' + JSON.stringify(await statusOf(T.page)));
    const undoState = await T.page.evaluate(() => ({ button: document.getElementById('undoBtn').disabled, steps: _undo.length }));
    assert('  the change made before they loaded is not offered for Undo', undoState.button === true && undoState.steps === 0, JSON.stringify(undoState));
    let mark = T.log.length;
    await T.page.keyboard.press('Control+z');
    await sleep(2500);
    const afterU = await storedIds();
    assert('Ctrl+Z pressed: every stored booking is still stored', idsOf(S24).every(id => afterU.includes(id)) && afterU.length >= 24, afterU.length + ' ' + JSON.stringify(afterU));
    assert('  the board shows them all', same(await pageIds(T.page), want25), (await pageIds(T.page)).length);
    assert('  and no save went out without them', puts(T.log.slice(mark), ASSIGN).every(e => idsOf(S24).every(id => idsOf(e.value).includes(id))),
      putsText(puts(T.log.slice(mark), ASSIGN)));

    // Two men added while the bookings had not loaded; one Undo, meant for the second.
    await fresh();
    await putKey(ASSIGN, S24);
    T = await openPage('sched', { failReads: [ASSIGN] });
    const w1 = await addBooking(T.page, EMPS[24], 'j3', D0);
    await sleep(900);
    const w2 = await addBooking(T.page, EMPS[25], 'j3', D0);
    await sleep(800);
    T.ctl.failReads.delete(ASSIGN);
    const want26 = idsOf(S24).concat([w1, w2]).sort();
    await until(async () => same(await storedIds(), want26), 15000);
    await saved(T.page);
    assert('two men added before the bookings loaded: both saved beside the 24 once they have', same(await storedIds(), want26), JSON.stringify(await storedIds()));
    mark = T.log.length;
    await T.page.keyboard.press('Control+z');
    await sleep(2500);
    const afterW = await storedIds();
    assert('  one Ctrl+Z: nothing stored is erased', want26.every(id => afterW.includes(id)), afterW.length + ' ' + putsText(puts(T.log.slice(mark), ASSIGN)));
    assert('  the board shows the 26', same(await pageIds(T.page), want26), (await pageIds(T.page)).length);

    // ── b) A change made while the last save is on its way ──────────────────
    console.log('\n[a change made while the last save is on its way is saved too]');
    await fresh();
    await putKey(ASSIGN, S24);
    T = await openPage('sched');
    T.ctl.putDelay[ASSIGN] = 600;
    const e1 = await addBooking(T.page, EMPS[24], 'j1', D1);
    await until(async () => T.log.some(e => e.m === 'PUT' && e.key === ASSIGN), 4000);
    await sleep(100);
    const e2 = await addBooking(T.page, EMPS[25], 'j1', D1);
    const e2at = Date.now();
    const want26b = idsOf(S24).concat([e1, e2]).sort();
    await until(async () => same(await storedIds(), want26b), 8000);
    await saved(T.page);
    assert('a second booking added while the save of the first is on its way: both saved, beside the 24',
      same(await storedIds(), want26b), JSON.stringify(await storedIds()) + ' ' + putsText(puts(T.log, ASSIGN)));
    const pB = puts(T.log, ASSIGN);
    assert('  the second goes in a save of its own, sent once the first is in, naming the read it follows',
      pB.length === 2 && pB.every(e => e.status === 200 && !!e.base) && !idsOf(pB[0].value).includes(e2) && idsOf(pB[1].value).includes(e2) && pB[1].at >= pB[0].done,
      putsText(pB));
    const putE2 = pB.find(e => e.status === 200 && idsOf(e.value).includes(e2));
    const savedAfterE2 = T.statuses.find(s => s.at >= e2at && s.s === '✓ Saved');
    assert('  the page says Saved only once the second is stored',
      !!putE2 && !!savedAfterE2 && savedAfterE2.at >= putE2.done, JSON.stringify(T.statuses.filter(s => s.at >= e2at)) + ' ' + (putE2 && putE2.done));
    const copyB = await localCopy(T.page);
    assert('  this browser\'s copy is saved, and holds both', !!copyB && copyB.synced === true && [e1, e2].every(id => idsOf(copyB).includes(id)),
      JSON.stringify(copyB && { synced: copyB.synced, n: idsOf(copyB).length }));
    const e3 = await addBooking(T.page, EMPS[26], 'j2', D2);
    await until(async () => (await storedIds()).includes(e3), 6000);
    await saved(T.page);
    const afterE3 = await storedIds();
    assert('a later change: saved, and the second booking is still stored and on the board',
      afterE3.includes(e3) && afterE3.includes(e2) && (await pageIds(T.page)).includes(e2), JSON.stringify(afterE3));
    assert('  and the page never said it merged another scheduler\'s changes', !T.toasts.some(s => MERGED.test(s)), JSON.stringify(T.toasts));

    // A crew renamed while the save of another crew is on its way.
    await fresh();
    await putKey(ASSIGN, S24);
    await putKey(CREWS, { version: 1, crews: crewsN(4) });
    T = await openPage('sched');
    T.ctl.putDelay[CREWS] = 800;
    await addCrew(T.page, 'Crew Y', [EMPS[6]]);
    await until(async () => T.log.some(e => e.m === 'PUT' && e.key === CREWS), 4000);
    await sleep(150);
    await renameCrew(T.page, 'c3', 'Crew Three renamed');
    const crewsHave = v => { const n = crewNames(v).map(x => x.split(':').slice(1).join(':')); return n.includes('Crew Y') && n.includes('Crew Three renamed'); };
    await until(async () => crewsHave(await getKey(CREWS)), 8000);
    await saved(T.page);
    const cB = await getKey(CREWS);
    assert('a crew renamed while the save of a new crew is on its way: both are saved, the other crews as they were',
      crewsHave(cB) && same(crewNames(cB).filter(x => !/Crew Y|renamed/.test(x)), ['c1:Crew 1', 'c2:Crew 2', 'c4:Crew 4']), JSON.stringify(crewNames(cB)) + ' ' + putsText(puts(T.log, CREWS)));
    const copyC = await localCopy(T.page);
    assert('  the page says Saved, and this browser\'s copy is saved with the new name',
      (await statusOf(T.page)).text === '✓ Saved' && !!copyC && copyC.synced === true && (copyC.crews || []).some(c => c.name === 'Crew Three renamed'),
      JSON.stringify({ status: await statusOf(T.page), synced: copyC && copyC.synced }));
    await T.page.reload();
    await boardUp(T.page);
    await sleep(800);
    assert('  reloaded, the page shows the new name', (await pageCrewNames(T.page)).includes('c3:Crew Three renamed'), JSON.stringify(await pageCrewNames(T.page)));

    // ── c) A save that failed goes again with this page's changes only ──────
    console.log('\n[a save that failed goes again with this page\'s own changes only]');
    // A 16-man cell and 14 others; another scheduler clears the cell, then undoes it.
    const others14 = Array.from({ length: 14 }, (_, i) => [[D1, D2, D3, D4][i % 4], bk('ot' + (i + 1), EMPS[16 + i], ['j2', 'j3'][i % 2])]);
    const S30 = { version: 1, assignments: plan(CELL16.concat(others14)), siteTimes: {} };
    const CLEARED = { version: 1, assignments: plan(others14), siteTimes: {} };
    for (const how of ['conflict', 'dropped']) {
      await fresh();
      await putKey(ASSIGN, S30);
      T = await openPage('sched');
      await putKey(ASSIGN, CLEARED);               // the other scheduler's Clear, saved
      if (how === 'conflict') T.ctl.beforePut[ASSIGN] = () => putKey(ASSIGN, S30);   // its Undo, between this page's read and its save
      else T.ctl.putReply[ASSIGN] = [{ abort: true }];
      const y = await addBooking(T.page, EMPS[30], 'j3', D3);
      if (how === 'dropped') {
        await until(async () => puts(T.log, ASSIGN).some(e => e.status === 'dropped'), 6000);
        await sleep(300);
        await putKey(ASSIGN, S30);                 // its Undo, while this page waits to try again
      }
      await until(async () => puts(T.log, ASSIGN).some(e => e.status === 200), 12000);
      await saved(T.page);
      const pC = puts(T.log, ASSIGN);
      const sC = await storedIds();
      const want31 = idsOf(S30).concat([y]).sort();
      assert(how === 'conflict'
        ? 'another scheduler\'s Clear read, its Undo saved before this page\'s save: answered Conflict, and tried again'
        : 'another scheduler\'s Clear read, this page\'s save dropped, its Undo saved meanwhile: tried again',
        pC.map(e => e.status).join(' ') === (how === 'conflict' ? '409 200' : 'dropped 200') && pC.every(e => !!e.base), putsText(pC));
      assert('  the cell keeps all 16, and the booking added here is saved', same(sC, want31),
        `${sC.length} stored; cell kept ${sC.filter(i => /^cl/.test(i)).length} of 16; added ${sC.includes(y)}`);
      assert('  the board shows what is stored', same(await pageIds(T.page), want31), (await pageIds(T.page)).length);
    }

    // ── d) Working alone ─────────────────────────────────────────────────────
    console.log('\n[a scheduler working alone is not told of another scheduler\'s changes]');
    await fresh();
    await putKey(ASSIGN, S24);
    T = await openPage('sched');
    const a1 = await addBooking(T.page, EMPS[24], 'j1', D1);
    await until(async () => (await storedIds()).includes(a1), 6000);
    await sleep(2000);
    const a2 = await addBooking(T.page, EMPS[25], 'j2', D2);
    await until(async () => (await storedIds()).includes(a2), 6000);
    await sleep(2000);
    await T.page.evaluate(([d, id]) => toggleHalf(d, id), [D2, a2]);
    await until(async () => flat(await getKey(ASSIGN)).some(x => x.id === a2 && x.half === true), 6000);
    await saved(T.page);
    assert('two bookings added a few seconds apart, and one made a half day: each saved',
      same(await storedIds(), idsOf(S24).concat([a1, a2]).sort()) && flat(await getKey(ASSIGN)).some(x => x.id === a2 && x.half === true)
      && puts(T.log, ASSIGN).every(e => e.status === 200), putsText(puts(T.log, ASSIGN)));
    assert('  and the page never said it merged another scheduler\'s changes', !T.toasts.some(s => MERGED.test(s)), JSON.stringify(T.toasts));
    const vPeer = await getKey(ASSIGN);
    (vPeer.assignments[D4] = vPeer.assignments[D4] || []).push(bk('peer1', EMPS[28], 'j2'));
    await putKey(ASSIGN, vPeer);
    let tmark = T.toasts.length;
    const a3 = await addBooking(T.page, EMPS[26], 'j3', D3);
    await until(async () => (await storedIds()).includes(a3), 6000);
    await saved(T.page);
    assert('another scheduler\'s booking saved meanwhile: the next save merges it, and says so',
      T.toasts.slice(tmark).some(s => MERGED.test(s)) && same(await storedIds(), idsOf(S24).concat([a1, a2, a3, 'peer1']).sort()),
      JSON.stringify(T.toasts.slice(tmark)) + ' ' + (await storedIds()).length);
    assert('  and the board shows it', (await pageIds(T.page)).includes('peer1'));

    // ── e) A Clear, and the tab hidden at once ───────────────────────────────
    console.log('\n[a Clear, and the tab hidden at once]');
    const others6 = Array.from({ length: 6 }, (_, i) => [[D1, D2, D3][i % 3], bk('ot' + (i + 1), EMPS[16 + i], 'j2')]);
    const S22 = { version: 1, assignments: plan(CELL16.concat(others6)), siteTimes: {} };
    const ids6 = others6.map(o => o[1].id).sort();
    await fresh();
    await putKey(ASSIGN, S22);
    T = await openPage('sched');
    await clearCellOf(T.page, 'j1', D0);
    await sleep(150);
    await setVisibility(T.page, 'hidden');
    await until(async () => same(await storedIds(), ids6), 8000);
    await saved(T.page);
    const pE = puts(T.log, ASSIGN);
    assert('Clear on a cell of 16 of 22, the tab hidden 150 ms later: the save sent as it hides is refused, having no read',
      !!pE[0] && pE[0].status === 409 && pE[0].base == null && pE[0].res && pE[0].res.error === 'Reload', putsText(pE));
    assert('  the Clear is not dropped: an ordinary save follows, naming the read it follows, and is taken: the 6 others stored',
      same(await storedIds(), ids6) && pE.slice(1).some(e => e.status === 200 && !!e.base && same(idsOf(e.value), ids6)), putsText(pE));
    await setVisibility(T.page, 'visible');
    await sleep(1500);
    const stE = await statusOf(T.page);
    assert('  the tab back: the board shows the 6 stored, and the page says Saved',
      same(await pageIds(T.page), ids6) && same(await storedIds(), ids6) && stE.text === '✓ Saved', JSON.stringify(stE) + ' ' + (await pageIds(T.page)).length);
    assert('  nothing says the board may not have loaded, or that the Clear was not saved',
      !T.toasts.some(s => NOT_LOADED.test(s)) && !T.statuses.some(s => /Not saved|Not loaded/.test(s.s)) && !NOT_LOADED.test(stE.title),
      JSON.stringify({ toasts: T.toasts, statuses: T.statuses.map(s => s.s), title: stE.title }));

    // The same, hidden while the ordinary save of the Clear is on its way.
    await fresh();
    await putKey(ASSIGN, S22);
    T = await openPage('sched');
    T.ctl.putDelay[ASSIGN] = 2500;
    await clearCellOf(T.page, 'j1', D0);
    await until(async () => T.log.some(e => e.m === 'PUT' && e.key === ASSIGN), 4000);
    await sleep(300);
    await setVisibility(T.page, 'hidden');
    await until(async () => puts(T.log, ASSIGN).length >= 2 && puts(T.log, ASSIGN).every(e => e.status), 6000);
    await sleep(1000);
    const pF = puts(T.log, ASSIGN);
    assert('the tab hidden while the save of a Clear is on its way: the save sent blind meanwhile is refused',
      pF.some(e => e.base == null && e.status === 409), putsText(pF));
    assert('  the save on its way is taken: the 6 stored', same(await storedIds(), ids6) && pF.some(e => !!e.base && e.status === 200), putsText(pF));
    const stF = await statusOf(T.page);
    assert('  the board and the server agree, and the page says Saved', same(await pageIds(T.page), ids6) && stF.text === '✓ Saved',
      JSON.stringify(stF) + ' board ' + (await pageIds(T.page)).length);
    await setVisibility(T.page, 'visible');
    await sleep(1500);
    assert('  the tab back: still the 6 on both, and nothing more sent',
      same(await pageIds(T.page), ids6) && same(await storedIds(), ids6) && puts(T.log, ASSIGN).length === pF.length, putsText(puts(T.log, ASSIGN)));
    assert('  nothing says the board may not have loaded, or that the Clear was not saved',
      !T.toasts.some(s => NOT_LOADED.test(s)) && !T.statuses.some(s => /Not saved|Not loaded/.test(s.s)),
      JSON.stringify({ toasts: T.toasts, statuses: T.statuses.map(s => s.s) }));

    // ── f) A change saved as the tab hides, then the tab closed ─────────────
    console.log('\n[a change saved as the tab hides is not put back over later deletes]');
    await fresh();
    const R24 = Array.from({ length: 24 }, (_, i) => [[D0, D1, D2, D3][Math.floor(i / 6)], bk('r' + (i + 1), EMPS[i], ['j1', 'j2', 'j3'][i % 3])]);
    await putKey(ASSIGN, { version: 1, assignments: plan(R24), siteTimes: {} });
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'en-US' });
    open.push(ctx);
    T = await openPage('sched', { ctx });
    const yH = await addBooking(T.page, EMPS[30], 'j3', D2, true);
    await until(async () => puts(T.log, ASSIGN).some(e => e.status === 200), 6000);
    await sleep(400);
    const pH = puts(T.log, ASSIGN);
    assert('a booking added and the tab hidden at once: the save sent as it hides is taken',
      pH.length === 1 && pH[0].status === 200 && (await storedIds()).includes(yH), putsText(pH));
    const copyH = await localCopy(T.page);
    assert('  answered while the page is open, it counts as saved: this browser\'s copy is marked saved, and the page says Saved',
      !!copyH && copyH.synced === true && idsOf(copyH).includes(yH) && (await statusOf(T.page)).text === '✓ Saved',
      JSON.stringify({ synced: copyH && copyH.synced, status: await statusOf(T.page) }));
    await T.page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
    await sleep(800);
    assert('  the page going away sends nothing more, nothing having changed since', puts(T.log, ASSIGN).length === 1, putsText(puts(T.log, ASSIGN)));
    await done();
    // The next morning another scheduler clears one day (rain): six bookings.
    const vR = await getKey(ASSIGN);
    const rained = (vR.assignments[D1] || []).map(x => x.id);
    delete vR.assignments[D1];
    await putKey(ASSIGN, vR);
    const want19 = await storedIds();
    T = await openPage('sched', { ctx });
    await sleep(2500);
    assert('opened again in the same browser: nothing is put back, the 6 cleared stay cleared',
      puts(T.log, ASSIGN).length === 0 && same(await storedIds(), want19) && rained.length === 6 && rained.every(id => !want19.includes(id)) && want19.includes(yH),
      putsText(puts(T.log, ASSIGN)) + ' ' + (await storedIds()).length);
    assert('  the board shows what is stored, and says nothing of restored changes',
      same(await pageIds(T.page), want19) && !T.toasts.some(s => /Restored|restoring/.test(s)), JSON.stringify(T.toasts) + ' ' + (await pageIds(T.page)).length);
    await done();

    // ── g) Lists that could not be read ─────────────────────────────────────
    console.log('\n[lists that could not be read are read again]');
    await fresh();
    const L30 = Array.from({ length: 30 }, (_, i) => [[D0, D1, D2, D3, D4][i % 5], bk('b' + (i + 1), EMPS[i], ['j1', 'j2', 'j3'][i % 3])]);
    const S30b = { version: 1, assignments: plan(L30), siteTimes: {} };
    await putKey(ASSIGN, S30b);
    // Each page's clock runs from noon today, and is moved on by hand.
    const noon = new Date(); noon.setHours(12, 0, 0, 0);
    const P = {};
    for (const w of ['online', 'shown', 'waits']) { P[w] = await openPage('sched', { failReads: [ASSIGN, CREWS], clock: noon }); open.push(P[w]); }
    for (const w in P) {
      const now = await P[w].page.evaluate(() => Date.now());
      await P[w].page.clock.pauseAt(new Date(now + 500));
    }
    // 58 seconds, one at a time, each read let through to its answer.
    await Promise.all(Object.values(P).map(async p => { for (let s = 0; s < 58; s++) { await p.page.clock.fastForward(1000); await sleep(120); } }));
    for (const w in P) {
      const p = P[w], nb = gets(p.log, ASSIGN).length, nc = gets(p.log, CREWS).length;
      assert(`(${w}) both reads failing for 58 s: read again after 2, 7, 22 and 52 s, the crews once each time`,
        nb === 5 && nc === nb && (await statusOf(p.page)).text === '⚠ Not loaded', `bookings read ${nb} times, crews ${nc}; ${JSON.stringify(await statusOf(p.page))}`);
      p.ctl.failReads.clear();
    }
    await P.online.page.evaluate(() => window.dispatchEvent(new Event('online')));
    await setVisibility(P.shown.page, 'hidden');
    await sleep(200);
    await setVisibility(P.shown.page, 'visible');
    const loadedOn = async p => (await pageIds(p.page)).length === 30 && (await p.page.evaluate(() => state.crews.length)) === 3;
    for (const w of ['online', 'shown']) {
      const p = P[w];
      await until(() => loadedOn(p), 5000);
      const st = await statusOf(p.page);
      assert(`the reads work again, and ${w === 'online' ? 'the browser is back online' : 'the tab is shown again'}: the board and the crews load, without ⟳ Refresh`,
        await loadedOn(p) && st.text === '✓ Saved', `board ${(await pageIds(p.page)).length} of 30; crews ${await p.page.evaluate(() => state.crews.length)} of 3; ${JSON.stringify(st)}`);
    }
    await sleep(1500);
    assert('the reads work again, and nothing else happens: not read until the next retry is due',
      !(await loadedOn(P.waits)) && gets(P.waits.log, ASSIGN).length === 5, gets(P.waits.log, ASSIGN).length);
    await P.waits.page.clock.fastForward(60000);
    await until(() => loadedOn(P.waits), 5000);
    assert('  a minute after the last of the first retries they are read again, and load',
      await loadedOn(P.waits) && (await statusOf(P.waits.page)).text === '✓ Saved',
      `board ${(await pageIds(P.waits.page)).length} of 30; crews ${await P.waits.page.evaluate(() => state.crews.length)}; ${JSON.stringify(await statusOf(P.waits.page))}`);
    for (const w in P) { pageErrors.push(...P[w].errors); await P[w].close(); }

    console.log('\n[throughout]');
    assert('no save was forced (?force=1)', ALL.every(e => !e.force), JSON.stringify(ALL.filter(e => e.force).map(e => [e.m, e.key])));
    assert('no page errors', pageErrors.length === 0, pageErrors.join(' | '));
  } finally {
    if (T) await T.close().catch(() => {});
    for (const o of open) await (o.close ? o.close() : Promise.resolve()).catch(() => {});
    await cleanUp().catch(() => {});
    await browser.close().catch(() => {});
    server.close();
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
