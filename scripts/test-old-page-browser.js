#!/usr/bin/env node
'use strict';
/**
 * A job page and the saves it may make, in a real browser: tracker.html over
 * the real job, bid-line and daily-row handlers and a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-old-page-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser)
 *
 * In December 2026 old copies of Turf's jobs were saved over the stored ones.
 * Checked here, on the page as it is now:
 *
 *   - a recovery pass saves no job that has a record. Loading the jobs, the
 *     page puts back a job whose record is stored but which the index does
 *     not list, and then ran the daily-row loader again — which took every
 *     job already holding its rows for one still to be moved off its record:
 *     each one's rows posted again and its record saved again from the
 *     page's copy, one job after another. A bid line a colleague saved while
 *     that went on was gone, and a daily entry deleted meanwhile was back.
 *     Now only a job read from storage for the first time is looked at, so a
 *     job from the old single list still has its embedded rows moved, once,
 *     and is given the record it lacked; a job put back on the list is not
 *     saved again — nor when the pass is slow and the read of the older rows,
 *     out since the load began, hands that job its rows before the loader
 *     runs again (they were taken for rows its record carried);
 *   - the page names its build on its requests, so its own saves are taken
 *     and it reads the archived jobs;
 *   - the same page as a tab that is out of date (its build not sent): a job
 *     edit and a bid line are refused and the page says why — reload, and
 *     make the change again (not that the edit was kept). The bid line is
 *     answered 404, as to every page that names no build: each saves the
 *     whole job on a 404, and shows that save's refusal; the stored job is
 *     as it was; its save of the index moves the stamp and leaves the list;
 *     the archived job is no job to it; nothing is saved at load;
 *   - daily entries are left alone: one made, changed or deleted on that tab
 *     is saved, and the page shows no error for it;
 *   - Delete Job on that tab takes nothing of the job: its record refused,
 *     and its daily entries with it — they went, and the job stayed;
 *   - a tab of the build before this one (it names it): a bid line is
 *     refused 409, the reason shown, and nothing saved;
 *   - build 4: a level 2 tab of build 3 is out of date in the same way (its
 *     bid line refused 409, the reason shown, nothing saved), while an admin
 *     tab of build 3 still saves.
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
const CO = 'TESTOLDPGUI';

const pool = new Pool({ connectionString: URL_, max: 4 });
// Neon's tagged template, and its sql(text, params) form (the bulk row insert).
const neonShim = () => (strings, ...vals) => {
  if (typeof strings === 'string') return pool.query(strings, vals[0] || []).then(r => r.rows);
  const text = strings.reduce((q, s, i) => q + s + (i < vals.length ? '$' + (i + 1) : ''), '');
  return pool.query(text, vals).then(r => r.rows);
};
const USERS = {};
['office', 'peer'].forEach((u, i) => {
  USERS[u] = { userId: i + 1, username: u, name: u + ' user', companyCode: CO, role: 'admin', isPlatformAdmin: false,
               divisionRoles: { turf: 'admin' }, allowedDivisions: ['turf'] };
});
// A Turf level 2, who edits the bid without its prices.
USERS.crew = { userId: 3, username: 'crew', name: 'crew user', companyCode: CO, role: 'level2', isPlatformAdmin: false,
               divisionRoles: { turf: 'level2' }, allowedDivisions: ['turf'] };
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
  data: require(path.join(ROOT, 'api/data/[key].js')),
  bid:  require(path.join(ROOT, 'api/bid-items.js')),
  rows: require(path.join(ROOT, 'api/daily-rows.js')),
  jobs: require(path.join(ROOT, 'api/projects.js')),
};
// The build a current page names; where the server does not ask for one yet
// (the code before this), none.
let PAGE_REV = '1';
try { PAGE_REV = String(require(path.join(ROOT, 'api/lib/page-rev.js')).MIN_PAGE_REV); } catch { /* before the build was named */ }
// The build this checkout's pages are: the server's least or later (build 6
// changes the lists one entry at a time while build 5 is still taken).
const PAGE_BUILD = (fs.readFileSync(path.join(ROOT, 'tracker.html'), 'utf8').match(/const FCT_PAGE_REV = '(\d+)'/) || [])[1] || PAGE_REV;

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

async function cleanUp() {
  await pool.query('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await pool.query('DELETE FROM daily_tracking WHERE company_code = $1', [CO]);
}
const putKey = (key, value) => pool.query(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [CO + ':' + key, JSON.stringify(value)]);
const getKey = async key => { const r = await pool.query('SELECT value FROM app_data WHERE key = $1', [CO + ':' + key]); return r.rows.length ? r.rows[0].value : undefined; };
const addRow = (rowId, jobId, date, qty) => pool.query(
  `INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, employee, cost_code, sub_code, labor_hours, rate, quantity)
   VALUES ($1, $2, $3, 'turf', $4, 'Dale', 'Turf', 'Install', 8, 30, $5)`, [rowId, jobId, CO, date, qty]);
const rowIds = async jobId => (await pool.query('SELECT row_id FROM daily_tracking WHERE company_code = $1 AND project_id = $2 ORDER BY row_id', [CO, jobId])).rows.map(r => r.row_id);
const day = n => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);
const JOB = (id, name, extra) => Object.assign({ id, 'project-name': name, status: 'In Progress', 'contract-amount': '100000',
  'start-date': day(120), 'end-date': day(-30),
  bidItems: [{ id: 'b-' + id, cost_code: 'Turf', sub_code: 'Install', unit: 'SF', quantity: '1000', unit_cost: '5', change_orders: [] }] }, extra || {});

// A request handed to the real handler as the server would be, from a page of
// the current build.
function call(handler, { method, query, who, body }) {
  return new Promise(resolve => {
    const vreq = { method, query, headers: { authorization: 'Bearer ' + who, 'x-fct-page-rev': PAGE_REV }, body: body || {} };
    const vres = { statusCode: 200, setHeader() {}, status(c) { this.statusCode = c; return this; },
      json(o) { resolve({ status: this.statusCode, body: o }); return this; }, end() { resolve({ status: this.statusCode, body: null }); return this; } };
    Promise.resolve(handler(vreq, vres)).catch(err => resolve({ status: 500, body: { error: err.message } }));
  });
}
function viaHandler(handler, route, query, headers) {
  const rq = route.request();
  let body = {};
  try { body = rq.postData() ? JSON.parse(rq.postData()) : {}; } catch { body = {}; }
  return new Promise(resolve => {
    const vreq = { method: rq.method(), query, headers, body };
    const vres = { statusCode: 200, setHeader() {}, status(c) { this.statusCode = c; return this; },
      json(o) { resolve({ status: this.statusCode, body: o }); return this; }, end() { resolve({ status: this.statusCode, body: null }); return this; } };
    Promise.resolve(handler(vreq, vres)).catch(err => resolve({ status: 500, body: { error: err.message } }));
  }).then(({ status, body: out }) => {
    route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(out) }).catch(() => {});
    return status;
  });
}

let browser = null, BASE = '';
/**
 * The page opened as `who`. `outOfDate`: the build it names is taken off each
 * request before the server sees it, as a tab from before the build was named
 * sends them; the Referer stays, as the browser sends it. `ctl.onKeys`: run
 * before the key listing is answered (the recovery pass's read), handed the page.
 */
async function openPage(who, opts = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'en-US' });
  const page = await ctx.newPage();
  const errors = [], log = [];
  const ctl = { onKeys: opts.onKeys || null };
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.dismiss().catch(() => {}));
  await page.addInitScript(({ t, user }) => {
    localStorage.setItem('fct_token', t);
    localStorage.setItem('fct_user', JSON.stringify(user));
    localStorage.setItem('fct_division', 'turf');
    ['turf', 'paving', 'kiewit', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    // The polls are run by hand here.
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 60000 ? 0 : every(fn, ms, ...rest));
  }, { t: who, user: USERS[who] });
  await page.route('**/api/**', async route => {
    const rq = route.request(), url = new URL(rq.url()), p = url.pathname, m = rq.method();
    const q = Object.fromEntries(url.searchParams);
    const headers = Object.assign({}, rq.headers());
    const named = headers['x-fct-page-rev'];
    if (opts.outOfDate) delete headers['x-fct-page-rev'];
    // A tab of an earlier build names that build.
    if (opts.asBuild !== undefined) headers['x-fct-page-rev'] = opts.asBuild;
    const json = (b, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    const note = (key, extra) => { const e = Object.assign({ m, key, named, referer: headers.referer || '' }, extra || {}); log.push(e); return e; };
    if (p.startsWith('/api/data/')) {
      const key = decodeURIComponent(p.slice('/api/data/'.length));
      const e = note(key);
      if (key === '_keys' && ctl.onKeys) { const f = ctl.onKeys; ctl.onKeys = null; await f(page); }
      e.status = await viaHandler(H.data, route, { ...q, key }, headers);
      return;
    }
    if (p === '/api/bid-items') { const e = note('bid-items:' + q.projectKey); e.status = await viaHandler(H.bid, route, q, headers); return; }
    if (p === '/api/daily-rows') {
      let body = {};
      try { body = rq.postData() ? JSON.parse(rq.postData()) : {}; } catch { body = {}; }
      const e = note('daily-rows', { job: body.projectId || q.projectId || '', rows: Array.isArray(body.rows) ? body.rows.length : (body.row ? 1 : 0) });
      e.status = await viaHandler(H.rows, route, q, headers);
      return;
    }
    if (p === '/api/purchase-orders') return json(m === 'GET' ? { purchaseOrders: [], updatedAt: null } : { ok: true });
    if (p === '/api/deadlines') return json(m === 'GET' ? { deadlines: [] } : { ok: true });
    if (p === '/api/job-overtime') return json({ jobs: {} });
    // A job's delete goes here too (it takes the job's rows): the real handler.
    if (p === '/api/projects') {
      if (m === 'GET') return json({ projects: [] });
      const e = note('projects:' + (q.id || ''));
      e.status = await viaHandler(H.jobs, route, q, headers);
      return;
    }
    return json({});
  });
  await page.goto(BASE + '/tracker.html');
  await page.waitForFunction(() => typeof _projectsLoaded !== 'undefined' && _projectsLoaded, null, { timeout: 30000 });
  await quiet(log);
  return { ctx, page, errors, log, ctl };
}
// No request for 3 s: the load, its recovery passes and the older rows are in.
async function quiet(log, ms = 3000) {
  let last = -1;
  await until(async () => { const n = log.length; const done = n === last; last = n; if (!done) await sleep(ms); return done; }, 90000);
}
const jobPuts = log => log.filter(l => l.m === 'PUT' && /^fct_project_/.test(l.key));
// The save banner, and the job saves' message list (G1b), where a refused
// job save says why.
const banner = page => page.evaluate(() => {
  const b = document.getElementById('save-error-banner');
  const lines = [...document.querySelectorAll('#job-notices .job-notice .job-notice-msg')].map(el => el.textContent);
  return [b && b.style.display !== 'none' ? document.getElementById('save-error-msg').textContent : ''].concat(lines).filter(Boolean).join(' | ');
});

(async () => {
  BASE = await new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  try {
    // The company is on file, as every real one is: a list change the page
    // sends (Turf's first seed of the CRM pick lists) keeps its receipt
    // under it.
    await pool.query(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Old Page UI', $2) ON CONFLICT (code) DO NOTHING`,
      [CO, ['turf', 'paving', 'kiewit', 'mansio']]);
    // ── A recovery pass saves no job that has a record ───────────────────────
    console.log('\n[a recovery pass saves no job that has a record]');
    await cleanUp();
    const listed = ['j1', 'j2', 'j3', 'j4', 'j5'];
    for (const id of listed) {
      await putKey('fct_project_' + id, JOB(id, 'Job ' + id));
      await addRow(`${CO}-${id}-recent`, id, day(10), 100);
      await addRow(`${CO}-${id}-old`, id, day(200), 100);
    }
    // Stored, with its rows, but off the index: the pass over the stored jobs finds it.
    await putKey('fct_project_lost', JOB('lost', 'Dropped off the index'));
    await addRow(`${CO}-lost-recent`, 'lost', day(12), 50);
    // On the old single list alone, its rows still embedded in it: never moved.
    await putKey('fct_projects', [Object.assign(JOB('olden', 'From the old list'), {
      dailyRows: [{ id: `${CO}-olden-1`, date: day(300), employee: 'Dale', cost_code: 'Turf', sub_code: 'Install', labor_hours: '8', rate: '30', quantity: '40' },
                  { id: `${CO}-olden-2`, date: day(299), employee: 'Dale', cost_code: 'Turf', sub_code: 'Install', labor_hours: '8', rate: '30', quantity: '60' }] })]);
    await putKey('fct_projects_index', { ids: listed, _ts: 1000 });
    await putKey('fct_lists', { equipment: [], employees: [{ name: 'Dale' }], suppliers: [] });
    // A daily entry deleted on another computer just before: the page read it
    // with the rest, so posted again, it would be back.
    const rowsBefore = {};
    for (const id of listed) rowsBefore[id] = await rowIds(id);

    // A colleague saves a bid line on job j3, and deletes a daily entry of
    // job j4, after the page has read the jobs and their rows and before its
    // recovery pass has finished: as its listing of the stored jobs is read.
    let colleague = null;
    // A colleague's line goes on the version their page read (versions=1).
    const versionOf = async key => ((await call(H.data, { method: 'GET', who: 'peer', query: { key, versions: '1' } })).body || {}).version;
    const one = await openPage('office', { onKeys: async () => {
      colleague = await call(H.bid, { method: 'PUT', who: 'peer',
        query: { id: 'b-new', projectId: 'j3', projectKey: 'fct_project_j3', versions: '1' },
        body: { bidItem: { id: 'b-new', cost_code: 'Turf', sub_code: 'Infill', quantity: '500', unit: 'SF', unit_cost: '2' }, ts: Date.now(),
                baseVersion: await versionOf('fct_project_j3') } });
      await pool.query('DELETE FROM daily_tracking WHERE row_id = $1', [`${CO}-j4-recent`]);
    } });
    assert('(control) the colleague\'s bid line was saved while the page loaded', colleague && colleague.status === 200, JSON.stringify(colleague));
    const names = await one.page.evaluate(() => projectsList.map(p => p.id));
    assert('(control) the page lists the five jobs and both it brought back', ['j1', 'j2', 'j3', 'j4', 'j5', 'lost', 'olden'].every(id => names.includes(id)) && names.length === 7, names.join(' '));
    const puts = jobPuts(one.log).map(l => l.key.replace('fct_project_', ''));
    assert('it saved a record for the job that had none, and no other job\'s — not the listed jobs\', nor the one it put back on the list',
      [...new Set(puts)].join(' ') === 'olden', puts.join(' ') || 'none');
    const reposts = one.log.filter(l => l.key === 'daily-rows' && l.m === 'POST');
    assert('it posted the rows of the job from the old list, and no other job\'s again',
      reposts.length === 1 && reposts[0].job === 'olden' && reposts[0].rows === 2, JSON.stringify(reposts.map(l => [l.job, l.rows])));
    const j3 = await getKey('fct_project_j3');
    assert('the colleague\'s bid line is still on the job', (j3.bidItems || []).map(b => b.id).join(' ') === 'b-j3 b-new', (j3.bidItems || []).map(b => b.id).join(' '));
    assert('the daily entry deleted meanwhile stays deleted', (await rowIds('j4')).join(' ') === `${CO}-j4-old`, (await rowIds('j4')).join(' '));
    for (const id of ['j1', 'j2', 'j5']) {
      assert(`job ${id}'s rows are as they were`, (await rowIds(id)).join(' ') === rowsBefore[id].join(' '), (await rowIds(id)).join(' '));
    }
    const olden = await getKey('fct_project_olden');
    assert('the job from the old list has a record of its own now, without its rows', olden && olden.id === 'olden' && !('dailyRows' in olden), JSON.stringify(olden).slice(0, 200));
    assert('  and its two rows are in Daily Tracking', (await rowIds('olden')).join(' ') === `${CO}-olden-1 ${CO}-olden-2`, (await rowIds('olden')).join(' '));
    const idx = await getKey('fct_projects_index');
    assert('the index lists all seven', ['j1', 'j2', 'j3', 'j4', 'j5', 'lost', 'olden'].every(id => idx.ids.includes(id)) && idx.ids.length === 7, JSON.stringify(idx.ids));
    assert('no page errors', one.errors.length === 0, one.errors.join(' | '));
    // A second load: nothing left to bring back, and nothing saved.
    const again = await openPage('office');
    assert('a load with nothing to bring back saves no job and posts no rows',
      jobPuts(again.log).length === 0 && !again.log.some(l => l.key === 'daily-rows' && l.m === 'POST'),
      JSON.stringify(again.log.filter(l => l.m !== 'GET').map(l => [l.m, l.key])));
    await one.ctx.close(); await again.ctx.close();

    // The same pass, slow. The read of the older rows goes out two seconds
    // after the load's first read of the rows and hands every listed job its
    // rows. With the listing of the stored jobs still out by then, the job
    // the pass has just put back is among them: holding rows read from Daily
    // Tracking, it was taken for one whose record carried them — its rows
    // posted again, and its record saved from the copy the pass had read.
    await putKey('fct_projects_index', { ids: listed.concat('olden'), _ts: 5000 });   // 'lost' is off the index again
    await addRow(`${CO}-lost-old`, 'lost', day(220), 50);
    let late = null;
    const slow = await openPage('office', { onKeys: async page => {
      // Held until the older rows are in, the job put back holding its own.
      await page.waitForFunction(() => {
        const p = projectsList.find(j => j.id === 'lost');
        return Boolean(p && p._drFullLoaded && (p.dailyRows || []).length === 2);
      }, null, { timeout: 30000 });
      // And then a colleague saves a bid line on that job, and deletes one of its entries.
      late = await call(H.bid, { method: 'PUT', who: 'peer',
        query: { id: 'b-late', projectId: 'lost', projectKey: 'fct_project_lost', versions: '1' },
        body: { bidItem: { id: 'b-late', cost_code: 'Turf', sub_code: 'Infill', quantity: '300', unit: 'SF', unit_cost: '2' }, ts: Date.now(),
                baseVersion: await versionOf('fct_project_lost') } });
      await pool.query('DELETE FROM daily_tracking WHERE row_id = $1', [`${CO}-lost-recent`]);
    } });
    assert('(control) with the listing slow, the colleague\'s bid line on the job put back was saved meanwhile', late && late.status === 200, JSON.stringify(late));
    assert('(control)   and the page lists that job again', await slow.page.evaluate(() => projectsList.some(p => p.id === 'lost')));
    assert('the page saved no job then: not the one it put back, from the copy it had read',
      jobPuts(slow.log).length === 0, jobPuts(slow.log).map(l => l.key).join(' '));
    const slowPosts = slow.log.filter(l => l.key === 'daily-rows' && l.m === 'POST');
    assert('  and posted no rows again', slowPosts.length === 0, JSON.stringify(slowPosts.map(l => [l.job, l.rows])));
    const lost = await getKey('fct_project_lost');
    assert('  the colleague\'s bid line is still on that job', (lost.bidItems || []).some(b => b.id === 'b-late'), (lost.bidItems || []).map(b => b.id).join(' '));
    assert('  and the daily entry deleted meanwhile stays deleted', (await rowIds('lost')).join(' ') === `${CO}-lost-old`, (await rowIds('lost')).join(' '));
    assert('  the job is back on the index', ((await getKey('fct_projects_index')).ids || []).includes('lost'), JSON.stringify(await getKey('fct_projects_index')));
    assert('  no page errors', slow.errors.length === 0, slow.errors.join(' | '));
    await slow.ctx.close();

    // ── The page names its build; its saves are taken ────────────────────────
    console.log('\n[the page names its build, so its saves are taken and it reads the archive]');
    await cleanUp();
    for (const id of ['j1', 'j2']) { await putKey('fct_project_' + id, JOB(id, 'Job ' + id)); await addRow(`${CO}-${id}-r`, id, day(10), 100); }
    const ARCH = JOB('arch', 'Archived job', { status: 'Complete', archived: true, archivedAt: '2026-12-03T23:40:00.000Z', archivedBy: 'office user' });
    await putKey('fct_project_arch', ARCH);
    await addRow(`${CO}-arch-r`, 'arch', day(40), 100);
    await putKey('fct_projects_index', { ids: ['j1', 'j2'], archived: ['arch'], _ts: 1000 });
    await putKey('fct_lists', { equipment: [], employees: [{ name: 'Dale' }], suppliers: [] });

    const cur = await openPage('office');
    const api = cur.log;
    assert('every request it makes to the data, bid and daily-row endpoints names its build',
      api.length > 5 && Number(PAGE_BUILD) >= Number(PAGE_REV) && api.every(l => l.named === PAGE_BUILD),
      JSON.stringify([PAGE_BUILD, PAGE_REV, api.filter(l => l.named !== PAGE_BUILD).map(l => [l.m, l.key, l.named]).slice(0, 5)]));
    assert('  and the browser says which page it is (the Referer)', api.every(l => /\/tracker\.html$/.test(l.referer)), api[0] && api[0].referer);
    assert('it holds the archived job, off the job list', await cur.page.evaluate(() => archivedProjects.map(p => p.id).join(' ') === 'arch' && projectsList.map(p => p.id).join(' ') === 'j1 j2'),
      await cur.page.evaluate(() => JSON.stringify([projectsList.map(p => p.id), archivedProjects.map(p => p.id)])));
    cur.log.length = 0;
    await cur.page.evaluate(() => { const p = getProj('j1'); p['contract-amount'] = '123456'; saveProject('j1'); });
    await until(async () => (await getKey('fct_project_j1'))['contract-amount'] === '123456');
    assert('a job edit is saved', (await getKey('fct_project_j1'))['contract-amount'] === '123456', JSON.stringify(await getKey('fct_project_j1')).slice(0, 200));
    await cur.page.evaluate(() => { const p = getProj('j2'); p.bidItems[0].quantity = '2222'; patchBidItem('j2', 'b-j2'); });
    await until(async () => Number((await getKey('fct_project_j2')).bidItems[0].quantity) === 2222);
    assert('a bid line is saved', Number((await getKey('fct_project_j2')).bidItems[0].quantity) === 2222, JSON.stringify((await getKey('fct_project_j2')).bidItems));
    assert('the page shows no save error', (await banner(cur.page)) === '', await banner(cur.page));
    assert('no page errors', cur.errors.length === 0, cur.errors.join(' | '));
    await cur.ctx.close();

    // ── The same page as a tab that is out of date ───────────────────────────
    console.log('\n[the same page as a tab that is out of date: its build not sent]');
    await cleanUp();
    for (const id of ['j1', 'j2']) { await putKey('fct_project_' + id, JOB(id, 'Job ' + id)); await addRow(`${CO}-${id}-r`, id, day(10), 100); }
    await putKey('fct_project_arch', ARCH);
    await addRow(`${CO}-arch-r`, 'arch', day(40), 100);
    await putKey('fct_project_made', JOB('made', 'Made by a colleague since'));
    const INDEX = { ids: ['j1', 'j2', 'made'], archived: ['arch'], _ts: 1000 };
    await putKey('fct_projects_index', INDEX);
    await putKey('fct_lists', { equipment: [], employees: [{ name: 'Dale' }], suppliers: [] });
    const before = { j1: await getKey('fct_project_j1'), j2: await getKey('fct_project_j2'), arch: await getKey('fct_project_arch') };
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

    const old = await openPage('peer', { outOfDate: true });
    assert('(control) it loaded the jobs on the list', await old.page.evaluate(() => projectsList.map(p => p.id).sort().join(' ') === 'j1 j2 made'),
      await old.page.evaluate(() => projectsList.map(p => p.id).join(' ')));
    assert('the archived job is no job to it: on neither of its lists',
      await old.page.evaluate(() => !projectsList.some(p => p.id === 'arch') && !archivedProjects.some(p => p.id === 'arch')));
    assert('loading, it saved no job and posted no rows', jobPuts(old.log).length === 0 && !old.log.some(l => l.key === 'daily-rows' && l.m === 'POST'),
      JSON.stringify(old.log.filter(l => l.m !== 'GET').map(l => [l.m, l.key, l.status])));
    assert('  and the stored index is as it was, the archived job still listed as archived', same((await getKey('fct_projects_index')).archived, ['arch'])
      && same((await getKey('fct_projects_index')).ids, INDEX.ids), JSON.stringify(await getKey('fct_projects_index')));

    old.log.length = 0;
    await old.page.evaluate(() => { const p = getProj('j1'); p['contract-amount'] = ''; p.bidItems = []; saveProject('j1'); });
    await until(async () => jobPuts(old.log).some(l => l.status));
    await until(async () => (await banner(old.page)) !== '', 4000);
    assert('a job edit made on it is refused (409)', jobPuts(old.log).length === 1 && jobPuts(old.log)[0].status === 409, JSON.stringify(jobPuts(old.log)));
    assert('  the stored job is as it was: contract and bid kept', same(await getKey('fct_project_j1'), before.j1), JSON.stringify(await getKey('fct_project_j1')).slice(0, 200));
    assert('  and the page says why: out of date, reload', /out of date/.test(await banner(old.page)) && /Reload the page/.test(await banner(old.page)), await banner(old.page));
    assert('  to make the change again — not that the edit was kept', /make the change again/.test(await banner(old.page)) && !/kept locally/i.test(await banner(old.page)), await banner(old.page));
    assert('  its save of the index with it left the list as stored — the colleague\'s job still listed, the archive too',
      same((await getKey('fct_projects_index')).ids, INDEX.ids) && same((await getKey('fct_projects_index')).archived, ['arch']), JSON.stringify(await getKey('fct_projects_index')));
    assert('  and moved its stamp, so the other pages read again', (await getKey('fct_projects_index'))._ts > 1000, JSON.stringify(await getKey('fct_projects_index')));

    await old.page.evaluate(() => { document.getElementById('save-error-banner').style.display = 'none'; document.querySelectorAll('#job-notices .job-notice').forEach(l => l.remove()); });
    old.log.length = 0;
    await old.page.evaluate(() => { const p = getProj('j2'); p.bidItems[0].quantity = '0'; patchBidItem('j2', 'b-j2'); });
    await until(async () => old.log.some(l => /^bid-items:/.test(l.key) && l.status));
    // A page that names no build is answered 404: every page from before the
    // build was named takes that for "this job has no record yet" and saves
    // the whole job instead — the one save whose refusal they all show.
    await until(async () => jobPuts(old.log).some(l => l.status), 6000);
    await until(async () => (await banner(old.page)) !== '', 4000);
    assert('a bid line edited on it is refused: answered 404, and the whole-job save the page makes instead 409',
      old.log.filter(l => /^bid-items:/.test(l.key)).map(l => l.status).join(' ') === '404'
      && jobPuts(old.log).map(l => l.key + ' ' + l.status).join(', ') === 'fct_project_j2 409',
      JSON.stringify(old.log.filter(l => l.m !== 'GET').map(l => [l.m, l.key, l.status])));
    assert('  the stored bid is as it was', same(await getKey('fct_project_j2'), before.j2), JSON.stringify((await getKey('fct_project_j2')).bidItems));
    assert('  and the page says why, the same way', /out of date/.test(await banner(old.page)) && /Reload the page/.test(await banner(old.page))
      && !/kept locally/i.test(await banner(old.page)), await banner(old.page));

    // Daily entries are left alone: the crews' day goes on being saved from a
    // tab nobody has reloaded.
    await old.page.evaluate(() => { document.getElementById('save-error-banner').style.display = 'none'; document.querySelectorAll('#job-notices .job-notice').forEach(l => l.remove()); });
    await quiet(old.log, 1500);
    old.log.length = 0;
    const stampWas = (await getKey('fct_projects_index'))._ts;
    const madeId = await old.page.evaluate(() => { addDailyRow('j1'); const p = getProj('j1'); return String(p.dailyRows[p.dailyRows.length - 1].id); });
    await until(async () => (await rowIds('j1')).includes(madeId));
    assert('a daily entry made on it is saved', (await rowIds('j1')).includes(madeId), `${madeId} not in ${(await rowIds('j1')).join(' ')}`);
    await old.page.evaluate(id => { const r = getProj('j1').dailyRows.find(x => String(x.id) === id); r.quantity = '77'; drPutNow(r.id, r); }, madeId);
    const qtyOf = async id => { const r = await pool.query('SELECT quantity FROM daily_tracking WHERE row_id = $1', [id]); return r.rows.length ? Number(r.rows[0].quantity) : null; };
    await until(async () => (await qtyOf(madeId)) === 77);
    assert('  a change to it is saved', (await qtyOf(madeId)) === 77, String(await qtyOf(madeId)));
    await old.page.evaluate(id => { drDelete(id); }, `${CO}-j2-r`);
    await until(async () => !(await rowIds('j2')).includes(`${CO}-j2-r`));
    assert('  and a delete is made', !(await rowIds('j2')).includes(`${CO}-j2-r`), (await rowIds('j2')).join(' '));
    await quiet(old.log, 1500);
    const writes = old.log.filter(l => l.m !== 'GET');
    assert('  each of those, and the save of the index that goes with it, is answered as saved',
      writes.length >= 4 && writes.every(l => l.status >= 200 && l.status < 300), JSON.stringify(writes.map(l => [l.m, l.key, l.status])));
    assert('  the page shows no save error for them', (await banner(old.page)) === ''
      && await old.page.evaluate(() => { const el = document.getElementById('dr-save-indicator'); return !el || !el.classList.contains('error'); }),
      (await banner(old.page)) || await old.page.evaluate(() => { const el = document.getElementById('dr-save-indicator'); return el ? el.className + ' / ' + el.textContent : ''; }));
    assert('  and the index list is still the stored one, its stamp moved on',
      same((await getKey('fct_projects_index')).ids, INDEX.ids) && same((await getKey('fct_projects_index')).archived, ['arch'])
      && (await getKey('fct_projects_index'))._ts > stampWas, JSON.stringify(await getKey('fct_projects_index')));
    assert('the archived job is as it was', same(await getKey('fct_project_arch'), before.arch));

    // Delete Job on it. The page deletes the job's rows, then its record: the
    // record refused alone, the rows went and the job stayed.
    await old.page.evaluate(() => { document.getElementById('save-error-banner').style.display = 'none'; document.querySelectorAll('#job-notices .job-notice').forEach(l => l.remove()); });
    old.log.length = 0;
    const j1Rows = await rowIds('j1');
    await old.page.evaluate(() => { _deleteJobEverywhere('j1', getProj('j1')); });
    await until(async () => jobPuts(old.log).some(l => l.status), 8000);
    await quiet(old.log, 1500);
    const parts = old.log.filter(l => (l.m === 'DELETE' && (l.key === 'daily-rows' || /^projects:/.test(l.key))) || (l.m === 'PUT' && l.key === 'fct_project_j1'));
    assert('Delete Job on it: its record and its rows\' deletes are each refused (409)',
      parts.length === 3 && parts.every(l => l.status === 409), JSON.stringify(parts.map(l => [l.m, l.key, l.status])));
    assert('  the job\'s record is as it was', same(await getKey('fct_project_j1'), before.j1), JSON.stringify(await getKey('fct_project_j1')).slice(0, 200));
    assert('  and its daily entries are all still there', j1Rows.length >= 2 && (await rowIds('j1')).join(' ') === j1Rows.join(' '),
      `${j1Rows.join(' ')} -> ${(await rowIds('j1')).join(' ')}`);
    assert('  the page says why', /out of date/.test(await banner(old.page)), await banner(old.page));
    assert('no page errors', old.errors.length === 0, old.errors.join(' | '));
    await old.ctx.close();

    // REGRESSION (job money, C3): build 3 is the first build whose Turf level
    // 2 has no Unit Cost box and marks its saves cost-free. A tab of build 2
    // left open names its build, so its bid line is refused 409 — not 404 as
    // a tab that names none — and it shows the reason itself, saving nothing.
    const prev = '2';
    const two = await openPage('peer', { asBuild: prev });
    two.log.length = 0;
    await two.page.evaluate(() => { const p = getProj('j2'); p.bidItems[0].quantity = '3'; p.bidItems[0].unit_cost = '0.5'; patchBidItem('j2', 'b-j2'); });
    await until(async () => two.log.some(l => /^bid-items:/.test(l.key) && l.status));
    await until(async () => (await banner(two.page)) !== '', 4000);
    await quiet(two.log, 1500);
    assert(`a tab of build ${prev}: its bid line is refused 409, and no whole-job save follows`,
      two.log.filter(l => /^bid-items:/.test(l.key)).map(l => l.status).join(' ') === '409' && jobPuts(two.log).length === 0,
      JSON.stringify(two.log.filter(l => l.m !== 'GET').map(l => [l.m, l.key, l.named, l.status])));
    assert('  the stored bid is as it was', same(await getKey('fct_project_j2'), before.j2), JSON.stringify((await getKey('fct_project_j2')).bidItems));
    assert('  and the page says why: out of date, reload — not that the edit was kept', /out of date/.test(await banner(two.page))
      && /Reload the page/.test(await banner(two.page)) && !/kept locally/i.test(await banner(two.page)), await banner(two.page));
    assert('  no page errors', two.errors.length === 0, two.errors.join(' | '));
    await two.ctx.close();

    // REGRESSION (job money, S8): below level 3 build 4 is the first build
    // that reads a bid line's priced mark and weight from the server, and
    // sends no money with a daily entry: a level 2 tab of build 3 is out of
    // date — refused 409, as build 2 was. Since job saves carry versions
    // (build 5), an admin's tab of build 3 is out of date too.
    const crew3 = await openPage('crew', { asBuild: '3' });
    crew3.log.length = 0;
    await crew3.page.evaluate(() => { const p = getProj('j2'); p.bidItems[0].quantity = '4'; patchBidItem('j2', 'b-j2'); });
    await until(async () => crew3.log.some(l => /^bid-items:/.test(l.key) && l.status));
    await until(async () => (await banner(crew3.page)) !== '', 4000);
    await quiet(crew3.log, 1500);
    assert('a level 2 tab of build 3: its bid line is refused 409, and no whole-job save follows',
      crew3.log.filter(l => /^bid-items:/.test(l.key)).map(l => l.status).join(' ') === '409' && jobPuts(crew3.log).length === 0,
      JSON.stringify(crew3.log.filter(l => l.m !== 'GET').map(l => [l.m, l.key, l.named, l.status])));
    assert('  the stored bid is as it was', same(await getKey('fct_project_j2'), before.j2), JSON.stringify((await getKey('fct_project_j2')).bidItems));
    assert('  and the page says why: out of date, reload', /out of date/.test(await banner(crew3.page)) && /Reload the page/.test(await banner(crew3.page)), await banner(crew3.page));
    assert('  no page errors', crew3.errors.length === 0, crew3.errors.join(' | '));
    await crew3.ctx.close();
    const crew4 = await openPage('crew');
    crew4.log.length = 0;
    await crew4.page.evaluate(() => { const p = getProj('j2'); p.bidItems[0].quantity = '1500'; patchBidItem('j2', 'b-j2'); });
    await until(async () => crew4.log.some(l => /^bid-items:/.test(l.key) && l.status));
    await quiet(crew4.log, 1500);
    const crewLine = (await getKey('fct_project_j2')).bidItems[0];
    assert('(control) the same edit on a level 2 tab of this build is saved, the price as stored',
      Number(crewLine.quantity) === 1500 && crewLine.unit_cost === '5' && (await banner(crew4.page)) === '', JSON.stringify(crewLine) + ' ' + await banner(crew4.page));
    await crew4.ctx.close();
    const office3 = await openPage('office', { asBuild: '3' });
    office3.log.length = 0;
    await office3.page.evaluate(() => { const p = getProj('j2'); p.bidItems[0].quantity = '1600'; patchBidItem('j2', 'b-j2'); });
    await until(async () => office3.log.some(l => /^bid-items:/.test(l.key) && l.status));
    await quiet(office3.log, 1500);
    await until(async () => (await banner(office3.page)) !== '', 4000);
    assert('an admin tab of build 3: its bid line is refused 409 too (build 3 is old at every level), nothing stored',
      office3.log.filter(l => /^bid-items:/.test(l.key)).map(l => l.status).join(' ') === '409' && jobPuts(office3.log).length === 0
      && Number((await getKey('fct_project_j2')).bidItems[0].quantity) === 1500,
      JSON.stringify(office3.log.filter(l => l.m !== 'GET').map(l => [l.m, l.key, l.named, l.status])) + ' ' + await banner(office3.page));
    assert('  and the page says why: out of date, reload', /out of date/.test(await banner(office3.page)) && /Reload the page/.test(await banner(office3.page)), await banner(office3.page));
    assert('  no page errors', office3.errors.length === 0, office3.errors.join(' | '));
    await office3.ctx.close();
  } finally {
    await cleanUp().catch(() => {});
    await pool.query('DELETE FROM record_tombstones WHERE company_code = $1', [CO]).catch(() => {});
    await pool.query('DELETE FROM companies WHERE code = $1', [CO]).catch(() => {});
    await browser.close().catch(() => {});
    server.close();
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
