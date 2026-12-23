#!/usr/bin/env node
'use strict';
/**
 * Turf's job archive, in a real browser: tracker.html over the real job,
 * bid-line and daily-row handlers and a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-job-archive-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser)
 *
 * Deleting a job deletes its daily entries, and its production rates leave
 * Cost Tracking with them. Archive Job takes it off the job list instead and
 * keeps its record, bid and entries. Checked here:
 *
 *   - boot: the archived job is off the job list and Home, listed under the
 *     job list in Archived jobs, and its rows — older than 90 days too —
 *     count in Cost Tracking, named "(archived)", and in Past Avg UC;
 *   - Archive Job on a card: the job off the list, its record archived on
 *     the server, the index listing it as archived; Cost Tracking unchanged;
 *     the delete dialog's Archive Instead opens the same. A change to the
 *     job whose save had failed is sent again first, and the job is not
 *     archived while it cannot be saved;
 *   - a colleague's page open since before the archive: its save of the job
 *     is refused, says why and files the job under its archive; another's
 *     next poll takes the job off its list; the index it wrote, naming the
 *     job among the jobs: stored with the job under the archive, the
 *     office's poll filing it so, and Cost Tracking, open meanwhile, never
 *     drawn from the last 90 days alone; a bid line sent on the version read
 *     before the archive: 409 Archived; a third page's Archive Job on the
 *     job: the job filed as archived;
 *   - a read of the older rows that fails, with no job on the list waiting
 *     for its history: tried again, the archived jobs' production back;
 *   - Restore: the job back on the list and on Home, its record restored;
 *   - Delete for Good: the name typed first; the record null, its entries
 *     gone, out of Cost Tracking. A restore on another computer between its
 *     read of the job and its delete: nothing deleted;
 *   - a job index written by a page from before the archive (no archived
 *     list, or the archived job among the jobs): the job still filed under
 *     the archive;
 *   - a phone: the dialog and the archived list within the screen;
 *   - a level1 viewer: the archived list, with nothing to restore or delete.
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
const CO = 'TESTARCUI';

const pool = new Pool({ connectionString: URL, max: 4 });
// Neon's tagged template, and its sql(text, params) form (the bulk row insert).
const neonShim = () => (strings, ...vals) => {
  if (typeof strings === 'string') return pool.query(strings, vals[0] || []).then(r => r.rows);
  const text = strings.reduce((q, s, i) => q + s + (i < vals.length ? '$' + (i + 1) : ''), '');
  return pool.query(text, vals).then(r => r.rows);
};

// Who a request is from, by the token the page sends.
const ROLES_ADMIN = { turf: 'admin' };
const USERS = {
  office: { userId: 1, username: 'office', name: 'Pat Office', companyCode: CO, role: 'admin', isPlatformAdmin: false,
            divisionRoles: ROLES_ADMIN, allowedDivisions: ['turf'] },
  peer:   { userId: 2, username: 'peer', name: 'Bo Colleague', companyCode: CO, role: 'admin', isPlatformAdmin: false,
            divisionRoles: ROLES_ADMIN, allowedDivisions: ['turf'] },
  viewer: { userId: 3, username: 'viewer', name: 'Vi Ewer', companyCode: CO, role: 'level1', isPlatformAdmin: false,
            divisionRoles: { turf: 'level1' }, allowedDivisions: ['turf'] },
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
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(d).slice(0, 600) : '')); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(cond, ms = 8000) { const end = Date.now() + ms; while (Date.now() < end) { if (await cond()) return true; await sleep(100); } return false; }

// ── The company's jobs ───────────────────────────────────────────────────
// Union HS and Penn Cambria on the list; Conemaugh archived last month, its
// entries all older than 90 days. Every job bid Turf / Install by the SF.
const bid = (id, qty, uc) => [{ id: 'b-' + id, cost_code: 'Turf', sub_code: 'Install', unit: 'SF', quantity: String(qty), unit_cost: String(uc), change_orders: [] }];
const JOBS = {
  ua: { id: 'ua', 'project-name': 'Union HS', 'job-number': '2481', status: 'Complete', client: 'Union SD',
        'contract-amount': '500000', 'start-date': '2025-06-01', 'end-date': '2025-09-30', bidItems: bid('ua', 80000, 5) },
  pc: { id: 'pc', 'project-name': 'Penn Cambria', 'job-number': '26119', status: 'In Progress', client: 'PCSD',
        'contract-amount': '300000', 'start-date': '2026-09-01', 'end-date': '2026-12-31', bidItems: bid('pc', 60000, 5.25) },
  cm: { id: 'cm', 'project-name': 'Conemaugh', 'job-number': '2390', status: 'Complete', client: 'Conemaugh Twp',
        'contract-amount': '400000', 'start-date': '2025-04-01', 'end-date': '2025-07-31', bidItems: bid('cm', 70000, 4.9),
        archived: true, archivedAt: '2026-11-02T14:00:00.000Z', archivedBy: 'Pat Office' },
};
// [row id, job, work date, labor hours, rate, quantity]
const ROWS = [
  ['ua-1', 'ua', '2025-07-14', 40, 30, 20000], ['ua-2', 'ua', '2025-07-15', 40, 30, 22000],
  ['pc-1', 'pc', '2026-11-10', 32, 32, 15000], ['pc-2', 'pc', '2026-11-11', 32, 32, 16000],
  ['cm-1', 'cm', '2025-05-05', 48, 28, 18000], ['cm-2', 'cm', '2025-05-06', 48, 28, 19000],
];
const rowCost = r => r[3] * r[4];

async function cleanUp() {
  await pool.query('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await pool.query('DELETE FROM daily_tracking WHERE company_code = $1', [CO]);
  await pool.query('DELETE FROM projects WHERE company_code = $1', [CO]).catch(() => {});
  // The company's row goes too, and its tombstones with it (ON DELETE CASCADE).
  await pool.query('DELETE FROM companies WHERE code = $1', [CO]);
}
const putKey = (key, value) => pool.query(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [CO + ':' + key, JSON.stringify(value)]);
const getKey = async key => { const r = await pool.query('SELECT value FROM app_data WHERE key = $1', [CO + ':' + key]); return r.rows.length ? r.rows[0].value : undefined; };
const rowsOf = async id => (await pool.query('SELECT row_id FROM daily_tracking WHERE company_code = $1 AND project_id = $2 ORDER BY row_id', [CO, id])).rows.map(r => r.row_id);
async function seed() {
  await cleanUp();
  // Every deleted daily entry is tombstoned, and a tombstone names its
  // company (record_tombstones.company_code references companies).
  await pool.query(`INSERT INTO companies (code, name) VALUES ($1, 'Job archive page test') ON CONFLICT (code) DO NOTHING`, [CO]);
  for (const j of Object.values(JOBS)) await putKey('fct_project_' + j.id, j);
  await putKey('fct_projects_index', { ids: ['ua', 'pc'], archived: ['cm'], _ts: 1000 });
  await putKey('fct_lists', { equipment: [], employees: [{ name: 'Dale' }], suppliers: [] });
  for (const r of ROWS) {
    await pool.query(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, employee, cost_code, sub_code, labor_hours, rate, quantity)
      VALUES ($1, $2, $3, 'turf', $4, 'Dale', 'Turf', 'Install', $5, $6, $7)`, [r[0], r[1], CO, r[2], r[3], r[4], r[5]]);
  }
}

// ── The page ─────────────────────────────────────────────────────────────
// A request the page makes, handed to the real handler (Vercel's req/res).
function viaHandler(handler, route, query) {
  const req = route.request();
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
  }).then(({ status, body: out }) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(out) }).catch(() => {}));
}

async function openPage(browser, who, ctxOpts = {}) {
  const ctx  = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'en-US', ...ctxOpts });
  const page = await ctx.newPage();
  const errors = [], log = { deletes: [], puts: [], posts: [] };
  // The reads of every daily row (no date, job or page asked for), counted;
  // those whose number is in failReads answered as an outage.
  // failPut: job saves (by key) answered as an outage, so many times each;
  // beforePut(key): run as a job save arrives, before the server has it.
  // failGet: reads of a key (a job save's read after a lost answer)
  // answered as an outage, so many times each.
  const ctl = { fullReads: 0, failReads: new Set(), failed: 0, failPut: {}, failGet: {}, beforePut: null };
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.dismiss().catch(() => {}));
  const u = USERS[who];
  await page.addInitScript(({ t, user }) => {
    localStorage.setItem('fct_token', t);
    localStorage.setItem('fct_user', JSON.stringify(user));
    localStorage.setItem('fct_division', 'turf');
    ['turf', 'paving', 'kiewit', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    // The minute's polls off: the test runs the jobs poll itself (pollNow).
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 60000 ? 0 : every(fn, ms, ...rest));
  }, { t: who, user: u });
  await page.route('**/api/**', async route => {
    const req = route.request(), url = new globalThis.URL(req.url()), p = url.pathname, m = req.method();
    const q = Object.fromEntries(url.searchParams);
    const json = (b, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    if (p.startsWith('/api/data/')) {
      const key = decodeURIComponent(p.slice('/api/data/'.length));
      if (m === 'PUT' && key.startsWith('fct_project_')) log.puts.push(key);
      if (m === 'PUT' && ctl.failPut[key] > 0) { ctl.failPut[key]--; return json({ error: 'Service unavailable' }, 503); }
      if (m === 'GET' && ctl.failGet[key] > 0) { ctl.failGet[key]--; return json({ error: 'Service unavailable' }, 503); }
      if (m === 'PUT' && ctl.beforePut) await ctl.beforePut(key);
      return viaHandler(H.data, route, { ...q, key });
    }
    if (p === '/api/bid-items') return viaHandler(H.bid, route, q);
    if (p === '/api/daily-rows') {
      if (m === 'DELETE') log.deletes.push('daily-rows?' + url.searchParams.toString());
      if (m === 'POST') { try { log.posts.push(JSON.parse(req.postData() || '{}')); } catch { /* kept */ } }
      if (m === 'GET' && !q.since && !q.projectId && !q.offset && ctl.failReads.has(++ctl.fullReads)) {
        ctl.failed++;
        return json({ error: 'Service unavailable' }, 503);
      }
      return viaHandler(H.rows, route, q);
    }
    if (p === '/api/projects') {
      if (m === 'DELETE') log.deletes.push('projects?' + url.searchParams.toString());
      return viaHandler(H.projects, route, q);
    }
    if ((p === '/api/documents' || p === '/api/procurement') && m === 'DELETE') {
      log.deletes.push(p.slice(5) + '?' + url.searchParams.toString());
      return json({ ok: true });
    }
    if (p === '/api/purchase-orders') return json(m === 'GET' ? { purchaseOrders: [], updatedAt: null } : { ok: true });
    if (p === '/api/deadlines') return json(m === 'GET' ? { deadlines: [] } : { ok: true });
    if (p === '/api/job-overtime') return json({ jobs: {} });
    return json({});
  });
  await page.goto((await BASE) + '/tracker.html');
  await page.waitForFunction(() => typeof _projectsLoaded !== 'undefined' && _projectsLoaded && typeof archivedProjects !== 'undefined',
    null, { timeout: 30000 });
  // The backfill: every job's rows older than 90 days in hand.
  await page.waitForFunction(() => _drJobs().every(p => p._drFullLoaded), null, { timeout: 30000 });
  return { ctx, page, errors, log, ctl };
}
const tab = (page, name) => page.evaluate(n => document.querySelector(`.tab-btn[data-tab="${n}"]`).click(), name);
const lists = page => page.evaluate(() => ({ jobs: projectsList.map(p => p.id), archived: archivedProjects.map(p => p.id) }));
// The jobs poll run now, as on coming back to the tab.
const pollNow = page => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
// Cost Tracking's Install line and its jobs, as drawn (its export rows).
async function costInstall(page) {
  await tab(page, 'cost');
  await page.waitForSelector('#cost-tbody tr.cost-group-hdr');
  return page.evaluate(() => {
    const all = _ctExportRows.find(r => r.sub_code === 'Install' && r.job === 'All jobs');
    const jobs = _ctExportRows.filter(r => r.sub_code === 'Install' && r.job !== 'All jobs').map(r => r.job).sort();
    return all ? { qty: Math.round(all.avg_qty * jobs.length), total: Math.round(all.total_cost * 100) / 100,
                   uc: Math.round(all.actual_unit_cost * 10000) / 10000, hours: all.labor_hours, jobs } : null;
  });
}
const totalsOf = ids => {
  const rs = ROWS.filter(r => ids.includes(r[1]));
  const qty = rs.reduce((s, r) => s + r[5], 0), total = rs.reduce((s, r) => s + rowCost(r), 0);
  return { qty, total, uc: Math.round(total / qty * 10000) / 10000, hours: rs.reduce((s, r) => s + r[3], 0) };
};
async function openArchiveList(page) {
  await tab(page, 'info');
  await page.waitForSelector('#proj-root .proj-archive');
  await page.evaluate(() => { const d = document.querySelector('#proj-root .proj-archive'); if (!d.open) d.querySelector('summary').click(); });
}
const dialog = page => page.waitForSelector('.modal-overlay.open .job-arc-modal', { timeout: 8000 });
const dialogText = page => page.evaluate(() => { const m = document.querySelector('.modal-overlay.open .job-arc-modal'); return m ? m.innerText.replace(/\s+/g, ' ').trim() : ''; });
const clickAct = (page, act) => page.evaluate(a => document.querySelector(`.modal-overlay.open .job-arc-modal button[data-act="${a}"]`).click(), act);

async function run(browser) {
  await seed();

  // ── Boot ──
  console.log('\n══════════ the archived job, as the page boots ══════════');
  const A = await openPage(browser, 'office');
  const B = await openPage(browser, 'peer');   // a colleague's page, open since
  const S = await openPage(browser, 'peer');   // and another of theirs, which saves before it polls
  const T = await openPage(browser, 'peer');   // and a third, which archives the job before it polls
  // The version of Union HS the colleague's pages read at boot.
  const sBoot = await S.page.evaluate(() => _jobBase.ua.v);
  let rec0;
  try {
    let l = await lists(A.page);
    ok('off the job list, filed under the archive', l.jobs.join() === 'ua,pc' && l.archived.join() === 'cm', JSON.stringify(l));
    ok('  its rows older than 90 days read with the rest', await A.page.evaluate(() => getArchivedProj('cm').dailyRows.length === 2));
    ok('  not on Home: no row of it among the jobs\' rows', await A.page.evaluate(() => getAllDailyRows().every(r => r._projectId !== 'cm')
      && getAllDailyRows().length === 4), await A.page.evaluate(() => getAllDailyRows().map(r => r._projectId).join()));
    let ct = await costInstall(A.page);
    const all3 = totalsOf(['ua', 'pc', 'cm']);
    ok('Cost Tracking: its production counts — the quantity, cost and hours of all three jobs', ct && ct.total === all3.total && ct.hours === all3.hours,
      JSON.stringify({ ct, all3 }));
    ok('  Past Avg UC over all three', ct && ct.uc === all3.uc, JSON.stringify({ ct, all3 }));
    ok('  listed by name, marked archived', ct && ct.jobs.join() === 'Conemaugh (archived),Penn Cambria,Union HS', JSON.stringify(ct && ct.jobs));
    const benchmark = await A.page.evaluate(() => (buildProjectSubCodeAgg()['Turf||Install'] || []).map(e => e.projName).sort().join());
    ok('  and in the benchmarks read from it (Scale of Economy, the Schedule Estimator)', /Conemaugh \(archived\)/.test(benchmark), benchmark);

    await openArchiveList(A.page);
    const listText = await A.page.evaluate(() => document.querySelector('#proj-root .proj-archive').innerText.replace(/\s+/g, ' '));
    ok('Archived jobs, under the job list: Conemaugh, who archived it and when, what it keeps', /Archived jobs \(1\)/i.test(listText)
      && /Conemaugh/.test(listText) && /Archived Nov 2, 2026 by Pat Office/.test(listText) && /2 entries/.test(listText) && /Restore/.test(listText)
      && /Delete for Good/.test(listText), listText);
    ok('  no card for it in the job list', await A.page.evaluate(() => !document.getElementById('pcard-cm') && Boolean(document.getElementById('pcard-ua'))));

    // ── Archive ──
    console.log('\n══════════ Archive Job ══════════');
    // A change to the job whose save failed: kept on the page, its line in
    // the message list saying so. An archive made on the record as the
    // server holds it would leave it out. A save whose answer is lost is
    // read again at once and sent again; its read failing too, the change is
    // kept on the page (parked).
    const parkedLine = pg => pg.evaluate(() => { const l = [...document.querySelectorAll('#job-notices .job-notice')].find(el => el.dataset.key === 'ua:parked'); return l ? l.querySelector('.job-notice-msg').innerText : ''; });
    A.ctl.failPut['fct_project_ua'] = 1;
    A.ctl.failGet['fct_project_ua'] = 1;
    await A.page.evaluate(() => { const p = getProj('ua'); p.client = 'Union School District'; saveProject('ua'); _flushPendingProjectSaves({ keepalive: false }); });
    ok('a change to the job whose save failed: the page says it was kept here', await until(async () => /Your change to Union HS is not saved yet: .* It is kept on this page and tried again every minute\./.test(await parkedLine(A.page))),
      await parkedLine(A.page));
    await A.page.evaluate(() => { goToProject('ua'); });
    await sleep(150);
    await A.page.evaluate(() => { const c = document.getElementById('pcard-ua'); if (c && !c.classList.contains('expanded')) toggleCard('ua'); });
    await A.page.evaluate(() => [...document.querySelectorAll('#pcard-ua .proj-card-footer button')].find(b => /Archive Job/.test(b.textContent)).click());
    await dialog(A.page);
    const arcText = await dialogText(A.page);
    ok('the dialog says what comes off and what is kept', /Union HS comes off the job list, Home, Financials, the schedules and the job pickers/.test(arcText)
      && /its 2 daily entries are kept, so its production rates still count in Cost Tracking and Past Avg UC/.test(arcText), arcText);
    A.ctl.failPut['fct_project_ua'] = 1;   // sent again, and failing again (its read too)
    A.ctl.failGet['fct_project_ua'] = 1;
    await clickAct(A.page, 'archive');
    ok('Archive with the change still not saved: not archived, and the dialog says why', await until(async () =>
      /could not be saved to the server, so it was not archived/.test(await dialogText(A.page))), await dialogText(A.page));
    rec0 = await getKey('fct_project_ua');
    ok('  the record not archived, the job still on the list', rec0.archived !== true && (await lists(A.page)).jobs.includes('ua'),
      JSON.stringify({ rec0, lists: await lists(A.page) }));
    await clickAct(A.page, 'archive');
    ok('archived: off the list, into the archive', await until(async () => {
      const x = await lists(A.page); return x.jobs.join() === 'pc' && x.archived.includes('ua');
    }), JSON.stringify(await lists(A.page)));
    ok('  the dialog closed', await until(() => A.page.evaluate(() => !document.querySelector('.modal-overlay.open .job-arc-modal'))));
    let rec = await getKey('fct_project_ua');
    ok('  its record archived on the server, by whom and when, its bid kept', rec && rec.archived === true && /^2026|^20\d\d-/.test(rec.archivedAt || '')
      && rec.archivedBy === 'Pat Office' && rec.bidItems.length === 1, JSON.stringify(rec));
    ok('  the change whose save had failed sent again first: in the archived record, and on the page\'s copy', rec && rec.client === 'Union School District'
      && await A.page.evaluate(() => getArchivedProj('ua').client === 'Union School District'), JSON.stringify(rec));
    ok('  its entries kept', (await rowsOf('ua')).join() === 'ua-1,ua-2');
    ok('  the job index lists it as archived', await until(async () => {
      const idx = await getKey('fct_projects_index'); return idx && idx.ids.join() === 'pc' && idx.archived.slice().sort().join() === 'cm,ua';
    }), JSON.stringify(await getKey('fct_projects_index')));
    ok('  no delete of anything was sent', !A.log.deletes.length, A.log.deletes.join(' | '));
    ct = await costInstall(A.page);
    ok('Cost Tracking: the same production, Union HS now marked archived', ct && ct.total === all3.total && ct.uc === all3.uc
      && ct.jobs.join() === 'Conemaugh (archived),Penn Cambria,Union HS (archived)', JSON.stringify(ct));
    ok('  Home: its rows no longer among the jobs\'', await A.page.evaluate(() => getAllDailyRows().every(r => r._projectId === 'pc')));

    // ── A colleague's pages from before ──
    console.log('\n══════════ a colleague\'s pages, open since before ══════════');
    ok('the colleague still has Union HS on the list', (await lists(B.page)).jobs.includes('ua') && (await lists(S.page)).jobs.includes('ua') && (await lists(T.page)).jobs.includes('ua'));
    await pollNow(B.page);
    ok('its next poll takes the job off its list, into its archive', await until(async () => {
      const x = await lists(B.page); return x.jobs.join() === 'pc' && x.archived.slice().sort().join() === 'cm,ua';
    }), JSON.stringify(await lists(B.page)));
    ok('  its Cost Tracking marks it archived', await B.page.evaluate(() => _ctArchivedMark(_ctJob('ua')) === ' (archived)'));
    // A page that saves the job before its poll has run: the save it sends was
    // read before the archive.
    await S.page.evaluate(() => { const p = getProj('ua'); p.status = 'Closed'; saveProject('ua'); _flushPendingProjectSaves({ keepalive: false }); });
    const leftLine = () => S.page.evaluate(() => [...document.querySelectorAll('#job-notices .job-notice')].map(el => el.querySelector('.job-notice-msg').innerText).join(' | '));
    ok('a save of the job from a page open since before is refused, and says the job was archived since the page read it',
      await until(async () => /Union HS was archived since this page read it, so your change was not saved\./.test(await leftLine())), await leftLine());
    ok('  the job filed under its archive at once', await until(async () => { const x = await lists(S.page); return !x.jobs.includes('ua') && x.archived.includes('ua'); }),
      JSON.stringify(await lists(S.page)));
    rec = await getKey('fct_project_ua');
    ok('  the record still archived, its status as it was', rec.archived === true && rec.status === 'Complete', JSON.stringify(rec));
    // Its save wrote the job index from its own list too, Union HS among the
    // jobs, as an old page does: the server filed it by the record.
    const idxNow = await getKey('fct_projects_index');
    ok('  the job index it wrote, naming the job among the jobs: stored with the job under the archive',
      idxNow && !idxNow.ids.includes('ua') && idxNow.archived.includes('ua'), JSON.stringify(idxNow));
    // The office has Cost Tracking open (above). Each draw of it is noted from
    // here, through the poll's reload, until the reload's older rows are in.
    await A.page.evaluate(() => {
      window.__uaBefore = getArchivedProj('ua');
      window.__ctDraws = [];
      window.__ctDraw0 = renderCostTable;
      window.renderCostTable = function () {
        const out = window.__ctDraw0.apply(this, arguments);
        const all = _ctExportRows.find(r => r.sub_code === 'Install' && r.job === 'All jobs');
        window.__ctDraws.push(all ? Math.round(all.total_cost * 100) / 100 : null);
        return out;
      };
    });
    await pollNow(A.page);
    ok('  the office\'s next poll files it under the archive',
      await until(async () => {
        const x = await lists(A.page);
        return x.jobs.join() === 'pc' && x.archived.slice().sort().join() === 'cm,ua'
          && await A.page.evaluate(() => getArchivedProj('ua') !== window.__uaBefore);   // read again
      }), JSON.stringify({ idxNow, lists: await lists(A.page) }));
    ok('  its entries read again with the rest, older than 90 days too', await until(() => A.page.evaluate(() =>
      _drJobs().every(p => p._drFullLoaded) && getArchivedProj('ua').dailyRows.length === 2)),
      await A.page.evaluate(() => JSON.stringify(_drJobs().map(p => [p.id, p.dailyRows.length, Boolean(p._drFullLoaded)]))));
    const draws = await A.page.evaluate(() => { window.renderCostTable = window.__ctDraw0; return window.__ctDraws; });
    ok('  Cost Tracking, open meanwhile, drawn again with every job\'s whole production — never from the last 90 days alone',
      draws.length > 0 && draws.every(t => t === all3.total), JSON.stringify({ draws, whole: all3.total }));
    // On the version the page read before the archive (a line PUT names one).
    const lineRes = await S.page.evaluate(async v => {
      const r = await fetch(`${API_BASE}/bid-items?versions=1&id=b-ua&projectId=ua&projectKey=fct_project_ua`, { method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fctToken}` }, body: JSON.stringify({ bidItem: { id: 'b-ua', cost_code: 'Turf', sub_code: 'Install', quantity: '1' }, ts: 5, baseVersion: v }) });
      return { status: r.status, body: await r.json() };
    }, sBoot);
    ok('  a bid line sent into the archived job is refused (409 Archived)', lineRes.status === 409 && lineRes.body.error === 'Archived', JSON.stringify(lineRes));
    ok('  its bid still as archived', (await getKey('fct_project_ua')).bidItems[0].quantity === '80000');
    // Archive Job on the job from a third page, still on its list (its poll
    // has not run): the job is archived already.
    await T.page.evaluate(() => archiveProject('ua'));
    await dialog(T.page);
    await clickAct(T.page, 'archive');
    ok('  its Archive Job on the job, archived meanwhile: filed under the archive, the dialog closed', await until(async () => {
      const x = await lists(T.page);
      return !x.jobs.includes('ua') && x.archived.includes('ua') && await T.page.evaluate(() => !document.querySelector('.modal-overlay.open .job-arc-modal'));
    }), JSON.stringify(await lists(T.page)) + ' ' + await dialogText(T.page));
    rec = await getKey('fct_project_ua');
    ok('    the record as the office archived it', rec.archived === true && rec.status === 'Complete' && rec.archivedBy === 'Pat Office'
      && rec.client === 'Union School District', JSON.stringify(rec));

    // ── A read of the older rows that fails ──
    console.log('\n══════════ a read of the older rows that fails ══════════');
    // A colleague's save moves the job index, and the office's poll reads the
    // jobs again. Penn Cambria, the one job on its list, has all its rows in
    // the last 90 days, so no job there waits for its history; the archived
    // jobs' rows are all older. The read of them fails: the second read of
    // every row after the poll (the first is the recovery pass's).
    await putKey('fct_projects_index', Object.assign({}, await getKey('fct_projects_index'), { _ts: Date.now() }));
    await A.page.evaluate(() => { window.__uaBefore = getArchivedProj('ua'); });
    Object.assign(A.ctl, { fullReads: 0, failReads: new Set([2]), failed: 0 });
    await pollNow(A.page);
    ok('the poll read the jobs again', await until(() => A.page.evaluate(() => Boolean(getArchivedProj('ua')) && getArchivedProj('ua') !== window.__uaBefore)));
    ok('  the read of the older rows failed, and was tried again: the archived jobs\' rows in hand, older than 90 days too',
      await until(() => A.page.evaluate(() => _drJobs().every(p => p._drFullLoaded)
        && getArchivedProj('ua').dailyRows.length === 2 && getArchivedProj('cm').dailyRows.length === 2), 12000)
      && A.ctl.failed === 1 && A.ctl.fullReads >= 3,
      JSON.stringify({ fullReads: A.ctl.fullReads, failed: A.ctl.failed,
        rows: await A.page.evaluate(() => _drJobs().map(p => [p.id, p.dailyRows.length, Boolean(p._drFullLoaded)])) }));
    A.ctl.failReads = new Set();
    ct = await costInstall(A.page);
    ok('  Cost Tracking: the whole production again', ct && ct.total === all3.total && ct.uc === all3.uc, JSON.stringify({ ct, all3 }));
    ok('  and nothing left marked missing', await A.page.evaluate(() => !_drBackfillFailed && !_drRecentFailed));

    // ── Archive Instead ──
    console.log('\n══════════ Delete Project → Archive Instead ══════════');
    await tab(A.page, 'info');
    await A.page.evaluate(() => deleteProject('pc'));
    await A.page.waitForSelector('#dp-archive');
    const delText = await A.page.evaluate(() => document.querySelector('.modal-overlay.open .modal').innerText.replace(/\s+/g, ' '));
    ok('the delete dialog says the production rates go with the job, and offers the archive', /production rates leave Cost Tracking and Past Avg UC/.test(delText)
      && /archive the job instead/.test(delText), delText);
    await A.page.click('#dp-archive');
    await dialog(A.page);
    ok('  Archive Instead: the delete dialog gone, the archive\'s in its place', await A.page.evaluate(() => !document.getElementById('dp-input'))
      && /Penn Cambria comes off the job list/.test(await dialogText(A.page)), await dialogText(A.page));
    await clickAct(A.page, 'cancel');
    ok('  Cancel: nothing changed', await until(async () => (await lists(A.page)).jobs.join() === 'pc'
      && await A.page.evaluate(() => !document.querySelector('.modal-overlay.open'))));

    // ── Restore ──
    console.log('\n══════════ Restore ══════════');
    await openArchiveList(A.page);
    await A.page.evaluate(() => document.querySelector('#proj-root .pa-row[data-job="cm"] button.btn-ghost').click());
    await dialog(A.page);
    ok('the dialog says what comes back', /Conemaugh goes back on the job list, with its bid and its daily entries/.test(await dialogText(A.page)), await dialogText(A.page));
    await clickAct(A.page, 'restore');
    ok('restored: back on the list', await until(async () => { const x = await lists(A.page); return x.jobs.includes('cm') && !x.archived.includes('cm'); }),
      JSON.stringify(await lists(A.page)));
    rec = await getKey('fct_project_cm');
    ok('  its record restored, the archive it undid named', rec.archived === false && rec.archivedAt === '2026-11-02T14:00:00.000Z' && rec.restoredBy === 'Pat Office',
      JSON.stringify(rec));
    ok('  Home: its rows among the jobs\' again, older than 90 days too', await A.page.evaluate(() => getAllDailyRows().filter(r => r._projectId === 'cm').length === 2));
    ok('  a card for it in the job list', await until(() => A.page.evaluate(() => Boolean(document.getElementById('pcard-cm')))));
    ct = await costInstall(A.page);
    ok('Cost Tracking: the same production, Conemaugh no longer marked', ct && ct.total === all3.total && ct.jobs.join() === 'Conemaugh,Penn Cambria,Union HS (archived)',
      JSON.stringify(ct));
    const edit = await A.page.evaluate(async () => { const p = getProj('cm'); p.client = 'Conemaugh Township'; saveProject('cm');
      _flushPendingProjectSaves({ keepalive: false }); await new Promise(r => setTimeout(r, 1500)); return true; });
    ok('  an edit of the restored job saves', edit && (await getKey('fct_project_cm')).client === 'Conemaugh Township', JSON.stringify(await getKey('fct_project_cm')));

    // ── Delete for Good ──
    console.log('\n══════════ Delete for Good ══════════');
    await openArchiveList(A.page);
    await A.page.evaluate(() => document.querySelector('#proj-root .pa-row[data-job="ua"] button.btn-danger').click());
    await dialog(A.page);
    const dText = await dialogText(A.page);
    ok('the dialog says what goes, and how to keep the rates instead', /permanently deletes Union HS with its bid, its 2 daily entries/.test(dText)
      && /To keep them, leave it archived/.test(dText), dText);
    ok('  Delete for Good waits for the name', await A.page.evaluate(() => document.querySelector('.modal-overlay.open button[data-act="delete"]').disabled));
    await A.page.fill('.modal-overlay.open .job-arc-input', 'Union HS');
    ok('  and is offered once it is typed', await A.page.evaluate(() => !document.querySelector('.modal-overlay.open button[data-act="delete"]').disabled));
    // Restored on another computer between the delete's read of the job and
    // its delete.
    const asArchived = await getKey('fct_project_ua');
    const deletesBefore = A.log.deletes.length;
    A.ctl.beforePut = async key => {
      if (key !== 'fct_project_ua') return;
      A.ctl.beforePut = null;
      await putKey('fct_project_ua', { ...asArchived, archived: false, restoredAt: new Date().toISOString(), restoredBy: 'Bo Colleague' });
    };
    await clickAct(A.page, 'delete');
    ok('a restore between its read and its delete: not deleted, and the dialog says so', await until(async () =>
      /restored on another computer meanwhile/.test(await dialogText(A.page))), await dialogText(A.page));
    rec = await getKey('fct_project_ua');
    ok('  the restored record kept', rec && rec.archived === false && rec.restoredBy === 'Bo Colleague', JSON.stringify(rec));
    ok('  its entries kept, and nothing else deleted', (await rowsOf('ua')).join() === 'ua-1,ua-2' && A.log.deletes.length === deletesBefore,
      JSON.stringify({ rows: await rowsOf('ua'), deletes: A.log.deletes.slice(deletesBefore) }));
    // Archived again, as it was: deleted for good this time.
    await putKey('fct_project_ua', asArchived);
    await clickAct(A.page, 'delete');
    ok('deleted: out of the archive', await until(async () => !(await lists(A.page)).archived.includes('ua')), JSON.stringify(await lists(A.page)));
    ok('  its record null on the server', await until(async () => (await getKey('fct_project_ua')) === null), JSON.stringify(await getKey('fct_project_ua')));
    ok('  its entries deleted', await until(async () => !(await rowsOf('ua')).length), (await rowsOf('ua')).join());
    ok('  its documents and Procurement rows deleted with it', await until(async () => A.log.deletes.some(d => /^documents\?.*projectId=ua/.test(d))
      && A.log.deletes.some(d => /^procurement\?.*project_id=ua/.test(d))), A.log.deletes.join(' | '));
    ct = await costInstall(A.page);
    const two = totalsOf(['pc', 'cm']);
    ok('Cost Tracking: Union HS gone from the production', ct && ct.total === two.total && ct.uc === two.uc && ct.jobs.join() === 'Conemaugh,Penn Cambria',
      JSON.stringify({ ct, two }));
    ok('no page errors on the office\'s page', !A.errors.length, A.errors.join(' | '));
    ok('nor on the colleague\'s', !B.errors.length && !S.errors.length, B.errors.concat(S.errors).join(' | '));
  } finally {
    await A.ctx.close();
    await B.ctx.close();
    await S.ctx.close();
    await T.ctx.close();
  }

  // ── Old indexes ──
  console.log('\n══════════ a job index written by a page from before the archive ══════════');
  await seed();
  await putKey('fct_projects_index', { ids: ['ua', 'pc'], _ts: 2000 });
  let C = await openPage(browser, 'office');
  try {
    const l = await lists(C.page);
    ok('no archived list in it: the archived job still found, and filed under the archive', l.jobs.join() === 'ua,pc' && l.archived.join() === 'cm', JSON.stringify(l));
    ok('  its rows in Cost Tracking', await C.page.evaluate(() => getArchivedProj('cm') && getArchivedProj('cm').dailyRows.length === 2));
    ok('  no page errors', !C.errors.length, C.errors.join(' | '));
  } finally { await C.ctx.close(); }
  await putKey('fct_projects_index', { ids: ['ua', 'pc', 'cm'], _ts: 3000 });
  C = await openPage(browser, 'office');
  try {
    const l = await lists(C.page);
    ok('the archived job among the jobs: filed under the archive all the same', l.jobs.join() === 'ua,pc' && l.archived.join() === 'cm', JSON.stringify(l));
    ok('  no page errors', !C.errors.length, C.errors.join(' | '));
  } finally { await C.ctx.close(); }

  // ── A phone ──
  console.log('\n══════════ a phone ══════════');
  await seed();
  const P = await openPage(browser, 'office', { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  try {
    await openArchiveList(P.page);
    await P.page.evaluate(() => document.querySelector('#proj-root .proj-archive').scrollIntoView({ block: 'start' }));
    const row = await P.page.evaluate(() => {
      const vv = window.visualViewport, r = document.querySelector('#proj-root .pa-row[data-job="cm"]').getBoundingClientRect();
      const bs = [...document.querySelectorAll('#proj-root .pa-row[data-job="cm"] button')].map(b => b.getBoundingClientRect());
      return { W: vv.offsetLeft + vv.width, X0: vv.offsetLeft, row: [r.left, r.right], buttons: bs.map(b => [b.left, b.right]) };
    });
    ok('the archived list within the screen\'s width, its buttons on it', row.row[0] >= row.X0 - 1 && row.row[1] <= row.W + 1
      && row.buttons.length === 2 && row.buttons.every(([a, b]) => a >= row.X0 - 1 && b <= row.W + 1), JSON.stringify(row));
    await P.page.evaluate(() => document.querySelector('#proj-root .pa-row[data-job="cm"] button.btn-danger').click());
    await dialog(P.page);
    const g = await P.page.evaluate(() => {
      const vv = window.visualViewport, X0 = vv.offsetLeft, Y0 = vv.offsetTop, W = X0 + vv.width, Hh = Y0 + vv.height;
      const m = document.querySelector('.modal-overlay.open .job-arc-modal').getBoundingClientRect();
      const go = document.querySelector('.modal-overlay.open button[data-act="delete"]').getBoundingClientRect();
      const inp = document.querySelector('.modal-overlay.open .job-arc-input').getBoundingClientRect();
      return { inX: m.left >= X0 - 1 && m.right <= W + 1, go: go.top >= Y0 && go.bottom <= Hh + 1 && go.right <= W + 1,
               input: inp.left >= X0 - 1 && inp.right <= W + 1, m: [m.left, m.right, m.top, m.bottom], vv: [X0, Y0, W, Hh] };
    });
    ok('Delete for Good\'s dialog within the screen, its input and button in reach', g.inX && g.go && g.input, JSON.stringify(g));
    await clickAct(P.page, 'cancel');
    ok('  no page errors', !P.errors.length, P.errors.join(' | '));
  } finally { await P.ctx.close(); }

  // ── A viewer ──
  console.log('\n══════════ a level1 viewer ══════════');
  const V = await openPage(browser, 'viewer');
  try {
    await openArchiveList(V.page);
    const html = await V.page.evaluate(() => document.querySelector('#proj-root .proj-archive').innerHTML);
    ok('the archived list, with nothing to restore or delete', /Conemaugh/.test(html) && !/restoreProject|deleteArchivedProject/.test(html), html.slice(0, 400));
    ok('  no Archive Job on a card', await V.page.evaluate(() => !/archiveProject\(/.test(document.getElementById('proj-root').innerHTML)));
    const ct = await costInstall(V.page);
    ok('  Cost Tracking counts the archived job for a viewer too', ct && ct.jobs.includes('Conemaugh (archived)'), JSON.stringify(ct));
    ok('  no page errors', !V.errors.length, V.errors.join(' | '));
  } finally { await V.ctx.close(); }
}

(async () => {
  const browser = await chromium.launch({ executablePath: fs.existsSync(CHROME) ? CHROME : undefined });
  try { await run(browser); }
  catch (e) { failed++; console.log('  ✗ the run stopped: ' + (e && e.stack || e)); }
  finally { await browser.close(); server.close(); await cleanUp().catch(() => {}); await pool.end(); }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
