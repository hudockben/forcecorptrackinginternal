#!/usr/bin/env node
'use strict';
/**
 * Paving's, Kiewit's and Mansio's job saves (actions spec 2.9 to 2.11), in a
 * real browser: two tabs of each page over the real job, bid-line and
 * daily-row handlers and a real Postgres, at a desk (1366 x 768) and on a
 * phone (390 x 844). Turf's are in test-job-sync-browser.js; the three pages
 * run the same block of code (test-job-sync-pure.js holds it word for word).
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-job-sync-pages-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser;
 *      JOB_SYNC_PAGES=paving,kiewit runs only those pages)
 *
 * Each page saves a job on the version it last read or saved; a save that
 * meets someone else's change reads the job again, puts the person's own
 * changes onto it and sends that. Checked on Paving and Kiewit (spec tests;
 * Mansio, the page built from Kiewit's, runs the ones marked *):
 *
 *   T16* two tabs changing different fields of a job: both stored;
 *   T17* the same field: changed before the colleague's save, the stored
 *        value stands and the page says so; changed after, the person's;
 *   T18* a line's quantity changed in one tab while the other adds an
 *        invoice and deletes another line: all three stand; a change to a
 *        line deleted meanwhile: dropped, with the message;
 *   T19  one request per job, the second on the first's version;
 *   T20  a line and a whole save together, in order;
 *   T21* four Conflicts park the job; a read re-applies; the retry timer
 *        lands it with the tab hidden; nothing sent while signed out;
 *   T22  an Info box focused while a re-apply lands keeps focus and value;
 *   T23  the planner open while a colleague saves a day: both days stand;
 *   T24  the bid quick edit: the colleague's quantity and the unit cost;
 *   T27* (Kiewit, Mansio) a schedule read that fails says so and saves
 *        nothing; two tabs changing different rows: both stand; Save now
 *        while out; parked, a job change asks first, the retry lands it;
 *   T28* two tabs changing different bonus figures: both stand; parked;
 *   T29* a pin below level 3: the PATCH carries the base and re-applies;
 *   T31  a re-apply on a level 2 copy sends no price;
 *   T38* a lost answer settled by a read; a failed read parks the job;
 *   T39  refused once: one request and one message, three polls later;
 *        a Conflict on an unchanged version: no re-send;
 *   T41  leaving with a save waiting asks first; with none, no question;
 *   T42  a read answered after a save landed keeps the saved copy;
 *   T43  a created job's lost answer; a recovery create meeting a record;
 *   T47* a 401: the not-saved line, nothing re-sent; logout() names the
 *        jobs on the sign-in page; Sign Out asks; switchDivision keeps the
 *        division through a Stay;
 *   T49* four messages at once, readable on the desk and the phone;
 *   and on each page, a box changed again after a colleague's save while
 *   its first change was out: the later change stands; a parked job a
 *   colleague deletes, the jobs read before the retry: told, the parked
 *   line gone, nothing left to save; on Paving and Kiewit, a lost answer
 *   that landed, then a colleague's change of the same box: "may have been
 *   saved before that"; two jobs re-applied while a box has the focus: both
 *   drawn again once it leaves; a sign out the person stayed through: its
 *   note for the sign-in page goes once the change lands.
 * And on Paving, with the sales level (F5): a level 2 tab whose login is
 * moved down to sales changes the contract: taken (200), the contract kept
 * as stored, an information line, not a failure (also with a Conflict on
 * the way: no line that someone else changed it; and so for a box of the job
 * card, put back on the sales copy the Conflict read); a sales tab's create
 * of a job with no record: refused once ('insert-sales'), never sent again.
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
const URL    = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }
const CO = 'TESTJOBSYNCPG';
const DESK  = { viewport: { width: 1366, height: 768 } };
const PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 };

// The pages. full: every scenario; Mansio (Kiewit's page, built) runs the
// ones marked * above.
const PAGES = {
  paving: { file: 'paving.html',          div: 'paving', pre: 'fct_paving_', schedule: false, full: true, sales: true },
  kiewit: { file: 'kiewit-pinetree.html', div: 'kiewit', pre: 'fct_kiewit_', schedule: true,  full: true },
  mansio: { file: 'kiewit-mansio.html',   div: 'mansio', pre: 'fct_mansio_', schedule: true,  full: false },
};
const WANT = (process.env.JOB_SYNC_PAGES || 'paving,kiewit,mansio').split(',').map(s => s.trim()).filter(s => PAGES[s]);
let PG = PAGES.paving;
const JK = id => PG.pre + 'project_' + id;
const CSK = id => PG.pre + 'conschedule_' + id;

const pool = new Pool({ connectionString: URL, max: 4 });
const neonShim = () => (strings, ...vals) => {
  if (typeof strings === 'string') return pool.query(strings, vals[0] || []).then(r => r.rows);
  const text = strings.reduce((q, s, i) => q + s + (i < vals.length ? '$' + (i + 1) : ''), '');
  return pool.query(text, vals).then(r => r.rows);
};

// Who signs in, by token; their levels set for the page under test.
const USERS = {
  office: { userId: 1, username: 'office', name: 'Pat Office', companyCode: CO, role: 'admin', isPlatformAdmin: false },
  peer:   { userId: 2, username: 'peer', name: 'Bo Colleague', companyCode: CO, role: 'admin', isPlatformAdmin: false },
  lead:   { userId: 3, username: 'lead', name: 'Lee Foreman', companyCode: CO, role: 'level2', isPlatformAdmin: false },
  sales:  { userId: 4, username: 'sales', name: 'Sam Sales', companyCode: CO, role: 'level1', isPlatformAdmin: false },
};
const LEVELS = { office: 'admin', peer: 'admin', lead: 'level2', sales: 'sales' };
function usersFor(div) {
  for (const [who, u] of Object.entries(USERS)) { u.divisionRoles = { [div]: LEVELS[who] }; u.allowedDivisions = [div]; }
}
const whoOf = req => USERS[String((req.headers && (req.headers.authorization || req.headers.Authorization)) || '').replace(/^Bearer\s+/, '')] || null;
const AUTH = path.resolve(ROOT, 'api/lib/auth.js');
const SYNC = path.resolve(ROOT, 'api/lib/sync-normalized.js');
const realAuth = require(AUTH);
const authStub = Object.assign({}, realAuth, {
  requireAuth: async (req, res) => { const u = whoOf(req); if (!u) { res.status(401).json({ error: 'no' }); return null; } return u; },
  requireDivision: async (req, res) => {
    const u = whoOf(req); if (!u) { res.status(401).json({ error: 'no' }); return null; }
    return { payload: u, division: (req.query && req.query.division) || PG.div };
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
process.env.DATABASE_URL = URL;
const H = {
  data:     require(path.join(ROOT, 'api/data/[key].js')),
  bid:      require(path.join(ROOT, 'api/bid-items.js')),
  rows:     require(path.join(ROOT, 'api/daily-rows.js')),
  projects: require(path.join(ROOT, 'api/projects.js')),
};
let SALES_KEPT_DETAIL = null, salesKeptDetail = null;
try { ({ SALES_KEPT_DETAIL, salesKeptDetail } = require(path.join(ROOT, 'api/lib/job-money-keep.js'))); } catch { /* from before F5 */ }
// The line for what a sales save's answer named kept (SF-009: every hidden
// key its copy sent, whatever its value), as the server picks it.
const keptLineFor = body => (salesKeptDetail && body && Array.isArray(body.kept) ? salesKeptDetail(body.kept) : SALES_KEPT_DETAIL);

const server = http.createServer((req, res) => {
  const f = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : 'text/html' });
  res.end(fs.readFileSync(f));
});
const BASE = new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  const label = `[${PG.div}] ${l}`;
  if (c) { passed++; console.log('  ✓ ' + label); }
  else   { failed++; console.log('  ✗ ' + label + (d !== undefined && d !== '' ? '  — ' + String(d).slice(0, 700) : '')); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(cond, ms = 10000) { const end = Date.now() + ms; while (Date.now() < end) { if (await cond()) return true; await sleep(100); } return false; }
const J = v => JSON.stringify(v);

// ── The company's jobs ───────────────────────────────────────────────────
const line = (id, sub, qty, uc) => ({ id, cost_code: 'Site', sub_code: sub, unit: 'SY', quantity: String(qty), unit_cost: String(uc), change_orders: [] });
const JOBS = () => ({
  ua: { id: 'ua', 'project-name': 'Union HS', 'job-number': '2481', status: 'In Progress', client: 'Union SD',
        'contract-amount': '500000', 'start-date': '2026-09-01', 'end-date': '2027-03-31',
        bidItems: [line('b-ua1', 'Install', 80000, 5), line('b-ua2', 'Stone', 1000, 2)],
        invoices: [{ id: 'i1', date: '2026-11-01', amount: '1000', number: '101', note: '' }], invoiced: '1000' },
  pc: { id: 'pc', 'project-name': 'Penn Cambria', 'job-number': '26119', status: 'In Progress', client: 'PCSD',
        'contract-amount': '300000', 'start-date': '2026-09-01', 'end-date': '2026-12-31',
        bidItems: [line('b-pc1', 'Install', 60000, 5.25), line('b-pc2', 'Stone', 500, 2)] },
  gw: { id: 'gw', 'project-name': 'Greenwood', 'job-number': '26120', status: 'In Progress', client: 'Greenwood SD',
        'contract-amount': '200000', 'start-date': '2026-10-01', 'end-date': '2027-01-31',
        bidItems: [line('b-gw1', 'Install', 40000, 5), line('b-gw2', 'Stone', 800, 2)] },
});
const ROWS = [['ua-1', 'ua', '2026-11-10', 40, 30, 20000], ['pc-1', 'pc', '2026-11-11', 32, 32, 15000]];
async function seed() {
  await pool.query('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await pool.query('DELETE FROM daily_tracking WHERE company_code = $1', [CO]);
  for (const j of Object.values(JOBS())) await putKey(JK(j.id), j);
  await putKey(PG.pre + 'projects_index', { ids: ['ua', 'pc', 'gw'], _ts: 1000 });
  await putKey(PG.pre + 'lists', { equipment: [], employees: [{ name: 'Dale' }, { name: 'Ann' }], suppliers: [] });
  await putKey(PG.pre + 'fin_settings', { overhead: 6, target: 15, share: 50 });
  if (PG.schedule) {
    await putKey(CSK('ua'), { v: 1, header: { heading: 'Union HS', date: '2026-12-01' },
      rows: [{ id: 'r1', kind: 'task', description: 'Mobilize', start: '2026-12-01', end: '2026-12-02' },
             { id: 'r2', kind: 'task', description: 'Grade', start: '2026-12-03', end: '2026-12-09' }] });
  }
  for (const r of ROWS) {
    await pool.query(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, employee, cost_code, sub_code, labor_hours, rate, quantity)
      VALUES ($1, $2, $3, $4, $5, 'Dale', 'Site', 'Install', $6, $7, $8)`, [r[0], r[1], CO, PG.div, r[2], r[3], r[4], r[5]]);
  }
}
const putKey = (key, value) => pool.query(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, clock_timestamp())
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = GREATEST(clock_timestamp(), app_data.updated_at + interval '1 microsecond')`,
  [CO + ':' + key, JSON.stringify(value)]);
const getKey = async key => { const r = await pool.query('SELECT value FROM app_data WHERE key = $1', [CO + ':' + key]); return r.rows.length ? r.rows[0].value : undefined; };
// The version moved with nothing changed: someone's save of the same copy.
const touchKey = key => pool.query(`UPDATE app_data SET updated_at = GREATEST(clock_timestamp(), updated_at + interval '1 microsecond') WHERE key = $1`, [CO + ':' + key]);

// ── The page ─────────────────────────────────────────────────────────────
function runHandler(handler, req, query) {
  let body = {};
  try { body = req.postData() ? JSON.parse(req.postData()) : {}; } catch { body = {}; }
  return new Promise(resolve => {
    const vreq = { method: req.method(), query, headers: req.headers(), body };
    const vres = {
      statusCode: 200,
      setHeader() {},
      status(c) { this.statusCode = c; return this; },
      json(o) { resolve({ status: this.statusCode, body: o }); return this; },
      end() { resolve({ status: this.statusCode, body: null }); return this; },
    };
    Promise.resolve(handler(vreq, vres)).catch(err => resolve({ status: 500, body: { error: err.message } }));
  });
}

async function openPage(browser, who, view = DESK) {
  const ctx  = await browser.newContext({ locale: 'en-US', ...view });
  const page = await ctx.newPage();
  const errors = [];
  // reqs: every API request, by method and key. fakes: answers made up for
  // the next n requests of a method and key, a `before` run first (drop:
  // the real handler runs and the answer is lost). holds: the next request
  // of a method and key held until the test lets it go. lates: the next
  // request of a method and key answered by the real handler at once, the
  // answer held until the test lets it go.
  const ctl = { reqs: [], resps: [], fakes: [], holds: [], lates: [], dialogs: [], answer: 'dismiss' };
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => { ctl.dialogs.push({ type: d.type(), message: d.message() }); (ctl.answer === 'accept' ? d.accept() : d.dismiss()).catch(() => {}); });
  const u = USERS[who];
  await page.addInitScript(({ t, user, div }) => {
    // Signed in once: a page this tab goes to after signing out is not.
    if (!sessionStorage.getItem('__signed_in')) {
      sessionStorage.setItem('__signed_in', '1');
      localStorage.setItem('fct_token', t);
      localStorage.setItem('fct_user', JSON.stringify(user));
      localStorage.setItem('fct_division', div);
    }
    ['turf', 'paving', 'kiewit', 'mansio', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    // The division as the division picker finds it (it sends a person with
    // one division straight back).
    if (/divisions\.html$/.test(location.pathname)) sessionStorage.setItem('__div_on_arrival', String(localStorage.getItem('fct_division')));
    // The minute's timers held: the test runs them (__slow) when it says.
    window.__slow = [];
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 60000 ? (window.__slow.push({ fn, ms }), 0) : every(fn, ms, ...rest));
  }, { t: who, user: u, div: PG.div });
  await page.route('**/api/**', async route => {
    const req = route.request(), url = new globalThis.URL(req.url()), p = url.pathname, m = req.method();
    const q = Object.fromEntries(url.searchParams);
    const json = (b, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    const key = p.startsWith('/api/data/') ? decodeURIComponent(p.slice('/api/data/'.length)) : p.slice('/api/'.length);
    let body = null;
    try { body = req.postData() ? JSON.parse(req.postData()) : null; } catch { body = null; }
    ctl.reqs.push({ m, key, q, body });
    const fake = ctl.fakes.find(f => f.n > 0 && f.m === m && (f.key instanceof RegExp ? f.key.test(key) : f.key === key));
    if (fake) {
      fake.n--;
      if (fake.before) await fake.before();
      if (!fake.drop) { ctl.resps.push({ m, key, status: fake.status }); return json(fake.body, fake.status); }
    }
    const hold = ctl.holds.find(h => !h.taken && h.m === m && (h.key instanceof RegExp ? h.key.test(key) : h.key === key));
    if (hold) { hold.taken = true; hold.arrived(); await hold.wait; }
    let handler = null, query = q;
    if (p.startsWith('/api/data/')) { handler = H.data; query = { ...q, key }; }
    else if (p === '/api/bid-items') handler = H.bid;
    else if (p === '/api/daily-rows') handler = H.rows;
    else if (p === '/api/projects') handler = H.projects;
    if (!handler) {
      if (p === '/api/purchase-orders') return json(m === 'GET' ? { purchaseOrders: [], updatedAt: null } : { ok: true });
      if (p === '/api/deadlines') return json(m === 'GET' ? { deadlines: [] } : { ok: true });
      if (p === '/api/job-overtime') return json({ jobs: {} });
      return json({});
    }
    const out = await runHandler(handler, req, query);
    const late = ctl.lates.find(l => !l.taken && l.m === m && l.key === key);
    if (late) { late.taken = true; late.arrived(); await late.wait; }
    if (fake && fake.drop) { ctl.resps.push({ m, key, status: 0 }); return route.abort('failed').catch(() => {}); }
    ctl.resps.push({ m, key, status: out.status, version: out.body && out.body.version, body: out.body });
    return route.fulfill({ status: out.status, contentType: 'application/json', body: JSON.stringify(out.body) }).catch(() => {});
  });
  await page.goto((await BASE) + '/' + PG.file);
  // Each job's base in hand (a page from before job saves had versions has
  // none: run on it, the checks below show what it did).
  await page.waitForFunction(() => typeof _projectsLoaded !== 'undefined' && _projectsLoaded
    && (typeof _jobBase === 'undefined' || ['ua', 'pc', 'gw'].every(id => _jobBase[id] && _jobBase[id].v)), null, { timeout: 30000 });
  return { ctx, page, errors, ctl };
}
const fakeNext = (ctl, m, key, n, status, body, extra) => { const f = Object.assign({ m, key, n, status, body }, extra || {}); ctl.fakes.push(f); return f; };
function holdNext(ctl, m, key) {
  const h = { m, key, taken: false };
  h.wait = new Promise(r => { h.go = r; });
  h.came = new Promise(r => { h.arrived = r; });
  ctl.holds.push(h);
  return h;
}
function lateNext(ctl, m, key) {
  const l = { m, key, taken: false };
  l.wait = new Promise(r => { l.go = r; });
  l.came = new Promise(r => { l.arrived = r; });
  ctl.lates.push(l);
  return l;
}
const count = (ctl, m, key) => ctl.reqs.filter(r => r.m === m && r.key === key).length;
const CONFLICT = { error: 'Conflict', detail: 'This job was changed by someone else since this page read it, so this save was not written.' };
// Nothing of the job's waiting, out or parked.
const idle = (page, id) => page.evaluate(i => {
  const q = typeof _jobQ !== 'undefined' ? _jobQ[i] : null;
  return !_saveProjTimers[i] && !(typeof _bidSavesOut !== 'undefined' && _bidSavesOut[i])
    && !(typeof _projSavesOut !== 'undefined' && _projSavesOut[i]) && !Object.values(_biSavePending).includes(i)
    && !(q && (q.out || q.whole || q.lines.length || q.pin || q.held));
}, id);
const settle = async (page, id, ms) => { const done = await until(() => idle(page, id), ms); await sleep(150); return done; };
const parked = (page, id) => page.evaluate(i => typeof _jobQ !== 'undefined' && Boolean(_jobQ[i] && _jobQ[i].parked), id);
// A change to a job's field, as its Info box makes it, sent now.
const setField = (page, id, field, value) => page.evaluate(([i, f, v]) => { updateProjectField(i, f, v); _flushPendingProjectSaves({ keepalive: false }); }, [id, field, value]);
const notices = page => page.evaluate(() => [...document.querySelectorAll('#job-notices .job-notice')].map(el => ({ key: el.dataset.key, text: el.querySelector('.job-notice-msg').innerText.trim(),
  bg: getComputedStyle(el).backgroundColor })));
const noticeOf = async (page, re) => (await notices(page)).find(n => re.test(n.key));
const closeNotices = page => page.evaluate(() => document.querySelectorAll('#job-notices .job-notice-close').forEach(b => b.click()));
// The jobs poll, as on coming back to the tab.
const pollNow = page => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
// The retry timer's tick (the minute's interval, held by the test).
const retryTick = page => page.evaluate(() => { const t = __slow.filter(x => x.fn.name === '_jobRetryTick'); t.forEach(x => x.fn()); return t.length; });
// A colleague's save that moves the job list's stamp, so a poll reads every job.
const bumpIndex = page => page.evaluate(() => saveProjectIndex());
const proj = (page, id) => page.evaluate(i => JSON.parse(JSON.stringify(getProj(i) || null)), id);
// The version moves at each of four Conflicts: someone keeps saving the job.
const fourConflicts = (ctl, id) => fakeNext(ctl, 'PUT', JK(id), 4, 409, CONFLICT, { before: () => touchKey(JK(id)) });
const hide = (page, hidden) => page.evaluate(h => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (h ? 'hidden' : 'visible') });
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => h });
  if (h) document.dispatchEvent(new Event('visibilitychange'));
}, hidden);
const pageRe = () => new RegExp(PG.file.replace(/[.-]/g, '\\$&'));

async function runPage(browser) {
  usersFor(PG.div);
  await seed();
  const A = await openPage(browser, 'office');
  const B = await openPage(browser, 'peer');
  let rec;

  // ── T16 ──
  console.log(`\n══════════ ${PG.div}: two tabs, different fields (T16) ══════════`);
  await setField(A.page, 'ua', 'client', 'Union School District');
  await settle(A.page, 'ua');
  await setField(B.page, 'ua', 'status', 'Complete');
  await settle(B.page, 'ua');
  rec = await getKey(JK('ua'));
  ok("both stored: A's client and B's status (before, B's whole save put A's client back)", rec.client === 'Union School District' && rec.status === 'Complete', J({ client: rec.client, status: rec.status }));
  ok("  B's first save met a Conflict, the second landed: two requests", count(B.ctl, 'PUT', JK('ua')) === 2, count(B.ctl, 'PUT', JK('ua')));
  ok('  no message on either page', !(await notices(A.page)).length && !(await notices(B.page)).length, J([await notices(A.page), await notices(B.page)]));

  // ── T17 ──
  console.log(`\n══════════ ${PG.div}: the same field (T17) ══════════`);
  const held = holdNext(A.ctl, 'PUT', JK('ua'));
  await setField(A.page, 'ua', 'job-number', '2481-A');
  await held.came;
  await sleep(300);
  await setField(B.page, 'ua', 'job-number', '2481-B');
  await settle(B.page, 'ua');
  held.go();
  await settle(A.page, 'ua');
  rec = await getKey(JK('ua'));
  ok("changed before the colleague's save (A's request held): the stored value stands", rec['job-number'] === '2481-B', rec['job-number']);
  const nk = await noticeOf(A.page, /^ua:notkept:/);
  ok('  and A is told: "The job number on Union HS was changed by someone else meanwhile; your value “2481-A” was not saved."',
    nk && /The job number on Union HS was changed by someone else meanwhile; your value “2481-A” was not saved\./.test(nk.text), J(await notices(A.page)));
  ok("  A's page shows the stored value", (await proj(A.page, 'ua'))['job-number'] === '2481-B');
  await closeNotices(A.page);
  await setField(B.page, 'ua', 'job-number', '2481-C');
  await settle(B.page, 'ua');
  await sleep(500);
  const putsBefore = count(A.ctl, 'PUT', JK('ua'));
  await setField(A.page, 'ua', 'job-number', '2481-D');
  await settle(A.page, 'ua');
  rec = await getKey(JK('ua'));
  ok("changed after the colleague's save: the person's value", rec['job-number'] === '2481-D', rec['job-number']);
  ok('  after one Conflict, no message', count(A.ctl, 'PUT', JK('ua')) - putsBefore === 2 && !(await notices(A.page)).length,
    J({ puts: count(A.ctl, 'PUT', JK('ua')) - putsBefore, n: await notices(A.page) }));
  {
    const out = holdNext(A.ctl, 'PUT', JK('ua'));
    await setField(A.page, 'ua', 'notes', 'T17 out');
    await out.came;
    await setField(B.page, 'ua', 'job-number', '2481-E');
    await settle(B.page, 'ua');
    await sleep(500);
    await setField(A.page, 'ua', 'job-number', '2481-F');
    out.go();
    await settle(A.page, 'ua');
    rec = await getKey(JK('ua'));
    ok("changed after the colleague's save while A's own save was out: the person's value, nothing listed",
      rec['job-number'] === '2481-F' && rec.notes === 'T17 out' && !(await notices(A.page)).length,
      J({ jn: rec['job-number'], notes: rec.notes, n: await notices(A.page) }));
    ok("  and B's page takes it at its next read", await B.page.evaluate(async () => { await loadProjects(); return getProj('ua')['job-number']; }) === '2481-F');
  }

  // ── T18 ──
  console.log(`\n══════════ ${PG.div}: lists (T18) ══════════`);
  await B.page.evaluate(() => {
    const p = getProj('ua');
    p.bidItems = p.bidItems.filter(b => b.id !== 'b-ua2');
    p.invoices.push({ id: 'i2', date: '2026-12-01', amount: '2500', number: '102', note: '' });
    _invSync(p);
    saveProject('ua'); _flushPendingProjectSaves({ keepalive: false });
  });
  await settle(B.page, 'ua');
  await A.page.evaluate(() => { getProj('ua').bidItems.find(b => b.id === 'b-ua1').quantity = '82000'; patchBidItem('ua', 'b-ua1'); _flushPendingProjectSaves({ keepalive: false }); });
  await settle(A.page, 'ua');
  rec = await getKey(JK('ua'));
  ok("A's quantity, B's new invoice and B's deleted line all stand", rec.bidItems.map(b => b.id + ':' + b.quantity).join() === 'b-ua1:82000'
    && rec.invoices.map(l => l.id).join() === 'i1,i2' && String(rec.invoiced) === '3500', J({ bid: rec.bidItems, inv: rec.invoices, invoiced: rec.invoiced }));
  ok("  A's line went by the bid-items route, met a Conflict, and went again", A.ctl.reqs.filter(r => r.m === 'PUT' && r.key === 'bid-items').length >= 1
    && A.ctl.reqs.filter(r => r.m === 'PUT' && (r.key === 'bid-items' || r.key === JK('ua'))).length >= 2);
  await B.page.evaluate(() => { const p = getProj('pc'); p.bidItems = p.bidItems.filter(b => b.id !== 'b-pc2'); saveProject('pc'); _flushPendingProjectSaves({ keepalive: false }); });
  await settle(B.page, 'pc');
  await A.page.evaluate(() => { getProj('pc').bidItems.find(b => b.id === 'b-pc2').quantity = '650'; patchBidItem('pc', 'b-pc2'); _flushPendingProjectSaves({ keepalive: false }); });
  await settle(A.page, 'pc');
  rec = await getKey(JK('pc'));
  ok('a change to a line deleted meanwhile: the line stays deleted', rec.bidItems.map(b => b.id).join() === 'b-pc1', J(rec.bidItems));
  const gone = await noticeOf(A.page, /^pc:notkept:/);
  ok('  "Your change to the bid line Site / Stone on Penn Cambria was not kept: someone deleted it meanwhile."',
    gone && /Your change to the bid line Site \/ Stone on Penn Cambria was not kept: someone deleted it meanwhile\./.test(gone.text), J(await notices(A.page)));
  ok("  and gone from A's page", (await proj(A.page, 'pc')).bidItems.map(b => b.id).join() === 'b-pc1');
  await closeNotices(A.page);

  // ── T21 ──
  console.log(`\n══════════ ${PG.div}: parked, and the retry timer (T21) ══════════`);
  fourConflicts(A.ctl, 'pc');
  const pcPutsT21 = count(A.ctl, 'PUT', JK('pc'));
  await setField(A.page, 'pc', 'client', 'PCSD Facilities');
  ok('four Conflicts park the job', await until(() => parked(A.page, 'pc')), J(await A.page.evaluate(() => typeof _jobQ !== 'undefined' ? _jobQ.pc : null)));
  ok('  four requests, nothing stored', count(A.ctl, 'PUT', JK('pc')) - pcPutsT21 === 4 && (await getKey(JK('pc'))).client === 'PCSD',
    J({ puts: count(A.ctl, 'PUT', JK('pc')) - pcPutsT21, client: (await getKey(JK('pc'))).client }));
  const pk = await noticeOf(A.page, /^pc:parked$/);
  ok('  its line: "Your change to Penn Cambria is not saved yet: … Keep this page open until this message goes (on a phone, keep it on the screen)."',
    pk && /^⚠ Your change to Penn Cambria is not saved yet: someone else kept saving the job, or the connection failed\. It is kept on this page and tried again every minute\. Keep this page open until this message goes \(on a phone, keep it on the screen\)\.$/.test(pk.text),
    pk && pk.text);
  await setField(B.page, 'pc', 'end-date', '2027-02-28');
  await settle(B.page, 'pc');
  await bumpIndex(B.page);
  await sleep(300);
  const putsParked = count(A.ctl, 'PUT', JK('pc'));
  await A.page.evaluate(() => loadProjects());
  await sleep(400);
  const pcA = await proj(A.page, 'pc');
  ok("a jobs read while parked re-applies the change: A's client kept, B's end date taken", pcA.client === 'PCSD Facilities' && pcA['end-date'] === '2027-02-28',
    J({ client: pcA.client, end: pcA['end-date'] }));
  ok('  still parked: the read sent nothing', await parked(A.page, 'pc') && count(A.ctl, 'PUT', JK('pc')) === putsParked);
  await hide(A.page, true);
  await sleep(200);
  const timers = await retryTick(A.page);
  ok('the retry is a timer of its own (setInterval, a minute)', timers === 1, timers);
  await settle(A.page, 'pc');
  rec = await getKey(JK('pc'));
  ok("  with the tab hidden it re-sends the change, and it lands with the colleague's end date", rec.client === 'PCSD Facilities' && rec['end-date'] === '2027-02-28', J({ client: rec.client, end: rec['end-date'] }));
  ok('  and the line goes', !(await noticeOf(A.page, /^pc:parked$/)), J(await notices(A.page)));
  await hide(A.page, false);
  fourConflicts(A.ctl, 'gw');
  await setField(A.page, 'gw', 'client', 'Greenwood Schools');
  await until(() => parked(A.page, 'gw'));
  const tok = await A.page.evaluate(() => { const t = localStorage.getItem('fct_token'); localStorage.removeItem('fct_token'); return t; });
  const gwPuts = count(A.ctl, 'PUT', JK('gw'));
  await retryTick(A.page);
  await sleep(600);
  ok('the session over: the timer sends nothing', count(A.ctl, 'PUT', JK('gw')) === gwPuts && await parked(A.page, 'gw'), count(A.ctl, 'PUT', JK('gw')) - gwPuts);
  await A.page.evaluate(t => localStorage.setItem('fct_token', t), tok);
  await retryTick(A.page);
  await settle(A.page, 'gw');
  ok('  signed in again, the next tick lands it', (await getKey(JK('gw'))).client === 'Greenwood Schools');

  if (PG.full) {
    // ── T22 ──
    console.log(`\n══════════ ${PG.div}: under the cursor (T22) ══════════`);
    await A.page.evaluate(() => { document.querySelector('.tab-btn[data-tab="info"]').click(); });
    await sleep(300);
    await A.page.evaluate(() => { goToProject('ua'); });
    await sleep(400);
    await A.page.evaluate(() => { const c = document.getElementById('pcard-ua'); if (c && !c.classList.contains('expanded')) toggleCard('ua'); });
    await sleep(200);
    const box = A.page.locator('#pcard-ua .info-field', { hasText: 'Job Number' }).locator('input');
    await box.click();
    await box.evaluate(el => { el.__mine = true; el.select(); });
    await A.page.keyboard.type('2481-E');
    await setField(B.page, 'ua', 'client', 'Union Area SD');
    await settle(B.page, 'ua');
    await settle(A.page, 'ua', 12000);
    const under = await A.page.evaluate(() => ({ mine: Boolean(document.activeElement && document.activeElement.__mine), value: document.activeElement && document.activeElement.value,
      client: getProj('ua').client }));
    ok('a re-apply landing under the focused box: the box is not redrawn, the focus and the typed value kept', under.mine && under.value === '2481-E', J(under));
    ok("  B's client in A's job", under.client === 'Union Area SD', J(under));
    await A.page.keyboard.type('X');
    await box.evaluate(el => el.blur());
    await settle(A.page, 'ua');
    rec = await getKey(JK('ua'));
    ok("  after focusout the typed value is stored, with the colleague's client", rec['job-number'] === '2481-EX' && rec.client === 'Union Area SD', J({ n: rec['job-number'], c: rec.client }));
    ok('  the card drawn again after focusout', await until(() => A.page.evaluate(() => {
      const el = [...document.querySelectorAll('#pcard-ua .info-field')].find(f => /Job Number/.test(f.textContent));
      return el && !el.querySelector('input').__mine;
    }), 4000));

    // ── T23 ──
    console.log(`\n══════════ ${PG.div}: the planner (T23) ══════════`);
    await A.page.evaluate(() => { _pp.projId = 'ua'; _pp.biKey = 'Site||Install'; _ppOpen(); });
    await B.page.evaluate(() => {
      const p = getProj('ua');
      p.ppSchedule = p.ppSchedule || {};
      (p.ppSchedule['Site||Install'] = p.ppSchedule['Site||Install'] || {})['2027-01-05'] =
        { employees: ['Ann'], equipment: [], crew: {}, halfDay: false, noWork: false, noWorkReason: '', notes: 'colleague' };
      saveProject('ua'); _flushPendingProjectSaves({ keepalive: false });
    });
    await settle(B.page, 'ua');
    await A.page.evaluate(() => { _ppToggleEmployee('2027-01-06', 'Ann'); _flushPendingProjectSaves({ keepalive: false }); });
    await settle(A.page, 'ua');
    rec = await getKey(JK('ua'));
    const days = (rec.ppSchedule || {})['Site||Install'] || {};
    ok("the planner open, a colleague's day saved, the person clicks another day: both stand", days['2027-01-05'] && days['2027-01-05'].notes === 'colleague'
      && days['2027-01-06'] && (days['2027-01-06'].employees || []).includes('Ann'), J(days));
    ok('  every day stored whole', Object.values(days).every(d => Array.isArray(d.employees) && Array.isArray(d.equipment) && d.crew && typeof d.crew === 'object'), J(days));
    await A.page.evaluate(() => _ppClose());

    // ── T24 ──
    console.log(`\n══════════ ${PG.div}: the bid quick edit (T24) ══════════`);
    await A.page.evaluate(() => { document.querySelector('.tab-btn[data-tab="cost"]').click(); });
    await A.page.waitForSelector('#cost-tbody tr.cost-group-hdr', { timeout: 15000 }).catch(() => {});
    await sleep(200);
    await A.page.evaluate(() => showBidQuickEdit('', 'Install'));
    const qeRows = await A.page.evaluate(() => [...document.querySelectorAll('#bqe-tbody tr[data-proj-id]')].map(tr => tr.dataset.projId));
    ok('the quick edit lists the Install jobs', qeRows.includes('pc'), J(qeRows));
    await setField(B.page, 'pc', 'status', 'In Progress');
    await B.page.evaluate(() => { getProj('pc').bidItems.find(b => b.id === 'b-pc1').quantity = '61500'; patchBidItem('pc', 'b-pc1'); _flushPendingProjectSaves({ keepalive: false }); });
    await settle(B.page, 'pc');
    await A.page.evaluate(() => {
      const tr = document.querySelector('#bqe-tbody tr[data-proj-id="pc"]');
      tr.querySelector('.bqe-uc').value = '5.40';
      _saveBidQuickEdit(document.querySelector('#bid-quick-edit-modal [data-sc]'));
      _flushPendingProjectSaves({ keepalive: false });
    });
    await settle(A.page, 'pc');
    rec = await getKey(JK('pc'));
    const b1 = rec.bidItems.find(b => b.id === 'b-pc1');
    ok('the modal open, a colleague changes the quantity, the person only the unit cost: both stand', b1 && Number(b1.quantity) === 61500 && Number(b1.unit_cost) === 5.4, J(b1));
  }

  // ── T27 ──
  if (PG.schedule) {
    console.log(`\n══════════ ${PG.div}: a schedule (T27) ══════════`);
    fakeNext(A.ctl, 'GET', CSK('ua'), 1, 503, { error: 'Service unavailable' });
    await A.page.evaluate(() => schedulesSwitchTab('construction'));
    await A.page.evaluate(() => _csLoadJob('ua'));
    await sleep(400);
    const csNote = await A.page.evaluate(() => ({ note: typeof _csReadNote !== 'undefined' ? _csReadNote : null,
      shown: document.body.innerText.includes('The schedule could not be read. Pick the job again to try again.'), data: _csData }));
    ok('a schedule read that fails: "The schedule could not be read. Pick the job again to try again."', csNote.note === 'The schedule could not be read. Pick the job again to try again.' && csNote.shown && csNote.data === null, J(csNote));
    await sleep(1200);
    ok('  and nothing saved', count(A.ctl, 'PUT', CSK('ua')) === 0);
    await A.page.evaluate(() => _csLoadJob('ua'));
    await B.page.evaluate(() => _csLoadJob('ua'));
    await until(() => A.page.evaluate(() => Boolean(_csData)));
    await until(() => B.page.evaluate(() => Boolean(_csData)));
    await A.page.evaluate(() => { _csData.rows.find(r => r.id === 'r1').description = 'Mobilize crew'; _csScheduleSave(); _csSaveNow(); });
    await until(() => A.page.evaluate(() => !_csOut && !_csEdits));
    await B.page.evaluate(() => { _csData.rows.find(r => r.id === 'r2').description = 'Fine grade'; _csScheduleSave(); _csSaveNow(); });
    await until(() => B.page.evaluate(() => !_csOut && !_csEdits));
    await sleep(300);
    const cs = await getKey(CSK('ua'));
    ok('two schedule tabs changing different rows: both stand', cs.rows.find(r => r.id === 'r1').description === 'Mobilize crew' && cs.rows.find(r => r.id === 'r2').description === 'Fine grade',
      J(cs.rows));
    // Hiding the tab sends the waiting save; Save now while one is out.
    // (A reads the schedule again first: B's save moved it on.)
    await A.page.evaluate(() => _csLoadJob('ua'));
    await until(() => A.page.evaluate(() => Boolean(_csData)));
    let csPuts = count(A.ctl, 'PUT', CSK('ua'));
    await A.page.evaluate(() => {
      _csData.rows.find(r => r.id === 'r1').description = 'Mobilize (hidden)'; _csScheduleSave();
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await sleep(250);
    ok('hiding the tab sends the waiting schedule save', count(A.ctl, 'PUT', CSK('ua')) === csPuts + 1,
      J({ sent: count(A.ctl, 'PUT', CSK('ua')) - csPuts, st: await A.page.evaluate(() => ({ timer: Boolean(_csSaveTimer), out: Boolean(_csOut), edits: _csEdits, vis: document.visibilityState })) }));
    await A.page.evaluate(() => Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' }));
    await until(() => A.page.evaluate(() => !_csOut));
    csPuts = count(A.ctl, 'PUT', CSK('ua'));
    const csHold = holdNext(A.ctl, 'PUT', CSK('ua'));
    await A.page.evaluate(() => { _csData.rows.find(r => r.id === 'r1').description = 'Mobilize one'; _csScheduleSave(); _csSaveNow(); });
    await csHold.came;
    await A.page.evaluate(() => { _csData.rows.find(r => r.id === 'r2').description = 'Grade two'; _csScheduleSave(); _csSaveNow(); });
    await sleep(300);
    const whileOut = count(A.ctl, 'PUT', CSK('ua')) - csPuts;
    csHold.go();
    await until(() => A.page.evaluate(() => !_csOut && !_csEdits));
    await sleep(300);
    let csRec = await getKey(CSK('ua'));
    const csReqs = A.ctl.reqs.filter(r => r.m === 'PUT' && r.key === CSK('ua')).slice(-2);
    ok('"Save now" while a save is out: one more request after the answer, on its version; both edits stored once', whileOut === 1
      && count(A.ctl, 'PUT', CSK('ua')) - csPuts === 2 && csReqs[1].body.baseVersion && csReqs[1].body.baseVersion !== csReqs[0].body.baseVersion
      && csRec.rows.find(r => r.id === 'r1').description === 'Mobilize one' && csRec.rows.find(r => r.id === 'r2').description === 'Grade two' && csRec.rows.length === 2,
      J({ whileOut, rows: csRec.rows }));
    fakeNext(A.ctl, 'PUT', CSK('ua'), 4, 409, CONFLICT, { before: () => touchKey(CSK('ua')) });
    await A.page.evaluate(() => { _csData.rows.find(r => r.id === 'r2').description = 'Grade (parked)'; _csScheduleSave(); _csSaveNow(); });
    await until(() => A.page.evaluate(() => _csParked));
    const ind = await A.page.evaluate(() => document.getElementById('construction-root').innerText);
    ok('four Conflicts: the schedule kept on the page, "Not saved yet"', /Not saved yet/.test(ind) && await A.page.evaluate(() => _csData.rows.find(r => r.id === 'r2').description === 'Grade (parked)'),
      ind.slice(0, 300));
    A.ctl.dialogs.length = 0;
    A.ctl.answer = 'dismiss';
    await A.page.evaluate(() => _csChangeJob());
    const ask = A.ctl.dialogs.find(d => d.type === 'confirm');
    ok('  a job change asks first: "The construction schedule of Union HS has a change that is not saved yet; it is tried again every minute. Change job anyway and lose that change?"',
      ask && ask.message === 'The construction schedule of Union HS has a change that is not saved yet; it is tried again every minute. Change job anyway and lose that change?', J(A.ctl.dialogs));
    ok('  Cancel keeps the job open', await A.page.evaluate(() => _csProjId === 'ua'));
    await retryTick(A.page);
    await until(() => A.page.evaluate(() => !_csParked && !_csOut));
    await sleep(300);
    csRec = await getKey(CSK('ua'));
    ok('  and the retry timer lands it', csRec.rows.find(r => r.id === 'r2').description === 'Grade (parked)', J(csRec.rows));
  }

  // ── T28 ──
  console.log(`\n══════════ ${PG.div}: the bonus figures (T28) ══════════`);
  const FIN = PG.pre + 'fin_settings';
  await A.page.evaluate(() => _finLoadBonus());
  await B.page.evaluate(() => _finLoadBonus());
  await A.page.evaluate(() => { finSetBonus('overhead', '7'); _finFlushBonus(); });
  await sleep(800);
  await B.page.evaluate(() => { finSetBonus('target', '20'); _finFlushBonus(); });
  await sleep(1500);
  let fin = await getKey(FIN);
  ok('two tabs changing different figures: both stand', fin.overhead === 7 && fin.target === 20 && fin.share === 50, J(fin));
  fakeNext(A.ctl, 'PUT', FIN, 4, 409, CONFLICT, { before: () => touchKey(FIN) });
  await A.page.evaluate(() => { finSetBonus('share', '55'); _finFlushBonus(); });
  await until(() => A.page.evaluate(() => typeof _finBonusParked !== 'undefined' && _finBonusParked));
  await B.page.evaluate(() => { finSetBonus('target', '18'); _finFlushBonus(); });
  await sleep(1000);
  await A.page.evaluate(() => _finLoadBonus());
  const kept = await A.page.evaluate(() => ({ ...finBonus }));
  ok("four Conflicts, then a visit to Financials: the person's figure kept, the colleague's taken", kept.share === 55 && kept.target === 18, J(kept));
  await retryTick(A.page);
  await sleep(1200);
  fin = await getKey(FIN);
  ok('  and it lands at the next tick of the retry timer', fin.share === 55 && fin.target === 18 && fin.overhead === 7, J(fin));

  // ── T29 ──
  console.log(`\n══════════ ${PG.div}: a pin below level 3 (T29) ══════════`);
  {
    const L = await openPage(browser, 'lead');
    await setField(B.page, 'gw', 'status', 'Complete');
    await settle(B.page, 'gw');
    await L.page.evaluate(() => togglePin('gw'));
    await settle(L.page, 'gw');
    rec = await getKey(JK('gw'));
    const patches = L.ctl.reqs.filter(r => r.m === 'PATCH' && r.key === JK('gw'));
    ok('the PATCH carries the base', patches.length >= 1 && patches.every(r => r.body && typeof r.body.baseVersion === 'string'), J(patches.map(r => r.body)));
    ok("  a Conflict re-applies and sends it again: pinned, the colleague's status kept", rec.pinned === true && rec.status === 'Complete' && patches.length === 2,
      J({ pinned: rec.pinned, status: rec.status, patches: patches.length }));
    ok('  no page errors on the level 2 tab', !L.errors.length, J(L.errors));
    await L.ctx.close();
  }

  // ── T38 ──
  console.log(`\n══════════ ${PG.div}: a lost answer (T38) ══════════`);
  fakeNext(A.ctl, 'PUT', JK('ua'), 1, 0, null, { drop: true });
  const putsLost = count(A.ctl, 'PUT', JK('ua'));
  await A.page.evaluate(() => {
    const p = getProj('ua');
    p.invoices.push({ id: 'i3', date: '2026-12-15', amount: '400', number: '103', note: '' });
    _invSync(p);
    saveProject('ua'); _flushPendingProjectSaves({ keepalive: false });
  });
  await settle(A.page, 'ua');
  rec = await getKey(JK('ua'));
  ok('a whole save stored, its answer lost: the read settles it, the invoice stored once', rec.invoices.filter(l => l.id === 'i3').length === 1
    && count(A.ctl, 'PUT', JK('ua')) - putsLost === 1, J({ inv: rec.invoices.map(l => l.id), puts: count(A.ctl, 'PUT', JK('ua')) - putsLost }));
  ok('  nothing listed', !(await notices(A.page)).length, J(await notices(A.page)));
  fakeNext(A.ctl, 'PUT', JK('ua'), 1, 503, { error: 'Service unavailable' });
  fakeNext(A.ctl, 'GET', JK('ua'), 1, 503, { error: 'Service unavailable' });
  await setField(A.page, 'ua', 'pm', 'R. Diaz');
  ok('a failed read parks the job', await until(() => parked(A.page, 'ua')));
  await retryTick(A.page);
  await settle(A.page, 'ua');
  ok("  and the retry's read settles it: stored", (await getKey(JK('ua'))).pm === 'R. Diaz' && !(await parked(A.page, 'ua')));

  if (PG.full) {
    // ── T39 ──
    console.log(`\n══════════ ${PG.div}: refused once (T39) ══════════`);
    {
      const REFUSED = { error: 'Refused', detail: 'This change could not be saved. Reload the page, then make the change again.' };
      fakeNext(A.ctl, 'PUT', 'bid-items', 1, 409, REFUSED);
      const lines0 = A.ctl.reqs.filter(r => r.m === 'PUT' && r.key === 'bid-items' && r.q.projectId === 'gw').length;
      const gwWhole = count(A.ctl, 'PUT', JK('gw'));
      await A.page.evaluate(() => { getProj('gw').bidItems[0].quantity = '41000'; patchBidItem('gw', 'b-gw1'); _flushPendingProjectSaves({ keepalive: false }); });
      await settle(A.page, 'gw');
      for (let i = 0; i < 3; i++) { await bumpIndex(B.page); await sleep(250); await pollNow(A.page); await retryTick(A.page); await sleep(500); }
      const lineReqs = A.ctl.reqs.filter(r => r.m === 'PUT' && r.key === 'bid-items' && r.q.projectId === 'gw').length - lines0;
      ok('Refused on a line PUT, then three polls and retries: one request', lineReqs === 1 && count(A.ctl, 'PUT', JK('gw')) === gwWhole,
        J({ lineReqs, whole: count(A.ctl, 'PUT', JK('gw')) - gwWhole }));
      const gwLines = (await notices(A.page)).filter(n => /^gw:/.test(n.key));
      ok('  one message: "Your change to Greenwood was not saved: This change could not be saved. Reload the page, then make the change again."', gwLines.length === 1
        && /Your change to Greenwood was not saved: This change could not be saved\. Reload the page, then make the change again\./.test(gwLines[0].text), J(gwLines));
      await closeNotices(A.page);
    }
    // Conflict while the record keeps the version the page sent on.
    fakeNext(A.ctl, 'PUT', JK('ua'), 1, 409, CONFLICT);
    const getsUa = count(A.ctl, 'GET', JK('ua')), putsUa = count(A.ctl, 'PUT', JK('ua'));
    await setField(A.page, 'ua', 'notes', 'gate code 4411');
    await settle(A.page, 'ua');
    for (let i = 0; i < 2; i++) { await retryTick(A.page); await pollNow(A.page); await sleep(400); }
    const ref = await noticeOf(A.page, /^ua:refused$/);
    ok('a Conflict on an unchanged version: one request, one read, no re-send', count(A.ctl, 'PUT', JK('ua')) - putsUa === 1 && count(A.ctl, 'GET', JK('ua')) - getsUa === 1,
      J({ puts: count(A.ctl, 'PUT', JK('ua')) - putsUa, gets: count(A.ctl, 'GET', JK('ua')) - getsUa }));
    ok('  one message: "Your change to Union HS was not saved: This change could not be saved. Reload the page, then make the change again."',
      ref && /Your change to Union HS was not saved: This change could not be saved\. Reload the page, then make the change again\./.test(ref.text), J(await notices(A.page)));
    ok('  no leave question for it', await A.page.evaluate(() => !_jobUnsavedNames().length), J(await A.page.evaluate(() => _jobUnsavedNames())));
    await bumpIndex(B.page); await sleep(250); await pollNow(A.page);
    ok('  the job replaced at the next read', await until(async () => (await proj(A.page, 'ua')).notes !== 'gate code 4411'), J((await proj(A.page, 'ua')).notes));
    await closeNotices(A.page);

    // ── T20 ──
    console.log(`\n══════════ ${PG.div}: a line and a whole save together (T20) ══════════`);
    for (const [order, first] of [['the line, then the whole', 'line'], ['the whole, then the line', 'whole']]) {
      const r0 = A.ctl.reqs.length, s0 = A.ctl.resps.length;
      await A.page.evaluate(f => {
        const p = getProj('ua');
        const ln = () => { p.bidItems[0].quantity = String(Number(p.bidItems[0].quantity) + 100); patchBidItem('ua', p.bidItems[0].id); };
        const whole = () => { p.notes = 'T20 ' + f; saveProject('ua'); };
        (f === 'line' ? ln : whole)(); _flushPendingProjectSaves({ keepalive: false });
        (f === 'line' ? whole : ln)(); _flushPendingProjectSaves({ keepalive: false });
      }, first);
      await settle(A.page, 'ua');
      const sent = A.ctl.reqs.slice(r0).filter(r => r.m === 'PUT' && (r.key === JK('ua') || (r.key === 'bid-items' && r.q.projectId === 'ua')));
      const got = A.ctl.resps.slice(s0).filter(r => r.m === 'PUT' && (r.key === JK('ua') || r.key === 'bid-items'));
      rec = await getKey(JK('ua'));
      ok(`${order}: sent in order, the second on the first's version, both landing first time`,
        sent.length === 2 && (first === 'line' ? sent[0].key === 'bid-items' : sent[0].key === JK('ua')) && sent[1].body.baseVersion === got[0].version
          && got.every(r => r.status === 200) && rec.notes === 'T20 ' + first,
        J({ sent: sent.map(r => [r.key, r.body && r.body.baseVersion]), got: got.map(r => [r.key, r.status, r.version]) }));
    }

    // ── T31 ──
    console.log(`\n══════════ ${PG.div}: below level 3 (T31) ══════════`);
    {
      const L2 = await openPage(browser, 'lead');
      await setField(B.page, 'ua', 'end-date', '2027-04-30');
      await settle(B.page, 'ua');
      const priceBefore = (await getKey(JK('ua'))).bidItems.map(b => String(b.unit_cost)).join();
      await setField(L2.page, 'ua', 'client', 'Union SD (L2)');
      await settle(L2.page, 'ua');
      rec = await getKey(JK('ua'));
      const puts = L2.ctl.reqs.filter(r => r.m === 'PUT' && r.key === JK('ua'));
      ok("a level 2 tab's change meeting a colleague's: sent again once, and landed", puts.length === 2 && rec.client === 'Union SD (L2)' && rec['end-date'] === '2027-04-30',
        J({ puts: puts.length, c: rec.client, e: rec['end-date'] }));
      ok("  the stored prices stand", rec.bidItems.map(b => String(b.unit_cost)).join() === priceBefore, J({ p: rec.bidItems.map(b => b.unit_cost), priceBefore }));
      ok('  no page errors on the level 2 tab', !L2.errors.length, J(L2.errors));
      await L2.ctx.close();
    }

    // ── T19 ──
    console.log(`\n══════════ ${PG.div}: one request per job (T19) ══════════`);
    {
      await A.page.evaluate(() => loadProjects());
      const r0 = A.ctl.reqs.length, s0 = A.ctl.resps.length;
      const first = holdNext(A.ctl, 'PUT', JK('ua'));
      await setField(A.page, 'ua', 'notes', 'T19 first');
      await first.came;
      await setField(A.page, 'ua', 'super', 'T19 second');
      await sleep(500);
      const outHeld = A.ctl.reqs.slice(r0).filter(r => r.m === 'PUT' && r.key === JK('ua')).length;
      first.go();
      await settle(A.page, 'ua');
      const sent = A.ctl.reqs.slice(r0).filter(r => r.m === 'PUT' && r.key === JK('ua'));
      const got = A.ctl.resps.slice(s0).filter(r => r.m === 'PUT' && r.key === JK('ua'));
      rec = await getKey(JK('ua'));
      ok('a second save of the job waits while the first is out: one request out at a time (before, both went at once)', outHeld === 1, outHeld);
      ok("  the second goes on the first's version, both land first time, and the stored copy is the newest",
        sent.length === 2 && got.length === 2 && got.every(r => r.status === 200) && sent[1].body.baseVersion === got[0].version
          && rec.notes === 'T19 first' && rec.super === 'T19 second',
        J({ sent: sent.map(r => r.body && r.body.baseVersion), got: got.map(r => [r.status, r.version]), notes: rec.notes, sup: rec.super }));
    }

    // ── T42 ──
    console.log(`\n══════════ ${PG.div}: reads adopt by order (T42) ══════════`);
    {
      fakeNext(A.ctl, 'PUT', JK('ua'), 1, 503, { error: 'Service unavailable' });
      fakeNext(A.ctl, 'GET', JK('ua'), 1, 503, { error: 'Service unavailable' });
      await setField(A.page, 'ua', 'pm', 'T42 parked');
      ok('a save parked', await until(() => parked(A.page, 'ua')));
      const late = lateNext(A.ctl, 'GET', '_batch');
      const reading = A.page.evaluate(() => loadProjects());
      await late.came;
      const s0 = A.ctl.resps.length;
      await retryTick(A.page);
      await settle(A.page, 'ua');
      const landed = A.ctl.resps.slice(s0).filter(r => r.m === 'PUT' && r.key === JK('ua') && r.status === 200).pop();
      ok('  the retry lands it while the read is out', Boolean(landed) && (await getKey(JK('ua'))).pm === 'T42 parked', J(landed && landed.status));
      late.go();
      const took = await reading;
      const after = await A.page.evaluate(() => ({ pm: getProj('ua').pm, v: typeof _jobBase !== 'undefined' && _jobBase.ua && _jobBase.ua.v }));
      ok('the read, answered with the copy from before the save: taken, the job keeping the saved copy and its version',
        took === true && after.pm === 'T42 parked' && Boolean(landed) && after.v === landed.version, J({ took, after, v: landed && landed.version }));
      await B.page.evaluate(() => loadProjects());
      await setField(B.page, 'ua', 'client', 'Union SD (T42)');
      await settle(B.page, 'ua');
      const bLanded = B.ctl.resps.filter(r => r.m === 'PUT' && r.key === JK('ua') && r.status === 200).pop();
      const p0 = count(A.ctl, 'PUT', JK('ua'));
      const took2 = await A.page.evaluate(() => loadProjects());
      await sleep(300);
      const next = await A.page.evaluate(() => ({ pm: getProj('ua').pm, client: getProj('ua').client, v: typeof _jobBase !== 'undefined' && _jobBase.ua && _jobBase.ua.v }));
      ok("  the next read takes the record: the colleague's change and the saved one, on the record's version, nothing sent",
        took2 === true && next.client === 'Union SD (T42)' && next.pm === 'T42 parked' && Boolean(bLanded) && next.v === bLanded.version
          && count(A.ctl, 'PUT', JK('ua')) === p0 && !(await notices(A.page)).length, J({ next, v: bLanded && bLanded.version, n: await notices(A.page) }));
    }

    // ── T43 ──
    console.log(`\n══════════ ${PG.div}: a created job's base (T43) ══════════`);
    {
      const NEW = new RegExp('^' + PG.pre + 'project_(?!(ua|pc|gw|rc1|rc2)$)');
      const r0 = A.ctl.reqs.length, s0 = A.ctl.resps.length;
      fakeNext(A.ctl, 'PUT', NEW, 1, 0, null, { drop: true });
      const reread = holdNext(A.ctl, 'GET', NEW);
      const nid = await A.page.evaluate(() => { addProject(); return projectsList[projectsList.length - 1].id; });
      const readAgain = await Promise.race([reread.came.then(() => true), sleep(15000).then(() => false)]);
      ok('a job created, its answer lost: the job read again', readAgain);
      await A.page.evaluate(i => { updateProjectField(i, 'project-name', 'T43 New Job'); _flushPendingProjectSaves({ keepalive: false }); }, nid);
      reread.go();
      await settle(A.page, nid);
      const key = JK(nid);
      const sent = A.ctl.reqs.slice(r0).filter(r => r.m === 'PUT' && r.key === key);
      const got = A.ctl.resps.slice(s0).filter(r => r.key === key);
      const read = got.find(r => r.m === 'GET');
      const changed = sent.length > 1 ? Object.keys(Object.assign({}, sent[0].body.value, sent[1].body.value))
        .filter(k => J(sent[0].body.value[k]) !== J(sent[1].body.value[k])) : null;
      rec = await getKey(key);
      ok('a job created, its answer lost, then edited: the create sent once, with no version',
        sent.length >= 2 && !sent[0].body.baseVersion && sent.slice(1).every(r => r.body.baseVersion) && got[0].m === 'PUT' && got[0].status === 0,
        J({ sent: sent.map(r => r.body.baseVersion || null), got: got.map(r => [r.m, r.status]) }));
      ok('  the read settles the create as landed, and only the edit goes on, on the version read',
        Boolean(read) && read.status === 200 && sent[1].body.baseVersion === read.version && J(changed) === J(['project-name'])
          && got.filter(r => r.m === 'PUT').slice(1).every(r => r.status === 200),
        J({ changed, read: read && [read.status, read.version], got: got.map(r => [r.m, r.status]) }));
      ok('  stored once, with the edit; nothing listed', rec && rec['project-name'] === 'T43 New Job' && !(await notices(A.page)).length,
        J({ rec: rec && rec['project-name'], n: await notices(A.page) }));
      for (const [rid, edit] of [['rc1', null], ['rc2', 'T43 pm']]) {
        const rkey = JK(rid);
        await A.page.evaluate(i => {
          const arr = JSON.parse(localStorage.getItem(PROJECTS_KEY) || '[]');
          arr.push({ id: i, 'project-name': 'Recovered ' + i, status: 'Bidding', bidItems: [], dailyRows: [] });
          localStorage.setItem(PROJECTS_KEY, JSON.stringify(arr));
        }, rid);
        const idx = await getKey(PG.pre + 'projects_index');
        await putKey(PG.pre + 'projects_index', Object.assign({}, idx, { ids: idx.ids.concat([rid]), _ts: Date.now() }));
        const create = holdNext(A.ctl, 'PUT', rkey);
        const p0 = A.ctl.reqs.length, q0 = A.ctl.resps.length;
        const reading = A.page.evaluate(() => loadProjects());
        const came = await Promise.race([create.came.then(() => true), sleep(15000).then(() => false)]);
        await putKey(rkey, { id: rid, 'project-name': 'Recovered ' + rid, status: 'Bidding', client: 'Made elsewhere', bidItems: [] });
        if (edit && came) await A.page.evaluate(([i, v]) => { updateProjectField(i, 'pm', v); _flushPendingProjectSaves({ keepalive: false }); }, [rid, edit]);
        create.go();
        await reading;
        await settle(A.page, rid);
        const puts = A.ctl.reqs.slice(p0).filter(r => r.m === 'PUT' && r.key === rkey);
        const ans = A.ctl.resps.slice(q0).filter(r => r.m === 'PUT' && r.key === rkey);
        rec = await getKey(rkey);
        const shown = await proj(A.page, rid);
        if (!edit) {
          ok('a recovery create meeting a record made meanwhile, with no edit since: nothing more sent, the page takes the record',
            came && puts.length === 1 && !puts[0].body.baseVersion && ans[0].status === 409 && rec.client === 'Made elsewhere'
              && shown && shown.client === 'Made elsewhere' && !(await notices(A.page)).length,
            J({ came, puts: puts.length, ans: ans.map(r => r.status), rec, shown: shown && shown.client }));
        } else {
          ok('  with an edit since: only the edit goes on the record, on its version',
            came && puts.length >= 2 && ans[0].status === 409 && puts.slice(1).every(r => r.body.baseVersion) && ans.slice(1).every(r => r.status === 200)
              && rec.client === 'Made elsewhere' && rec.pm === 'T43 pm' && !(await notices(A.page)).length,
            J({ came, puts: puts.map(r => r.body.baseVersion || null), ans: ans.map(r => r.status), rec, n: await notices(A.page) }));
        }
      }
    }

    // ── T41 ──
    console.log(`\n══════════ ${PG.div}: leaving with a save waiting (T41) ══════════`);
    {
      const C = await openPage(browser, 'office');
      await C.page.mouse.click(600, 400);
      await C.page.evaluate(() => updateProjectField('ua', 'client', 'Union SD (leave)'));
      C.ctl.dialogs.length = 0;
      await C.page.close({ runBeforeUnload: true });
      await sleep(800);
      ok('an unload with a whole save waiting asks to confirm', C.ctl.dialogs.some(d => d.type === 'beforeunload'), J(C.ctl.dialogs));
      await settle(C.page, 'ua');
      ok('  Stay: the cycle finishes and the change lands', (await getKey(JK('ua'))).client === 'Union SD (leave)');
      const h2 = holdNext(C.ctl, 'PUT', JK('ua'));
      await C.page.evaluate(() => { updateProjectField('ua', 'client', 'Union SD X'); _flushPendingProjectSaves({ keepalive: false }); });
      await h2.came;
      await C.page.evaluate(() => updateProjectField('ua', 'pm', 'Y. Park'));
      C.ctl.dialogs.length = 0;
      await C.page.close({ runBeforeUnload: true });
      await sleep(800);
      ok('edit X out and edit Y waiting: asked', C.ctl.dialogs.some(d => d.type === 'beforeunload'));
      h2.go();
      await settle(C.page, 'ua');
      rec = await getKey(JK('ua'));
      ok('  Stay lands both, nothing listed', rec.client === 'Union SD X' && rec.pm === 'Y. Park' && !(await notices(C.page)).length, J({ c: rec.client, pm: rec.pm, n: await notices(C.page) }));
      C.ctl.dialogs.length = 0;
      await C.page.close({ runBeforeUnload: true });
      await sleep(800);
      ok('with nothing waiting, out or parked, the page leaves without asking', !C.ctl.dialogs.length && C.page.isClosed(), J(C.ctl.dialogs));
      await C.ctx.close();
    }
  }

  // ── T47 ──
  console.log(`\n══════════ ${PG.div}: signed out (T47) ══════════`);
  {
    const S = await openPage(browser, 'office');
    fakeNext(S.ctl, 'PUT', JK('ua'), 1, 401, { error: 'no' });
    await setField(S.page, 'ua', 'client', 'Union SD (401)');
    await until(() => S.page.evaluate(() => typeof _jobQ !== 'undefined' && Boolean(_jobQ.ua && _jobQ.ua.signedOut)));
    const so = await noticeOf(S.page, /^ua:signedout$/);
    ok('a whole save answered 401: "Your session has expired, so your change to Union HS was not saved. Sign in again, then make the change again."',
      so && /Your session has expired, so your change to Union HS was not saved\. Sign in again, then make the change again\./.test(so.text) && !/kept/.test(so.text), J(await notices(S.page)));
    const p401 = count(S.ctl, 'PUT', JK('ua'));
    await retryTick(S.page);
    await B.page.evaluate(() => loadProjects());
    await setField(B.page, 'ua', 'status', 'Bid');
    await settle(B.page, 'ua');
    await bumpIndex(B.page); await sleep(250);
    await pollNow(S.page); await sleep(800);
    ok('  no retry or poll re-sends it', count(S.ctl, 'PUT', JK('ua')) === p401);
    const ua401 = await proj(S.page, 'ua');
    ok("  a jobs read re-applies onto it: the person's client kept on the page, the colleague's status taken", ua401.client === 'Union SD (401)' && ua401.status === 'Bid', J({ c: ua401.client, s: ua401.status }));
    if (PG.full) {
      // Eight Conflicts: the poll below runs the retry too, and its four keep
      // the job parked. (A change that lands as the page signs out is not
      // named on the sign-in page: the note follows what is still not saved.)
      fakeNext(S.ctl, 'PUT', JK('gw'), 8, 409, CONFLICT, { before: () => touchKey(JK('gw')) });
      await setField(S.page, 'gw', 'client', 'Greenwood (parked)');
      await until(() => parked(S.page, 'gw'));
      fakeNext(S.ctl, 'GET', PG.pre + 'projects_index', 5, 401, { error: 'no' });
      S.ctl.dialogs.length = 0;
      await S.page.mouse.click(600, 400);
      await pollNow(S.page);
      await S.page.waitForURL(/index\.html/, { timeout: 10000 }).catch(() => {});
      ok("logout() from the next read's 401 leaves with no question, also with a job parked", /index\.html/.test(S.page.url()) && !S.ctl.dialogs.some(d => d.type === 'beforeunload'),
        J({ url: S.page.url(), d: S.ctl.dialogs }));
      const signIn = await S.page.evaluate(() => document.body.innerText).catch(() => '');
      ok('  the sign-in page names both jobs: "You were signed out. Your change to Greenwood and Union HS was not saved: make it again."',
        /You were signed out\. Your change to (Greenwood and Union HS|Union HS and Greenwood) was not saved: make it again\./.test(signIn), signIn.slice(0, 400));
    }
    await S.ctx.close();
  }
  if (PG.full) {
    const P = await openPage(browser, 'office', PHONE);
    fourConflicts(P.ctl, 'ua');
    await setField(P.page, 'ua', 'job-number', '2481-P');
    await until(() => parked(P.page, 'ua'));
    P.ctl.dialogs.length = 0;
    P.ctl.answer = 'dismiss';
    const xb = await P.page.locator('#job-notices .job-notice[data-key="ua:parked"] .job-notice-close').boundingBox();
    if (xb) await P.page.touchscreen.tap(xb.x + xb.width / 2, xb.y + xb.height / 2);
    await sleep(150);
    ok('the parked line closed on the phone: the job still parked', Boolean(xb) && await parked(P.page, 'ua') && !(await noticeOf(P.page, /^ua:parked$/)));
    const signOutBtn = P.page.locator('#header-actions button', { hasText: 'Sign Out' }).first();
    const visible = await signOutBtn.isVisible().catch(() => false);
    const bb = visible ? await signOutBtn.boundingBox() : null;
    const hit = bb && await P.page.evaluate(([x, y]) => { const el = document.elementFromPoint(x, y); return Boolean(el && el.closest('#header-actions')); }, [bb.x + bb.width / 2, bb.y + bb.height / 2]);
    ok("  Sign Out on the phone's header, tappable", Boolean(hit), J({ visible, bb }));
    if (hit) await P.page.touchscreen.tap(bb.x + bb.width / 2, bb.y + bb.height / 2);
    else await P.page.evaluate(() => _jobSignOut());
    await sleep(500);
    const q = P.ctl.dialogs.find(d => d.type === 'confirm');
    ok('Sign Out with a parked job asks in the page: "Union HS has a change that is not saved yet. Sign out anyway and lose it?"',
      q && q.message === 'Union HS has a change that is not saved yet. Sign out anyway and lose it?', J(P.ctl.dialogs));
    ok('  Cancel: still signed in', pageRe().test(P.page.url()) && await P.page.evaluate(() => Boolean(localStorage.getItem('fct_token'))));
    await retryTick(P.page);
    await settle(P.page, 'ua');
    ok('  and the retry lands it', (await getKey(JK('ua')))['job-number'] === '2481-P');
    await P.page.evaluate(() => { window.__stay = e => { e.preventDefault(); e.returnValue = ''; }; window.addEventListener('beforeunload', window.__stay); });
    await P.page.touchscreen.tap(200, 400);
    P.ctl.dialogs.length = 0;
    await P.page.evaluate(() => logout());
    await sleep(600);
    const latched = await P.page.evaluate(() => _loggingOut).catch(() => null);
    await sleep(2200);
    const after = await P.page.evaluate(() => ({ latch: _loggingOut, url: location.href })).catch(() => null);
    ok('a Stay during logout(): 2 s later the latch is clear', P.ctl.dialogs.some(d => d.type === 'beforeunload') && latched === true && after && after.latch === false,
      J({ d: P.ctl.dialogs, latched, after }));
    await P.ctx.close();
  }
  {
    const D = await openPage(browser, 'office');
    await D.page.evaluate(() => { window.__stay = e => { e.preventDefault(); e.returnValue = ''; }; window.addEventListener('beforeunload', window.__stay); });
    await D.page.mouse.click(600, 400);
    await D.page.evaluate(() => switchDivision());
    await sleep(800);
    ok(`switchDivision with a Stay: fct_division still "${PG.div}"`, await D.page.evaluate(() => localStorage.getItem('fct_division')) === PG.div);
    const stays = D.ctl.dialogs.filter(d => d.type === 'beforeunload').length;
    await D.page.evaluate(() => window.removeEventListener('beforeunload', window.__stay));
    await D.page.mouse.click(600, 420);
    await D.page.evaluate(() => switchDivision());
    const arrived = await until(() => D.page.evaluate(() => sessionStorage.getItem('__div_on_arrival')).catch(() => null), 10000);
    const onArrival = await D.page.evaluate(() => sessionStorage.getItem('__div_on_arrival')).catch(() => 'x');
    ok('  after pagehide it is removed: the division picker finds none', stays === 1 && arrived && onArrival === 'null',
      J({ url: D.page.url(), onArrival, d: D.ctl.dialogs }));
    await D.ctx.close();
  }

  ok('no page errors on the two tabs', !A.errors.length && !B.errors.length, J([A.errors, B.errors]));
  await A.ctx.close(); await B.ctx.close();

  // ── T49 ──
  for (const [label, view] of PG.full ? [['desk', DESK], ['phone', PHONE]] : [['desk', DESK]]) {
    console.log(`\n══════════ ${PG.div}: four messages at once, ${label} (T49) ══════════`);
    await seed();
    await sleep(200);
    const M = await openPage(browser, 'office', view);
    const O = await openPage(browser, 'peer');
    fakeNext(M.ctl, 'PUT', JK('ua'), 1, 503, { error: 'Service unavailable' });
    fakeNext(M.ctl, 'GET', JK('ua'), 1, 503, { error: 'Service unavailable' });
    await setField(M.page, 'ua', 'client', 'Union (parked)');
    await until(() => parked(M.page, 'ua'));
    fakeNext(M.ctl, 'PUT', JK('pc'), 1, 409, { error: 'Refused', detail: 'This change could not be saved. Reload the page, then make the change again.' });
    await setField(M.page, 'pc', 'client', 'PC (refused)');
    await until(async () => Boolean(await noticeOf(M.page, /^pc:refused$/)));
    await M.page.evaluate(() => _showPageOutOfDate());
    await O.page.evaluate(() => { const p = getProj('gw'); p.bidItems = p.bidItems.filter(b => b.id !== 'b-gw2'); saveProject('gw'); _flushPendingProjectSaves({ keepalive: false }); });
    await settle(O.page, 'gw');
    await M.page.evaluate(() => { getProj('gw').bidItems.find(b => b.id === 'b-gw2').quantity = '900'; patchBidItem('gw', 'b-gw2'); _flushPendingProjectSaves({ keepalive: false }); });
    await settle(M.page, 'gw');
    const four = await M.page.evaluate(() => {
      const box = document.getElementById('job-notices');
      const vw = innerWidth, vh = innerHeight;
      return { scrolls: box.scrollHeight > box.clientHeight + 1, lines: [...box.querySelectorAll('.job-notice')].map(el => {
        const r = el.getBoundingClientRect();
        return { key: el.dataset.key, text: el.innerText, inView: r.top >= 0 && r.bottom <= vh && r.left >= 0 && r.right <= vw + 0.5,
                 wide: el.scrollWidth > el.clientWidth + 1 };
      }) };
    });
    const keys = four.lines.map(l => l.key);
    ok('parked, refused, out of date, not kept: four lines', four.lines.length === 4 && /^ua:parked$/.test(keys[0]) && keys[1] === 'pc:refused' && keys[2] === 'page-rev' && /^gw:notkept:/.test(keys[3]), J(keys));
    ok('  all readable at once: within the screen, none cut off, no scrolling', four.lines.every(l => l.inView && !l.wide) && !four.scrolls, J(four));
    await retryTick(M.page);
    await settle(M.page, 'ua');
    const afterLand = (await notices(M.page)).map(n => n.key);
    ok("Union HS lands: its line goes; Penn Cambria's stays", (await getKey(JK('ua'))).client === 'Union (parked)' && !afterLand.includes('ua:parked') && afterLand.includes('pc:refused'), J(afterLand));
    const x = await M.page.locator('#job-notices .job-notice[data-key="page-rev"] .job-notice-close').boundingBox();
    if (x && view === PHONE) await M.page.touchscreen.tap(x.x + x.width / 2, x.y + x.height / 2);
    else if (x) await M.page.mouse.click(x.x + x.width / 2, x.y + x.height / 2);
    await sleep(200);
    const afterClose = (await notices(M.page)).map(n => n.key);
    ok('closing one line closes only that one', !afterClose.includes('page-rev') && afterClose.length === 2 && afterClose.includes('pc:refused'), J(afterClose));
    const pcPuts = count(M.ctl, 'PUT', JK('pc'));
    for (let i = 0; i < 3; i++) { await bumpIndex(O.page); await sleep(250); await pollNow(M.page); await retryTick(M.page); await sleep(400); }
    ok('the refused change: no re-send by any poll or retry, the job replaced at the next read', count(M.ctl, 'PUT', JK('pc')) === pcPuts
      && (await proj(M.page, 'pc')).client === 'PCSD', J({ puts: count(M.ctl, 'PUT', JK('pc')) - pcPuts, client: (await proj(M.page, 'pc')).client }));
    ok('  no page errors', !M.errors.length && !O.errors.length, J([M.errors, O.errors]));
    await M.ctx.close(); await O.ctx.close();
  }

  // ── A review's cases ──
  console.log(`\n══════════ ${PG.div}: a box changed again after a colleague's save, while its first change was out ══════════`);
  await seed();
  {
    const A2 = await openPage(browser, 'office');
    const B2 = await openPage(browser, 'peer');
    const h = holdNext(A2.ctl, 'PUT', JK('ua'));
    await setField(A2.page, 'ua', 'job-number', '2481-A1');
    await h.came;
    await sleep(300);
    await setField(B2.page, 'ua', 'job-number', '2481-B1');
    await settle(B2.page, 'ua');
    await sleep(1500);
    // Typed 1.5 s after the colleague's value was stored.
    await A2.page.evaluate(() => { updateProjectField('ua', 'job-number', '2481-A2'); });
    await sleep(100);
    h.go();
    await settle(A2.page, 'ua', 15000);
    await sleep(1200);
    await settle(A2.page, 'ua', 15000);
    const r = await getKey(JK('ua'));
    ok('the later change stands, nothing listed (regression: before, weighed by its first change: the colleague\'s stood and "your value “2481-A2” was not saved")',
      r['job-number'] === '2481-A2' && !(await notices(A2.page)).some(n => /^ua:notkept:/.test(n.key)), J({ jn: r['job-number'], n: await notices(A2.page) }));

    if (PG.full) {
      console.log(`\n══════════ ${PG.div}: a lost answer that landed, then a colleague changed the same box ══════════`);
      await closeNotices(A2.page);
      fakeNext(A2.ctl, 'PUT', 'bid-items', 1, 0, null, { drop: true });
      const g = holdNext(A2.ctl, 'GET', JK('ua'));
      await A2.page.evaluate(() => { getProj('ua').bidItems.find(b => b.id === 'b-ua1').quantity = '81000'; patchBidItem('ua', 'b-ua1'); _flushPendingProjectSaves({ keepalive: false }); });
      await g.came;
      ok('  (control) its line landed', Number((await getKey(JK('ua'))).bidItems.find(b => b.id === 'b-ua1').quantity) === 81000);
      await B2.page.evaluate(() => loadProjects());
      await sleep(300);
      await B2.page.evaluate(() => { getProj('ua').bidItems.find(b => b.id === 'b-ua1').quantity = '83000'; patchBidItem('ua', 'b-ua1'); _flushPendingProjectSaves({ keepalive: false }); });
      await settle(B2.page, 'ua');
      g.go();
      await settle(A2.page, 'ua');
      const q = Number((await getKey(JK('ua'))).bidItems.find(b => b.id === 'b-ua1').quantity);
      const nk = await noticeOf(A2.page, /^ua:notkept:/);
      ok('the colleague\'s later quantity stands; the page says the person\'s may have been saved before it, not that it was not (regression: before, "your value “81000” was not saved")',
        q === 83000 && nk && nk.text === '⚠ The quantity of the bid line Site / Install on Union HS was changed by someone else to “83000”; your value “81000” may have been saved before that, and is not the value now.',
        J({ q, n: await notices(A2.page) }));
      await closeNotices(A2.page);

      console.log(`\n══════════ ${PG.div}: two jobs re-applied while a box has the focus ══════════`);
      const hpc = holdNext(A2.ctl, 'PUT', JK('pc'));
      await A2.page.evaluate(() => { updateProjectField('pc', 'client', 'PCSD Facilities'); _flushPendingProjectSaves({ keepalive: false }); });
      await hpc.came;
      await A2.page.evaluate(() => openBidView('ua'));
      await sleep(500);
      await A2.page.locator(`#btbody-ua input[oninput*="'b-ua1','quantity'"]`).first().click();
      await B2.page.evaluate(() => { const p = getProj('ua'); p.bidItems = p.bidItems.filter(b => b.id !== 'b-ua2'); saveProject('ua'); _flushPendingProjectSaves({ keepalive: false }); });
      await settle(B2.page, 'ua');
      await setField(B2.page, 'pc', 'notes', 'colleague');
      await settle(B2.page, 'pc');
      // Penn Cambria's save meets the Conflict and is re-applied, then Union
      // HS's line save meets the delete, both with the cursor in the box.
      hpc.go();
      await settle(A2.page, 'pc');
      await A2.page.keyboard.press('End');
      await A2.page.keyboard.type('5');
      await sleep(800);
      await settle(A2.page, 'ua');
      const focused = await A2.page.evaluate(() => document.activeElement && document.activeElement.tagName);
      await A2.page.evaluate(() => document.activeElement.blur());
      await sleep(800);
      const st = await A2.page.evaluate(() => ({
        rows: [...document.querySelectorAll('#btbody-ua input[oninput*="quantity"]')].map(i => (i.getAttribute('oninput').match(/'(b-[^']+)','quantity'/) || [])[1]).filter(Boolean),
        lines: getProj('ua').bidItems.map(b => b.id),
      }));
      ok('once the cursor leaves, the bid view is drawn as the job stands: no row of the line the colleague deleted (regression: before, only the first job waiting was drawn again)',
        focused === 'INPUT' && J(st.lines) === J(['b-ua1']) && J(st.rows) === J(['b-ua1']), J({ focused, st }));
    }
    ok('  no page errors', !A2.errors.length && !B2.errors.length, J([A2.errors, B2.errors]));
    await A2.ctx.close(); await B2.ctx.close();
  }

  console.log(`\n══════════ ${PG.div}: a parked job a colleague deletes, the jobs read before the retry ══════════`);
  await seed();
  {
    const A2 = await openPage(browser, 'office');
    const B2 = await openPage(browser, 'peer');
    fourConflicts(A2.ctl, 'pc');
    await setField(A2.page, 'pc', 'client', 'PCSD Facilities');
    ok('parked', await until(() => parked(A2.page, 'pc')));
    await B2.page.evaluate(() => deleteProject('pc'));
    await B2.page.fill('#dp-input', 'Penn Cambria');
    await B2.page.click('#dp-confirm');
    await until(async () => (await getKey(JK('pc'))) === null, 8000);
    ok('  (control) the colleague deleted it', (await getKey(JK('pc'))) === null);
    await A2.page.evaluate(() => loadProjects());
    const said = await until(async () => Boolean(await noticeOf(A2.page, /^pc:left$/)), 8000);
    const st = await A2.page.evaluate(() => ({ inList: Boolean(getProj('pc')), parked: Boolean(_jobQ.pc && _jobQ.pc.parked), failed: Boolean(_jobSaveFailed.pc), unsaved: _jobUnsavedNames() }));
    const left = await noticeOf(A2.page, /^pc:left$/);
    ok('the job leaves the list and the page says: "Penn Cambria was deleted since this page read it, so your change was not saved." (regression: before, nothing said, and its parked line stayed for good)',
      said && !st.inList && left && left.text === '⚠ Penn Cambria was deleted since this page read it, so your change was not saved.', J({ st, n: await notices(A2.page) }));
    ok('  the parked line goes, and nothing is left to save (regression: before, "an unnamed job" for the leave prompt and Sign Out)',
      !(await noticeOf(A2.page, /^pc:parked$/)) && !st.parked && !st.failed && !st.unsaved.length, J(st));
    const puts = count(A2.ctl, 'PUT', JK('pc'));
    await retryTick(A2.page); await sleep(400); await retryTick(A2.page); await sleep(400);
    ok('  the retry sends nothing', count(A2.ctl, 'PUT', JK('pc')) === puts, count(A2.ctl, 'PUT', JK('pc')) - puts);
    const asks = await A2.page.evaluate(() => { const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; });
    ok('  leaving asks nothing', !asks);
    ok('  no page errors', !A2.errors.length && !B2.errors.length, J([A2.errors, B2.errors]));
    await A2.ctx.close(); await B2.ctx.close();
  }

  if (PG.full) {
    console.log(`\n══════════ ${PG.div}: a note for the sign-in page left by a sign out the person stayed through ══════════`);
    await seed();
    const S = await openPage(browser, 'office');
    fourConflicts(S.ctl, 'pc');
    await setField(S.page, 'pc', 'client', 'PCSD Facilities');
    await until(() => parked(S.page, 'pc'));
    await S.page.mouse.click(5, 300);
    // Another leave prompt of the page's (the daily rows', the purchase
    // orders'), which does not look at the latch: Stay.
    await S.page.evaluate(() => { window.__other = e => { e.preventDefault(); e.returnValue = ''; }; window.addEventListener('beforeunload', window.__other); });
    S.ctl.answer = 'dismiss';
    await S.page.evaluate(() => logout()).catch(() => {});
    await sleep(3000);
    const stayed = await S.page.evaluate(() => ({ path: location.pathname, note: localStorage.getItem('fct_signout_note') })).catch(e => ({ err: String(e) }));
    ok('  (control) Stay: still on the page, the note naming the job left', pageRe().test(stayed.path || '') && /Penn Cambria/.test(stayed.note || ''), J(stayed));
    await S.page.evaluate(() => window.removeEventListener('beforeunload', window.__other));
    await setField(S.page, 'pc', 'notes', 'later edit');
    await settle(S.page, 'pc');
    const r = await getKey(JK('pc'));
    ok('  (control) a later edit carries the parked change: it lands', r.client === 'PCSD Facilities' && r.notes === 'later edit', J({ c: r.client, n: r.notes }));
    ok('the note goes once nothing is left unsaved (regression: before, it stayed)', await S.page.evaluate(() => localStorage.getItem('fct_signout_note')) === null,
      await S.page.evaluate(() => localStorage.getItem('fct_signout_note')));
    S.ctl.answer = 'accept';
    await S.page.evaluate(() => _jobSignOut()).catch(() => {});
    await S.page.waitForURL(/index\.html/, { timeout: 8000 }).catch(() => {});
    await sleep(1200);
    const signIn = await S.page.evaluate(() => document.body.innerText).catch(() => '');
    ok('  a later Sign Out: the sign-in page says nothing of a change not saved', /index\.html/.test(S.page.url()) && !/was not saved/.test(signIn), signIn.slice(0, 300));
    await S.ctx.close();
  }

  // ── The sales level (F5) ──
  if (PG.sales) {
    console.log(`\n══════════ ${PG.div}: the sales level ══════════`);
    await seed();
    {
      const L = await openPage(browser, 'lead');
      USERS.lead.divisionRoles = { [PG.div]: 'sales' };
      const p0 = L.ctl.reqs.length, s0 = L.ctl.resps.length;
      await setField(L.page, 'ua', 'contract-amount', '300000');
      await settle(L.page, 'ua');
      await sleep(400);
      const puts = L.ctl.reqs.slice(p0).filter(r => r.m === 'PUT' && r.key === JK('ua'));
      const got = L.ctl.resps.slice(s0).filter(r => r.m === 'PUT' && r.key === JK('ua'));
      rec = await getKey(JK('ua'));
      ok('a level 2 tab whose login was moved down to sales changes the contract: sent once, taken (200)',
        puts.length === 1 && got.length === 1 && got[0].status === 200 && Array.isArray(got[0].body && got[0].body.kept), J(got.map(r => [r.status, r.body])));
      ok('  the stored contract kept as it was', rec['contract-amount'] === '500000', rec['contract-amount']);
      const lines = await notices(L.page);
      const keptLine = lines.find(n => n.key === 'ua:kept');
      const want = keptLineFor(got[0] && got[0].body);
      ok(`  an information line, not a failure: "Union HS: ${want}"`, Boolean(keptLine) && keptLine.text === 'Union HS: ' + want
        && keptLine.bg === 'rgb(51, 65, 85)' && lines.length === 1, J(lines));
      ok('  the contract among what it names, and no line asks for a reload', got[0] && got[0].body && got[0].body.kept.includes('contract-amount')
        && !/reload/i.test(keptLine ? keptLine.text : ''), J(got[0] && got[0].body));
      ok('  not parked, nothing waiting, no leave question', !(await parked(L.page, 'ua')) && await idle(L.page, 'ua')
        && await L.page.evaluate(() => !_jobUnsavedNames().length));
      await retryTick(L.page); await pollNow(L.page); await sleep(500);
      ok('  and never sent again', L.ctl.reqs.slice(p0).filter(r => r.m === 'PUT' && r.key === JK('ua')).length === 1);
      ok('  no page errors', !L.errors.length, J(L.errors));
      USERS.lead.divisionRoles = { [PG.div]: LEVELS.lead };
      await L.ctx.close();
    }
    {
      // The same with a colleague's save meanwhile: the Conflict's read is
      // the copy the sales level is sent, with no contract.
      await seed();
      const L = await openPage(browser, 'lead');
      const C = await openPage(browser, 'peer');
      USERS.lead.divisionRoles = { [PG.div]: 'sales' };
      const s1 = L.ctl.resps.length;
      const hL = holdNext(L.ctl, 'PUT', JK('pc'));
      await setField(L.page, 'pc', 'contract-amount', '650000');
      await hL.came;
      await setField(C.page, 'pc', 'notes', 'colleague note');
      await settle(C.page, 'pc');
      hL.go();
      await settle(L.page, 'pc');
      rec = await getKey(JK('pc'));
      ok('a Conflict on the way: the contract kept as stored, the colleague\'s note stands', rec['contract-amount'] === '300000' && rec.notes === 'colleague note',
        J({ c: rec['contract-amount'], n: rec.notes }));
      const lines = await notices(L.page);
      const landed = L.ctl.resps.slice(s1).filter(r => r.m === 'PUT' && r.key === JK('pc') && r.status === 200).pop();
      const wantPc = keptLineFor(landed && landed.body);
      ok(`  the grey line "Penn Cambria: ${wantPc}", not a red one that someone else changed the contract (regression: before, it said so)`,
        lines.length === 1 && lines[0].key === 'pc:kept' && lines[0].bg === 'rgb(51, 65, 85)' && lines[0].text === 'Penn Cambria: ' + wantPc, J(lines));
      ok('  nothing waiting, no leave question', !(await parked(L.page, 'pc')) && await idle(L.page, 'pc') && await L.page.evaluate(() => !_jobUnsavedNames().length));
      ok('  no page errors', !L.errors.length && !C.errors.length, J([L.errors, C.errors]));
      USERS.lead.divisionRoles = { [PG.div]: LEVELS.lead };
      await L.ctx.close(); await C.ctx.close();
    }
    for (const field of ['pm', 'contract-type', 'site']) {
      // The same with a box of the job card (a person, a few-valued box, a
      // detail): the Conflict's read is the sales copy, which has no card;
      // the change put back on it is kept as stored and the person told so.
      await seed();
      const was = (await getKey(JK('pc')))[field];
      const L = await openPage(browser, 'lead');
      const C = await openPage(browser, 'peer');
      USERS.lead.divisionRoles = { [PG.div]: 'sales' };
      const s1 = L.ctl.resps.length;
      const hL = holdNext(L.ctl, 'PUT', JK('pc'));
      await setField(L.page, 'pc', field, 'Sample Value ' + field);
      await hL.came;
      await setField(C.page, 'pc', 'notes', 'colleague note');
      await settle(C.page, 'pc');
      hL.go();
      await settle(L.page, 'pc');
      rec = await getKey(JK('pc'));
      ok(`a Conflict on the way, the card's ${field} changed: kept as stored, the colleague's note stands`, J(rec[field]) === J(was) && rec.notes === 'colleague note',
        J({ f: rec[field], n: rec.notes }));
      const landed = L.ctl.resps.slice(s1).filter(r => r.m === 'PUT' && r.key === JK('pc') && r.status === 200).pop();
      ok(`  the answer names the ${field} kept (regression: the sales copy's card change was dropped without a word)`,
        Boolean(landed && landed.body && Array.isArray(landed.body.kept) && landed.body.kept.includes(field)), J(landed && landed.body));
      const lines = await notices(L.page);
      const wantCard = keptLineFor(landed && landed.body);
      ok(`  the grey line "Penn Cambria: ${wantCard}"`, lines.length === 1 && lines[0].key === 'pc:kept' && lines[0].bg === 'rgb(51, 65, 85)'
        && lines[0].text === 'Penn Cambria: ' + wantCard, J(lines));
      ok('  nothing waiting, no leave question', !(await parked(L.page, 'pc')) && await idle(L.page, 'pc') && await L.page.evaluate(() => !_jobUnsavedNames().length));
      ok('  no page errors', !L.errors.length && !C.errors.length, J([L.errors, C.errors]));
      USERS.lead.divisionRoles = { [PG.div]: LEVELS.lead };
      await L.ctx.close(); await C.ctx.close();
    }
    {
      // A job on the old single list with no record of its own, its bid
      // line unpriced: a sales tab puts it back on the list and its create
      // is refused once.
      const OLD = { id: 'oldjob', 'project-name': 'Old Field', 'job-number': '19-007', status: 'In Progress', client: 'Old SD', dailyRows: [],
        bidItems: [{ id: 'ob1', cost_code: 'Site', sub_code: 'Lines', unit: 'EA', quantity: '4', change_orders: [] }] };
      await putKey(PG.pre + 'projects', [OLD]);
      const S = await openPage(browser, 'sales');
      await until(async () => Boolean(await noticeOf(S.page, /^oldjob:/)), 8000);
      const creates = () => S.ctl.reqs.filter(r => r.m === 'PUT' && r.key === JK('oldjob'));
      const answers = S.ctl.resps.filter(r => r.m === 'PUT' && r.key === JK('oldjob'));
      ok('a sales tab, a job on the old list with no record: put back on the list, by its name',
        await S.page.evaluate(() => projectsList.some(p => p.id === 'oldjob' && p['project-name'] === 'Old Field')));
      ok("  its record's create refused (409 'insert-sales'), sent once", creates().length === 1 && answers.length === 1 && answers[0].status === 409
        && answers[0].body && answers[0].body.error === 'Refused', J(answers.map(r => [r.status, r.body])));
      ok('  no record stored', (await getKey(JK('oldjob'))) === undefined);
      const lines = (await notices(S.page)).filter(n => /^oldjob:/.test(n.key));
      ok('  one line: "Your change to Old Field was not saved: This job has no record on the server yet, …"', lines.length === 1 && lines[0].key === 'oldjob:refused'
        && /^⚠ Your change to Old Field was not saved: This job has no record on the server yet, and only a page that shows its contract and invoices can save it, so it was not saved\./.test(lines[0].text),
        J(lines));
      for (let i = 0; i < 3; i++) { await pollNow(S.page); await retryTick(S.page); await sleep(500); }
      ok('  three polls and retries later: still sent once, still one line', creates().length === 1 && (await notices(S.page)).filter(n => /^oldjob:/.test(n.key)).length === 1,
        J({ n: creates().length, lines: await notices(S.page) }));
      ok('  no page errors', !S.errors.length, J(S.errors));
      await S.ctx.close();
    }
  }
}

(async () => {
  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] });
  try {
    for (const name of WANT) {
      PG = PAGES[name];
      try { await runPage(browser); }
      catch (e) { failed++; console.log(`  ✗ [${PG.div}] threw: ` + (e && e.stack || e)); }
    }
  } finally {
    await browser.close().catch(() => {});
    await pool.query('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']).catch(() => {});
    await pool.query('DELETE FROM daily_tracking WHERE company_code = $1', [CO]).catch(() => {});
    await pool.end().catch(() => {});
    server.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
