#!/usr/bin/env node
'use strict';
/**
 * Turf's job saves (actions spec 2.9 to 2.11), in a real browser: two
 * tracker.html tabs over the real job, bid-line and daily-row handlers and a
 * real Postgres, at a desk (1366 x 768) and on a phone (390 x 844).
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-job-sync-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser)
 *
 * The page saves each job on the version it last read or saved; a save that
 * meets someone else's change reads the job again, puts the person's own
 * changes onto it and sends that. Checked here (spec tests):
 *
 *   T16  two tabs changing different fields of a job: both stored;
 *   T17  the same field: changed before the colleague's save (the request
 *        held), the stored value stands and the page says so; changed
 *        after, the person's value, also when the change was made while the
 *        tab's own save of another field was out;
 *   T18  a line's quantity changed in one tab while the other adds an
 *        invoice and deletes another line: all three stand; a change to a
 *        line deleted meanwhile: dropped, with the message;
 *   T19  one request per job: a second save waits for the first's answer
 *        and goes on its version; the stored copy is the newest;
 *   T21  four Conflicts park the job, its line in the message list; a jobs
 *        read meanwhile re-applies the change; the retry timer (not the
 *        poll) lands it with the tab hidden, and the line goes; nothing sent
 *        while the session is over;
 *   T22  an Info box focused while a re-apply lands keeps its focus and
 *        value; after focusout the typed value is stored;
 *   T23  the planner open while a colleague saves a day: both days stand;
 *   T24  the bid quick edit left open while a colleague changes a quantity,
 *        the person changing only the unit cost: the quantity stands;
 *   T27  a schedule read that fails says so and saves nothing; two schedule
 *        tabs changing different rows: both stand;
 *   T28  two tabs changing different bonus figures: both stand;
 *   T29  a pin below level 3: the PATCH carries the base, a Conflict re-applies
 *        and sends it again;
 *   T30  archive and restore: the next save lands on the first try;
 *   T35  a job archived in one tab while the other edits it: nothing written
 *        into the archived record, one message, the job in the archive;
 *   T38  a lost answer: the read settles it, nothing doubled; a failed read
 *        parks the job and the retry settles it;
 *   T39  refused once: Archived on a line PUT and three polls, one request
 *        and one message; Conflict on an unchanged version: one request,
 *        one read, the reload message, no re-send;
 *   T42  a jobs read sent before a save and answered after it landed, with
 *        the copy from before: the job keeps the saved copy and its version;
 *        the next read takes the record;
 *   T43  a job created on the page and edited while the create's answer was
 *        lost: the read settles the create, and only the edit goes on, on the
 *        version read; a recovery create meeting a record made meanwhile puts
 *        the edits made since on it, and sends nothing with none;
 *   T41  leaving with a save waiting asks first; Stay lets it land (an edit
 *        out and one waiting: both); with nothing waiting, no question;
 *   T47  a save answered 401: the not-saved line, nothing re-sent, a jobs
 *        read re-applies onto it; logout() from the next 401 leaves with no
 *        question and the sign-in page names both jobs; Sign Out with a
 *        parked job asks in the page, Cancel keeps the session and the retry
 *        lands it; a Stay during logout() clears the latch after 2 s;
 *        switchDivision keeps fct_division through a Stay;
 *   T49  four messages at once (parked, refused, out of date, not kept), all
 *        readable on the desk and the phone; the parked one goes when its
 *        job lands, the others stay; closing one closes only that one.
 *   And a parked job a colleague deletes, the jobs read before the retry:
 *   told, the parked line gone, nothing left to save or to ask about.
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
const CO = 'TESTJOBSYNC';
const DESK  = { viewport: { width: 1366, height: 768 } };
const PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 };

const pool = new Pool({ connectionString: URL, max: 4 });
const neonShim = () => (strings, ...vals) => {
  if (typeof strings === 'string') return pool.query(strings, vals[0] || []).then(r => r.rows);
  const text = strings.reduce((q, s, i) => q + s + (i < vals.length ? '$' + (i + 1) : ''), '');
  return pool.query(text, vals).then(r => r.rows);
};

const USERS = {
  office: { userId: 1, username: 'office', name: 'Pat Office', companyCode: CO, role: 'admin', isPlatformAdmin: false,
            divisionRoles: { turf: 'admin' }, allowedDivisions: ['turf'] },
  peer:   { userId: 2, username: 'peer', name: 'Bo Colleague', companyCode: CO, role: 'admin', isPlatformAdmin: false,
            divisionRoles: { turf: 'admin' }, allowedDivisions: ['turf'] },
  lead:   { userId: 3, username: 'lead', name: 'Lee Foreman', companyCode: CO, role: 'level2', isPlatformAdmin: false,
            divisionRoles: { turf: 'level2' }, allowedDivisions: ['turf'] },
};
const whoOf = req => USERS[String((req.headers && (req.headers.authorization || req.headers.Authorization)) || '').replace(/^Bearer\s+/, '')] || null;
const AUTH = path.resolve(ROOT, 'api/lib/auth.js');
const SYNC = path.resolve(ROOT, 'api/lib/sync-normalized.js');
const realAuth = require(AUTH);
const authStub = Object.assign({}, realAuth, {
  requireAuth: async (req, res) => { const u = whoOf(req); if (!u) { res.status(401).json({ error: 'no' }); return null; } return u; },
  requireDivision: async (req, res) => {
    const u = whoOf(req); if (!u) { res.status(401).json({ error: 'no' }); return null; }
    return { payload: u, division: (req.query && req.query.division) || 'turf' };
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

const server = http.createServer((req, res) => {
  const f = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : 'text/html' });
  res.end(fs.readFileSync(f));
});
const BASE = new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(d).slice(0, 700) : '')); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(cond, ms = 10000) { const end = Date.now() + ms; while (Date.now() < end) { if (await cond()) return true; await sleep(100); } return false; }
const J = v => JSON.stringify(v);

// ── The company's jobs ───────────────────────────────────────────────────
const line = (id, sub, qty, uc) => ({ id, cost_code: 'Turf', sub_code: sub, unit: 'SF', quantity: String(qty), unit_cost: String(uc), change_orders: [] });
const JOBS = () => ({
  ua: { id: 'ua', 'project-name': 'Union HS', 'job-number': '2481', status: 'In Progress', client: 'Union SD',
        'contract-amount': '500000', 'start-date': '2026-09-01', 'end-date': '2027-03-31',
        bidItems: [line('b-ua1', 'Install', 80000, 5), line('b-ua2', 'Sod', 1000, 2)],
        invoices: [{ id: 'i1', date: '2026-11-01', amount: '1000', number: '101', note: '' }], invoiced: '1000' },
  pc: { id: 'pc', 'project-name': 'Penn Cambria', 'job-number': '26119', status: 'In Progress', client: 'PCSD',
        'contract-amount': '300000', 'start-date': '2026-09-01', 'end-date': '2026-12-31',
        bidItems: [line('b-pc1', 'Install', 60000, 5.25), line('b-pc2', 'Sod', 500, 2)] },
  gw: { id: 'gw', 'project-name': 'Greenwood', 'job-number': '26120', status: 'In Progress', client: 'Greenwood SD',
        'contract-amount': '200000', 'start-date': '2026-10-01', 'end-date': '2027-01-31',
        bidItems: [line('b-gw1', 'Install', 40000, 5), line('b-gw2', 'Sod', 800, 2)] },
});
const ROWS = [['ua-1', 'ua', '2026-11-10', 40, 30, 20000], ['pc-1', 'pc', '2026-11-11', 32, 32, 15000]];
async function seed() {
  await pool.query('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await pool.query('DELETE FROM daily_tracking WHERE company_code = $1', [CO]);
  for (const j of Object.values(JOBS())) await putKey('fct_project_' + j.id, j);
  await putKey('fct_projects_index', { ids: ['ua', 'pc', 'gw'], archived: [], _ts: 1000 });
  await putKey('fct_lists', { equipment: [], employees: [{ name: 'Dale' }, { name: 'Ann' }], suppliers: [] });
  await putKey('fct_fin_settings', { overhead: 6, target: 15, share: 50 });
  await putKey('fct_conschedule_ua', { v: 1, header: { heading: 'Union HS', date: '2026-12-01' },
    rows: [{ id: 'r1', kind: 'task', description: 'Mobilize', start: '2026-12-01', end: '2026-12-02' },
           { id: 'r2', kind: 'task', description: 'Grade', start: '2026-12-03', end: '2026-12-09' }] });
  for (const r of ROWS) {
    await pool.query(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, employee, cost_code, sub_code, labor_hours, rate, quantity)
      VALUES ($1, $2, $3, 'turf', $4, 'Dale', 'Turf', 'Install', $5, $6, $7)`, [r[0], r[1], CO, r[2], r[3], r[4], r[5]]);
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
  await page.addInitScript(({ t, user }) => {
    // Signed in once: a page this tab goes to after signing out is not.
    if (!sessionStorage.getItem('__signed_in')) {
      sessionStorage.setItem('__signed_in', '1');
      localStorage.setItem('fct_token', t);
      localStorage.setItem('fct_user', JSON.stringify(user));
      localStorage.setItem('fct_division', 'turf');
    }
    ['turf', 'paving', 'kiewit', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    // The division as the division picker finds it (it sends a person with
    // one division straight back).
    if (/divisions\.html$/.test(location.pathname)) sessionStorage.setItem('__div_on_arrival', String(localStorage.getItem('fct_division')));
    // The minute's timers held: the test runs them (__slow) when it says.
    window.__slow = [];
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 60000 ? (window.__slow.push({ fn, ms }), 0) : every(fn, ms, ...rest));
  }, { t: who, user: u });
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
    ctl.resps.push({ m, key, status: out.status, version: out.body && out.body.version });
    return route.fulfill({ status: out.status, contentType: 'application/json', body: JSON.stringify(out.body) }).catch(() => {});
  });
  await page.goto((await BASE) + '/tracker.html');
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
  return !_saveProjTimers[i] && !(typeof _bidSavesOut !== 'undefined' && _bidSavesOut[i]) && !Object.values(_biSavePending).includes(i)
    && !(q && (q.out || q.whole || q.lines.length || q.pin || q.held));
}, id);
const settle = async (page, id, ms) => { const done = await until(() => idle(page, id), ms); await sleep(150); return done; };
const parked = (page, id) => page.evaluate(i => typeof _jobQ !== 'undefined' && Boolean(_jobQ[i] && _jobQ[i].parked), id);
// A change to a job's field, as its Info box makes it, sent now.
const setField = (page, id, field, value) => page.evaluate(([i, f, v]) => { updateProjectField(i, f, v); _flushPendingProjectSaves({ keepalive: false }); }, [id, field, value]);
const notices = page => page.evaluate(() => [...document.querySelectorAll('#job-notices .job-notice')].map(el => ({ key: el.dataset.key, text: el.querySelector('.job-notice-msg').innerText.trim() })));
// (A page from before has no message list: its banner, if shown, stands in.)
const noticeOf = async (page, re) => (await notices(page)).find(n => re.test(n.key));
// The jobs poll, as on coming back to the tab.
const pollNow = page => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
// The retry timer's tick (the minute's interval, held by the test).
const retryTick = page => page.evaluate(() => { const t = __slow.filter(x => x.fn.name === '_jobRetryTick'); t.forEach(x => x.fn()); return t.length; });
// A colleague's save that moves the job list's stamp, so a poll reads every job.
const bumpIndex = page => page.evaluate(() => saveProjectIndex());
const proj = (page, id) => page.evaluate(i => JSON.parse(JSON.stringify(getProj(i) || getArchivedProj(i) || null)), id);
// The version moves at each of four Conflicts: someone keeps saving the job.
const fourConflicts = (ctl, id) => fakeNext(ctl, 'PUT', 'fct_project_' + id, 4, 409, CONFLICT, { before: () => touchKey('fct_project_' + id) });

async function run(browser) {
  await seed();
  const A = await openPage(browser, 'office');
  const B = await openPage(browser, 'peer');

  // ── T16 ──
  console.log('\n══════════ two tabs, different fields (T16) ══════════');
  await setField(A.page, 'ua', 'client', 'Union School District');
  await settle(A.page, 'ua');
  await setField(B.page, 'ua', 'status', 'Complete');
  await settle(B.page, 'ua');
  let rec = await getKey('fct_project_ua');
  ok("both stored: A's client and B's status (before, B's whole save put A's client back)", rec.client === 'Union School District' && rec.status === 'Complete', J({ client: rec.client, status: rec.status }));
  ok("  B's first save met a Conflict, the second landed: two requests", count(B.ctl, 'PUT', 'fct_project_ua') === 2, count(B.ctl, 'PUT', 'fct_project_ua'));
  ok('  no message on either page', !(await notices(A.page)).length && !(await notices(B.page)).length, J([await notices(A.page), await notices(B.page)]));

  // ── T17 ──
  console.log('\n══════════ the same field (T17) ══════════');
  const held = holdNext(A.ctl, 'PUT', 'fct_project_ua');
  await setField(A.page, 'ua', 'job-number', '2481-A');
  await held.came;
  await sleep(300);
  await setField(B.page, 'ua', 'job-number', '2481-B');
  await settle(B.page, 'ua');
  held.go();
  await settle(A.page, 'ua');
  rec = await getKey('fct_project_ua');
  ok("changed before the colleague's save (A's request held): the stored value stands", rec['job-number'] === '2481-B', rec['job-number']);
  const nk = await noticeOf(A.page, /^ua:notkept:/);
  ok('  and A is told: "The job number on Union HS was changed by someone else meanwhile; your value “2481-A” was not saved."',
    nk && /The job number on Union HS was changed by someone else meanwhile; your value “2481-A” was not saved\./.test(nk.text), J(await notices(A.page)));
  ok("  A's page shows the stored value", (await proj(A.page, 'ua'))['job-number'] === '2481-B');
  await A.page.evaluate(() => document.querySelectorAll('#job-notices .job-notice-close').forEach(b => b.click()));
  await setField(B.page, 'ua', 'job-number', '2481-C');
  await settle(B.page, 'ua');
  await sleep(500);
  const putsBefore = count(A.ctl, 'PUT', 'fct_project_ua');
  await setField(A.page, 'ua', 'job-number', '2481-D');
  await settle(A.page, 'ua');
  rec = await getKey('fct_project_ua');
  ok("changed after the colleague's save: the person's value", rec['job-number'] === '2481-D', rec['job-number']);
  ok('  after one Conflict, no message', count(A.ctl, 'PUT', 'fct_project_ua') - putsBefore === 2 && !(await notices(A.page)).length,
    J({ puts: count(A.ctl, 'PUT', 'fct_project_ua') - putsBefore, n: await notices(A.page) }));

  {
    // Changed after the colleague's save while A's own save (of another
    // field) was out: the change is weighed by when it was made.
    const out = holdNext(A.ctl, 'PUT', 'fct_project_ua');
    await setField(A.page, 'ua', 'notes', 'T17 out');
    await out.came;
    await setField(B.page, 'ua', 'job-number', '2481-E');
    await settle(B.page, 'ua');
    await sleep(500);
    await setField(A.page, 'ua', 'job-number', '2481-F');
    out.go();
    await settle(A.page, 'ua');
    rec = await getKey('fct_project_ua');
    ok("changed after the colleague's save while A's own save was out: the person's value, nothing listed",
      rec['job-number'] === '2481-F' && rec.notes === 'T17 out' && !(await notices(A.page)).length,
      J({ jn: rec['job-number'], notes: rec.notes, n: await notices(A.page) }));
    ok("  and B's page takes it at its next read", await B.page.evaluate(async () => { await loadProjects(); return getProj('ua')['job-number']; }) === '2481-F');
  }

  // ── T18 ──
  console.log('\n══════════ lists (T18) ══════════');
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
  rec = await getKey('fct_project_ua');
  ok("A's quantity, B's new invoice and B's deleted line all stand", rec.bidItems.map(b => b.id + ':' + b.quantity).join() === 'b-ua1:82000'
    && rec.invoices.map(l => l.id).join() === 'i1,i2' && String(rec.invoiced) === '3500', J({ bid: rec.bidItems, inv: rec.invoices, invoiced: rec.invoiced }));
  ok("  A's line went by the bid-items route, met a Conflict, and went again", A.ctl.reqs.filter(r => r.m === 'PUT' && r.key === 'bid-items').length >= 1
    && A.ctl.reqs.filter(r => r.m === 'PUT' && (r.key === 'bid-items' || r.key === 'fct_project_ua')).length >= 2);
  await B.page.evaluate(() => { const p = getProj('pc'); p.bidItems = p.bidItems.filter(b => b.id !== 'b-pc2'); saveProject('pc'); _flushPendingProjectSaves({ keepalive: false }); });
  await settle(B.page, 'pc');
  await A.page.evaluate(() => { getProj('pc').bidItems.find(b => b.id === 'b-pc2').quantity = '650'; patchBidItem('pc', 'b-pc2'); _flushPendingProjectSaves({ keepalive: false }); });
  await settle(A.page, 'pc');
  rec = await getKey('fct_project_pc');
  ok('a change to a line deleted meanwhile: the line stays deleted', rec.bidItems.map(b => b.id).join() === 'b-pc1', J(rec.bidItems));
  const gone = await noticeOf(A.page, /^pc:notkept:/);
  ok('  "Your change to the bid line Turf / Sod on Penn Cambria was not kept: someone deleted it meanwhile."',
    gone && /Your change to the bid line Turf \/ Sod on Penn Cambria was not kept: someone deleted it meanwhile\./.test(gone.text), J(await notices(A.page)));
  ok("  and gone from A's page", (await proj(A.page, 'pc')).bidItems.map(b => b.id).join() === 'b-pc1');
  await A.page.evaluate(() => document.querySelectorAll('#job-notices .job-notice-close').forEach(b => b.click()));

  // ── T21 ──
  console.log('\n══════════ parked, and the retry timer (T21) ══════════');
  fourConflicts(A.ctl, 'pc');
  const pcPutsT21 = count(A.ctl, 'PUT', 'fct_project_pc');
  await setField(A.page, 'pc', 'client', 'PCSD Facilities');
  ok('four Conflicts park the job', await until(() => parked(A.page, 'pc')), J(await A.page.evaluate(() => _jobQ.pc)));
  ok('  four requests, nothing stored', count(A.ctl, 'PUT', 'fct_project_pc') - pcPutsT21 === 4 && (await getKey('fct_project_pc')).client === 'PCSD',
    J({ puts: count(A.ctl, 'PUT', 'fct_project_pc') - pcPutsT21, client: (await getKey('fct_project_pc')).client }));
  let pk = await noticeOf(A.page, /^pc:parked$/);
  ok('  its line: "Your change to Penn Cambria is not saved yet: … tried again every minute. Keep this page open until this message goes (on a phone, keep it on the screen)."',
    pk && /^⚠ Your change to Penn Cambria is not saved yet: someone else kept saving the job, or the connection failed\. It is kept on this page and tried again every minute\. Keep this page open until this message goes \(on a phone, keep it on the screen\)\.$/.test(pk.text),
    pk && pk.text);
  // A colleague changes the end date; A's poll reads the job while it is parked.
  await setField(B.page, 'pc', 'end-date', '2027-02-28');
  await settle(B.page, 'pc');
  await bumpIndex(B.page);
  await sleep(300);
  const batchBefore = count(A.ctl, 'GET', '_batch'), putsParked = count(A.ctl, 'PUT', 'fct_project_pc');
  await A.page.evaluate(() => loadProjects());   // the poll's read (coming back to the tab would tick the retry too)
  await sleep(400);
  let pcA = await proj(A.page, 'pc');
  ok("a jobs read while parked re-applies the change: A's client kept, B's end date taken", pcA.client === 'PCSD Facilities' && pcA['end-date'] === '2027-02-28',
    J({ client: pcA.client, end: pcA['end-date'], reads: count(A.ctl, 'GET', '_batch') - batchBefore }));
  ok('  still parked: the read sent nothing', await parked(A.page, 'pc') && count(A.ctl, 'PUT', 'fct_project_pc') === putsParked);
  // The tab hidden: the poll stands down, the retry timer does not.
  await A.page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await sleep(200);
  const timers = await retryTick(A.page);
  ok('the retry is a timer of its own (setInterval, a minute)', timers === 1, timers);
  await settle(A.page, 'pc');
  rec = await getKey('fct_project_pc');
  ok('  with the tab hidden it re-sends the change, and it lands with the colleague\'s end date', rec.client === 'PCSD Facilities' && rec['end-date'] === '2027-02-28', J({ client: rec.client, end: rec['end-date'] }));
  ok('  and the line goes', !(await noticeOf(A.page, /^pc:parked$/)), J(await notices(A.page)));
  await A.page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
  });
  // The session over: the timer sends nothing.
  fourConflicts(A.ctl, 'gw');
  await setField(A.page, 'gw', 'client', 'Greenwood Schools');
  await until(() => parked(A.page, 'gw'));
  const tok = await A.page.evaluate(() => { const t = localStorage.getItem('fct_token'); localStorage.removeItem('fct_token'); return t; });
  const gwPuts = count(A.ctl, 'PUT', 'fct_project_gw');
  await retryTick(A.page);
  await sleep(600);
  ok('the session over: the timer sends nothing', count(A.ctl, 'PUT', 'fct_project_gw') === gwPuts && await parked(A.page, 'gw'), count(A.ctl, 'PUT', 'fct_project_gw') - gwPuts);
  await A.page.evaluate(t => localStorage.setItem('fct_token', t), tok);
  await retryTick(A.page);
  await settle(A.page, 'gw');
  ok('  signed in again, the next tick lands it', (await getKey('fct_project_gw')).client === 'Greenwood Schools');

  // ── T22 ──
  console.log('\n══════════ under the cursor (T22) ══════════');
  await A.page.evaluate(() => { document.querySelector('.tab-btn[data-tab="info"]').click(); });
  await A.page.evaluate(() => { goToProject('ua'); });
  await sleep(300);
  await A.page.evaluate(() => { const c = document.getElementById('pcard-ua'); if (c && !c.classList.contains('expanded')) toggleCard('ua'); });
  const box = A.page.locator('#pcard-ua .info-field', { hasText: 'Job Number' }).locator('input');
  await box.click();
  await box.evaluate(el => { el.__mine = true; el.select(); });
  await A.page.keyboard.type('2481-E');
  await setField(B.page, 'ua', 'client', 'Union Area SD');
  await settle(B.page, 'ua');
  // A's debounced save goes, meets B's change, and the re-apply lands.
  await settle(A.page, 'ua', 12000);
  const under = await A.page.evaluate(() => ({ mine: Boolean(document.activeElement && document.activeElement.__mine), value: document.activeElement && document.activeElement.value,
    client: getProj('ua').client }));
  ok('a re-apply landing under the focused box: the box is not redrawn, the focus and the typed value kept', under.mine && under.value === '2481-E', J(under));
  ok("  B's client in A's job", under.client === 'Union Area SD', J(under));
  await A.page.keyboard.type('X');
  await box.evaluate(el => el.blur());
  await settle(A.page, 'ua');
  rec = await getKey('fct_project_ua');
  ok('  after focusout the typed value is stored, with the colleague\'s client', rec['job-number'] === '2481-EX' && rec.client === 'Union Area SD', J({ n: rec['job-number'], c: rec.client }));
  ok('  the card drawn again after focusout', await until(() => A.page.evaluate(() => {
    const el = [...document.querySelectorAll('#pcard-ua .info-field')].find(f => /Job Number/.test(f.textContent));
    return el && !el.querySelector('input').__mine;
  }), 4000));

  // ── T23 ──
  console.log('\n══════════ the planner (T23) ══════════');
  await A.page.evaluate(() => { _pp.projId = 'ua'; _pp.biKey = 'Turf||Install'; _ppOpen(); });
  await B.page.evaluate(() => {
    const p = getProj('ua');
    p.ppSchedule = p.ppSchedule || {};
    (p.ppSchedule['Turf||Install'] = p.ppSchedule['Turf||Install'] || {})['2027-01-05'] =
      { employees: ['Ann'], equipment: [], crew: {}, halfDay: false, noWork: false, noWorkReason: '', notes: 'colleague' };
    saveProject('ua'); _flushPendingProjectSaves({ keepalive: false });
  });
  await settle(B.page, 'ua');
  // Ann: Dale is on the day already, filled from his history (soft).
  await A.page.evaluate(() => { _ppToggleEmployee('2027-01-06', 'Ann'); _flushPendingProjectSaves({ keepalive: false }); });
  await settle(A.page, 'ua');
  rec = await getKey('fct_project_ua');
  const days = (rec.ppSchedule || {})['Turf||Install'] || {};
  ok("the planner open, a colleague's day saved, the person clicks another day: both stand", days['2027-01-05'] && days['2027-01-05'].notes === 'colleague'
    && days['2027-01-06'] && (days['2027-01-06'].employees || []).includes('Ann'), J(days));
  ok('  every day stored whole (the planner reads each field)', Object.values(days).every(d => Array.isArray(d.employees) && Array.isArray(d.equipment) && d.crew && typeof d.crew === 'object'), J(days));
  await A.page.evaluate(() => _ppClose());

  // ── T24 ──
  console.log('\n══════════ the bid quick edit (T24) ══════════');
  await A.page.evaluate(() => { document.querySelector('.tab-btn[data-tab="cost"]').click(); });
  await A.page.waitForSelector('#cost-tbody tr.cost-group-hdr', { timeout: 15000 }).catch(() => {});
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
  rec = await getKey('fct_project_pc');
  const b1 = rec.bidItems.find(b => b.id === 'b-pc1');
  ok("the modal open, a colleague changes the quantity, the person only the unit cost: both stand", b1 && Number(b1.quantity) === 61500 && Number(b1.unit_cost) === 5.4, J(b1));

  // ── T27 ──
  console.log('\n══════════ a schedule (T27) ══════════');
  fakeNext(A.ctl, 'GET', 'fct_conschedule_ua', 1, 503, { error: 'Service unavailable' });
  await A.page.evaluate(() => schedulesSwitchTab('construction'));
  await A.page.evaluate(() => _csLoadJob('ua'));
  await sleep(400);
  const csNote = await A.page.evaluate(() => ({ note: _csReadNote, shown: document.body.innerText.includes('The schedule could not be read. Pick the job again to try again.'), data: _csData }));
  ok('a schedule read that fails: "The schedule could not be read. Pick the job again to try again."', csNote.note === 'The schedule could not be read. Pick the job again to try again.' && csNote.shown && csNote.data === null, J(csNote));
  await sleep(1200);
  ok('  and nothing saved', count(A.ctl, 'PUT', 'fct_conschedule_ua') === 0);
  await A.page.evaluate(() => _csLoadJob('ua'));
  await B.page.evaluate(() => _csLoadJob('ua'));
  await until(() => A.page.evaluate(() => Boolean(_csData)));
  await until(() => B.page.evaluate(() => Boolean(_csData)));
  await A.page.evaluate(() => { _csData.rows.find(r => r.id === 'r1').description = 'Mobilize crew'; _csScheduleSave(); _csSaveNow(); });
  await until(() => A.page.evaluate(() => !_csOut && !_csEdits));
  await B.page.evaluate(() => { _csData.rows.find(r => r.id === 'r2').description = 'Fine grade'; _csScheduleSave(); _csSaveNow(); });
  await until(() => B.page.evaluate(() => !_csOut && !_csEdits));
  await sleep(300);
  const cs = await getKey('fct_conschedule_ua');
  ok('two schedule tabs changing different rows: both stand', cs.rows.find(r => r.id === 'r1').description === 'Mobilize crew' && cs.rows.find(r => r.id === 'r2').description === 'Fine grade',
    J(cs.rows));

  // ── T28 ──
  console.log('\n══════════ the bonus figures (T28) ══════════');
  await A.page.evaluate(() => _finLoadBonus());
  await B.page.evaluate(() => _finLoadBonus());
  await A.page.evaluate(() => { finSetBonus('overhead', '7'); _finFlushBonus(); });
  await sleep(800);
  await B.page.evaluate(() => { finSetBonus('target', '20'); _finFlushBonus(); });
  await sleep(1500);
  const fin = await getKey('fct_fin_settings');
  ok('two tabs changing different figures: both stand', fin.overhead === 7 && fin.target === 20 && fin.share === 50, J(fin));

  // ── T29 ──
  console.log('\n══════════ a pin below level 3 (T29) ══════════');
  const L = await openPage(browser, 'lead');
  await setField(B.page, 'gw', 'status', 'Complete');
  await settle(B.page, 'gw');
  await L.page.evaluate(() => togglePin('gw'));
  await settle(L.page, 'gw');
  rec = await getKey('fct_project_gw');
  const patches = L.ctl.reqs.filter(r => r.m === 'PATCH' && r.key === 'fct_project_gw');
  ok('the PATCH carries the base', patches.length >= 1 && patches.every(r => r.body && typeof r.body.baseVersion === 'string'), J(patches.map(r => r.body)));
  ok("  a Conflict re-applies and sends it again: pinned, the colleague's status kept", rec.pinned === true && rec.status === 'Complete' && patches.length === 2,
    J({ pinned: rec.pinned, status: rec.status, patches: patches.length }));
  ok('  and the level 2 page never saw a price', L.ctl.reqs.length > 0 && await L.page.evaluate(() => (getProj('gw').bidItems || []).every(b => !('unit_cost' in b) || b.unit_cost === '' || b.unit_cost == null)),
    J(await proj(L.page, 'gw')));
  await L.ctx.close();

  // ── T30 ──
  console.log('\n══════════ archive and restore (T30) ══════════');
  await A.page.evaluate(() => _archiveJob('gw'));
  await until(async () => (await getKey('fct_project_gw')).archived === true);
  await A.page.evaluate(() => _restoreJob('gw'));
  await until(async () => (await getKey('fct_project_gw')).archived !== true && await A.page.evaluate(() => Boolean(getProj('gw'))));
  await sleep(300);
  const gwPuts2 = count(A.ctl, 'PUT', 'fct_project_gw');
  await setField(A.page, 'gw', 'job-number', '26120-R');
  await settle(A.page, 'gw');
  ok('after archive and restore, the next save lands on the first try', count(A.ctl, 'PUT', 'fct_project_gw') - gwPuts2 === 1 && (await getKey('fct_project_gw'))['job-number'] === '26120-R',
    J({ puts: count(A.ctl, 'PUT', 'fct_project_gw') - gwPuts2 }));

  // ── T35 ──
  console.log('\n══════════ a job archived in the other tab (T35) ══════════');
  await B.page.evaluate(() => _archiveJob('pc'));
  await until(async () => (await getKey('fct_project_pc')).archived === true);
  const asArchived = await getKey('fct_project_pc');
  await setField(A.page, 'pc', 'notes', 'call the AD');
  await settle(A.page, 'pc');
  ok('an edit racing the archive: nothing written into the archived record', J(await getKey('fct_project_pc')) === J(asArchived));
  const left = (await notices(A.page)).filter(n => /^pc:/.test(n.key));
  ok('  one message: "Penn Cambria was archived since this page read it, so your change was not saved."', left.length === 1
    && /Penn Cambria was archived since this page read it, so your change was not saved\./.test(left[0].text), J(left));
  ok('  the job in the archive list', await A.page.evaluate(() => !getProj('pc') && Boolean(getArchivedProj('pc'))));

  // ── T39 ──
  console.log('\n══════════ refused once (T39) ══════════');
  await B.page.evaluate(() => _archiveJob('gw'));
  await until(async () => (await getKey('fct_project_gw')).archived === true);
  const gwWhole = count(A.ctl, 'PUT', 'fct_project_gw');
  await A.page.evaluate(() => { getProj('gw').bidItems[0].quantity = '41000'; patchBidItem('gw', 'b-gw1'); _flushPendingProjectSaves({ keepalive: false }); });
  await settle(A.page, 'gw');
  for (let i = 0; i < 3; i++) { await bumpIndex(B.page); await sleep(250); await pollNow(A.page); await sleep(500); }
  const lineReqs = A.ctl.reqs.filter(r => r.m === 'PUT' && r.key === 'bid-items' && r.q.projectId === 'gw').length;
  ok('Archived on a line PUT, then three polls: one request', lineReqs === 1 && count(A.ctl, 'PUT', 'fct_project_gw') === gwWhole,
    J({ lineReqs, whole: count(A.ctl, 'PUT', 'fct_project_gw') - gwWhole }));
  ok('  one message, the job filed in the archive', (await notices(A.page)).filter(n => /^gw:/.test(n.key)).length === 1
    && await A.page.evaluate(() => !getProj('gw') && Boolean(getArchivedProj('gw'))), J(await notices(A.page)));
  await A.page.evaluate(() => document.querySelectorAll('#job-notices .job-notice-close').forEach(b => b.click()));
  // Conflict while the record keeps the version the page sent on (N-J7).
  fakeNext(A.ctl, 'PUT', 'fct_project_ua', 1, 409, CONFLICT);
  const getsUa = count(A.ctl, 'GET', 'fct_project_ua'), putsUa = count(A.ctl, 'PUT', 'fct_project_ua');
  await setField(A.page, 'ua', 'notes', 'gate code 4411');
  await settle(A.page, 'ua');
  for (let i = 0; i < 2; i++) { await retryTick(A.page); await pollNow(A.page); await sleep(400); }
  const ref = await noticeOf(A.page, /^ua:refused$/);
  ok('a Conflict on an unchanged version: one request, one read, no re-send', count(A.ctl, 'PUT', 'fct_project_ua') - putsUa === 1 && count(A.ctl, 'GET', 'fct_project_ua') - getsUa === 1,
    J({ puts: count(A.ctl, 'PUT', 'fct_project_ua') - putsUa, gets: count(A.ctl, 'GET', 'fct_project_ua') - getsUa }));
  ok('  one message: "Your change to Union HS was not saved: This change could not be saved. Reload the page, then make the change again."',
    ref && /Your change to Union HS was not saved: This change could not be saved\. Reload the page, then make the change again\./.test(ref.text), J(await notices(A.page)));
  ok('  no leave question for it', await A.page.evaluate(() => !_jobUnsavedNames().length), J(await A.page.evaluate(() => _jobUnsavedNames())));
  await bumpIndex(B.page); await sleep(250); await pollNow(A.page);
  ok('  the job replaced at the next read', await until(async () => (await proj(A.page, 'ua')).notes !== 'gate code 4411'), J((await proj(A.page, 'ua')).notes));
  await A.page.evaluate(() => document.querySelectorAll('#job-notices .job-notice-close').forEach(b => b.click()));

  // ── T38 ──
  console.log('\n══════════ a lost answer (T38) ══════════');
  fakeNext(A.ctl, 'PUT', 'fct_project_ua', 1, 0, null, { drop: true });
  const putsLost = count(A.ctl, 'PUT', 'fct_project_ua');
  await A.page.evaluate(() => {
    const p = getProj('ua');
    p.invoices.push({ id: 'i3', date: '2026-12-15', amount: '400', number: '103', note: '' });
    _invSync(p);
    saveProject('ua'); _flushPendingProjectSaves({ keepalive: false });
  });
  await settle(A.page, 'ua');
  rec = await getKey('fct_project_ua');
  ok('a whole save stored, its answer lost: the read settles it, the invoice stored once', rec.invoices.filter(l => l.id === 'i3').length === 1
    && count(A.ctl, 'PUT', 'fct_project_ua') - putsLost === 1, J({ inv: rec.invoices.map(l => l.id), puts: count(A.ctl, 'PUT', 'fct_project_ua') - putsLost }));
  ok('  nothing listed', !(await notices(A.page)).length, J(await notices(A.page)));
  // Not stored, and the read failing too: parked with the lost copy; the retry's read settles it.
  fakeNext(A.ctl, 'PUT', 'fct_project_ua', 1, 503, { error: 'Service unavailable' });
  fakeNext(A.ctl, 'GET', 'fct_project_ua', 1, 503, { error: 'Service unavailable' });
  await setField(A.page, 'ua', 'pm', 'R. Diaz');
  ok('a failed read parks the job', await until(() => parked(A.page, 'ua')));
  await retryTick(A.page);
  await settle(A.page, 'ua');
  ok('  and the retry\'s read settles it: stored', (await getKey('fct_project_ua')).pm === 'R. Diaz' && !(await parked(A.page, 'ua')));

  // ── T20 ──
  console.log('\n══════════ a line and a whole save together (T20) ══════════');
  for (const [order, first] of [['the line, then the whole', 'line'], ['the whole, then the line', 'whole']]) {
    const r0 = A.ctl.reqs.length, s0 = A.ctl.resps.length;
    await A.page.evaluate(f => {
      const p = getProj('ua');
      const line = () => { p.bidItems[0].quantity = String(Number(p.bidItems[0].quantity) + 100); patchBidItem('ua', p.bidItems[0].id); };
      const whole = () => { p.notes = 'T20 ' + f; saveProject('ua'); };
      (f === 'line' ? line : whole)(); _flushPendingProjectSaves({ keepalive: false });
      (f === 'line' ? whole : line)(); _flushPendingProjectSaves({ keepalive: false });
    }, first);
    await settle(A.page, 'ua');
    const sent = A.ctl.reqs.slice(r0).filter(r => r.m === 'PUT' && (r.key === 'fct_project_ua' || (r.key === 'bid-items' && r.q.projectId === 'ua')));
    const got = A.ctl.resps.slice(s0).filter(r => r.m === 'PUT' && (r.key === 'fct_project_ua' || r.key === 'bid-items'));
    rec = await getKey('fct_project_ua');
    ok(`${order}: sent in order, the second on the first's version, both landing first time`,
      sent.length === 2 && (first === 'line' ? sent[0].key === 'bid-items' : sent[0].key === 'fct_project_ua') && sent[1].body.baseVersion === got[0].version
        && got.every(r => r.status === 200) && rec.notes === 'T20 ' + first,
      J({ sent: sent.map(r => [r.key, r.body.baseVersion]), got }));
  }

  // ── T26 ──
  console.log('\n══════════ a combined invoice (T26) ══════════');
  await setField(B.page, 'ua', 'status', 'On Hold');
  await settle(B.page, 'ua');
  const combo = await A.page.evaluate(async () => {
    const r = await _invComboRead(['ua']);
    const f = _invComboFields(r.copies.get('ua'));
    f.invoices = (f.invoices || []).concat([{ id: 'cmb1', date: '2026-12-18', amount: '700', number: 'C-1', note: 'combined' }]);
    f.invoiced = String((f.invoices || []).reduce((t, l) => t + Number(l.amount || 0), 0));
    const before = _jobBase.ua.v;
    const outcome = await _invComboPatch('ua', f, r.versions.get('ua'));
    return { outcome, kept: _jobBase.ua.v === before, sentOn: r.versions.get('ua'), pageBase: before };
  });
  const comboPatches = A.ctl.reqs.filter(r => r.m === 'PATCH' && r.key === 'fct_project_ua');
  ok("the page's base older than the dialog's read: the PATCH carries the read's version and lands first time",
    combo.outcome === 'ok' && comboPatches.length === 1 && comboPatches[0].body.baseVersion === combo.sentOn && combo.sentOn !== combo.pageBase, J({ combo, comboPatches: comboPatches.map(r => r.body.baseVersion) }));
  ok('  its version not adopted', combo.kept);
  const putsT26 = count(A.ctl, 'PUT', 'fct_project_ua');
  await setField(A.page, 'ua', 'pm', 'T26 PM');
  await settle(A.page, 'ua');
  rec = await getKey('fct_project_ua');
  ok("  the page's next save meets one Conflict and keeps the colleague's status and the combined invoice", count(A.ctl, 'PUT', 'fct_project_ua') - putsT26 === 2
    && rec.status === 'On Hold' && rec.pm === 'T26 PM' && rec.invoices.some(l => l.id === 'cmb1'), J({ puts: count(A.ctl, 'PUT', 'fct_project_ua') - putsT26, s: rec.status, inv: rec.invoices.map(l => l.id) }));
  fakeNext(A.ctl, 'PATCH', 'fct_project_ua', 1, 409, CONFLICT);
  const failedCombo = await A.page.evaluate(async () => {
    const r = await _invComboRead(['ua']);
    return _invComboPatch('ua', _invComboFields(r.copies.get('ua')), r.versions.get('ua'));
  });
  await retryTick(A.page); await sleep(500);
  ok("a PATCH meeting Conflict goes back to the dialog as 'failed', and the queue sends nothing of it again", failedCombo === 'failed'
    && A.ctl.reqs.filter(r => r.m === 'PATCH' && r.key === 'fct_project_ua').length === 2, J({ failedCombo, n: A.ctl.reqs.filter(r => r.m === 'PATCH' && r.key === 'fct_project_ua').length }));

  // ── T31 ──
  console.log('\n══════════ below level 3 (T31) ══════════');
  {
    const L2 = await openPage(browser, 'lead');
    await setField(B.page, 'ua', 'end-date', '2027-04-30');
    await settle(B.page, 'ua');
    const priceBefore = (await getKey('fct_project_ua')).bidItems.map(b => String(b.unit_cost)).join();
    await setField(L2.page, 'ua', 'client', 'Union SD (L2)');
    await settle(L2.page, 'ua');
    rec = await getKey('fct_project_ua');
    const puts = L2.ctl.reqs.filter(r => r.m === 'PUT' && r.key === 'fct_project_ua');
    ok('a re-apply on a redacted copy: the re-sent copy carries no price, and says so (costFree)', puts.length === 2
      && puts.every(r => r.body.costFree === true && (r.body.value.bidItems || []).every(b => b.unit_cost == null || b.unit_cost === '')), J(puts.map(r => r.body.value.bidItems)));
    ok('  the stored prices stand, the colleague\'s end date with the client', rec.bidItems.map(b => String(b.unit_cost)).join() === priceBefore
      && rec.client === 'Union SD (L2)' && rec['end-date'] === '2027-04-30', J({ p: rec.bidItems.map(b => b.unit_cost), priceBefore }));
    await L2.ctx.close();
  }

  // ── T27 (more) ──
  console.log('\n══════════ a schedule: hiding, Save now, parked (T27) ══════════');
  await A.page.evaluate(() => _csLoadJob('ua'));
  await until(() => A.page.evaluate(() => Boolean(_csData)));
  let csPuts = count(A.ctl, 'PUT', 'fct_conschedule_ua');
  await A.page.evaluate(() => {
    _csData.rows.find(r => r.id === 'r1').description = 'Mobilize (hidden)'; _csScheduleSave();
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await sleep(250);
  ok('hiding the tab sends the waiting schedule save', count(A.ctl, 'PUT', 'fct_conschedule_ua') === csPuts + 1);
  await A.page.evaluate(() => Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' }));
  await until(() => A.page.evaluate(() => !_csOut));
  csPuts = count(A.ctl, 'PUT', 'fct_conschedule_ua');
  const csHold = holdNext(A.ctl, 'PUT', 'fct_conschedule_ua');
  await A.page.evaluate(() => { _csData.rows.find(r => r.id === 'r1').description = 'Mobilize one'; _csScheduleSave(); _csSaveNow(); });
  await csHold.came;
  await A.page.evaluate(() => { _csData.rows.find(r => r.id === 'r2').description = 'Grade two'; _csScheduleSave(); _csSaveNow(); });
  await sleep(300);
  const whileOut = count(A.ctl, 'PUT', 'fct_conschedule_ua') - csPuts;
  csHold.go();
  await until(() => A.page.evaluate(() => !_csOut && !_csEdits));
  await sleep(300);
  let csRec = await getKey('fct_conschedule_ua');
  const csReqs = A.ctl.reqs.filter(r => r.m === 'PUT' && r.key === 'fct_conschedule_ua').slice(-2);
  ok('"Save now" while a save is out: one more request after the answer, on its version; both edits stored once', whileOut === 1
    && count(A.ctl, 'PUT', 'fct_conschedule_ua') - csPuts === 2 && csReqs[1].body.baseVersion && csReqs[1].body.baseVersion !== csReqs[0].body.baseVersion
    && csRec.rows.find(r => r.id === 'r1').description === 'Mobilize one' && csRec.rows.find(r => r.id === 'r2').description === 'Grade two' && csRec.rows.length === 2,
    J({ whileOut, rows: csRec.rows }));
  fakeNext(A.ctl, 'PUT', 'fct_conschedule_ua', 4, 409, CONFLICT, { before: () => touchKey('fct_conschedule_ua') });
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
  csRec = await getKey('fct_conschedule_ua');
  ok('  and the retry timer lands it', csRec.rows.find(r => r.id === 'r2').description === 'Grade (parked)', J(csRec.rows));

  // ── T28 (more) ──
  console.log('\n══════════ the bonus figures parked (T28) ══════════');
  fakeNext(A.ctl, 'PUT', 'fct_fin_settings', 4, 409, CONFLICT, { before: () => touchKey('fct_fin_settings') });
  await A.page.evaluate(() => { finSetBonus('share', '55'); _finFlushBonus(); });
  await until(() => A.page.evaluate(() => _finBonusParked));
  await B.page.evaluate(() => { finSetBonus('target', '18'); _finFlushBonus(); });
  await sleep(1000);
  await A.page.evaluate(() => _finLoadBonus());
  const kept = await A.page.evaluate(() => ({ ...finBonus }));
  ok("four Conflicts, then a visit to Financials: the person's figure kept, the colleague's taken", kept.share === 55 && kept.target === 18, J(kept));
  await retryTick(A.page);
  await sleep(1200);
  const fin2 = await getKey('fct_fin_settings');
  ok('  and it lands at the next tick of the retry timer', fin2.share === 55 && fin2.target === 18 && fin2.overhead === 7, J(fin2));

  // ── T46 ──
  console.log('\n══════════ one save out per cycle (T46) ══════════');
  fakeNext(A.ctl, 'PUT', 'fct_project_ua', 1, 409, CONFLICT, { before: () => touchKey('fct_project_ua') });
  const reread = holdNext(A.ctl, 'GET', 'fct_project_ua');
  await setField(A.page, 'ua', 'notes', 'T46 note');
  await reread.came;
  const archiving = A.page.evaluate(() => _archiveJob('ua'));
  await sleep(300);
  const arcPutsEarly = A.ctl.reqs.filter(r => r.m === 'PUT' && r.key === 'fct_project_ua' && r.body && r.body.value && r.body.value.archived === true).length;
  reread.go();
  await archiving;
  await until(async () => (await getKey('fct_project_ua')).archived === true);
  rec = await getKey('fct_project_ua');
  ok('an archive asked for between a Conflict\'s read and its re-send waits for the re-send; the archived record carries the change',
    arcPutsEarly === 0 && rec.archived === true && rec.notes === 'T46 note', J({ arcPutsEarly, archived: rec.archived, notes: rec.notes }));
  await A.page.evaluate(() => _restoreJob('ua'));
  await until(async () => (await getKey('fct_project_ua')).archived !== true && await A.page.evaluate(() => Boolean(getProj('ua'))));
  await bumpIndex(A.page);
  await sleep(300);

  // ── T19 ──
  console.log('\n══════════ one request per job (T19) ══════════');
  {
    const r0 = A.ctl.reqs.length, s0 = A.ctl.resps.length;
    const first = holdNext(A.ctl, 'PUT', 'fct_project_ua');
    await setField(A.page, 'ua', 'notes', 'T19 first');
    await first.came;
    await setField(A.page, 'ua', 'super', 'T19 second');
    await sleep(500);
    const outHeld = A.ctl.reqs.slice(r0).filter(r => r.m === 'PUT' && r.key === 'fct_project_ua').length;
    first.go();
    await settle(A.page, 'ua');
    const sent = A.ctl.reqs.slice(r0).filter(r => r.m === 'PUT' && r.key === 'fct_project_ua');
    const got = A.ctl.resps.slice(s0).filter(r => r.m === 'PUT' && r.key === 'fct_project_ua');
    rec = await getKey('fct_project_ua');
    ok('a second save of the job waits while the first is out: one request out at a time (before, both went at once)', outHeld === 1, outHeld);
    ok("  the second goes on the first's version, both land first time, and the stored copy is the newest",
      sent.length === 2 && got.length === 2 && got.every(r => r.status === 200) && sent[1].body.baseVersion === got[0].version
        && rec.notes === 'T19 first' && rec.super === 'T19 second',
      J({ sent: sent.map(r => r.body.baseVersion), got, notes: rec.notes, sup: rec.super }));
  }

  // ── T42 ──
  console.log('\n══════════ reads adopt by order (T42) ══════════');
  {
    // Union HS's save parked (its answer and its read failing), then a
    // jobs read answered with the record as it stands, its answer held while
    // the retry lands the save.
    fakeNext(A.ctl, 'PUT', 'fct_project_ua', 1, 503, { error: 'Service unavailable' });
    fakeNext(A.ctl, 'GET', 'fct_project_ua', 1, 503, { error: 'Service unavailable' });
    await setField(A.page, 'ua', 'pm', 'T42 parked');
    ok('a save parked', await until(() => parked(A.page, 'ua')));
    const late = lateNext(A.ctl, 'GET', '_batch');
    const reading = A.page.evaluate(() => loadProjects());
    await late.came;
    const s0 = A.ctl.resps.length;
    await retryTick(A.page);
    await settle(A.page, 'ua');
    const landed = A.ctl.resps.slice(s0).filter(r => r.m === 'PUT' && r.key === 'fct_project_ua' && r.status === 200).pop();
    ok('  the retry lands it while the read is out', Boolean(landed) && (await getKey('fct_project_ua')).pm === 'T42 parked', J(landed));
    late.go();
    const took = await reading;
    const after = await A.page.evaluate(() => ({ pm: getProj('ua').pm, v: _jobBase.ua && _jobBase.ua.v }));
    ok('the read, answered with the copy from before the save: taken, the job keeping the saved copy and its version',
      took === true && after.pm === 'T42 parked' && Boolean(landed) && after.v === landed.version, J({ took, after, landed }));
    // A colleague's change (their page having read the job since the
    // archive and restore above), then A's next read.
    await B.page.evaluate(() => loadProjects());
    await setField(B.page, 'ua', 'client', 'Union SD (T42)');
    await settle(B.page, 'ua');
    const bLanded = B.ctl.resps.filter(r => r.m === 'PUT' && r.key === 'fct_project_ua' && r.status === 200).pop();
    const p0 = count(A.ctl, 'PUT', 'fct_project_ua');
    const took2 = await A.page.evaluate(() => loadProjects());
    await sleep(300);
    const next = await A.page.evaluate(() => ({ pm: getProj('ua').pm, client: getProj('ua').client, v: _jobBase.ua && _jobBase.ua.v }));
    ok("  the next read takes the record: the colleague's change and the saved one, on the record's version, nothing sent",
      took2 === true && next.client === 'Union SD (T42)' && next.pm === 'T42 parked' && Boolean(bLanded) && next.v === bLanded.version
        && count(A.ctl, 'PUT', 'fct_project_ua') === p0 && !(await notices(A.page)).length, J({ next, bLanded, n: await notices(A.page) }));
  }

  // ── T43 ──
  console.log("\n══════════ a created job's base (T43) ══════════");
  {
    const NEW = /^fct_project_(?!(ua|pc|gw|rc1|rc2)$)/;
    const r0 = A.ctl.reqs.length, s0 = A.ctl.resps.length;
    fakeNext(A.ctl, 'PUT', NEW, 1, 0, null, { drop: true });
    const reread = holdNext(A.ctl, 'GET', NEW);
    const nid = await A.page.evaluate(() => { addProject(); return projectsList[projectsList.length - 1].id; });
    // (Bounded: a page that does not read the job again goes on to fail below.)
    const readAgain = await Promise.race([reread.came.then(() => true), sleep(15000).then(() => false)]);
    ok('a job created, its answer lost: the job read again', readAgain);
    await A.page.evaluate(i => { updateProjectField(i, 'project-name', 'T43 New Job'); _flushPendingProjectSaves({ keepalive: false }); }, nid);
    reread.go();
    await settle(A.page, nid);
    const key = 'fct_project_' + nid;
    const sent = A.ctl.reqs.slice(r0).filter(r => r.m === 'PUT' && r.key === key);
    const got = A.ctl.resps.slice(s0).filter(r => r.key === key);
    const read = got.find(r => r.m === 'GET');
    const changed = sent.length > 1 ? Object.keys(Object.assign({}, sent[0].body.value, sent[1].body.value))
      .filter(k => J(sent[0].body.value[k]) !== J(sent[1].body.value[k])) : null;
    rec = await getKey(key);
    ok('a job created, its answer lost, then edited: the create sent once, with no version',
      sent.length >= 2 && !sent[0].body.baseVersion && sent.slice(1).every(r => r.body.baseVersion) && got[0].m === 'PUT' && got[0].status === 0,
      J({ sent: sent.map(r => r.body.baseVersion || null), got }));
    ok('  the read settles the create as landed, and only the edit goes on, on the version read',
      Boolean(read) && read.status === 200 && sent[1].body.baseVersion === read.version && J(changed) === J(['project-name'])
        && got.filter(r => r.m === 'PUT').slice(1).every(r => r.status === 200),
      J({ changed, read, got }));
    ok('  stored once, with the edit; nothing listed', rec && rec['project-name'] === 'T43 New Job' && !(await notices(A.page)).length,
      J({ rec: rec && rec['project-name'], n: await notices(A.page) }));
    // A recovery create: a job listed with no record, from this browser's
    // copy, made meanwhile by a colleague's page.
    for (const [rid, edit] of [['rc1', null], ['rc2', 'T43 pm']]) {
      const rkey = 'fct_project_' + rid;
      await A.page.evaluate(i => {
        const arr = JSON.parse(localStorage.getItem(PROJECTS_KEY) || '[]');
        arr.push({ id: i, 'project-name': 'Recovered ' + i, status: 'Bidding', bidItems: [], dailyRows: [] });
        localStorage.setItem(PROJECTS_KEY, JSON.stringify(arr));
      }, rid);
      const idx = await getKey('fct_projects_index');
      await putKey('fct_projects_index', Object.assign({}, idx, { ids: idx.ids.concat([rid]), _ts: Date.now() }));
      const create = holdNext(A.ctl, 'PUT', rkey);
      const p0 = A.ctl.reqs.length, q0 = A.ctl.resps.length;
      const reading = A.page.evaluate(() => loadProjects());
      await create.came;
      await putKey(rkey, { id: rid, 'project-name': 'Recovered ' + rid, status: 'Bidding', client: 'Made elsewhere', bidItems: [] });
      if (edit) await A.page.evaluate(([i, v]) => { updateProjectField(i, 'pm', v); _flushPendingProjectSaves({ keepalive: false }); }, [rid, edit]);
      create.go();
      await reading;
      await settle(A.page, rid);
      const puts = A.ctl.reqs.slice(p0).filter(r => r.m === 'PUT' && r.key === rkey);
      const ans = A.ctl.resps.slice(q0).filter(r => r.m === 'PUT' && r.key === rkey);
      rec = await getKey(rkey);
      const shown = await proj(A.page, rid);
      if (!edit) {
        ok('a recovery create meeting a record made meanwhile, with no edit since: nothing more sent, the page takes the record',
          puts.length === 1 && !puts[0].body.baseVersion && ans[0].status === 409 && rec.client === 'Made elsewhere'
            && shown && shown.client === 'Made elsewhere' && !(await notices(A.page)).length,
          J({ puts: puts.length, ans, rec, shown: shown && shown.client }));
      } else {
        ok('  with an edit since: only the edit goes on the record, on its version',
          puts.length >= 2 && ans[0].status === 409 && puts.slice(1).every(r => r.body.baseVersion) && ans.slice(1).every(r => r.status === 200)
            && rec.client === 'Made elsewhere' && rec.pm === 'T43 pm' && !(await notices(A.page)).length,
          J({ puts: puts.map(r => r.body.baseVersion || null), ans, rec, n: await notices(A.page) }));
      }
    }
  }

  // ── T41 ──
  console.log('\n══════════ leaving with a save waiting (T41) ══════════');
  {
    const C = await openPage(browser, 'office');
    await C.page.mouse.click(600, 400);
    await C.page.evaluate(() => updateProjectField('ua', 'client', 'Union SD (leave)'));
    C.ctl.dialogs.length = 0;
    await C.page.close({ runBeforeUnload: true });
    await sleep(800);
    ok('an unload with a whole save waiting asks to confirm', C.ctl.dialogs.some(d => d.type === 'beforeunload'), J(C.ctl.dialogs));
    await settle(C.page, 'ua');
    ok('  Stay: the cycle finishes and the change lands', (await getKey('fct_project_ua')).client === 'Union SD (leave)');
    const h2 = holdNext(C.ctl, 'PUT', 'fct_project_ua');
    await C.page.evaluate(() => { updateProjectField('ua', 'client', 'Union SD X'); _flushPendingProjectSaves({ keepalive: false }); });
    await h2.came;
    await C.page.evaluate(() => updateProjectField('ua', 'pm', 'Y. Park'));
    C.ctl.dialogs.length = 0;
    await C.page.close({ runBeforeUnload: true });
    await sleep(800);
    ok('edit X out and edit Y waiting: asked', C.ctl.dialogs.some(d => d.type === 'beforeunload'));
    h2.go();
    await settle(C.page, 'ua');
    rec = await getKey('fct_project_ua');
    ok('  Stay lands both, nothing listed', rec.client === 'Union SD X' && rec.pm === 'Y. Park' && !(await notices(C.page)).length, J({ c: rec.client, pm: rec.pm, n: await notices(C.page) }));
    C.ctl.dialogs.length = 0;
    await C.page.close({ runBeforeUnload: true });
    await sleep(800);
    ok('with nothing waiting, out or parked, the page leaves without asking', !C.ctl.dialogs.length && C.page.isClosed(), J(C.ctl.dialogs));
    await C.ctx.close();
  }

  // ── T47 ──
  console.log('\n══════════ signed out (T47) ══════════');
  {
    const S = await openPage(browser, 'office');
    fakeNext(S.ctl, 'PUT', 'fct_project_ua', 1, 401, { error: 'no' });
    await setField(S.page, 'ua', 'client', 'Union SD (401)');
    await until(() => S.page.evaluate(() => Boolean(_jobQ.ua && _jobQ.ua.signedOut)));
    const so = await noticeOf(S.page, /^ua:signedout$/);
    ok('a whole save answered 401: "Your session has expired, so your change to Union HS was not saved. Sign in again, then make the change again."',
      so && /Your session has expired, so your change to Union HS was not saved\. Sign in again, then make the change again\./.test(so.text) && !/kept/.test(so.text), J(await notices(S.page)));
    const p401 = count(S.ctl, 'PUT', 'fct_project_ua');
    await retryTick(S.page);
    // The colleague's page reads the job first: it was archived and restored
    // since its last read (T46), and a change on that copy is not saved.
    await B.page.evaluate(() => loadProjects());
    await setField(B.page, 'ua', 'status', 'Bid');
    await settle(B.page, 'ua');
    await bumpIndex(B.page); await sleep(250);
    await pollNow(S.page); await sleep(800);
    ok('  no retry or poll re-sends it', count(S.ctl, 'PUT', 'fct_project_ua') === p401);
    const ua401 = await proj(S.page, 'ua');
    ok("  a jobs read re-applies onto it: the person's client kept on the page, the colleague's status taken", ua401.client === 'Union SD (401)' && ua401.status === 'Bid', J({ c: ua401.client, s: ua401.status }));
    // Another job parked (Greenwood, restored from the archive first), then
    // the next read's 401 signs the page out.
    await B.page.evaluate(() => _restoreJob('gw'));
    await until(async () => (await getKey('fct_project_gw')).archived !== true);
    await bumpIndex(B.page); await sleep(250); await pollNow(S.page);
    await until(() => S.page.evaluate(() => Boolean(getProj('gw'))));
    // Eight Conflicts: the poll below runs the retry too, and its four keep
    // the job parked. (A change that lands as the page signs out is not
    // named on the sign-in page: the note follows what is still not saved.)
    fakeNext(S.ctl, 'PUT', 'fct_project_gw', 8, 409, CONFLICT, { before: () => touchKey('fct_project_gw') });
    await setField(S.page, 'gw', 'client', 'Greenwood (parked)');
    await until(() => parked(S.page, 'gw'));
    const parkedName = 'Greenwood';
    fakeNext(S.ctl, 'GET', 'fct_projects_index', 5, 401, { error: 'no' });
    S.ctl.dialogs.length = 0;
    await S.page.mouse.click(600, 400);
    await pollNow(S.page);
    await S.page.waitForURL(/index\.html/, { timeout: 10000 }).catch(() => {});
    ok('logout() from the next read\'s 401 leaves with no question, also with a job parked', /index\.html/.test(S.page.url()) && !S.ctl.dialogs.some(d => d.type === 'beforeunload'),
      J({ url: S.page.url(), d: S.ctl.dialogs }));
    const signIn = await S.page.evaluate(() => document.body.innerText).catch(() => '');
    ok(`  the sign-in page names both jobs: "You were signed out. Your change to ${parkedName} and Union HS was not saved: make it again."`,
      new RegExp(`You were signed out\\. Your change to (${parkedName} and Union HS|Union HS and ${parkedName}) was not saved: make it again\\.`).test(signIn), signIn.slice(0, 400));
    await S.ctx.close();
  }
  {
    // Sign Out with a parked job, on a phone: asked in the page.
    const P = await openPage(browser, 'office', PHONE);
    fourConflicts(P.ctl, 'ua');
    await setField(P.page, 'ua', 'job-number', '2481-P');
    await until(() => parked(P.page, 'ua'));
    P.ctl.dialogs.length = 0;
    P.ctl.answer = 'dismiss';
    // The parked line lies over the header: closed first, the job stays parked.
    const xb = await P.page.locator('#job-notices .job-notice[data-key="ua:parked"] .job-notice-close').boundingBox();
    await P.page.touchscreen.tap(xb.x + xb.width / 2, xb.y + xb.height / 2);
    await sleep(150);
    ok('the parked line closed: the job still parked', await parked(P.page, 'ua') && !(await noticeOf(P.page, /^ua:parked$/)));
    const signOutBtn = P.page.locator('#header-actions button', { hasText: 'Sign Out' }).first();
    const visible = await signOutBtn.isVisible().catch(() => false);
    const bb = visible ? await signOutBtn.boundingBox() : null;
    const hit = bb && await P.page.evaluate(([x, y]) => { const el = document.elementFromPoint(x, y); return Boolean(el && el.closest('#header-actions')); }, [bb.x + bb.width / 2, bb.y + bb.height / 2]);
    ok('  Sign Out on the phone\'s header, tappable', Boolean(hit), J({ visible, bb }));
    if (hit) await P.page.touchscreen.tap(bb.x + bb.width / 2, bb.y + bb.height / 2);
    else await P.page.evaluate(() => _jobSignOut());
    await sleep(500);
    const q = P.ctl.dialogs.find(d => d.type === 'confirm');
    ok('Sign Out with a parked job asks in the page: "Union HS has a change that is not saved yet. Sign out anyway and lose it?"',
      q && q.message === 'Union HS has a change that is not saved yet. Sign out anyway and lose it?', J(P.ctl.dialogs));
    ok('  Cancel: still signed in', /tracker\.html/.test(P.page.url()) && await P.page.evaluate(() => Boolean(localStorage.getItem('fct_token'))));
    await retryTick(P.page);
    await settle(P.page, 'ua');
    ok('  and the retry lands it', (await getKey('fct_project_ua'))['job-number'] === '2481-P');
    // A Stay at another leave prompt during logout(): the latch clears.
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
    ok('switchDivision with a Stay: fct_division still stored', await D.page.evaluate(() => localStorage.getItem('fct_division')) === 'turf');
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

  // ── T49 ──
  for (const [label, view] of [['desk', DESK], ['phone', PHONE]]) {
    console.log(`\n══════════ four messages at once, ${label} (T49) ══════════`);
    await seed();
    await sleep(200);
    const M = await openPage(browser, 'office', view);
    const O = await openPage(browser, 'peer');
    // Union HS parked (its save lost, its read failing).
    fakeNext(M.ctl, 'PUT', 'fct_project_ua', 1, 503, { error: 'Service unavailable' });
    fakeNext(M.ctl, 'GET', 'fct_project_ua', 1, 503, { error: 'Service unavailable' });
    await setField(M.page, 'ua', 'client', 'Union (parked)');
    await until(() => parked(M.page, 'ua'));
    // Penn Cambria refused.
    fakeNext(M.ctl, 'PUT', 'fct_project_pc', 1, 409, { error: 'Refused', detail: 'This change could not be saved. Reload the page, then make the change again.' });
    await setField(M.page, 'pc', 'client', 'PC (refused)');
    await until(async () => Boolean(await noticeOf(M.page, /^pc:refused$/)));
    // The page out of date.
    await M.page.evaluate(() => _showPageOutOfDate());
    // Greenwood's re-apply drops a change: its line deleted in the other tab.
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
    ok("Union HS lands: its line goes; Penn Cambria's stays", (await getKey('fct_project_ua')).client === 'Union (parked)' && !afterLand.includes('ua:parked') && afterLand.includes('pc:refused'), J(afterLand));
    const x = await M.page.locator('#job-notices .job-notice[data-key="page-rev"] .job-notice-close').boundingBox();
    if (view === PHONE) await M.page.touchscreen.tap(x.x + x.width / 2, x.y + x.height / 2);
    else await M.page.mouse.click(x.x + x.width / 2, x.y + x.height / 2);
    await sleep(200);
    const afterClose = (await notices(M.page)).map(n => n.key);
    ok('closing one line closes only that one', !afterClose.includes('page-rev') && afterClose.length === 2 && afterClose.includes('pc:refused'), J(afterClose));
    const pcPuts = count(M.ctl, 'PUT', 'fct_project_pc');
    for (let i = 0; i < 3; i++) { await bumpIndex(O.page); await sleep(250); await pollNow(M.page); await retryTick(M.page); await sleep(400); }
    ok('the refused change: no re-send by any poll or retry, the job replaced at the next read', count(M.ctl, 'PUT', 'fct_project_pc') === pcPuts
      && (await proj(M.page, 'pc')).client === 'PCSD', J({ puts: count(M.ctl, 'PUT', 'fct_project_pc') - pcPuts, client: (await proj(M.page, 'pc')).client }));
    ok('  no page errors', !M.errors.length, J(M.errors));
    await M.ctx.close(); await O.ctx.close();
  }

  ok('no page errors on the two tabs', !A.errors.length && !B.errors.length, J([A.errors, B.errors]));
  await A.ctx.close(); await B.ctx.close();

  console.log('\n══════════ a parked job a colleague deletes, the jobs read before the retry ══════════');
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
    await until(async () => (await getKey('fct_project_pc')) === null, 8000);
    ok('  (control) the colleague deleted it', (await getKey('fct_project_pc')) === null);
    await A2.page.evaluate(() => loadProjects());
    const said = await until(async () => Boolean(await noticeOf(A2.page, /^pc:left$/)), 8000);
    const st = await A2.page.evaluate(() => ({ listed: Boolean(getProj('pc') || getArchivedProj('pc')), parked: Boolean(_jobQ.pc && _jobQ.pc.parked),
      failed: Boolean(_jobSaveFailed.pc), unsaved: _jobUnsavedNames() }));
    const left = await noticeOf(A2.page, /^pc:left$/);
    ok('the job leaves the list and the archive, and the page says: "Penn Cambria was deleted since this page read it, so your change was not saved." (regression: before, nothing said, and its parked line stayed for good)',
      said && !st.listed && left && left.text === '⚠ Penn Cambria was deleted since this page read it, so your change was not saved.', J({ st, n: await notices(A2.page) }));
    ok('  the parked line goes, and nothing is left to save (regression: before, "an unnamed job" for the leave prompt and Sign Out)',
      !(await noticeOf(A2.page, /^pc:parked$/)) && !st.parked && !st.failed && !st.unsaved.length, J(st));
    const puts = count(A2.ctl, 'PUT', 'fct_project_pc');
    await retryTick(A2.page); await sleep(400); await retryTick(A2.page); await sleep(400);
    ok('  the retry sends nothing', count(A2.ctl, 'PUT', 'fct_project_pc') === puts, count(A2.ctl, 'PUT', 'fct_project_pc') - puts);
    ok('  no page errors', !A2.errors.length && !B2.errors.length, J([A2.errors, B2.errors]));
    await A2.ctx.close(); await B2.ctx.close();
  }
}

(async () => {
  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] });
  // The company is on file, as every real one is: a list change the page
  // sends (Turf's first seed of the CRM pick lists) keeps its receipt under it.
  await pool.query(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Job sync UI', $2) ON CONFLICT (code) DO NOTHING`,
    [CO, ['turf', 'paving', 'kiewit', 'mansio']]).catch(e => console.log('  (company not put on file: ' + e.message + ')'));
  try { await run(browser); }
  catch (e) { failed++; console.log('  ✗ threw: ' + (e && e.stack || e)); }
  finally {
    await browser.close().catch(() => {});
    await pool.query('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']).catch(() => {});
    await pool.query('DELETE FROM daily_tracking WHERE company_code = $1', [CO]).catch(() => {});
    await pool.query('DELETE FROM record_tombstones WHERE company_code = $1', [CO]).catch(() => {});
    await pool.query('DELETE FROM companies WHERE code = $1', [CO]).catch(() => {});
    await pool.end().catch(() => {});
    server.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
