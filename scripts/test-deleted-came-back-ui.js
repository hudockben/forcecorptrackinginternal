#!/usr/bin/env node
'use strict';
/**
 * Manage System → Data Check, in a real browser, against the real API and a
 * real Postgres.
 *
 * Run: PG_TEST_URL=postgres://user:pass@localhost/fct_test node scripts/test-deleted-came-back-ui.js
 *      (skips cleanly without a Chrome; set CHROME_EXECUTABLE_PATH, or have
 *       Playwright's Chromium at /opt/pw-browsers)
 *
 * The check (api/company/deleted-came-back.js, its SQL covered by
 * test-deleted-came-back-sql.js) is only any use if an admin sees it without
 * going to look. So this opens Manage System the way an admin does and checks
 * that the line above the tabs says what came back, that Review lists it —
 * the job that came back, the entry put back beside its re-keyed twin, the
 * jobs it cannot tell about — that the tabs and a phone's width are as they
 * were, that the list goes to Excel, and that once the job and the entry are
 * deleted again the line goes. And that a check that cannot run says nothing
 * above the tabs.
 */

const fs     = require('fs');
const path   = require('path');
const http   = require('http');
const Module = require('module');
const { Pool } = require('pg');

const ROOT = path.resolve(__dirname, '..');
const CHROME = [
  process.env.CHROME_EXECUTABLE_PATH,
  process.env.PW_CHROMIUM,
  '/opt/pw-browsers/chromium-1194/chrome-linux/chrome',
  '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome',
].find(p => p && fs.existsSync(p));
if (!CHROME) { console.log('no Chrome/Chromium on this box — skipping'); process.exit(0); }
process.env.CHROME_EXECUTABLE_PATH = CHROME;

const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET   = 'came-back-ui-secret';
process.env.DATABASE_URL = URL;

const client = new Pool({ connectionString: URL, max: 4 });
function makeSql(c) {
  return (strings, ...values) => {
    let text = '';
    strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
    return c.query(text, values).then(r => r.rows);
  };
}
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') return { neon: () => makeSql(client) };
  return origLoad.apply(this, arguments);
};

const jwt = require('jsonwebtoken');
const { launchBrowser } = require(path.join(ROOT, 'api/lib/pdf.js'));
const ROUTES = {
  '/api/auth/verify':               require(path.join(ROOT, 'api/auth/verify.js')),
  '/api/company/users':             require(path.join(ROOT, 'api/company/users.js')),
  '/api/email/report-schedules':    require(path.join(ROOT, 'api/email/report-schedules.js')),
  '/api/company/deleted-came-back': require(path.join(ROOT, 'api/company/deleted-came-back.js')),
  // Data Check's second section (test-hidden-archived-jobs-ui.js covers it).
  '/api/company/hidden-archived-jobs': require(path.join(ROOT, 'api/company/hidden-archived-jobs.js')),
};

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(d).slice(0, 400) : '')); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Vercel's (req, res) on top of node's.
function adapt(handler) {
  return (req, res, body) => {
    const u = new globalThis.URL(req.url, 'http://x');
    const vreq = { method: req.method, headers: req.headers, query: Object.fromEntries(u.searchParams), body };
    const vres = {
      statusCode: 200,
      setHeader: (k, v) => res.setHeader(k, v),
      status(c) { this.statusCode = c; return this; },
      json(o) { res.writeHead(this.statusCode, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); return this; },
      end() { res.writeHead(this.statusCode); res.end(); return this; },
    };
    return Promise.resolve(handler(vreq, vres)).catch(err => { res.writeHead(500); res.end(String(err.message)); });
  };
}

let checkAnswer = 'real';   // 'real', or the status the check answers with instead
let checkCalls = 0;
const server = http.createServer((req, res) => {
  const p = decodeURIComponent(new globalThis.URL(req.url, 'http://x').pathname);
  if (p === '/api/company/deleted-came-back') {
    checkCalls++;
    if (checkAnswer !== 'real') {
      res.writeHead(checkAnswer, { 'Content-Type': checkAnswer === 404 ? 'text/html' : 'application/json' });
      return res.end(checkAnswer === 404 ? '<h1>Not found</h1>' : JSON.stringify({ ok: false, error: 'The check could not be run: timeout' }));
    }
  }
  if (ROUTES[p]) {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => { let body = {}; try { body = raw ? JSON.parse(raw) : {}; } catch {} adapt(ROUTES[p])(req, res, body); });
    return;
  }
  if (p.startsWith('/api/')) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{}'); }
  const f = path.join(ROOT, p === '/' ? 'index.html' : p);
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : 'text/html; charset=utf-8' });
  res.end(fs.readFileSync(f));
});

const CO = 'TESTCBUI';
async function cleanUp() {
  await client.query('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await client.query('DELETE FROM app_data_snapshots WHERE key LIKE $1', [CO + ':%']);
  await client.query('DELETE FROM daily_tracking WHERE company_code = $1', [CO]);
  await client.query('DELETE FROM report_schedules WHERE company_code = $1', [CO]);
  await client.query('DELETE FROM users WHERE company_code = $1', [CO]);
  await client.query('DELETE FROM companies WHERE code = $1', [CO]);
}

const row = (id, date, extra) => Object.assign({ id, date, employee: 'Dale', cost_code: 'Turf', sub_code: 'Install', rate: '30', labor_hours: '8' }, extra || {});
async function seed() {
  const put = (key, value, at) => client.query(
    'INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, $3)', [CO + ':' + key, JSON.stringify(value), at || '2026-11-01T00:00:00Z']);
  await put('fct_projects', [
    { id: 'u1', 'project-name': 'Union HS', 'job-number': '2481', dailyRows: [row('cbui-u1', '2025-08-01'), row('cbui-u2', '2025-08-02'),
      row('cbui-u3', '2025-08-03', { employee: '', equipment: 'Loader', equip_unit_cost: '90', equip_hours: '5', rate: '0', labor_hours: '0' })] },
    { id: 'h1', 'project-name': 'Hempfield North', 'job-number': '2025-014',
      dailyRows: [row('cbui-h1', '2025-06-10'), row('cbui-h2', '2025-06-12', { employee: 'Ray', labor_hours: '6', material: 'Sod', supplier: 'Sod Farm', material_cost: '400' })] },
    { id: 'r1', 'project-name': 'Richland', 'job-number': '2026-001', dailyRows: [] },
    { id: 'p1', 'project-name': 'Penn Cambria', dailyRows: [row('cbui-p1', '2025-07-01')] },
  ], '2026-03-16T13:30:00Z');
  await put('fct_project_u1', { id: 'u1', 'project-name': 'Union HS', 'job-number': '2481', status: 'Complete' });
  await put('fct_project_h1', { id: 'h1', 'project-name': 'Hempfield North', 'job-number': '2025-014', status: 'Complete' });
  await put('fct_project_r1', { id: 'r1', 'project-name': 'Richland', 'job-number': '2026-001', status: 'Bidding' });
  await put('fct_project_p1', { id: 'p1', 'project-name': 'Penn Cambria', status: 'Complete' });
  const ins = (rowId, proj, date, at, f) => client.query(`
    INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, created_at, updated_at,
      employee, equipment, material, supplier, cost_code, sub_code, rate, labor_hours, equip_unit_cost, equip_hours, material_cost)
    VALUES ($1, $2, $3, 'turf', $4, $5, $5, $6, $7, $8, $9, 'Turf', $10, $11, $12, $13, $14, $15)`,
    [rowId, proj, CO, date, at, f.employee || null, f.equipment || null, f.material || null, f.supplier || null,
     f.sub_code || 'Install', f.rate || 0, f.labor_hours || 0, f.equip_unit_cost || 0, f.equip_hours || 0, f.material_cost || 0]);
  const MOVE = '2026-03-16T16:00:00Z';
  await ins('cbui-u1', 'u1', '2025-08-01', '2026-12-03T10:00:00Z', { employee: 'Dale', rate: 30, labor_hours: 8 });
  await ins('cbui-u2', 'u1', '2025-08-02', '2026-12-03T10:00:00Z', { employee: 'Dale', rate: 30, labor_hours: 8 });
  await ins('cbui-u3', 'u1', '2025-08-03', '2026-12-03T10:00:01Z', { equipment: 'Loader', equip_unit_cost: 90, equip_hours: 5 });
  await ins('cbui-h1', 'h1', '2025-06-10', MOVE, { employee: 'Dale', rate: 30, labor_hours: 8 });
  await ins('cbui-h2', 'h1', '2025-06-12', '2026-10-05T09:00:00Z', { employee: 'Ray', rate: 30, labor_hours: 6, material: 'Sod', supplier: 'Sod Farm', material_cost: 400 });
  await ins('cbui-h2b', 'h1', '2025-06-12', '2026-05-10T08:00:00Z', { employee: 'Ray', rate: 32, labor_hours: 6, material: 'Sod', supplier: 'Sod Farm', material_cost: 400, sub_code: 'Sod' });
  await ins('cbui-p1', 'p1', '2025-07-01', MOVE, { employee: 'Dale', rate: 30, labor_hours: 8 });
}

(async () => {
  await cleanUp();
  await client.query("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Came Back UI test', '{turf,paving}')", [CO]);
  const roles = { turf: 'admin', paving: 'admin' };
  const adminId = (await client.query(
    "INSERT INTO users (username, company_code, password_hash, role, division_roles) VALUES ('cbadmin', $1, 'x', 'admin', $2) RETURNING id",
    [CO, JSON.stringify(roles)])).rows[0].id;
  await seed();

  const token = jwt.sign({ userId: adminId, username: 'cbadmin', companyCode: CO, companyName: 'Came Back UI test',
    role: 'admin', divisionRoles: roles, allowedDivisions: Object.keys(roles), isPlatformAdmin: false },
    process.env.JWT_SECRET, { expiresIn: '1h' });
  const userBlob = JSON.stringify({ username: 'cbadmin', companyCode: CO, companyName: 'Came Back UI test', role: 'admin',
    divisionRoles: roles, allowedDivisions: Object.keys(roles), isPlatformAdmin: false });

  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const browser = await launchBrowser();
  const shots = process.env.SHOT_DIR || '';
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 1000 });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.evaluateOnNewDocument((t, u) => {
      if (localStorage.getItem('fct_token')) return;
      localStorage.setItem('fct_token', t);
      localStorage.setItem('fct_user', u);
    }, token, userBlob);
    await page.goto(base + '/divisions.html', { waitUntil: 'domcontentloaded' });
    await sleep(1500);   // the permissions refresh may reload the page once

    const alertState = () => page.evaluate(() => {
      const a = document.getElementById('dcAlert');
      const r = a.getBoundingClientRect();
      const btn = document.getElementById('muTabBtnDataCheck');
      const b = btn.getBoundingClientRect();
      return { hidden: a.hidden || getComputedStyle(a).display === 'none', text: a.innerText.trim(), right: Math.round(r.right),
        review: getComputedStyle(btn).display !== 'none' && b.width > 0, reviewRight: Math.round(b.right) };
    });

    console.log('Nothing is read until Manage System opens');
    ok('no check on the way past', checkCalls === 0, checkCalls);

    console.log('\nOpening Manage System');
    await page.click('#addUserBtn');
    // Manage System asks the server first (SF-010): the window opens once it answers.
    await page.waitForFunction(() => document.getElementById('userModalBackdrop').classList.contains('open'), { timeout: 8000 }).catch(() => {});
    await page.waitForFunction(() => !document.getElementById('dcAlert').hidden, { timeout: 8000 }).catch(() => {});
    let a = await alertState();
    ok('the line above the tabs says what came back', !a.hidden && a.text.startsWith('Data check: 1 job and 1 Daily Tracking entry came back after they were deleted.'), JSON.stringify(a));
    ok('  with Review beside it', a.review && /review/i.test(a.text), JSON.stringify(a));
    ok('  the Users tab still the one open', await page.evaluate(() => muActiveSubTab === 'users'
      && document.getElementById('mu-panel-users').classList.contains('active')));
    ok('  and still six tabs', await page.$$eval('.mu-subtab-btn', b => b.length) === 6);

    console.log('\nReview');
    await page.click('#muTabBtnDataCheck');
    await page.waitForSelector('#dc-body .dc-jobs', { timeout: 8000 }).catch(() => {});
    const panel = await page.evaluate(() => ({
      active: document.getElementById('mu-panel-datacheck').classList.contains('active'),
      tabsActive: [...document.querySelectorAll('.mu-subtab-btn.active')].map(b => b.id),
      intro: document.getElementById('dc-intro').innerText,
      checked: document.getElementById('dc-checked').innerText,
      jobs: [...document.querySelectorAll('#dc-body .dc-jobs tbody tr')].map(tr => [...tr.cells].map(td => td.innerText.trim())),
      heads: [...document.querySelectorAll('#dc-body .dc-job-head')].map(h => h.innerText.replace(/\s+/g, ' ').trim()),
      rows: [...document.querySelectorAll('#dc-body .dc-rows tbody tr')].map(tr => [...tr.cells].map(td => td.innerText.trim())),
      labels: [...document.querySelectorAll('#dc-body .mu-group-label')].map(l => l.innerText.trim()),
      unknownOpen: document.querySelector('#dc-body .dc-unknown').open,
      unknown: [...document.querySelectorAll('#dc-body .dc-unknown-table tbody tr')].map(tr => tr.cells[0].textContent.trim()),   // folded: no innerText
    }));
    const st = await alertState();
    ok('its panel opens, no tab marked open', panel.active && panel.tabsActive.length === 0, JSON.stringify(panel.tabsActive));
    ok('  the line stays as its heading; Review goes', !st.hidden && !st.review, JSON.stringify(st));
    ok('  it says when it checked', /^Checked \w{3} \d{1,2}, \d{4}/.test(panel.checked), panel.checked);
    ok('  why they came back, and to reload old pages first', /copied from an old list of jobs/.test(panel.intro)
      && /no one still has a job page open from before the fix/.test(panel.intro), panel.intro);
    ok('  Paving never kept the list', /Paving never kept that list, so nothing came back there\./.test(panel.intro), panel.intro);
    ok('the job that came back: Union HS, its number, status, when, 3 entries, 16 h, $930.00',
      panel.jobs.length === 1 && panel.jobs[0][0] === 'Union HS' && panel.jobs[0][1] === '2481' && panel.jobs[0][2] === 'Complete'
      && /^Dec 3, 2026/.test(panel.jobs[0][3]) && panel.jobs[0][4] === '3' && panel.jobs[0][5] === '16' && panel.jobs[0][6] === '$930.00',
      JSON.stringify(panel.jobs));
    ok('the entry put back, under its job', panel.heads.length === 1 && /^Hempfield North 2025-014 · Complete · 1 entry · 6 labor hrs · \$580\.00$/.test(panel.heads[0]),
      JSON.stringify(panel.heads));
    const r0 = panel.rows[0] || [];
    ok('  its work date, who and what, code, hours, cost, when put back',
      panel.rows.length === 1 && r0[0] === 'Jun 12, 2025' && r0[1] === 'Ray · Sod (Sod Farm)' && r0[2] === 'Turf · Install'
      && r0[3] === '6 h' && r0[4] === '$580.00' && /^Oct 5, 2026/.test(r0[5]), JSON.stringify(panel.rows));
    ok('  and that the same work was entered again in May — counted twice', /The same work was entered again on May 10, 2026 — counted twice\./.test(r0[5] || ''), r0[5]);
    ok('can’t tell: Richland, folded away', !panel.unknownOpen && panel.unknown.join() === 'Richland'
      && panel.labels.some(l => /^Can’t tell · 1 job$/i.test(l)), JSON.stringify({ open: panel.unknownOpen, unknown: panel.unknown, labels: panel.labels }));
    ok('the job left alone is not listed', !JSON.stringify(panel).includes('Penn Cambria'));
    if (shots) await page.screenshot({ path: path.join(shots, 'datacheck.png') });

    console.log('\nExcel');
    await page.evaluate(() => { window.__dl = null; window._downloadXlsx = (sheets, name) => { window.__dl = { sheets, name }; }; });
    await page.click('#dc-export');
    const dl = await page.evaluate(() => window.__dl);
    ok('three sheets: jobs, entries, can’t tell', dl && dl.sheets.map(s => s.name).join('|') === 'Jobs back|Entries back|Can’t tell', JSON.stringify(dl && dl.sheets.map(s => s.name)));
    ok('  named for the company and the day', dl && /^came-back-ui-test-data-check-\d{4}-\d{2}-\d{2}\.xlsx$/.test(dl.name), dl && dl.name);
    const er = dl && dl.sheets[1].rows[0];
    ok('  the entry with its numbers as numbers', er && er[1] === 'Hempfield North' && er[3] === '2025-06-12' && er[4] === 'Ray' && er[10] === 6 && er[14] === 580 && er[16] === 'May 10, 2026', JSON.stringify(er));
    ok('  the job', dl && dl.sheets[0].rows.length === 1 && dl.sheets[0].rows[0][1] === 'Union HS' && dl.sheets[0].rows[0][8] === 930, JSON.stringify(dl && dl.sheets[0].rows));

    console.log('\nBack to the tabs');
    await page.click('#muTabBtnUsers');
    a = await alertState();
    ok('a tab leaves the panel; the line and its Review stay', await page.evaluate(() => document.getElementById('mu-panel-users').classList.contains('active'))
      && !a.hidden && a.review, JSON.stringify(a));

    console.log('\nOn a phone, with the line up');
    await page.setViewport({ width: 390, height: 844 });
    await sleep(400);
    a = await alertState();
    const tabs = await page.evaluate(() => [...document.querySelectorAll('.mu-subtab-btn')].map(b => {
      const r = b.getBoundingClientRect();
      return { text: b.innerText.trim(), h: Math.round(r.height), right: Math.round(r.right) };
    }));
    ok('all six tabs still on one line and on screen', tabs.length === 6 && tabs.every(t => t.h <= tabs[0].h && t.right <= 390), JSON.stringify(tabs));
    ok('the line and its Review on screen', !a.hidden && a.review && a.right <= 390 && a.reviewRight <= 390, JSON.stringify(a));
    await page.click('#muTabBtnDataCheck');
    await sleep(500);
    const phone = await page.evaluate(() => {
      const b = document.getElementById('muBody');
      const head = document.querySelector('#dc-body .dc-jobs thead');
      const td = document.querySelector('#dc-body .dc-jobs tbody td:nth-child(4)');
      return { sw: b.scrollWidth, cw: b.clientWidth, headShown: head && getComputedStyle(head).display !== 'none',
        label: td && getComputedStyle(td, '::before').content };
    });
    ok('the list fits with no sideways scroll, each job a card with its lines labelled',
      phone.sw <= phone.cw + 1 && phone.headShown === false && phone.label === '"Came back"', JSON.stringify(phone));
    if (shots) await page.screenshot({ path: path.join(shots, 'datacheck-phone.png') });
    await page.setViewport({ width: 1440, height: 1000 });

    // Turf's archive: a job off the list with its entries kept, so its
    // production rates still count in Cost Tracking.
    console.log('\nArchived on Turf');
    const jobsNote = await page.evaluate(() => [...document.querySelectorAll('#dc-body .mu-note')].map(n => n.innerText.replace(/\s+/g, ' ')).join(' | '));
    ok('the jobs that came back: archiving offered, to keep their production rates',
      /To take it off the list but keep its production rates in Cost Tracking, archive it instead\./.test(jobsNote), jobsNote);
    const archiveJob = id => client.query(
      `UPDATE app_data SET value = value || '{"archived": true, "archivedAt": "2026-12-03T12:00:00.000Z", "archivedBy": "cbadmin"}'::jsonb WHERE key = $1`,
      [CO + ':fct_project_' + id]);
    await archiveJob('u1');
    await archiveJob('h1');
    await page.click('#dc-refresh');
    await page.waitForFunction(() => !document.querySelector('#dc-body .dc-jobs') && document.querySelector('#dc-body .dc-archived-note'),
      { timeout: 8000 }).catch(() => {});
    const archived = await page.evaluate(() => ({
      jobs: document.querySelectorAll('#dc-body .dc-jobs tbody tr').length,
      heads: [...document.querySelectorAll('#dc-body .dc-job-head')].map(h => h.innerText.replace(/\s+/g, ' ').trim()),
      note: ((document.querySelector('#dc-body .dc-archived-note') || {}).innerText || '').replace(/\s+/g, ' '),
    }));
    ok('Union HS, archived since it came back: kept by choice, no longer listed', archived.jobs === 0, JSON.stringify(archived));
    ok('Hempfield North, archived: the entry put back on it still listed, marked archived', archived.heads.length === 1
      && /^Hempfield North 2025-014 · Archived · 1 entry · 6 labor hrs · \$580\.00$/.test(archived.heads[0]), JSON.stringify(archived.heads));
    ok('  why, and how to delete it: restore the job, delete the entry on its Daily Tracking, archive it again',
      /these entries still count in its production rates in Cost Tracking/.test(archived.note)
      && /restore the job from Archived jobs, under the job list on Turf’s Project Dashboard, delete them on its Daily Tracking, then archive it again/.test(archived.note),
      archived.note);
    await page.evaluate(() => { window.__dl = null; window._downloadXlsx = (sheets, name) => { window.__dl = { sheets, name }; }; });
    await page.click('#dc-export');
    const dlArc = await page.evaluate(() => window.__dl);
    const entriesSheet = dlArc && dlArc.sheets.find(s => s.name === 'Entries back');
    ok('  Excel names it archived', Boolean(entriesSheet) && entriesSheet.rows.length === 1 && entriesSheet.rows[0][1] === 'Hempfield North (archived)',
      JSON.stringify(entriesSheet && entriesSheet.rows));
    // Both records as they were, for what follows (which waits for the jobs
    // table to go as its sign that a check has answered).
    for (const id of ['u1', 'h1']) {
      await client.query(`UPDATE app_data SET value = value - 'archived' - 'archivedAt' - 'archivedBy' WHERE key = $1`, [CO + ':fct_project_' + id]);
    }
    await page.click('#dc-refresh');
    const asBefore = await page.waitForFunction(() => document.querySelector('#dc-body .dc-jobs') && !document.querySelector('#dc-body .dc-archived-note'),
      { timeout: 8000 }).then(() => true, () => false);
    const headsAgain = await page.evaluate(() => [...document.querySelectorAll('#dc-body .dc-job-head')].map(h => h.innerText.replace(/\s+/g, ' ').trim()));
    ok('  restored, both read as before: Union HS listed again, Hempfield North by its status', asBefore
      && headsAgain.length === 1 && /^Hempfield North 2025-014 · Complete · 1 entry/.test(headsAgain[0]), JSON.stringify(headsAgain));

    console.log('\nDeleted again');
    await client.query("UPDATE app_data SET value = 'null'::jsonb WHERE key = $1", [CO + ':fct_project_u1']);
    await client.query("DELETE FROM daily_tracking WHERE company_code = $1 AND project_id = 'u1'", [CO]);
    await client.query("DELETE FROM daily_tracking WHERE company_code = $1 AND row_id = 'cbui-h2'", [CO]);
    await page.click('#dc-refresh');
    await page.waitForFunction(() => !document.querySelector('#dc-body .dc-jobs'), { timeout: 8000 }).catch(() => {});
    const after = await page.evaluate(() => ({ body: document.getElementById('dc-body').innerText, alert: document.getElementById('dcAlert').innerText.trim(),
      hidden: document.getElementById('dcAlert').hidden }));
    ok('“Check again”: nothing back now, the line says so while the panel is open', !after.hidden
      && after.alert === 'Data check: nothing that was deleted has come back.' && /Turf: nothing that was deleted has come back\./.test(after.body), JSON.stringify(after));
    ok('  Richland still listed as can’t tell', /Can’t tell · 1 job/i.test(after.body), after.body);
    await page.click('#muTabBtnUsers');
    ok('  and once you leave it, the line goes', await page.$eval('#dcAlert', el => el.hidden));
    await page.click('.modal-close');
    await page.click('#addUserBtn');
    // Manage System asks the server first (SF-010): the window opens once it answers.
    await page.waitForFunction(() => document.getElementById('userModalBackdrop').classList.contains('open'), { timeout: 8000 }).catch(() => {});
    await sleep(1200);
    ok('opened again: no line', await page.$eval('#dcAlert', el => el.hidden));

    console.log('\nA check that cannot run');
    // Union HS back once more, so a stale answer would have something to show.
    await client.query('UPDATE app_data SET value = $2::jsonb WHERE key = $1',
      [CO + ':fct_project_u1', JSON.stringify({ id: 'u1', 'project-name': 'Union HS', 'job-number': '2481', status: 'Complete' })]);
    await client.query(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, created_at, updated_at, employee, rate, labor_hours)
      VALUES ('cbui-u1', 'u1', $1, 'turf', '2025-08-01', '2026-12-03T11:00:00Z', '2026-12-03T11:00:00Z', 'Dale', 30, 8)`, [CO]);
    await page.click('.modal-close');
    await page.click('#addUserBtn');
    // Manage System asks the server first (SF-010): the window opens once it answers.
    await page.waitForFunction(() => document.getElementById('userModalBackdrop').classList.contains('open'), { timeout: 8000 }).catch(() => {});
    await page.waitForFunction(() => !document.getElementById('dcAlert').hidden, { timeout: 8000 }).catch(() => {});
    const again = await page.$eval('#dcAlert', el => el.innerText.trim());
    ok('back again: so is the line', /^Data check: 1 job came back after it was deleted\./.test(again), again);
    for (const status of [404, 500]) {
      checkAnswer = status;
      await page.click('.modal-close');
      const before = checkCalls;
      await page.click('#addUserBtn');
      // Manage System asks the server first (SF-010): the window opens once it answers.
      await page.waitForFunction(() => document.getElementById('userModalBackdrop').classList.contains('open'), { timeout: 8000 }).catch(() => {});
      await page.waitForFunction(() => document.getElementById('dcAlert').hidden, { timeout: 8000 }).catch(() => {});
      await sleep(300);
      ok(`answered ${status}: nothing above the tabs, not even the last answer`, checkCalls > before && await page.$eval('#dcAlert', el => el.hidden), checkCalls - before);
    }
    await page.evaluate(() => switchUserSubTab('datacheck'));
    await page.waitForFunction(() => document.getElementById('dc-status').classList.contains('err'), { timeout: 8000 }).catch(() => {});
    const errState = await page.evaluate(() => ({ status: document.getElementById('dc-status').innerText, body: document.getElementById('dc-body').innerText.trim() }));
    ok('the panel itself says why, and lists nothing', errState.status === 'The check could not be run: timeout' && errState.body === '', JSON.stringify(errState));
    checkAnswer = 'real';

    console.log('\nA company that never kept the old list');
    await client.query('DELETE FROM app_data WHERE key = $1', [CO + ':fct_projects']);
    await page.click('#dc-refresh');
    await page.waitForFunction(() => /None of your divisions/.test(document.getElementById('dc-intro').innerText), { timeout: 8000 }).catch(() => {});
    const none = await page.evaluate(() => ({ intro: document.getElementById('dc-intro').innerText, body: document.getElementById('dc-body').innerText.trim(),
      status: document.getElementById('dc-status').innerText.trim() }));
    ok('says so, lists nothing, and the error is gone', /^None of your divisions kept the old job list/.test(none.intro) && none.body === '' && none.status === '',
      JSON.stringify(none));

    ok('no page errors', errors.length === 0, errors.join(' | '));
  } finally {
    await browser.close();
    server.close();
    await cleanUp();
    await client.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
