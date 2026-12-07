#!/usr/bin/env node
'use strict';
/**
 * The Scheduler with a list it could not read, in a real browser:
 * scheduler.html over the real data and board handlers and a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-sched-unloaded-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser)
 *
 * The board keeps two lists of its own: the bookings and site times
 * (fct_scheduler_assignments) and the saved crews (fct_scheduler_crews). A read
 * of either that failed was taken for an empty list. The next save of the
 * bookings merged against that nothing and sent only what the page had —
 * fifteen bookings and times became one — and a crew made meanwhile went out
 * as the company's only crew. A copy this browser kept of unsaved changes was
 * put back over the failed read and sent the same way. Checked here, with the
 * reads answered 503:
 *
 *   - nothing of a list that has not loaded is sent: not the ordinary save,
 *     not the save made as the tab is hidden; the stored list is as it was,
 *     and the page says why, and what is kept for later;
 *   - once the list has been read the same change saves, over every entry
 *     stored — and a change left unsaved on the last visit goes with it;
 *   - a deliberate change that drops most of the bookings is still saved: a
 *     Clear, an Undo of two copied weeks, the tidying of a plan from the
 *     sub-code days. Each names the read it follows (baseUpdatedAt), which
 *     the server takes as leave to drop entries; with nothing stored it names
 *     none, and the lists count as read;
 *   - a save the server refuses as a wipe (2 crews read, 10 more stored since,
 *     one added; the same for the crews' save sent blind as the tab is
 *     hidden) is not sent again: the page shows the server's reason as it
 *     stands, never that the change was kept, reads the list again and shows
 *     what is stored, and the next visit does not send the refused change
 *     from this browser's copy;
 *   - the bookings' save sent blind as the tab is hidden, refused the same
 *     way while the page is still open, is not dropped: an ordinary save
 *     follows, reading first and naming the read it follows, and the booking
 *     is saved beside every one stored;
 *   - another scheduler's save landing between this page's read and its save
 *     is answered Conflict: the page goes again at once, reading first, and
 *     says nothing alarming; a save the server could not check (503
 *     Unavailable) shows the server's words and is tried again;
 *   - with the lists loaded, adding, changing and deleting a booking, a site
 *     time and a crew, and a change sent as the tab is hidden, save as before;
 *     ⟳ Refresh with the bookings' read failing leaves the board as it was,
 *     and says so (it emptied it).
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
const CO = 'TESTSCHEDUNLD';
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
// The server's rule against a save that wipes a list, where the build has one:
// what each deliberate change below would be answered without its read time.
let WG = null;
try { WG = require(path.join(ROOT, 'api/lib/wipe-guard.js')); } catch { /* no rule on this build */ }
const wouldRefuse = (key, stored, sent) => !!(WG && WG.checkWipe(key, stored, sent, false));
// What the server answers a save it could not check (api/lib/wipe-guard.js).
const UNAVAILABLE = 'The server could not check this save against what is stored, so nothing was saved. Try again in a moment.';

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + String(detail).slice(0, 500) : ''}`); }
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
  'Walt Reed', 'Al Stone', 'Bo Tate', 'Cy Underwood', 'Don Vance', 'Ed Walsh', 'Fred Young'];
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
const dropKey = key => pool.query('DELETE FROM app_data WHERE key = $1', [CO + ':' + key]);
const getKey = async key => { const r = await pool.query('SELECT value FROM app_data WHERE key = $1', [CO + ':' + key]); return r.rows.length ? r.rows[0].value : undefined; };
async function seedBoard() {
  await pool.query('INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, $2, $3)', [CO, 'Scheduler test company', ['turf', 'scheduler']]);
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
const timesOf = v => { const out = []; const t = (v && v.siteTimes) || {}; for (const d of Object.keys(t)) for (const k of Object.keys(t[d] || {})) out.push(d + ' ' + k + ' ' + t[d][k]); return out.sort(); };
const crewIdsOf = v => ((v && v.crews) || []).map(c => c.id).sort();
const crewsText = v => ((v && v.crews) || []).map(c => c.id + ':' + c.name + ':' + (c.members || []).map(m => m.name).join('+')).sort().join(' | ');
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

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
 * place of the server's. `ctl.beforePut[key]`: run once before the next save
 * of it reaches the server. `opts.copy`: the copy this browser kept on an
 * earlier visit.
 */
async function openPage(who, opts = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'en-US' });
  const page = await ctx.newPage();
  const errors = [], log = [], toasts = [], statuses = [];
  const ctl = { failReads: new Set(opts.failReads || []), putReply: {}, beforePut: {}, closed: false };
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.accept().catch(() => {}));
  await page.exposeFunction('__toastSeen', s => toasts.push(s));
  await page.exposeFunction('__statusSeen', s => { if (statuses[statuses.length - 1] !== s) statuses.push(s); });
  await page.addInitScript(({ t, user, copyKey, copy }) => {
    localStorage.setItem('fct_token', t);
    localStorage.setItem('fct_user', JSON.stringify(user));
    localStorage.setItem('fct_division', 'scheduler');
    if (copy && localStorage.getItem(copyKey) === null) localStorage.setItem(copyKey, JSON.stringify(copy));
    ['turf', 'paving', 'kiewit', 'personal', 'scheduler'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    // Every toast and every word of the save status, as the page shows them.
    const watch = () => {
      const t = document.getElementById('toast'), st = document.getElementById('saveStatus');
      if (!t || !st) return setTimeout(watch, 20);
      new MutationObserver(() => { if (t.textContent) window.__toastSeen(t.textContent); }).observe(t, { childList: true, characterData: true, subtree: true });
      new MutationObserver(() => window.__statusSeen(st.textContent)).observe(st, { childList: true, characterData: true, subtree: true });
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', watch); else watch();
  }, { t: who, user: USERS[who], copyKey: COPY_KEY, copy: opts.copy || null });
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
        if (canned) { e.status = canned.status; e.res = canned.body; e.done = Date.now(); return json(canned.body, canned.status); }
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
    close: async () => { ctl.closed = true; await ctx.close().catch(() => {}); } };
}
const boardUp = async page => {
  await page.waitForFunction(() => typeof state !== 'undefined' && !!state.board && !!state.weekAnchor, null, { timeout: 30000 });
  await sleep(400);
};
const puts = (log, key) => log.filter(e => e.m === 'PUT' && e.key === key);
const pageIds = page => page.evaluate(() => { const a = ownRows(state.assignments), out = []; for (const d in a) for (const x of a[d]) out.push(x.id); return out.sort(); });
const pageCrewIds = page => page.evaluate(() => state.crews.map(c => c.id).sort());
const statusOf = page => page.evaluate(() => { const el = document.getElementById('saveStatus'); return { text: el.textContent, title: el.title }; });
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
// A crew made in the crews dialog and saved.
const addCrew = (page, name, members, hide) => page.evaluate(([name, members, hide]) => {
  openCrewsModal(); newCrew(); members.forEach(m => addCrewMember(m, 'emp'));
  document.getElementById('crewName').value = name; onCrewName(); saveCrewEdit();
  if (hide) {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    document.dispatchEvent(new Event('visibilitychange'));
  }
}, [name, members, !!hide]);
const SCARY = /fail|could not|not saved|⚠|kept locally/i;

(async () => {
  BASE = await new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  let T = null;
  const pageErrors = [];
  const done = async () => { if (T) { pageErrors.push(...T.errors); await T.close(); T = null; } };
  try {
    await cleanUp();
    await seedBoard();

    // ── a) Neither list read: nothing of either is sent ──────────────────────
    console.log('\n[the bookings and the crews could not be read: nothing of them is sent]');
    // Twelve bookings and three site times — fifteen entries, too few for the
    // server's own rule to stop a save that drops them all — and twelve crews.
    const aBookings = Array.from({ length: 12 }, (_, i) => [[D0, D1, D2, D3][i % 4], bk('a' + (i + 1), EMPS[i], ['j1', 'j2', 'j3'][i % 3])]);
    const A_STORED = { version: 1, assignments: plan(aBookings),
      siteTimes: { [D0]: { 'turf::j1': '06:30', 'turf::j2': '07:00' }, [D1]: { 'turf::j1': '06:45' } } };
    const C_STORED = { version: 1, crews: crewsN(12) };
    await putKey(ASSIGN, A_STORED);
    await putKey(CREWS, C_STORED);
    // This browser's copy from the last visit: ten of the bookings (two were
    // made elsewhere since), ten of the crews, and one booking it never got
    // to save.
    const COPY = { v: 1, synced: false, assignments: plan(aBookings.slice(0, 10).concat([[D4, bk('held1', EMPS[20], 'j3')]])),
      crews: crewsN(10), siteTimes: A_STORED.siteTimes };
    T = await openPage('sched', { failReads: [ASSIGN, CREWS], copy: COPY });
    assert('the board opens with both reads answered 503', await T.page.evaluate(() => !!jobById('turf', 'j1')));
    const st0 = await statusOf(T.page);
    assert('  the status line says they have not loaded, and what', st0.text === '⚠ Not loaded' && /saved bookings and crews/.test(st0.title)
      && /Refresh/.test(st0.title), JSON.stringify(st0));
    const dlg = await T.page.evaluate(() => { openCrewsModal(); const t = document.getElementById('crewsOverlay').textContent; closeCrews(); return t; });
    assert('  the crews dialog says the saved crews have not loaded (not "no saved crews yet")',
      /saved crews have not loaded/.test(dlg) && !/No saved crews yet/.test(dlg), dlg.slice(0, 300));
    const copy0 = await localCopy(T.page);
    assert('  this browser\'s copy is not written over with an empty list: its bookings, times and crews are all there, still unsaved',
      copy0 && copy0.synced === false && same(idsOf(copy0), idsOf(COPY)) && same(timesOf(copy0), timesOf(COPY)) && same(crewIdsOf(copy0), crewIdsOf(COPY)),
      JSON.stringify(copy0 && { synced: copy0.synced, ids: idsOf(copy0), crews: crewIdsOf(copy0) }));

    // The ordinary add, on each.
    const aId = await addBooking(T.page, EMPS[13], 'j1', D0);
    await addCrew(T.page, 'Crew X', [EMPS[1], EMPS[2]]);
    await sleep(2600);
    assert('a booking and a crew added: nothing of either list is sent',
      puts(T.log, ASSIGN).length === 0 && puts(T.log, CREWS).length === 0,
      JSON.stringify(T.log.filter(e => e.m === 'PUT').map(e => [e.key, e.status, e.key === ASSIGN ? idsOf(e.value).length : crewIdsOf(e.value).length])));
    assert('  the stored bookings and site times are as they were', same(idsOf(await getKey(ASSIGN)), idsOf(A_STORED))
      && same(timesOf(await getKey(ASSIGN)), timesOf(A_STORED)), JSON.stringify(idsOf(await getKey(ASSIGN))) + ' ' + timesOf(await getKey(ASSIGN)).length);
    assert('  and so are the stored crews', crewsText(await getKey(CREWS)) === crewsText(C_STORED), crewsText(await getKey(CREWS)).slice(0, 300));
    assert('  the page says the booking waits for the saved bookings to load',
      T.toasts.some(s => /saved bookings have not loaded/.test(s) && /saved once they load/.test(s)), JSON.stringify(T.toasts));
    assert('  and that the crew was not saved, and why', T.toasts.some(s => /saved crews have not loaded/.test(s) && /not saved/.test(s)), JSON.stringify(T.toasts));
    assert('  the crew is still in its editor, to save once they have loaded',
      await T.page.evaluate(() => !!state.crewEdit && state.crewEdit.name === 'Crew X' && state.crewEdit.members.length === 2));
    const copy1 = await localCopy(T.page);
    assert('  the booking is kept in this browser\'s copy beside what it held',
      copy1 && copy1.synced === false && same(idsOf(copy1), idsOf(COPY).concat([aId]).sort()) && same(crewIdsOf(copy1), crewIdsOf(COPY)),
      JSON.stringify(copy1 && { synced: copy1.synced, ids: idsOf(copy1), crews: crewIdsOf(copy1) }));
    await setVisibility(T.page, 'hidden');
    await sleep(700);
    assert('the tab hidden: no save is sent blind for a list it has not read', puts(T.log, ASSIGN).length === 0 && puts(T.log, CREWS).length === 0,
      JSON.stringify(puts(T.log, ASSIGN).concat(puts(T.log, CREWS)).map(e => [e.key, e.status])));
    await setVisibility(T.page, 'visible');
    await sleep(500);

    // ── b) Read again: the same changes save over what is stored ─────────────
    console.log('\n[once each list has been read, the same change saves over what is stored]');
    T.ctl.failReads.delete(CREWS);
    await until(async () => (await pageCrewIds(T.page)).length === 12, 20000);
    assert('the saved crews are read again by the page itself, and shown', same(await pageCrewIds(T.page), crewIdsOf(C_STORED)),
      JSON.stringify(await pageCrewIds(T.page)));
    await T.page.evaluate(() => { if (state.crewEdit) saveCrewEdit(); });
    await until(async () => crewIdsOf(await getKey(CREWS)).length === 13, 8000);
    const cSaved = await getKey(CREWS);
    assert('  Save crew again: it is saved beside the 12 stored, the bookings still unread holding it up no longer', crewIdsOf(cSaved).length === 13
      && crewIdsOf(C_STORED).every(id => crewIdsOf(cSaved).includes(id)) && (cSaved.crews || []).some(c => c.name === 'Crew X'), crewsText(cSaved).slice(0, 400));
    T.ctl.failReads.delete(ASSIGN);
    await T.page.evaluate(() => window.dispatchEvent(new Event('online')));
    const wantB = idsOf(A_STORED).concat(['held1', aId]).sort();
    await until(async () => same(idsOf(await getKey(ASSIGN)), wantB), 10000);
    const bSaved = await getKey(ASSIGN);
    assert('the bookings read, the booking saves: every stored booking and site time kept, and the one left unsaved last visit',
      same(idsOf(bSaved), wantB) && same(timesOf(bSaved), timesOf(A_STORED)), JSON.stringify(idsOf(bSaved)) + ' ' + timesOf(bSaved).length);
    const bPuts = puts(T.log, ASSIGN);
    assert('  the save names the read it follows', bPuts.length >= 1 && bPuts.every(e => e.base && e.status === 200),
      JSON.stringify(bPuts.map(e => [e.status, e.base])));
    assert('  the page says they have loaded', T.toasts.some(s => /saved bookings have loaded/.test(s)), JSON.stringify(T.toasts.slice(-4)));
    await until(async () => (await statusOf(T.page)).text === '✓ Saved', 4000);
    assert('  and the status line is back to Saved', (await statusOf(T.page)).text === '✓ Saved', JSON.stringify(await statusOf(T.page)));
    const copy2 = await localCopy(T.page);
    assert('  this browser\'s copy is the stored lists, saved', copy2 && copy2.synced === true && same(idsOf(copy2), wantB)
      && crewIdsOf(copy2).length === 13, JSON.stringify(copy2 && { synced: copy2.synced, n: idsOf(copy2).length, crews: crewIdsOf(copy2).length }));
    await done();

    // ── c) A deliberate change that drops most of the bookings is saved ─────
    console.log('\n[a deliberate change that drops most of the bookings is saved]');
    // Clear on a cell of sixteen, six bookings elsewhere: 22 stored, 6 kept.
    const cell = Array.from({ length: 16 }, (_, i) => [D0, bk('cl' + (i + 1), EMPS[i], 'j1')]);
    const others = Array.from({ length: 6 }, (_, i) => [[D1, D2, D3][i % 3], bk('ot' + (i + 1), EMPS[16 + i], 'j2')]);
    const CLEAR_STORED = { version: 1, assignments: plan(cell.concat(others)), siteTimes: {} };
    await putKey(ASSIGN, CLEAR_STORED);
    await putKey(CREWS, { version: 1, crews: crewsN(3) });
    T = await openPage('sched');
    await T.page.evaluate(d => { openAssignJob('turf', 'j1', '', d); clearCell(); closeAssign(); }, D0);
    await until(async () => idsOf(await getKey(ASSIGN)).length === 6, 8000);
    const cleared = await getKey(ASSIGN);
    const clearPut = puts(T.log, ASSIGN).slice(-1)[0];
    assert('Clear on a cell of 16: saved, the 6 bookings elsewhere kept', same(idsOf(cleared), others.map(o => o[1].id).sort()), JSON.stringify(idsOf(cleared)));
    assert('  the save names the read it follows, and is taken', !!(clearPut && clearPut.base && clearPut.status === 200 && !clearPut.force),
      JSON.stringify(clearPut && [clearPut.status, clearPut.base, clearPut.force]));
    assert('  without that read time the server would refuse it', wouldRefuse(ASSIGN, CLEAR_STORED, cleared), WG ? 'not refused' : 'this build has no such rule');
    await done();

    // Nothing stored at all: a read that found nothing is a list read.
    await dropKey(ASSIGN);
    await dropKey(CREWS);
    T = await openPage('sched');
    const stE = await statusOf(T.page);
    assert('nothing stored: the lists count as read — Saved, not Not loaded', stE.text === '✓ Saved', JSON.stringify(stE));
    const w0 = [];
    for (let i = 0; i < 10; i++) w0.push(await addBooking(T.page, EMPS[i], 'j1', D0));
    await until(async () => idsOf(await getKey(ASSIGN)).length === 10, 8000);
    const firstPut = puts(T.log, ASSIGN)[0];
    assert('  ten bookings made are saved; the first save names no read time, there being nothing stored',
      same(idsOf(await getKey(ASSIGN)), w0.slice().sort()) && !!firstPut && firstPut.base == null && firstPut.status === 200,
      JSON.stringify(firstPut && [firstPut.status, firstPut.base]) + ' ' + idsOf(await getKey(ASSIGN)).length);
    // Copy week, twice, and Undo twice: 30 stored, 10 kept.
    await T.page.evaluate(() => copyWeekForward());
    await until(async () => idsOf(await getKey(ASSIGN)).length === 20, 8000);
    await T.page.evaluate(() => copyWeekForward());
    await until(async () => idsOf(await getKey(ASSIGN)).length === 30, 8000);
    const s30 = await getKey(ASSIGN);
    assert('  Copy week twice: 30 saved', idsOf(s30).length === 30, idsOf(s30).length);
    const n30 = puts(T.log, ASSIGN).length;
    await T.page.evaluate(() => { undo(); undo(); });
    await until(async () => idsOf(await getKey(ASSIGN)).length === 10, 8000);
    const s10 = await getKey(ASSIGN);
    const undoPut = puts(T.log, ASSIGN).slice(n30).slice(-1)[0];
    assert('Undo twice after Copy week: saved, back to the ten', same(idsOf(s10), w0.slice().sort()), JSON.stringify(idsOf(s10)));
    assert('  the save names the read it follows, and is taken', !!(undoPut && undoPut.base && undoPut.status === 200 && !undoPut.force),
      JSON.stringify(undoPut && [undoPut.status, undoPut.base, undoPut.force]));
    assert('  without that read time the server would refuse it', wouldRefuse(ASSIGN, s30, s10), WG ? 'not refused' : 'this build has no such rule');
    await done();

    // A plan from the sub-code days: eight men, each on three sub-codes of one
    // job — 24 rows, tidied at open to the 8 bookings they are.
    const subs = [];
    for (let i = 0; i < 8; i++) ['Install', 'Prep', 'Base'].forEach((s, k) => subs.push([D0, bk('sc' + i + k, EMPS[i], 'j2', { costCode: 'Turf', subCode: s })]));
    const DEDUPE_STORED = { version: 1, assignments: plan(subs), siteTimes: {} };
    await putKey(ASSIGN, DEDUPE_STORED);
    T = await openPage('sched');
    await until(async () => idsOf(await getKey(ASSIGN)).length === 8, 8000);
    const tidied = await getKey(ASSIGN);
    const tidyPut = puts(T.log, ASSIGN).slice(-1)[0];
    assert('a sub-code plan of 24 rows is tidied at open and saved: one booking for each of the 8 men',
      idsOf(tidied).length === 8 && new Set(flat(tidied).map(x => x.resource)).size === 8 && flat(tidied).every(x => !('subCode' in x)),
      JSON.stringify(flat(tidied).map(x => [x.id, x.resource, x.subCode])));
    assert('  the save names the read it follows, and is taken', !!(tidyPut && tidyPut.base && tidyPut.status === 200 && !tidyPut.force),
      JSON.stringify(tidyPut && [tidyPut.status, tidyPut.base, tidyPut.force]));
    assert('  without that read time the server would refuse it', wouldRefuse(ASSIGN, DEDUPE_STORED, tidied), WG ? 'not refused' : 'this build has no such rule');
    await done();

    // ── d) A save the server refuses as a wipe ───────────────────────────────
    console.log('\n[a save refused as a wipe: the reason shown, not sent again, the stored list shown]');
    // Two crews read; ten more saved since by another scheduler; one added here.
    await putKey(ASSIGN, A_STORED);
    await putKey(CREWS, { version: 1, crews: crewsN(2) });
    T = await openPage('sched');
    const C12 = { version: 1, crews: crewsN(12) };
    await putKey(CREWS, C12);
    await addCrew(T.page, 'Crew Y', [EMPS[3]]);
    await until(async () => puts(T.log, CREWS).some(e => e.status), 8000);
    const refused = puts(T.log, CREWS)[0];
    const detail = (refused && refused.res && refused.res.detail) || '(no reason given)';
    assert('2 crews read, 10 more stored since, one added: the save is refused',
      !!(refused && refused.status === 409 && refused.res && refused.res.error === 'Reload'), JSON.stringify(refused && [refused.status, refused.res]));
    await sleep(300);
    assert('  the page shows the server\'s reason as it stands', T.toasts.includes(detail), JSON.stringify(T.toasts.slice(-3)));
    const stR = await statusOf(T.page);
    assert('  the status line says Not saved, and why', stR.text === '⚠ Not saved' && stR.title === detail, JSON.stringify(stR));
    assert('  it never says the change was kept', !T.toasts.some(s => /kept locally|kept here/i.test(s)) && !/kept/i.test(stR.title), JSON.stringify(T.toasts));
    await until(async () => same(await pageCrewIds(T.page), crewIdsOf(C12)), 6000);
    assert('  the crews are read again: the page holds the 12 stored', same(await pageCrewIds(T.page), crewIdsOf(C12)), JSON.stringify(await pageCrewIds(T.page)));
    assert('  and the crews dialog lists them', await T.page.evaluate(() => document.querySelectorAll('#crewsOverlay .cur-asn').length) === 12,
      await T.page.evaluate(() => (document.getElementById('crewsOverlay') || {}).textContent || 'no dialog'));
    await sleep(5500);
    assert('  it is not sent again', puts(T.log, CREWS).length === 1, JSON.stringify(puts(T.log, CREWS).map(e => e.status)));
    assert('  the stored crews are the 12, the refused one not among them', crewsText(await getKey(CREWS)) === crewsText(C12), crewsText(await getKey(CREWS)).slice(0, 300));
    let mark = T.log.length;
    await T.page.reload();
    await boardUp(T.page);
    await sleep(2500);
    assert('  reloaded, nothing is sent from this browser\'s copy, and the page shows the 12',
      puts(T.log.slice(mark), CREWS).length === 0 && same(await pageCrewIds(T.page), crewIdsOf(C12)),
      JSON.stringify(puts(T.log.slice(mark), CREWS).map(e => [e.status, crewIdsOf(e.value).length])) + ' ' + (await pageCrewIds(T.page)).length);
    await done();

    // The same as the tab is hidden: the save sent blind, with no read first.
    await putKey(CREWS, { version: 1, crews: crewsN(2) });
    T = await openPage('sched');
    await putKey(CREWS, C12);
    await addCrew(T.page, 'Crew Z', [EMPS[4]], true);
    await until(async () => puts(T.log, CREWS).some(e => e.status), 8000);
    const kc = puts(T.log, CREWS)[0];
    assert('a crew added and the tab hidden at once: the save sent blind is refused',
      !!(kc && kc.status === 409 && kc.res && kc.res.error === 'Reload'), JSON.stringify(kc && [kc.status, kc.res]));
    await sleep(300);
    assert('  the page shows the server\'s reason as it stands', !!(kc && kc.res && T.toasts.includes(kc.res.detail)), JSON.stringify(T.toasts.slice(-3)));
    await until(async () => same(await pageCrewIds(T.page), crewIdsOf(C12)), 6000);
    assert('  the crews are read again: the page holds the 12 stored', same(await pageCrewIds(T.page), crewIdsOf(C12)), JSON.stringify(await pageCrewIds(T.page)));
    await setVisibility(T.page, 'visible');
    await sleep(2500);
    assert('  the tab back, it is not sent again; the 12 stored as they were',
      puts(T.log, CREWS).length === 1 && crewsText(await getKey(CREWS)) === crewsText(C12), JSON.stringify(puts(T.log, CREWS).map(e => e.status)));
    await done();

    // Bookings: two read, 25 more saved since, one added, the tab hidden. The
    // page is still open, so the booking is not dropped: it goes in an
    // ordinary save, which reads first, merges and names the read it follows.
    const two = [[D0, bk('k1', EMPS[0], 'j1')], [D0, bk('k2', EMPS[1], 'j1')]];
    await putKey(ASSIGN, { version: 1, assignments: plan(two), siteTimes: {} });
    await putKey(CREWS, { version: 1, crews: crewsN(3) });
    T = await openPage('sched');
    const more = [];
    for (let d = 1; d <= 5; d++) for (let k = 0; k < 5; k++) more.push([day(d), bk('m' + d + k, EMPS[(d * 5 + k) % EMPS.length], ['j1', 'j2', 'j3'][k % 3])]);
    const S27 = { version: 1, assignments: plan(two.concat(more)), siteTimes: {} };
    await putKey(ASSIGN, S27);
    const rId = await addBooking(T.page, EMPS[23], 'j3', D0, true);
    await until(async () => puts(T.log, ASSIGN).some(e => e.status), 8000);
    const kb = puts(T.log, ASSIGN)[0];
    assert('2 bookings read, 25 more stored since, one added and the tab hidden: the save sent blind is refused',
      !!(kb && kb.status === 409 && kb.base == null && kb.res && kb.res.error === 'Reload'), JSON.stringify(kb && [kb.status, kb.base, kb.res]));
    const want28 = idsOf(S27).concat([rId]).sort();
    await until(async () => same(idsOf(await getKey(ASSIGN)), want28), 8000);
    const kn = puts(T.log, ASSIGN).slice(1);
    assert('  the booking is not dropped: an ordinary save follows, naming the read it follows, and it is saved beside the 27 stored',
      same(idsOf(await getKey(ASSIGN)), want28) && kn.length === 1 && kn[0].status === 200 && !!kn[0].base,
      JSON.stringify(puts(T.log, ASSIGN).map(e => [e.status, !!e.base])) + ' ' + idsOf(await getKey(ASSIGN)).length);
    await until(async () => same(await pageIds(T.page), want28), 4000);
    assert('  the board holds the 28 stored', same(await pageIds(T.page), want28), (await pageIds(T.page)).length);
    assert('  and the refusal is not shown: nothing was lost, and nothing is wrong with the board',
      !(kb && kb.res && T.toasts.includes(kb.res.detail)) && !T.statuses.some(s => /Not saved/.test(s)), JSON.stringify(T.toasts.slice(-3)));
    await setVisibility(T.page, 'visible');
    await sleep(2500);
    assert('  the tab back, nothing more is sent; the 28 stored as they were',
      puts(T.log, ASSIGN).length === 2 && same(idsOf(await getKey(ASSIGN)), want28), JSON.stringify(puts(T.log, ASSIGN).map(e => e.status)));
    const copy3 = await localCopy(T.page);
    assert('  this browser\'s copy is saved, and holds the booking', !!copy3 && copy3.synced === true && idsOf(copy3).includes(rId),
      JSON.stringify(copy3 && { synced: copy3.synced, n: idsOf(copy3).length, has: idsOf(copy3).includes(rId) }));
    mark = T.log.length;
    await T.page.reload();
    await boardUp(T.page);
    await sleep(2500);
    assert('  reloaded, nothing is sent, and the board holds the 28',
      puts(T.log.slice(mark), ASSIGN).length === 0 && same(await pageIds(T.page), want28),
      JSON.stringify(puts(T.log.slice(mark), ASSIGN).map(e => [e.status, idsOf(e.value).length])) + ' ' + (await pageIds(T.page)).length);
    await done();

    // ── e) With the lists loaded, the ordinary changes save as before ────────
    console.log('\n[with the lists loaded, the ordinary changes save as before]');
    const eList = Array.from({ length: 5 }, (_, i) => [[D0, D1][i % 2], bk('e' + (i + 1), EMPS[i], ['j1', 'j2', 'j3'][i % 3])]);
    const E_STORED = { version: 1, assignments: plan(eList), siteTimes: { [D0]: { 'turf::j1': '06:30' }, [D1]: { 'turf::j2': '07:00' } } };
    const C3 = { version: 1, crews: crewsN(3) };
    await putKey(ASSIGN, E_STORED);
    await putKey(CREWS, C3);
    T = await openPage('sched');
    const eId = await addBooking(T.page, EMPS[10], 'j2', D0);
    await until(async () => idsOf(await getKey(ASSIGN)).includes(eId), 8000);
    assert('a booking added is saved beside the stored ones', same(idsOf(await getKey(ASSIGN)), idsOf(E_STORED).concat([eId]).sort()), JSON.stringify(idsOf(await getKey(ASSIGN))));
    await T.page.evaluate(([d, id]) => toggleHalf(d, id), [D0, eId]);
    await until(async () => flat(await getKey(ASSIGN)).some(x => x.id === eId && x.half === true), 8000);
    assert('  made a half day, saved', flat(await getKey(ASSIGN)).some(x => x.id === eId && x.half === true));
    await T.page.evaluate(d => setJobTime('site', 'turf', 'j2', '07:15', [d]), D0);
    await until(async () => timesOf(await getKey(ASSIGN)).includes(D0 + ' turf::j2 07:15'), 8000);
    assert('  a site time set, saved beside the stored ones', same(timesOf(await getKey(ASSIGN)), timesOf(E_STORED).concat([D0 + ' turf::j2 07:15']).sort()),
      JSON.stringify(timesOf(await getKey(ASSIGN))));
    await T.page.evaluate(([d, id]) => removeAssignment(d, id), [D0, eId]);
    await until(async () => !idsOf(await getKey(ASSIGN)).includes(eId), 8000);
    assert('  the booking removed, saved: the stored bookings all still there', same(idsOf(await getKey(ASSIGN)), idsOf(E_STORED)), JSON.stringify(idsOf(await getKey(ASSIGN))));
    const hId = await addBooking(T.page, EMPS[11], 'j3', D1, true);
    await until(async () => idsOf(await getKey(ASSIGN)).includes(hId), 8000);
    const hSaved = idsOf(await getKey(ASSIGN));
    assert('a booking added as the tab is hidden goes at once, and is saved', hSaved.includes(hId)
      && idsOf(E_STORED).every(id => hSaved.includes(id)), JSON.stringify(puts(T.log, ASSIGN).slice(-1).map(e => [e.status, e.base])));
    await setVisibility(T.page, 'visible');
    await until(async () => (await statusOf(T.page)).text === '✓ Saved', 6000);
    assert('  the tab back, the page says Saved', (await statusOf(T.page)).text === '✓ Saved', JSON.stringify(await statusOf(T.page)));
    assert('each save of the bookings is taken; those made with the tab open name the read they follow',
      puts(T.log, ASSIGN).every(e => e.status === 200) && puts(T.log, ASSIGN).filter(e => e.base).length >= 4,
      JSON.stringify(puts(T.log, ASSIGN).map(e => [e.status, !!e.base])));
    await addCrew(T.page, 'Crew E', [EMPS[5], EMPS[6]]);
    await until(async () => crewIdsOf(await getKey(CREWS)).length === 4, 8000);
    const cAdded = await getKey(CREWS);
    const cE = ((cAdded && cAdded.crews) || []).find(c => c.name === 'Crew E');
    assert('a crew added is saved beside the stored ones', !!cE && crewIdsOf(cAdded).length === 4
      && crewIdsOf(C3).every(id => crewIdsOf(cAdded).includes(id)), crewsText(cAdded));
    const cEId = cE && cE.id;
    await T.page.evaluate(([id, name]) => { editCrew(id); document.getElementById('crewName').value = name; onCrewName(); saveCrewEdit(); }, [cEId, 'Crew E renamed']);
    await until(async () => ((await getKey(CREWS)).crews || []).some(c => c.id === cEId && c.name === 'Crew E renamed'), 8000);
    assert('  renamed, saved', ((await getKey(CREWS)).crews || []).some(c => c.id === cEId && c.name === 'Crew E renamed'), crewsText(await getKey(CREWS)));
    await T.page.evaluate(id => deleteCrew(id), cEId);
    await until(async () => crewIdsOf(await getKey(CREWS)).length === 3, 8000);
    assert('  deleted, saved: the three stored crews as they were', crewsText(await getKey(CREWS)) === crewsText(C3), crewsText(await getKey(CREWS)));
    assert('  each save of the crews is taken', puts(T.log, CREWS).length >= 3 && puts(T.log, CREWS).every(e => e.status === 200),
      JSON.stringify(puts(T.log, CREWS).map(e => e.status)));
    await until(async () => (await statusOf(T.page)).text === '✓ Saved', 4000);
    assert('the status line says Saved, and no save error was shown for any of it',
      (await statusOf(T.page)).text === '✓ Saved' && !T.toasts.some(s => SCARY.test(s)) && !T.statuses.some(s => /⚠/.test(s)),
      JSON.stringify({ status: await statusOf(T.page), toasts: T.toasts.filter(s => SCARY.test(s)), statuses: T.statuses }));

    // ⟳ Refresh, with the bookings' read failing: the board is not emptied.
    console.log('\n[⟳ Refresh when the bookings cannot be read]');
    const shown = await pageIds(T.page);
    T.ctl.failReads.add(ASSIGN);
    let tmark = T.toasts.length;
    await T.page.evaluate(() => closeCrews());
    await T.page.click('#refreshBtn', { timeout: 5000 });
    await until(async () => T.toasts.slice(tmark).length > 0, 5000);
    await sleep(300);
    assert('the board is left as it was, and the page says the refresh failed',
      shown.length >= 6 && same(await pageIds(T.page), shown) && T.toasts.slice(tmark).some(s => /Refresh failed/.test(s) && /could not be read/.test(s)),
      JSON.stringify({ was: shown.length, now: (await pageIds(T.page)).length, toasts: T.toasts.slice(tmark) }));
    const copyR = await localCopy(T.page);
    assert('  this browser\'s copy still holds them', !!copyR && same(idsOf(copyR), shown), JSON.stringify(copyR && idsOf(copyR)));
    T.ctl.failReads.delete(ASSIGN);

    // ── f) Another save between the read and the save; one the server could not check
    console.log('\n[another scheduler saves between this page\'s read and its save]');
    T.ctl.beforePut[ASSIGN] = async () => {
      const v = await getKey(ASSIGN);
      (v.assignments[D2] = v.assignments[D2] || []).push(bk('peer1', EMPS[22], 'j3'));
      await putKey(ASSIGN, v);
    };
    mark = T.log.length;
    tmark = T.toasts.length; const smark = T.statuses.length;
    const before = idsOf(await getKey(ASSIGN));
    const cId = await addBooking(T.page, EMPS[12], 'j1', D1);
    await until(async () => { const s = idsOf(await getKey(ASSIGN)); return s.includes(cId) && s.includes('peer1'); }, 8000);
    const cp = puts(T.log.slice(mark), ASSIGN);
    assert('the save is answered Conflict, and goes again at once, reading first',
      cp.map(e => e.status).join(' ') === '409 200' && cp[0].res && cp[0].res.error === 'Conflict' && cp[1].at - cp[0].done < 2000
      && T.log.slice(mark).some(e => e.m === 'GET' && e.key === ASSIGN && e.at > cp[0].done && e.at < cp[1].at),
      JSON.stringify(cp.map(e => [e.status, e.res && e.res.error, e.at - (cp[0].done || 0)])));
    const after = idsOf(await getKey(ASSIGN));
    assert('  both are stored, the booking added here and the one saved meanwhile, and every other',
      after.includes(cId) && after.includes('peer1') && before.every(id => after.includes(id)), JSON.stringify(after));
    await until(async () => (await statusOf(T.page)).text === '✓ Saved', 4000);
    assert('  and no error is shown for it', !T.toasts.slice(tmark).some(s => SCARY.test(s)) && !T.statuses.slice(smark).some(s => /⚠/.test(s)),
      JSON.stringify({ toasts: T.toasts.slice(tmark), statuses: T.statuses.slice(smark) }));

    console.log('\n[a save the server could not check]');
    T.ctl.putReply[ASSIGN] = [{ status: 503, body: { error: 'Unavailable', detail: UNAVAILABLE } }];
    mark = T.log.length; tmark = T.toasts.length;
    const uId = await addBooking(T.page, EMPS[14], 'j1', D2);
    await until(async () => idsOf(await getKey(ASSIGN)).includes(uId), 12000);
    const up = puts(T.log.slice(mark), ASSIGN);
    assert('answered 503 Unavailable: the page shows the server\'s words', T.toasts.slice(tmark).some(s => s.includes(UNAVAILABLE)), JSON.stringify(T.toasts.slice(tmark)));
    assert('  and tries it again, and it is saved', up.map(e => e.status).join(' ') === '503 200' && idsOf(await getKey(ASSIGN)).includes(uId),
      JSON.stringify(up.map(e => e.status)));
    await done();

    console.log('\n[throughout]');
    assert('no save was forced (?force=1)', ALL.every(e => !e.force), JSON.stringify(ALL.filter(e => e.force).map(e => [e.m, e.key])));
    assert('no page errors', pageErrors.length === 0, pageErrors.join(' | '));
  } finally {
    if (T) await T.close().catch(() => {});
    await cleanUp().catch(() => {});
    await browser.close().catch(() => {});
    server.close();
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
