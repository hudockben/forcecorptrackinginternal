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
 *     tab is shown, the crews once each time;
 *   - the tab hidden while the bookings are being read (by a save, or by
 *     ⟳ Refresh) sends no save of them without that read. Sent anyway, and
 *     stored after the server had answered the read, this page's own board
 *     was taken for another scheduler's change: their bookings were dropped,
 *     one they took off came back, and the page said Saved. The save that
 *     read goes in its place: as a keepalive where it fits beside the page's
 *     other keepalives on their way (the browser allows 64 KB in all), as an
 *     ordinary request where it does not, and never sent twice — one whose
 *     connection failed may have been stored, and is read for before it goes
 *     again. Hidden at any other moment, the tab sends what it did before;
 *   - the tab closed while a save is reading the bookings: the page will never
 *     take that read in, and the board goes as it closes. Held back for the
 *     read, the change made just before was lost: the next visit showed it
 *     undone, and said Saved. Hidden while a read is on its way, with the
 *     page's timers stopped (a phone): once the read is over, taken in or
 *     failed, the change is saved at once, reading first. Left for the tab to
 *     be shown, the change waited unsent; sent without a read where the read
 *     failed, it undid what another scheduler saved while the read was out;
 *   - two saves sent as the tab hides, landing out of order: the page does not
 *     say Saved while the older one can still land over the newer, and the
 *     next ordinary save sends what it put back (bookings and crews);
 *   - a save stored whose answer was lost: the save sent again tells nobody
 *     another scheduler's changes were merged, and a real merge still says so.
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

// Requests the page sends as it closes pass none of its routes (page.route):
// they come to the test's server, which answers them with the real handlers
// and keeps them here.
const DIRECT = [];
function directApi(rq, res, raw) {
  const url = new URL(rq.url, 'http://x'), p = url.pathname, q = Object.fromEntries(url.searchParams);
  let body = {};
  try { body = raw ? JSON.parse(raw) : {}; } catch { body = {}; }
  let handler = null, query = q;
  if (p.startsWith('/api/data/')) { handler = H.data; query = { ...q, key: decodeURIComponent(p.slice('/api/data/'.length)) }; }
  else if (p === '/api/scheduler/board') handler = H.board;
  else if (p === '/api/scheduler/trucking') handler = H.truck;
  const e = { m: rq.method, key: query.key || p, at: Date.now(), base: body.baseUpdatedAt, value: body.value };
  DIRECT.push(e);
  const send = (status, o) => { e.status = status; e.res = o; res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (!handler) return send(200, {});
  const vres = { statusCode: 200, setHeader() {}, status(c) { this.statusCode = c; return this; },
    json(o) { send(this.statusCode, o); return this; }, end() { send(this.statusCode, null); return this; } };
  Promise.resolve(handler({ method: rq.method, query, headers: Object.assign({}, rq.headers), body }, vres)).catch(err => send(500, { error: err.message }));
}
const server = http.createServer((rq, res) => {
  if (rq.url.startsWith('/api/')) { let raw = ''; rq.on('data', c => { raw += c; }); rq.on('end', () => directApi(rq, res, raw)); return; }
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
// `opts.answered`: run once the server has answered, before the answer goes
// back. `opts.hold`: the answer is held this long on its way back.
// `opts.dropAnswer`: it never arrives (the connection drops).
function viaHandler(handler, route, query, headers, opts) {
  const how = opts || {};
  const rq = route.request();
  let body = {};
  try { body = rq.postData() ? JSON.parse(rq.postData()) : {}; } catch { body = {}; }
  return new Promise(resolve => {
    const vreq = { method: rq.method(), query, headers, body };
    const vres = { statusCode: 200, setHeader() {}, status(c) { this.statusCode = c; return this; },
      json(o) { resolve({ status: this.statusCode, body: o }); return this; }, end() { resolve({ status: this.statusCode, body: null }); return this; } };
    Promise.resolve(handler(vreq, vres)).catch(err => resolve({ status: 500, body: { error: err.message } }));
  }).then(async out => {
    if (how.answered) await how.answered(out);
    if (how.hold) await sleep(how.hold);
    if (how.dropAnswer) route.abort('connectionreset').catch(() => {});
    else route.fulfill({ status: out.status, contentType: 'application/json', body: JSON.stringify(out.body) }).catch(() => {});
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
 * it reaches the server. `ctl.putGate[key]`: a list of functions, one per
 * save of it in turn; each save waits for its function's promise before it
 * reaches the server. `ctl.readHold[key]`: the next read of it is answered by
 * the server, and that answer held this long on its way back (`e.answered`
 * is when the server answered). `ctl.dropAnswer[key]`: the next save of it is
 * stored, and its answer lost on the way back. `ctl.dropRead[key]`: the next
 * read of it is answered by the server, and that answer lost on its way back
 * (after `ctl.afterRead` and any hold). `ctl.afterRead[key]`,
 * `ctl.afterSave[key]`: run once the server has answered the next read (save)
 * of it, before the answer goes back. `opts.ctx`: a browser context of an
 * earlier visit, with this browser's copy in it. `opts.clock`: the page's
 * clock starts at this time, and is moved on by the test.
 */
async function openPage(who, opts = {}) {
  const ctx = opts.ctx || await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'en-US' });
  const page = await ctx.newPage();
  const errors = [], log = [], toasts = [], statuses = [];
  const ctl = { failReads: new Set(opts.failReads || []), putReply: {}, putDelay: {}, beforePut: {}, putGate: {},
                readHold: {}, dropAnswer: {}, dropRead: {}, afterRead: {}, afterSave: {}, closed: false };
  const take = (o, key) => { const v = o[key]; delete o[key]; return v; };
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
        const gate = ctl.putGate[key] && ctl.putGate[key].shift();
        if (gate) { e.gated = true; await gate(e); }
        if (ctl.putDelay[key]) { const ms = ctl.putDelay[key]; delete ctl.putDelay[key]; e.held = ms; await sleep(ms); }
        if (ctl.beforePut[key]) { const f = ctl.beforePut[key]; delete ctl.beforePut[key]; await f(e); }
      }
      const hold = m === 'GET' ? take(ctl.readHold, key) : 0;
      const dropAnswer = !!take(m === 'GET' ? ctl.dropRead : ctl.dropAnswer, key);
      const after = take(m === 'GET' ? ctl.afterRead : ctl.afterSave, key);
      if (hold) e.hold = hold;
      const out = await viaHandler(H.data, route, { ...q, key }, headers, { hold, dropAnswer,
        answered: async () => { e.answered = Date.now(); if (after) await after(e); } });
      e.status = dropAnswer ? 'lost' : out.status; e.res = out.body; e.done = Date.now();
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
// Every save the page hands the browser from now on, as it hands it: the key,
// whether as a keepalive, its size, and how it ended — the status it was
// answered with, or 'failed' where the browser gave no answer (it refused to
// send it, or the connection failed).
const recordPuts = page => page.evaluate(() => {
  const real = window.fetch;
  window.__puts = [];
  window.fetch = function (input, init) {
    if (!init || init.method !== 'PUT') return real.call(this, input, init);
    const e = { key: decodeURIComponent(String(input).replace(/^.*\/api\/data\//, '')), keepalive: !!init.keepalive, bytes: new Blob([init.body || '']).size };
    window.__puts.push(e);
    const p = real.call(this, input, init);
    p.then(r => { e.out = r.status; }, () => { e.out = 'failed'; });
    return p;
  };
});
const pagePuts = page => page.evaluate(() => window.__puts || []);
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

    // ── h) The tab hidden while the bookings are being read ─────────────────
    console.log('\n[the tab hidden while the bookings are being read]');
    // Another scheduler adds five men and takes one booking (q5) off, saved
    // after this page read the board: 28 stored.
    const peerFive = async () => {
      const v = await getKey(ASSIGN);
      for (let k = 0; k < 5; k++) (v.assignments[D4] = v.assignments[D4] || []).push(bk('peerF' + k, EMPS[26 + k], 'j2'));
      const q5d = Q24[4][0]; v.assignments[q5d] = v.assignments[q5d].filter(x => x.id !== 'q5');
      await putKey(ASSIGN, v);
    };
    const peerKept = ids => `${ids.length} stored; their five kept ${ids.filter(i => /^peerF/.test(i)).length}; q5 back ${ids.includes('q5')}`;
    // The next read of the bookings is answered by the server, and its answer
    // held 800 ms on its way back; the tab is hidden as soon as the server has
    // answered it, so always while the read is on its way, however slow the
    // machine running this is.
    let hiddenAt = 0;
    const hideOnRead = () => {
      hiddenAt = 0;
      T.ctl.readHold[ASSIGN] = 800;
      T.ctl.afterRead[ASSIGN] = async () => { await setVisibility(T.page, 'hidden'); hiddenAt = Date.now(); };
    };
    const readHeld = () => until(() => hiddenAt > 0, 4000);
    for (const how of ['hidden', 'shown again']) {
      await fresh();
      await putKey(ASSIGN, S24);
      T = await openPage('sched');
      await recordPuts(T.page);
      await peerFive();
      const stored28 = await storedIds();
      // The save's read is answered by the server, and held on its way back;
      // the tab is hidden meanwhile.
      hideOnRead();
      const y = await addBooking(T.page, EMPS[31], 'j3', D2);
      const want = stored28.concat([y]).sort();
      await readHeld();
      if (how === 'shown again') { await sleep(200); await setVisibility(T.page, 'visible'); }
      await until(async () => same(await storedIds(), want), 8000);
      await saved(T.page);
      await sleep(1500);
      const pH = puts(T.log, ASSIGN), sH = await storedIds();
      if (how === 'hidden') {
        assert('the tab hidden while a save\'s read is on its way back: nothing goes without a read, and the save that read goes, naming it',
          pH.length === 1 && pH[0].status === 200 && !!pH[0].base, putsText(pH));
        assert('  another scheduler\'s five kept, the booking they took off stays off, and the booking added here is saved', same(sH, want), peerKept(sH));
        const kH = (await pagePuts(T.page)).filter(p => p.key === ASSIGN);
        assert('  it goes as a keepalive, the tab being hidden: once it has gone, the browser sends it on even if the tab is closed', kH.length === 1 && kH[0].keepalive && kH[0].out === 200, JSON.stringify(kH));
        assert('  the page says Saved', (await statusOf(T.page)).text === '✓ Saved', JSON.stringify(await statusOf(T.page)));
        await setVisibility(T.page, 'visible');
        await sleep(1500);
        assert('  the tab shown: the board shows the other scheduler\'s five, and is what is stored; nothing more is sent',
          same(await pageIds(T.page), want) && puts(T.log, ASSIGN).length === 1, peerKept(await pageIds(T.page)) + ' ' + putsText(puts(T.log, ASSIGN)));
      } else {
        assert('the tab hidden and shown again before the save\'s read is in: one save, naming the read it follows; nothing sent twice',
          pH.length === 1 && pH[0].status === 200 && !!pH[0].base, putsText(pH));
        assert('  another scheduler\'s five kept, the booking they took off stays off, and the booking added here is saved', same(sH, want), peerKept(sH));
        assert('  the board is what is stored, and the page says Saved', same(await pageIds(T.page), want) && (await statusOf(T.page)).text === '✓ Saved',
          peerKept(await pageIds(T.page)) + ' ' + JSON.stringify(await statusOf(T.page)));
      }
    }

    // ⟳ Refresh pressed with a change not saved yet; the tab hidden as soon as
    // the server has answered the refresh's read, its answer then held 800 ms.
    await fresh();
    await putKey(ASSIGN, S24);
    T = await openPage('sched');
    await peerFive();
    const stored28r = await storedIds();
    let atHide = null;
    T.ctl.readHold[ASSIGN] = 800;
    T.ctl.afterRead[ASSIGN] = async () => { atHide = { puts: puts(T.log, ASSIGN).length }; await setVisibility(T.page, 'hidden'); };
    const yR = await addBooking(T.page, EMPS[31], 'j3', D2);
    await T.page.evaluate(() => document.getElementById('refreshBtn').click());
    const wantR = stored28r.concat([yR]).sort();
    await until(async () => same(await storedIds(), wantR), 8000);
    await saved(T.page);
    await sleep(1000);
    const pRf = puts(T.log, ASSIGN), sRf = await storedIds();
    assert('⟳ Refresh pressed with a change not saved yet, the tab hidden while its read is on its way back: nothing goes without a read, and one save goes',
      !!atHide && atHide.puts === 0 && pRf.length === 1 && !!pRf[0].base && pRf[0].status === 200, JSON.stringify(atHide) + ' ' + putsText(pRf));
    assert('  another scheduler\'s five kept, the booking they took off stays off, and the change is saved', same(sRf, wantR), peerKept(sRf));
    assert('  the page says Saved, and its board is what is stored', (await statusOf(T.page)).text === '✓ Saved' && same(await pageIds(T.page), sRf),
      JSON.stringify(await statusOf(T.page)) + ' board: ' + peerKept(await pageIds(T.page)));

    // The save that read goes as a keepalive only where it fits: the browser
    // lets a page's keepalives on their way come to 64 KB, and refuses one
    // more unsent. The crews' save sent as the tab hid may be one of them.
    await fresh();
    const G200 = Array.from({ length: 200 }, (_, i) => [day(-41 + Math.floor(i / 5)), bk('g' + i, EMPS[i % 5], ['j1', 'j2', 'j3'][i % 3])]);
    await putKey(ASSIGN, { version: 1, assignments: plan(G200), siteTimes: {} });
    const bigCrews = Array.from({ length: 36 }, (_, i) => ({ id: 'c' + (i + 1), name: 'Crew ' + (i + 1),
      members: Array.from({ length: 40 }, (_, k) => ({ name: EMPS[(i + k) % EMPS.length], kind: 'emp' })) }));
    await putKey(CREWS, { version: 1, crews: bigCrews });
    T = await openPage('sched');
    await recordPuts(T.page);
    let releaseBig = null;
    T.ctl.putGate[CREWS] = [() => new Promise(r => { releaseBig = r; })];
    hideOnRead();
    await renameCrew(T.page, 'c3', 'Crew Three renamed');
    const yB = await addBooking(T.page, EMPS[31], 'j3', D2);
    await readHeld();
    await until(async () => (await storedIds()).includes(yB), 6000);
    await sleep(300);
    const kB = (await pagePuts(T.page)).filter(p => p.key === ASSIGN), kC = (await pagePuts(T.page)).filter(p => p.key === CREWS);
    assert('the crews\' save sent as the tab hid, about 48 KB, still on its way: the bookings\' save that read (about 27 KB) does not fit beside it, and goes once, as an ordinary request',
      kC.length >= 1 && kC[0].keepalive && kC[0].bytes > 40000 && kC[0].out === undefined && kB.length === 1 && kB[0].bytes > 20000
        && kB[0].bytes + kC[0].bytes > 65536 && !kB[0].keepalive && kB[0].out === 200 && puts(T.log, ASSIGN).every(e => !!e.base),
      JSON.stringify({ bookings: kB, crews: kC.map(p => [p.keepalive, p.bytes, p.out]) }));
    if (releaseBig) releaseBig();
    await until(async () => crewNames(await getKey(CREWS)).includes('c3:Crew Three renamed'), 6000);
    await saved(T.page);
    assert('  the booking and the new crew name are stored, and the page says Saved',
      (await storedIds()).length === 201 && crewNames(await getKey(CREWS)).includes('c3:Crew Three renamed') && (await statusOf(T.page)).text === '✓ Saved',
      (await storedIds()).length + ' ' + JSON.stringify(await statusOf(T.page)));

    // The save that read goes as a keepalive, is stored, and its answer is
    // lost. The page cannot tell that from one the browser would not send, so
    // it is not sent again at once (with its read time, it would be answered
    // Conflict, its own save taken for another scheduler's): the next save
    // reads first, finds it stored, and goes.
    await fresh();
    await putKey(ASSIGN, S24);
    T = await openPage('sched');
    await recordPuts(T.page);
    await peerFive();
    const stored28k = await storedIds();
    hideOnRead();
    T.ctl.dropAnswer[ASSIGN] = true;
    const yK = await addBooking(T.page, EMPS[31], 'j3', D2);
    const wantK = stored28k.concat([yK]).sort();
    await readHeld();
    await until(() => puts(T.log, ASSIGN).some(e => e.status === 200), 12000);
    await saved(T.page);
    await sleep(500);
    const pK = puts(T.log, ASSIGN), kK = (await pagePuts(T.page)).filter(p => p.key === ASSIGN);
    const readsBetween = pK.length === 2 ? gets(T.log, ASSIGN).filter(g => g.at > pK[0].at && g.at < pK[1].at).length : -1;
    assert('the save that read goes as a keepalive, is stored, and its answer is lost: not sent again at once; the next save reads first, and is taken',
      pK.map(e => e.status).join(' ') === 'lost 200' && pK.every(e => !!e.base) && kK.length === 2 && kK[0].keepalive && kK[0].out === 'failed'
        && readsBetween === 1 && same(await storedIds(), wantK), putsText(pK) + ' reads between ' + readsBetween + ' ' + JSON.stringify(kK));
    assert('  another scheduler\'s merge is told once, and the save stored meanwhile is not taken for theirs; the page says Saved',
      T.toasts.filter(s => MERGED.test(s)).length === 1 && (await statusOf(T.page)).text === '✓ Saved' && same(await pageIds(T.page), wantK),
      JSON.stringify(T.toasts) + ' ' + JSON.stringify(await statusOf(T.page)));

    // The tab hidden at any other moment sends what it did before.
    await fresh();
    await putKey(ASSIGN, S24);
    T = await openPage('sched');
    await recordPuts(T.page);
    const yA = await addBooking(T.page, EMPS[31], 'j3', D2, true);
    await until(async () => (await storedIds()).includes(yA), 6000);
    await sleep(500);
    let pO = puts(T.log, ASSIGN);
    assert('a booking added and the tab hidden before its save has started: a save goes as it hides, with no read first, as a keepalive (as before)',
      pO.length === 1 && pO[0].status === 200 && !pO[0].base && (await pagePuts(T.page)).filter(p => p.key === ASSIGN).every(p => p.keepalive), putsText(pO));
    await fresh();
    await putKey(ASSIGN, S24);
    T = await openPage('sched');
    T.ctl.putDelay[ASSIGN] = 1500;
    const yP = await addBooking(T.page, EMPS[31], 'j3', D2);
    await until(() => puts(T.log, ASSIGN).length >= 1, 4000);
    await sleep(200);
    await setVisibility(T.page, 'hidden');
    await until(() => puts(T.log, ASSIGN).some(e => !e.base && e.status === 200), 4000);
    pO = puts(T.log, ASSIGN);
    assert('the tab hidden while a save\'s PUT is on its way: a save goes as it hides, with no read first (as before)',
      pO.length === 2 && !!pO[0].base && !pO[1].base && pO[1].status === 200, putsText(pO));
    await until(async () => (await storedIds()).includes(yP) && (await statusOf(T.page)).text === '✓ Saved', 8000);
    assert('  the booking is stored, and the page says Saved', (await storedIds()).includes(yP) && (await statusOf(T.page)).text === '✓ Saved',
      putsText(puts(T.log, ASSIGN)) + ' ' + JSON.stringify(await statusOf(T.page)));
    await fresh();
    await putKey(ASSIGN, S24);
    T = await openPage('sched');
    T.ctl.putReply[ASSIGN] = [{ status: 500, body: { error: 'boom' } }];
    const yF = await addBooking(T.page, EMPS[31], 'j3', D2);
    await until(() => puts(T.log, ASSIGN).some(e => e.status === 500), 4000);
    await sleep(200);
    await setVisibility(T.page, 'hidden');
    await until(async () => (await storedIds()).includes(yF), 6000);
    pO = puts(T.log, ASSIGN);
    assert('a save that failed, waiting to go again, and the tab hidden: a save goes as it hides, with no read first (as before)',
      pO.length === 2 && pO[0].status === 500 && !pO[1].base && pO[1].status === 200, putsText(pO));

    // ── h2) The tab closed, or a read over with the tab hidden ─────────────
    console.log('\n[the tab closed, or a read over with the tab hidden, while the bookings are being read]');
    // A booking taken off, and the tab closed while that save's read is on its
    // way back (held 800 ms). The page never takes that read in, so the board
    // goes as it closes.
    {
      await fresh();
      await putKey(ASSIGN, S24);
      const ctxC = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'en-US' });
      open.push(ctxC);
      T = await openPage('sched', { ctx: ctxC });
      let readOut = false;
      T.ctl.readHold[ASSIGN] = 800;
      T.ctl.afterRead[ASSIGN] = async () => { readOut = true; };
      await T.page.evaluate(([d]) => removeAssignment(d, 'q3'), [Q24[2][0]]);
      await until(() => readOut, 4000);
      await sleep(150);
      const A = T, from = DIRECT.length;
      T = null;
      pageErrors.push(...A.errors);
      await A.page.close().catch(() => {});
      A.ctl.closed = true;
      await until(async () => !(await storedIds()).includes('q3'), 6000);
      await sleep(500);
      const atClose = DIRECT.slice(from).filter(e => e.m === 'PUT' && e.key === ASSIGN), sC = await storedIds();
      assert('a booking taken off, and the tab closed while that save\'s read is on its way back: the board goes as the page closes, and the booking is off the server',
        readOut && puts(A.log, ASSIGN).length === 0 && atClose.length === 1 && atClose[0].status === 200 && !sC.includes('q3') && sC.length === 23,
        `read out ${readOut}; puts while open ${putsText(puts(A.log, ASSIGN))}; at close ${JSON.stringify(atClose.map(e => [e.status, e.base ? 'base' : 'no base', idsOf(e.value).length]))}; ${sC.length} stored, q3 ${sC.includes('q3')}`);
      T = await openPage('sched', { ctx: ctxC });
      await sleep(2000);
      assert('  the next visit in the same browser: the booking stays off, nothing is put back, and the page says Saved',
        !(await pageIds(T.page)).includes('q3') && same(await storedIds(), sC) && !T.toasts.some(s => /Restored|restoring/.test(s)) && (await statusOf(T.page)).text === '✓ Saved',
        JSON.stringify(T.toasts) + ' ' + JSON.stringify(await statusOf(T.page)) + ' ' + (await storedIds()).length);
      await done();
    }

    // The tab hidden while a read of the bookings is on its way, the page's
    // timers stopped from then on (as a phone's are), and the tab shown again
    // later. `how`: 'refresh fails' — ⟳ Refresh pressed with a change not
    // saved yet, and its read failing; 'save read fails' — the save's own read
    // failing; 'refresh taken in' — ⟳ Refresh's read answered, bringing
    // another scheduler's change. Where the read fails, another scheduler
    // saves after the server has answered it: the page has not seen that.
    for (const how of ['refresh fails', 'save read fails', 'refresh taken in']) {
      await fresh();
      await putKey(ASSIGN, S24);
      const noonH = new Date(); noonH.setHours(12, 0, 0, 0);
      T = await openPage('sched', { clock: noonH });
      await recordPuts(T.page);
      if (how === 'refresh taken in') await peerFive();
      const before = await storedIds();
      let hidAt = 0;
      T.ctl.readHold[ASSIGN] = 300;
      if (how !== 'refresh taken in') T.ctl.dropRead[ASSIGN] = true;
      T.ctl.afterRead[ASSIGN] = async () => {
        if (how !== 'refresh taken in') await peerFive();
        await setVisibility(T.page, 'hidden');
        const now = await T.page.evaluate(() => Date.now());
        await T.page.clock.pauseAt(new Date(now + 200));
        hidAt = Date.now();
      };
      const yS = await addBooking(T.page, EMPS[31], 'j3', D2);
      if (how !== 'save read fails') await T.page.evaluate(() => document.getElementById('refreshBtn').click());
      const wantS = (how === 'refresh taken in' ? before
        : before.filter(i => i !== 'q5').concat([0, 1, 2, 3, 4].map(k => 'peerF' + k))).concat([yS]).sort();
      await until(() => hidAt > 0, 4000);
      await until(async () => same(await storedIds(), wantS), 3000);
      await sleep(500);
      const pS = puts(T.log, ASSIGN), kS = (await pagePuts(T.page)).filter(p => p.key === ASSIGN), sS = await storedIds();
      if (how === 'refresh taken in') {
        assert('⟳ Refresh\'s read taken in with the tab hidden and its timers stopped: the change is saved at once, reading first, and the save names that read',
          hidAt > 0 && same(sS, wantS) && pS.length === 1 && pS[0].status === 200 && !!pS[0].base && kS.length === 1 && kS[0].keepalive,
          `${putsText(pS)} ${JSON.stringify(kS)} ${peerKept(sS)} y ${sS.includes(yS)}`);
      } else {
        assert(`the tab hidden while ${how === 'refresh fails' ? '⟳ Refresh\'s' : 'the save\'s'} read is on its way, that read failing, another scheduler saving meanwhile, and the page's timers stopped: the change is saved at once, reading first (a keepalive that names the read), and the other scheduler's change is kept`,
          hidAt > 0 && gets(T.log, ASSIGN).some(e => e.status === 'lost') && same(sS, wantS) && pS.length === 1 && pS[0].status === 200 && !!pS[0].base && kS.length === 1 && kS[0].keepalive,
          `${putsText(pS)} ${JSON.stringify(kS)} ${peerKept(sS)} y ${sS.includes(yS)}`);
      }
      assert('  the page says Saved while still hidden', (await statusOf(T.page)).text === '✓ Saved', JSON.stringify(await statusOf(T.page)));
      await T.page.clock.resume();
      await setVisibility(T.page, 'visible');
      await sleep(2500);
      assert('  the tab shown again: nothing more is sent, the board is what is stored, and the page says Saved',
        puts(T.log, ASSIGN).length === 1 && same(await pageIds(T.page), wantS) && (await statusOf(T.page)).text === '✓ Saved',
        `${putsText(puts(T.log, ASSIGN))} ${JSON.stringify(await statusOf(T.page))} ${JSON.stringify(T.toasts)}`);
    }

    // ── i) Saves sent as the tab hides, landing out of order ─────────────────
    console.log('\n[saves sent as the tab hides, landing out of order]');
    await fresh();
    await putKey(ASSIGN, S24);
    T = await openPage('sched');
    let releaseK1 = null;
    T.ctl.putGate[ASSIGN] = [() => new Promise(r => { releaseK1 = r; })];
    const o1 = await addBooking(T.page, EMPS[30], 'j3', D2, true);       // sent as the tab hides, and held
    await until(() => puts(T.log, ASSIGN).some(e => e.gated), 4000);
    await setVisibility(T.page, 'visible');                               // shown: an ordinary save goes
    await until(() => puts(T.log, ASSIGN).some(e => !!e.base && e.status === 200), 6000);
    await saved(T.page);
    const o2 = await addBooking(T.page, EMPS[31], 'j1', D3, true);       // sent as the tab hides, answered at once
    const o2at = Date.now();
    await until(() => puts(T.log, ASSIGN).some(e => !e.base && e.status === 200), 6000);
    await sleep(300);
    if (releaseK1) releaseK1();                                           // the first lands last
    await until(() => puts(T.log, ASSIGN).filter(e => !e.base && e.status === 200).length >= 2, 6000);
    await sleep(500);
    const sO = await storedIds();
    assert('a booking added and the tab hidden, its save held; shown, saved; another added and hidden: the first save lands last, over the second',
      sO.includes(o1) && !sO.includes(o2), putsText(puts(T.log, ASSIGN)) + ' ' + sO.length);
    const copyO = await localCopy(T.page);
    assert('  the page does not say Saved, and this browser\'s copy is not marked saved',
      (await statusOf(T.page)).text !== '✓ Saved' && !!copyO && copyO.synced === false, JSON.stringify({ status: await statusOf(T.page), synced: copyO && copyO.synced }));
    await setVisibility(T.page, 'visible');
    await until(async () => (await storedIds()).includes(o2), 6000);
    await saved(T.page);
    const pO2 = puts(T.log, ASSIGN), putO2 = pO2.find(e => !!e.base && e.status === 200 && idsOf(e.value).includes(o2));
    assert('the tab shown: the next save sends the second booking, naming the read it follows, and both are stored',
      !!putO2 && same(await storedIds(), idsOf(S24).concat([o1, o2]).sort()), putsText(pO2));
    const savedO = T.statuses.filter(s => s.at >= o2at && s.s === '✓ Saved');
    assert('  the page said Saved only once it was stored, and this browser\'s copy is saved',
      !!putO2 && savedO.length > 0 && savedO.every(s => s.at >= putO2.done) && (await localCopy(T.page)).synced === true,
      JSON.stringify(T.statuses.filter(s => s.at >= o2at)) + ' ' + (putO2 && putO2.done));
    const o3 = await addBooking(T.page, EMPS[29], 'j2', D4);
    await until(async () => (await storedIds()).includes(o3), 6000);
    await saved(T.page);
    assert('a later change: saved, and the second booking is still stored and on the board; nothing said another scheduler\'s changes were merged',
      (await storedIds()).includes(o2) && (await pageIds(T.page)).includes(o2) && !T.toasts.some(s => MERGED.test(s)), JSON.stringify(T.toasts));

    // The same for the crews: two renames, the first one's save landing last.
    await fresh();
    await putKey(ASSIGN, S24);
    await putKey(CREWS, { version: 1, crews: crewsN(4) });
    T = await openPage('sched');
    let releaseC1 = null;
    T.ctl.putGate[CREWS] = [() => new Promise(r => { releaseC1 = r; })];
    await renameCrew(T.page, 'c1', 'Crew One renamed');
    await setVisibility(T.page, 'hidden');                                // sent as the tab hides, and held
    await until(() => puts(T.log, CREWS).some(e => e.gated), 4000);
    await setVisibility(T.page, 'visible');                               // shown: an ordinary save goes
    await until(() => puts(T.log, CREWS).some(e => e.status === 200), 6000);
    await saved(T.page);
    await renameCrew(T.page, 'c2', 'Crew Two renamed');
    await setVisibility(T.page, 'hidden');                                // sent as the tab hides, answered at once
    await until(() => puts(T.log, CREWS).filter(e => e.status === 200).length >= 2, 6000);
    await sleep(300);
    if (releaseC1) releaseC1();                                           // the first lands last
    await until(() => puts(T.log, CREWS).filter(e => e.status === 200).length >= 3, 6000);
    await sleep(500);
    const cO = crewNames(await getKey(CREWS));
    assert('a crew renamed and the tab hidden, its save held; shown, saved; another renamed and hidden: the first save lands last, over the second',
      cO.includes('c1:Crew One renamed') && cO.includes('c2:Crew 2'), JSON.stringify(cO) + ' ' + putsText(puts(T.log, CREWS)));
    const copyCO = await localCopy(T.page);
    assert('  the page does not say Saved, and this browser\'s copy is not marked saved',
      (await statusOf(T.page)).text !== '✓ Saved' && !!copyCO && copyCO.synced === false, JSON.stringify({ status: await statusOf(T.page), synced: copyCO && copyCO.synced }));
    await setVisibility(T.page, 'visible');
    await until(async () => crewNames(await getKey(CREWS)).includes('c2:Crew Two renamed'), 6000);
    await saved(T.page);
    assert('the tab shown: both renames are stored, the other crews as they were, and the page says Saved',
      same(crewNames(await getKey(CREWS)), ['c1:Crew One renamed', 'c2:Crew Two renamed', 'c3:Crew 3', 'c4:Crew 4']) && (await statusOf(T.page)).text === '✓ Saved',
      JSON.stringify(crewNames(await getKey(CREWS))) + ' ' + putsText(puts(T.log, CREWS)));

    // ── j) A save whose answer is lost ──────────────────────────────────────
    console.log('\n[a save whose answer is lost]');
    for (const peer of [false, true]) {
      await fresh();
      await putKey(ASSIGN, S24);
      T = await openPage('sched');
      T.ctl.dropAnswer[ASSIGN] = true;
      // Another scheduler saves a booking of theirs once this page's save is stored.
      if (peer) T.ctl.afterSave[ASSIGN] = async () => { const v = await getKey(ASSIGN); (v.assignments[D4] = v.assignments[D4] || []).push(bk('peerL', EMPS[29], 'j2')); await putKey(ASSIGN, v); };
      const l1 = await addBooking(T.page, EMPS[30], 'j3', D2);
      const wantL = idsOf(S24).concat(peer ? [l1, 'peerL'] : [l1]).sort();
      await until(() => puts(T.log, ASSIGN).some(e => e.status === 200), 10000);
      await saved(T.page);
      const pL = puts(T.log, ASSIGN), sL = await storedIds();
      if (!peer) {
        assert('a save stored, its answer lost: the page saves again, naming the read it follows, and the booking is stored',
          pL.map(e => e.status).join(' ') === 'lost 200' && pL.every(e => !!e.base) && same(sL, wantL), putsText(pL) + ' ' + sL.length);
        assert('  nothing says another scheduler\'s changes were merged', !T.toasts.some(s => MERGED.test(s)), JSON.stringify(T.toasts));
        assert('  the page says Saved, and the board is what is stored', (await statusOf(T.page)).text === '✓ Saved' && same(await pageIds(T.page), wantL),
          JSON.stringify(await statusOf(T.page)) + ' ' + (await pageIds(T.page)).length);
      } else {
        assert('the same, another scheduler saving a booking once this page\'s save is in: theirs is merged and kept, and the page says so',
          same(sL, wantL) && T.toasts.some(s => MERGED.test(s)), JSON.stringify(T.toasts) + ' ' + putsText(pL) + ' ' + sL.length);
        assert('  the board shows it', (await pageIds(T.page)).includes('peerL'), (await pageIds(T.page)).length);
      }
    }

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
