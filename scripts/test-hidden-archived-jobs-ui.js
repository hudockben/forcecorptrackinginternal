#!/usr/bin/env node
'use strict';
/**
 * Manage System → Data Check's second section, "Archived jobs no page can
 * show" (api/company/hidden-archived-jobs.js, its SQL covered by
 * test-hidden-archived-jobs-sql.js), in a real browser against the real API
 * and a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://user:pass@localhost/some_test node scripts/test-hidden-archived-jobs-ui.js
 *      (skips cleanly without a Chrome; set CHROME_EXECUTABLE_PATH, or have
 *       Playwright's Chromium at /opt/pw-browsers)
 *
 * Checks that the link sent to the owner, divisions.html#data-check, opens
 * Data Check for an admin with an explicit answer ("none", checked when) and
 * is gone after, and does nothing — no request — for anyone else: level 1,
 * 2 and 3, sales, a division admin who is not a company admin, a login with
 * no role map, and a device whose cached sign-in still says admin after the
 * account was demoted; that an admin whose page reloads with new
 * permissions still gets Data Check; that the line above the tabs names the
 * jobs found and Review lists them, each with what Delete Project would take
 * with it and where; that values a hand-made save wrote (made-up markup in
 * the job name, number, status, "archived by", "restored", an index id)
 * show as text and run nothing; that a day written with no time is that
 * day west of UTC; that a check answered 500, 404 or {} says "could not
 * run" and nothing above the tabs; that each of the two checks shows when
 * the other fails, and as soon as it answers when the other is slow; that a
 * login with none of the three divisions is told nothing was checked; and
 * that a phone's width still holds six tabs and the list.
 * Invented names only.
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

const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET   = 'hidden-archived-ui-secret';
process.env.DATABASE_URL = URL_;

const client = new Pool({ connectionString: URL_, max: 4 });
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
const HIDDEN_FILE = path.join(ROOT, 'api/company/hidden-archived-jobs.js');
const ROUTES = {
  '/api/auth/verify':                 require(path.join(ROOT, 'api/auth/verify.js')),
  '/api/company/users':               require(path.join(ROOT, 'api/company/users.js')),
  '/api/email/report-schedules':      require(path.join(ROOT, 'api/email/report-schedules.js')),
  '/api/company/deleted-came-back':   require(path.join(ROOT, 'api/company/deleted-came-back.js')),
};
// Before this route existed the address answered as any unknown /api/ path
// here does, {} — which the page must not take for "none".
if (fs.existsSync(HIDDEN_FILE)) ROUTES['/api/company/hidden-archived-jobs'] = require(HIDDEN_FILE);

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 500) : '')); }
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

// What each check answers: 'real', or a status, or 'empty' for a bare {},
// or (the second check) 'crafted' for the answer in `crafted`, 'nodivs' for
// a login with none of its three divisions. `delay` holds an answer back.
const answer   = { hidden: 'real', back: 'real' };
const delay    = { hidden: 0, back: 0 };
const calls    = { hidden: 0, back: 0 };
const answered = { hidden: 0, back: 0 };
let crafted = null;
function stand(res, how) {
  if (how === 'empty') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{}'); }
  if (how === 'crafted' || how === 'nodivs') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(how === 'crafted' ? crafted : { ok: true, checkedAt: new Date().toISOString(), backupDays: 30, divisions: [] }));
  }
  res.writeHead(how, { 'Content-Type': how === 404 ? 'text/html' : 'application/json' });
  return res.end(how === 404 ? '<h1>Not found</h1>' : JSON.stringify({ ok: false, error: 'The check could not be run: timeout' }));
}
const server = http.createServer(async (req, res) => {
  const p = decodeURIComponent(new globalThis.URL(req.url, 'http://x').pathname);
  const which = p === '/api/company/hidden-archived-jobs' ? 'hidden' : p === '/api/company/deleted-came-back' ? 'back' : null;
  if (which) {
    calls[which]++;
    if (delay[which]) await sleep(delay[which]);
    const end = res.end.bind(res);
    res.end = (...a) => { answered[which]++; return end(...a); };
    if (answer[which] !== 'real') return stand(res, answer[which]);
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

const CO = 'TESTHAJUI';
async function cleanUp() {
  await client.query("DELETE FROM app_data WHERE split_part(key, ':', 1) = $1", [CO]);
  await client.query('DELETE FROM app_data_snapshots WHERE company_code = $1', [CO]);
  await client.query('DELETE FROM daily_tracking WHERE company_code = $1', [CO]);
  await client.query('DELETE FROM report_schedules WHERE company_code = $1', [CO]);
  await client.query('DELETE FROM users WHERE company_code = $1', [CO]);
  await client.query('DELETE FROM companies WHERE code = $1', [CO]);
}

const put = (key, value, at) => client.query('INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, $3)',
  [CO + ':' + key, JSON.stringify(value), at || '2026-12-22T08:00:00Z']);
const copy = (key, value, at) => client.query(`INSERT INTO app_data_snapshots (key, taken_at, company_code, value, value_hash, source_updated_at)
  VALUES ($1, $2, $3, $4::jsonb, md5($4::jsonb::text), $2)`, [CO + ':' + key, at, CO, JSON.stringify(value)]);
const entry = (division, proj, rowId, date, at) => client.query(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date,
  created_at, updated_at, employee, cost_code, sub_code, rate, labor_hours) VALUES ($1, $2, $3, $4, $5, $6, $6, 'Test Foreman One', 'Base', 'Prep', 30, 8)`,
  [rowId, proj, CO, division, date, at || '2026-06-30T12:00:00Z']);

// Made-up values that look like markup: what a hand-made save could write.
const INJ = {
  name:   '<img src=x onerror="window.__hit=1">Sample Paving Job A',
  number: '<b id="inj-num">SP-1</b>',
  status: '"><svg id="inj-status" onload="window.__hit=2"></svg>',
  by:     '<script>window.__hit=3</script>Test Foreman One',
  at:     '<i id="inj-at">sometime</i>',
  listed: '<img id="inj-listed" src=y onerror="window.__hit=4">Sample Paving Job C',
  rest:   '<img id="inj-rest" src=z onerror="window.__hit=5">',
  // Ids a Paving level 3 can store in the index's archived list today; the
  // server never sends what cannot be a job id.
  idx:    '"><img id="inj-idx" src=x onerror="window.__hit=6">',
  idx2:   '<svg id="inj-idx2" onload="window.__hit=7"></svg>',
};

async function seedHidden() {
  const hp1 = { id: 'hp1', 'project-name': INJ.name, 'job-number': INJ.number, status: INJ.status,
    archived: true, archivedAt: '2026-12-20T15:00:00.000Z', archivedBy: INJ.by, restoredAt: INJ.rest };
  await put('fct_paving_project_hp1', hp1, '2026-12-21T15:00:00Z');
  await copy('fct_paving_project_hp1', Object.assign({}, hp1, { archived: false }), '2026-12-19T09:45:00Z');
  await copy('fct_paving_project_hp1', hp1, '2026-12-21T09:45:00Z');
  await entry('paving', 'hp1', 'hajui-1', '2026-06-02');
  await entry('paving', 'hp1', 'hajui-2', '2026-06-10');
  await entry('paving', 'hp1', 'hajui-3', '2026-06-20');
  await put('fct_kiewit_project_hk1', { id: 'hk1', 'project-name': 'Sample Kiewit Job K', 'job-number': 'SK-1', status: 'Bidding',
    archived: true, archivedAt: INJ.at }, '2026-12-15T12:00:00Z');
  await put('fct_paving_project_live1', { id: 'live1', 'project-name': INJ.listed, 'job-number': 'SP-3', status: 'In Progress' });
  await put('fct_paving_projects_index', { ids: ['hp1', 'live1'], archived: ['live1', INJ.idx, INJ.idx2], _ts: 1 });
}
// One job that came back after it was deleted, for the first check
// (api/company/deleted-came-back.js): on Turf's old list, its entry put back
// long after the move.
async function seedCameBack() {
  await put('fct_projects', [{ id: 'cb1', 'project-name': 'Sample Turf Job Z', 'job-number': 'ST-9',
    dailyRows: [{ id: 'hajui-cb1', date: '2025-08-01', employee: 'Test Foreman One', cost_code: 'Turf', sub_code: 'Install', rate: '30', labor_hours: '8' }] }],
    '2026-03-16T13:30:00Z');
  await put('fct_project_cb1', { id: 'cb1', 'project-name': 'Sample Turf Job Z', 'job-number': 'ST-9', status: 'Complete' });
  await client.query(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, created_at, updated_at,
    employee, cost_code, sub_code, rate, labor_hours) VALUES ('hajui-cb1', 'cb1', $1, 'turf', '2025-08-01', '2026-12-03T10:00:00Z',
    '2026-12-03T10:00:00Z', 'Test Foreman One', 'Turf', 'Install', 30, 8)`, [CO]);
}

(async () => {
  await cleanUp();
  await client.query("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Sample Company UI', '{turf,paving,kiewit,mansio}')", [CO]);
  const people = {};
  // [username, users.role, division_roles (null: no role map, the legacy kind)]
  const OTHERS = [
    ['haj.viewer',   'level1', { turf: 'level1', paving: 'level1', kiewit: 'level1' }, 'level 1'],
    ['haj.l2',       'level2', { turf: 'level2', paving: 'level2' }, 'level 2'],
    ['haj.l3',       'level3', { turf: 'level3', paving: 'level3', kiewit: 'level3', mansio: 'level3' }, 'level 3'],
    ['haj.sales',    'level1', { turf: 'sales', paving: 'sales' }, 'sales in Turf and Paving'],
    ['haj.divadmin', 'level1', { turf: 'level1', paving: 'admin' }, 'a Paving admin who is Turf level 1 (no company admin)'],
    ['haj.legacy',   'level2', null, 'a level 2 login with no role map'],
  ];
  for (const [username, role, roles] of [
    ['haj.admin', 'admin', { turf: 'admin', paving: 'admin', kiewit: 'admin', mansio: 'admin' }],
    ...OTHERS,
    // Demoted after signing in on a device that still has them as admin.
    ['haj.demoted',  'level1', null],
    ['haj.demoted2', 'level1', { turf: 'level1', paving: 'level1' }],
  ]) {
    const id = (await client.query(`INSERT INTO users (username, company_code, password_hash, role, division_roles)
      VALUES ($1, $2, 'x', $3, $4) RETURNING id`, [username, CO, role, roles ? JSON.stringify(roles) : null])).rows[0].id;
    people[username] = jwt.sign({ userId: id, username, companyCode: CO, companyName: 'Sample Company UI', role, divisionRoles: roles || undefined,
      allowedDivisions: roles ? Object.keys(roles) : undefined, isPlatformAdmin: false }, process.env.JWT_SECRET, { expiresIn: '1h' });
  }

  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  // The cached sign-in as the server would refresh it, so the page has no
  // reason to reload itself (which would drop the link's hash).
  const blobFor = async (username, change) => {
    const v = await (await fetch(base + '/api/auth/verify', { headers: { Authorization: 'Bearer ' + people[username] } })).json();
    return JSON.stringify(Object.assign({ companyName: 'Sample Company UI' }, v.user, change || {}));
  };
  const browser = await launchBrowser();
  const shots = process.env.SHOT_DIR || '';
  try {
    // `change`: what the device's cached sign-in says that the server does
    // not. It is put there once per tab, so a reload reads what the page
    // itself stored.
    const open = async (username, url, width, change) => {
      const page = await browser.newPage();
      await page.setViewport({ width: width || 1440, height: 1000 });
      page.__errors = [];
      page.on('pageerror', e => page.__errors.push(e.message));
      page.on('dialog', d => d.dismiss().catch(() => {}));
      await page.evaluateOnNewDocument((t, u) => {
        if (sessionStorage.getItem('__seeded')) return;
        sessionStorage.setItem('__seeded', '1');
        localStorage.setItem('fct_token', t);
        localStorage.setItem('fct_user', u);
      }, people[username], await blobFor(username, change));
      await page.goto(base + url, { waitUntil: 'domcontentloaded' });
      return page;
    };
    const hiddenAnswer = page => page.evaluate(() => {
      const el = document.getElementById('dc-hidden-answer');
      return el ? el.innerText.replace(/\s+/g, ' ').trim() : null;
    });
    const alertState = page => page.evaluate(() => {
      const a = document.getElementById('dcAlert');
      const btn = document.getElementById('muTabBtnDataCheck');
      const r = a.getBoundingClientRect(), b = btn.getBoundingClientRect();
      return { hidden: a.hidden || getComputedStyle(a).display === 'none', text: a.innerText.replace(/\s+/g, ' ').trim(),
        review: getComputedStyle(btn).display !== 'none' && b.width > 0, right: Math.round(r.right), reviewRight: Math.round(b.right) };
    });
    // Review, as an admin presses it; where it is not shown (the checks
    // above say so) straight to the panel, so the checks after it still run.
    const review = async page => {
      if ((await alertState(page)).review) return page.click('#muTabBtnDataCheck');
      return page.evaluate(() => switchUserSubTab('datacheck'));
    };
    const onPanel = page => page.evaluate(() => document.getElementById('userModalBackdrop').classList.contains('open')
      && document.getElementById('mu-panel-datacheck').classList.contains('active'));

    console.log('The link, for an admin, with nothing found');
    calls.hidden = calls.back = 0;
    const page = await open('haj.admin', '/divisions.html#data-check');
    await page.waitForFunction(() => /checked/.test((document.getElementById('dc-hidden-answer') || {}).innerText || ''), { timeout: 10000 }).catch(() => {});
    const linked = await page.evaluate(() => ({ hash: location.hash, href: location.href }));
    ok('it opens Manage System on Data Check', await onPanel(page));
    const none = await hiddenAnswer(page);
    ok('  the section answers outright: none, and when it checked',
      /^Paving, Kiewit Pinetree and Kiewit Mansio: none \(checked \w{3} \d{1,2}, \d{4}, \d{1,2}:\d{2} [AP]M\)\.$/.test(none || ''), none);
    ok('  under its own heading', await page.evaluate(() => /Archived jobs no page can show/i.test((document.querySelector('#dc-hidden .mu-group-label') || {}).textContent || '')));
    ok('  the hash is gone, so a reload does not open it again', linked.hash === '' && /\/divisions\.html$/.test(linked.href), linked);
    ok('  both checks were asked', calls.hidden >= 1 && calls.back >= 1, calls);
    ok('  nothing above the tabs but the panel’s own heading', await page.evaluate(() =>
      document.getElementById('dcAlertText').innerText.trim() === 'Data check: nothing that was deleted has come back.'));
    if (shots) await page.screenshot({ path: path.join(shots, 'hidden-none.png') });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await sleep(1200);
    ok('  reloaded: Manage System stays shut', !(await page.evaluate(() => document.getElementById('userModalBackdrop').classList.contains('open'))));

    console.log('\nThe link, for someone else');
    const shut = p => p.evaluate(() => ({ open: document.getElementById('userModalBackdrop').classList.contains('open'),
      onPage: /\/divisions\.html$/.test(location.pathname) }));
    for (const [username, , , who] of OTHERS) {
      calls.hidden = calls.back = 0;
      const other = await open(username, '/divisions.html#data-check');
      await sleep(1500);
      const v = await shut(other);
      ok(`${who}: on the link nothing opens, and not one request to either check`, !v.open && v.onPage && calls.hidden === 0 && calls.back === 0, { v, calls });
      await other.evaluate(() => { location.hash = '#elsewhere'; location.hash = '#data-check'; });
      await sleep(800);
      const w = await shut(other);
      ok('  nor on a hashchange with the page open', !w.open && calls.hidden === 0 && calls.back === 0, { w, calls });
      ok('  no page errors', other.__errors.length === 0, other.__errors.join(' | '));
      await other.close();
    }

    console.log('\nA device whose sign-in is out of date');
    calls.hidden = calls.back = 0;
    const dm = await open('haj.demoted', '/divisions.html#data-check', 1440, { role: 'admin' });
    await sleep(2500);
    let d = await shut(dm);
    ok('demoted, no role map, the cached sign-in still admin: nothing opens and not one request to either check',
      !d.open && calls.hidden === 0 && calls.back === 0, { d, calls });
    await dm.close();
    calls.hidden = calls.back = 0;
    const dm2 = await open('haj.demoted2', '/divisions.html#data-check', 1440, { role: 'admin', divisionRoles: { turf: 'admin', paving: 'admin' } });
    await dm2.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 6000 }).catch(() => {});
    await sleep(2000);
    d = await shut(dm2);
    ok('demoted, its role map changed: the page reloads with the new one; nothing opens and not one request to either check',
      !d.open && calls.hidden === 0 && calls.back === 0 && await dm2.evaluate(() => JSON.parse(localStorage.getItem('fct_user')).role === 'level1'), { d, calls });
    await dm2.close();
    calls.hidden = calls.back = 0;
    const re = await open('haj.admin', '/divisions.html#data-check', 1440, { divisionRoles: { turf: 'admin', paving: 'admin', kiewit: 'admin' } });
    await re.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 6000 }).catch(() => {});
    await re.waitForFunction(() => /checked/.test((document.getElementById('dc-hidden-answer') || {}).innerText || ''), { timeout: 10000 }).catch(() => {});
    ok('still an admin, its role map changed: after the reload the link opens Data Check, and the hash goes',
      await onPanel(re) && await re.evaluate(() => location.hash === '' && Boolean(JSON.parse(localStorage.getItem('fct_user')).divisionRoles.mansio)));
    ok('  no page errors', re.__errors.length === 0, re.__errors.join(' | '));
    await re.close();

    console.log('\nFound: the line above the tabs');
    await seedHidden();
    await page.evaluate(() => { window.__hit = undefined; });
    await page.click('#addUserBtn');
    // Manage System asks the server first (SF-010): the window opens once it answers.
    await page.waitForFunction(() => document.getElementById('userModalBackdrop').classList.contains('open'), { timeout: 8000 }).catch(() => {});
    await page.waitForFunction(() => !document.getElementById('dcAlert').hidden, { timeout: 8000 }).catch(() => {});
    let a = await alertState(page);
    ok('it names the jobs found', !a.hidden && a.text.startsWith('Data check: 2 Paving or Kiewit jobs are archived where no page can show or restore them.'), a);
    ok('  with Review beside it, the Users tab still open', a.review && await page.evaluate(() => muActiveSubTab === 'users'), a);
    ok('  still six tabs', await page.$$eval('.mu-subtab-btn', b => b.length) === 6);

    console.log('\nReview');
    await review(page);
    await page.waitForSelector('#dc-hidden .dc-hidden-jobs', { timeout: 8000 }).catch(() => {});
    const panel = await page.evaluate(() => ({
      answer: (document.getElementById('dc-hidden-answer') || {}).innerText,
      note: [...document.querySelectorAll('#dc-hidden .mu-note')].map(n => n.innerText.replace(/\s+/g, ' ')).join(' | '),
      labels: [...document.querySelectorAll('#dc-hidden .mu-group-label')].map(l => l.textContent.trim()),   // shown upper case
      rows: [...document.querySelectorAll('#dc-hidden .dc-hidden-jobs tbody tr')].map(tr => ({ job: tr.dataset.job,
        cells: [...tr.cells].map(td => td.innerText.replace(/\s+/g, ' ').trim()) })),
      listed: [...document.querySelectorAll('#dc-hidden .dc-hidden-index tbody tr')].map(tr => [...tr.cells].map(td => td.innerText.replace(/\s+/g, ' ').trim())),
    }));
    ok('its answer: how many, where, when it checked', /^2 archived jobs in Paving, Kiewit Pinetree and Kiewit Mansio \(checked /.test((panel.answer || '').replace(/\s+/g, ' ')), panel.answer);
    ok('  says plainly nothing can restore them today, and that who and when are as written',
      /nothing can restore it today/.test(panel.note) && /not proof: nothing recorded who archived it/.test(panel.note) && /go back 30 days/.test(panel.note), panel.note);
    ok('  and where they show: on the job page only right after it is opened, where Delete Project is; never "off its job list"',
      /Its job page shows it only right after the page is opened, until the page reads its jobs again; Delete Project is there\./.test(panel.note)
      && !/off its job list/.test(panel.note), panel.note);
    ok('  one heading per division with jobs; Kiewit Mansio says none', panel.labels.includes('Paving · 1 archived job')
      && panel.labels.includes('Kiewit Pinetree · 1 archived job') && /Kiewit Mansio: none\./.test(panel.note), panel);
    const hp = (panel.rows.find(r => r.job === 'hp1') || {}).cells || [];
    ok('the Paving job: its name, number and status as written, as text', hp[0] && hp[0].startsWith(INJ.name)
      && hp[1] === INJ.number && hp[2] === INJ.status, hp);
    ok('  Delete Project on the Paving page, and the 3 entries it would take with it', /Delete Project on the Paving page removes it, and also deletes its 3 Daily Tracking entries for good\. To keep them, ask for Put back\./.test(hp[0] || ''), hp[0]);
    ok('  archived between two nights, and what the job says, its "restored" as text', /^Between the backups of Dec 19, 2026 and Dec 21, 2026/.test(hp[3] || '')
      && /The job says archived Dec 20, 2026/.test(hp[3] || '') && (hp[3] || '').endsWith('It also says restored ' + INJ.rest), hp[3]);
    ok('  "archived by" as written, as text', hp[4] === INJ.by, hp[4]);
    ok('  last saved, and its entries’ days', /^Dec 21, 2026/.test(hp[5] || '') && /^3\s*Jun 2, 2026 – Jun 20, 2026$/.test(hp[6] || ''), [hp[5], hp[6]]);
    const hk = (panel.rows.find(r => r.job === 'hk1') || {}).cells || [];
    ok('the Kiewit job: no entries to lose, no backup yet, off the job list, its date as written', /Not on the job list/.test(hk[0] || '')
      && /Delete Project on the Kiewit Pinetree page removes it\. It has no Daily Tracking entries\./.test(hk[0] || '')
      && /^No nightly backup has it yet/.test(hk[3] || '') && (hk[3] || '').includes('The job says archived ' + INJ.at) && hk[6] === '0', hk);
    ok('the id the Paving index lists as archived, with its name as text (never what cannot be a job id)', panel.listed.length === 1
      && panel.listed[0][0].startsWith(INJ.listed) && panel.listed[0][0].endsWith('live1') && panel.listed[0][3] === 'Yes', panel.listed);
    const harm = await page.evaluate(() => ({
      hit: window.__hit, imgs: document.querySelectorAll('#dc-hidden img, img[src="x"], img[src="y"]').length,
      ids: ['inj-num', 'inj-status', 'inj-at', 'inj-listed', 'inj-rest', 'inj-idx', 'inj-idx2'].filter(id => document.getElementById(id)),
      scripts: document.querySelectorAll('#dc-hidden script, #dc-hidden svg, #dc-hidden b, #dc-hidden i').length,
    }));
    ok('made-up markup made no element and ran nothing', harm.hit === undefined && harm.imgs === 0 && !harm.ids.length && harm.scripts === 0, harm);
    // The text itself, not its box: a block keeps its cell's width while its
    // words run out past it.
    const spill = await page.evaluate(() => [...document.querySelectorAll('#dc-hidden td')]
      .filter(td => { const r = document.createRange(); r.selectNodeContents(td);
        return [...r.getClientRects()].some(x => x.right > td.getBoundingClientRect().right + 1); })
      .map(td => td.dataset.label));
    ok('  nothing spills out of its cell', !spill.length, spill);
    const st = await alertState(page);
    ok('the line stays up as the panel’s heading; Review goes', !st.hidden && !st.review, st);
    if (shots) await page.screenshot({ path: path.join(shots, 'hidden-found.png') });

    console.log('\nOn a phone, with the line up');
    await page.click('#muTabBtnUsers');
    await page.setViewport({ width: 390, height: 844 });
    await sleep(400);
    a = await alertState(page);
    const tabs = await page.evaluate(() => [...document.querySelectorAll('.mu-subtab-btn')].map(b => {
      const r = b.getBoundingClientRect();
      return { h: Math.round(r.height), right: Math.round(r.right) };
    }));
    ok('six tabs, on one line, on screen', tabs.length === 6 && tabs.every(t => t.h <= tabs[0].h && t.right <= 390), tabs);
    ok('the line and its Review on screen', !a.hidden && a.review && a.right <= 390 && a.reviewRight <= 390, a);
    await review(page);
    await sleep(500);
    const phone = await page.evaluate(() => {
      const b = document.getElementById('muBody');
      const head = document.querySelector('#dc-hidden .dc-hidden-jobs thead');
      const td = document.querySelector('#dc-hidden .dc-hidden-jobs tbody td:nth-child(5)');
      const wide = [...document.querySelectorAll('#dc-hidden *')].filter(e => e.getBoundingClientRect().right > window.innerWidth + 1).length;
      return { sw: b.scrollWidth, cw: b.clientWidth, headShown: head && getComputedStyle(head).display !== 'none',
        label: td && getComputedStyle(td, '::before').content, wide };
    });
    ok('the list fits with no sideways scroll, each job a card with its lines labelled',
      phone.sw <= phone.cw + 1 && phone.headShown === false && phone.label === '"Archived by"' && phone.wide === 0, phone);
    if (shots) await page.screenshot({ path: path.join(shots, 'hidden-phone.png') });
    await page.setViewport({ width: 1440, height: 1000 });

    console.log('\nA check that cannot run');
    for (const how of [500, 404, 'empty']) {
      answer.hidden = how;
      await page.click('.modal-close');
      const before = calls.hidden;
      await page.click('#addUserBtn');
      // Manage System asks the server first (SF-010): the window opens once it answers.
      await page.waitForFunction(() => document.getElementById('userModalBackdrop').classList.contains('open'), { timeout: 8000 }).catch(() => {});
      await page.waitForFunction(() => document.getElementById('dcAlert').hidden, { timeout: 8000 }).catch(() => {});
      await sleep(400);
      ok(`answered ${how === 'empty' ? '{}' : how}: nothing above the tabs`, calls.hidden > before && await page.$eval('#dcAlert', el => el.hidden), calls.hidden - before);
      await page.evaluate(() => switchUserSubTab('datacheck'));
      await page.waitForFunction(() => /^Could not run/.test((document.getElementById('dc-hidden-answer') || {}).innerText || ''), { timeout: 8000 }).catch(() => {});
      const said = await hiddenAnswer(page);
      const want = how === 500 ? /^Could not run: timeout$/ : how === 404 ? /^Could not run: .*404/ : /^Could not run: .*HTTP 200/;
      ok('  the panel says it could not run, and why, listing nothing', want.test(said || '')
        && await page.$$eval('#dc-hidden table', t => t.length) === 0, said);
      ok('  the other check answered as ever', await page.evaluate(() => /None of your divisions kept the old job list/.test(document.getElementById('dc-intro').innerText)
        && !document.getElementById('dc-status').classList.contains('err')));
    }

    console.log('\nEach check shows when the other fails');
    await seedCameBack();
    answer.hidden = 500; answer.back = 'real';
    await page.click('.modal-close');
    await page.click('#addUserBtn');
    // Manage System asks the server first (SF-010): the window opens once it answers.
    await page.waitForFunction(() => document.getElementById('userModalBackdrop').classList.contains('open'), { timeout: 8000 }).catch(() => {});
    // Until the new answers are in, the line shows the last ones: wait for these.
    await page.waitForFunction(() => /came back/.test(document.getElementById('dcAlertText').innerText)
      && !/Paving or Kiewit/.test(document.getElementById('dcAlertText').innerText), { timeout: 8000 }).catch(() => {});
    a = await alertState(page);
    ok('this one failing: the other’s line still up, saying only its own', a.text.startsWith('Data check: 1 job came back after it was deleted.')
      && !/Paving or Kiewit/.test(a.text), a);
    await review(page);
    await page.waitForSelector('#dc-body .dc-jobs', { timeout: 8000 }).catch(() => {});
    ok('  its panel lists its job, and this one says it could not run', await page.evaluate(() =>
      document.querySelectorAll('#dc-body .dc-jobs tbody tr').length === 1) && /^Could not run: timeout$/.test(await hiddenAnswer(page) || ''));
    // The other's 500 a little late, as under load: the panel says
    // "Checking…" until it is in.
    answer.hidden = 'real'; answer.back = 500; delay.back = 700;
    await page.click('.modal-close');
    await page.click('#addUserBtn');
    // Manage System asks the server first (SF-010): the window opens once it answers.
    await page.waitForFunction(() => document.getElementById('userModalBackdrop').classList.contains('open'), { timeout: 8000 }).catch(() => {});
    await page.waitForFunction(() => /Paving or Kiewit/.test(document.getElementById('dcAlertText').innerText)
      && !/came back/.test(document.getElementById('dcAlertText').innerText), { timeout: 8000 }).catch(() => {});
    a = await alertState(page);
    ok('the other failing: this one’s line still up, saying only its own',
      a.text.startsWith('Data check: 2 Paving or Kiewit jobs are archived where no page can show or restore them.') && !/came back/.test(a.text), a);
    await review(page);
    await page.waitForSelector('#dc-hidden .dc-hidden-jobs', { timeout: 8000 }).catch(() => {});
    // Review checks again: wait for that answer, not the last one.
    await page.waitForFunction(() => !/Checking/.test(document.getElementById('dc-status').innerText), { timeout: 8000 }).catch(() => {});
    const both = await page.evaluate(() => ({ status: document.getElementById('dc-status').innerText, body: document.getElementById('dc-body').innerText.trim(),
      jobs: document.querySelectorAll('#dc-hidden .dc-hidden-jobs tbody tr').length }));
    ok('  its panel says why the other could not run, and lists these', both.status === 'The check could not be run: timeout' && both.body === '' && both.jobs === 2, both);
    answer.back = 'real'; delay.back = 0;
    await page.click('#dc-refresh');
    await page.waitForFunction(() => /came back/.test(document.getElementById('dcAlertText').innerText)
      && /Paving or Kiewit/.test(document.getElementById('dcAlertText').innerText), { timeout: 8000 }).catch(() => {});
    a = await alertState(page);
    ok('both answering: one line names both', a.text.startsWith('Data check: 1 job came back after it was deleted. 2 Paving or Kiewit jobs are archived where no page can show or restore them.'), a);

    console.log('\nA slow check holds the other back no longer');
    const slow = await open('haj.admin', '/divisions.html');
    await slow.waitForFunction(() => typeof openUserModal === 'function', { timeout: 8000 }).catch(() => {});
    await sleep(500);
    delay.hidden = 3000; answered.hidden = 0;
    const t0 = Date.now();
    await slow.click('#addUserBtn');
    // Manage System asks the server first (SF-010): the window opens once it answers.
    await slow.waitForFunction(() => document.getElementById('userModalBackdrop').classList.contains('open'), { timeout: 8000 }).catch(() => {});
    await slow.waitForFunction(() => /came back/.test(document.getElementById('dcAlertText').innerText), { timeout: 8000 }).catch(() => {});
    const took = Date.now() - t0, hiddenIn = answered.hidden;
    ok('the other check’s line is up as soon as it answers, while this one is still held back', took < 2000 && hiddenIn === 0, { took, hiddenIn });
    await slow.waitForFunction(() => /Paving or Kiewit/.test(document.getElementById('dcAlertText').innerText), { timeout: 8000 }).catch(() => {});
    ok('  and this one joins it when it answers', /^Data check: 1 job came back after it was deleted\. 2 Paving or Kiewit jobs/.test(
      await slow.evaluate(() => document.getElementById('dcAlertText').innerText.replace(/\s+/g, ' ').trim())));
    delay.hidden = 0;
    ok('  no page errors', slow.__errors.length === 0, slow.__errors.join(' | '));
    await slow.close();

    console.log('\nWhat the panel shows of a hand-made answer');
    const tz = await open('haj.admin', '/divisions.html');
    await tz.emulateTimezone('America/New_York');
    await tz.waitForFunction(() => typeof openUserModal === 'function', { timeout: 8000 }).catch(() => {});
    answer.hidden = 'nodivs';
    await tz.click('#addUserBtn');
    // Manage System asks the server first (SF-010): the window opens once it answers.
    await tz.waitForFunction(() => document.getElementById('userModalBackdrop').classList.contains('open'), { timeout: 8000 }).catch(() => {});
    await tz.evaluate(() => switchUserSubTab('datacheck'));
    await tz.waitForFunction(() => /^Not checked/.test((document.getElementById('dc-hidden-answer') || {}).innerText || ''), { timeout: 8000 }).catch(() => {});
    const nd = await hiddenAnswer(tz);
    ok('a login with none of the three divisions: told nothing was checked, never "None"',
      nd === 'Not checked: this login has none of Paving, Kiewit Pinetree and Kiewit Mansio.', nd);
    // Values no real answer carries today (the server sends only job ids),
    // but the page must still show as text: ids, "restored", a bare day.
    const CR = {
      jobId:  '"><img id="inj-cj" src=x onerror="window.__hit=11">',
      rest:   '<img id="inj-cr" src=x onerror="window.__hit=12">',
      idx:    '"><img id="inj-ci" src=x onerror="window.__hit=13">',
      idx2:   '<svg id="inj-ci2" onload="window.__hit=14"></svg>',
      name2:  '<b id="inj-cn">Sample Paving Job Q</b>',
    };
    crafted = { ok: true, checkedAt: new Date().toISOString(), backupDays: 30, divisions: [{ division: 'paving', label: 'Paving',
      jobs: [{ id: CR.jobId, name: 'Sample Paving Job P', jobNumber: 'SP-9', status: 'Complete', archivedAt: '2026-12-20', archivedBy: 'Test Foreman One',
        restoredAt: CR.rest, lastSavedAt: '2026-12-21T15:00:00.000Z', backupNotArchivedAt: null, backupArchivedAt: null, entries: 0,
        firstEntry: null, lastEntry: null, onIndex: true }],
      indexOnly: [{ id: CR.idx, name: '', jobNumber: '', status: '', record: null, onIndex: false },
        { id: CR.idx2, name: CR.name2, jobNumber: '', status: '', record: 'object', onIndex: true }] }] };
    answer.hidden = 'crafted';
    await tz.evaluate(() => { window.__hit = undefined; });
    await tz.click('#dc-refresh');
    await tz.waitForSelector('#dc-hidden .dc-hidden-index', { timeout: 8000 }).catch(() => {});
    const cr = await tz.evaluate(() => ({
      jobAttr: (document.querySelector('#dc-hidden .dc-hidden-jobs tbody tr') || { getAttribute: () => null }).getAttribute('data-job'),
      archived: ((document.querySelector('#dc-hidden .dc-hidden-jobs tbody tr') || { cells: [] }).cells[3] || {}).innerText,
      idx: [...document.querySelectorAll('#dc-hidden .dc-hidden-index tbody tr')].map(tr => ({ attr: tr.dataset.job,
        id: (tr.querySelector('.dc-sub') || {}).textContent, first: tr.cells[0].innerText.replace(/\s+/g, ' ').trim() })),
      hit: window.__hit,
      made: ['inj-cj', 'inj-cr', 'inj-ci', 'inj-ci2', 'inj-cn'].filter(id => document.getElementById(id)),
      tags: document.querySelectorAll('#dc-hidden img, #dc-hidden svg, #dc-hidden b').length,
    }));
    ok('a job id with markup: the row carries it as written, as an attribute value, nothing made of it', cr.jobAttr === CR.jobId, cr.jobAttr);
    ok('  "restored" as text; a day written with no time is that day, not the evening before, west of UTC',
      /The job says archived Dec 20, 2026(?!,)/.test(cr.archived || '') && !/Dec 19/.test(cr.archived || '') && (cr.archived || '').trim().endsWith('It also says restored ' + CR.rest), cr.archived);
    ok('  index ids with markup: shown as text, carried as written', cr.idx.length === 2 && cr.idx[0].attr === CR.idx && cr.idx[0].id === CR.idx
      && cr.idx[1].attr === CR.idx2 && cr.idx[1].id === CR.idx2 && cr.idx[1].first.startsWith(CR.name2) && cr.idx[0].first.startsWith('No such job'), cr.idx);
    ok('  made no element and ran nothing', cr.hit === undefined && !cr.made.length && cr.tags === 0, cr);
    answer.hidden = 'real'; crafted = null;
    ok('  no page errors', tz.__errors.length === 0, tz.__errors.join(' | '));
    await tz.close();

    console.log('\nThe link with the page already open');
    await page.click('#muTabBtnUsers');
    await page.click('.modal-close');
    await page.evaluate(() => { location.hash = '#data-check'; });
    await page.waitForFunction(() => document.getElementById('mu-panel-datacheck').classList.contains('active')
      && document.getElementById('userModalBackdrop').classList.contains('open'), { timeout: 8000 }).catch(() => {});
    ok('opens Data Check too, and the hash goes', await onPanel(page) && await page.evaluate(() => location.hash === ''));

    ok('no page errors', page.__errors.length === 0, page.__errors.join(' | '));
  } finally {
    await browser.close();
    server.close();
    await cleanUp();
    await client.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
