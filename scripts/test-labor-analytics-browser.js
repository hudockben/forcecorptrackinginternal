#!/usr/bin/env node
'use strict';
/**
 * The Executive division's Labor tab in a real browser: executive.html and
 * labor-analytics.js over the real /api/labor-analytics, the real sign-in
 * check and a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-labor-analytics-browser.js
 *      (skips cleanly with no Playwright, no Chromium or no test Postgres)
 *      SHOTS=<folder> keeps a screenshot of each screen.
 *
 * Checked:
 *   - the tab bar shows Report, Equipment and Labor; Labor is read only
 *     when its tab is opened, and #labor in the address opens it;
 *   - it opens condensed: a row a division, no employee; the tiles;
 *   - a division opens to its employees, most hours first, with the
 *     division tab's columns and their share of the division; one who also
 *     worked in another division says so; it closes again;
 *   - an employee opens to their jobs, cost codes, job classes and months;
 *     a job opens to their daily entries on it, read when opened, which
 *     add up to the job's row; by the keyboard too;
 *   - a name with markup is shown as text, never run;
 *   - sorting by a heading; the search opens the divisions with a match and
 *     hides the rest, and a division can still be closed while it runs;
 *   - another year, and a range of dates, are read when picked; an open
 *     job is read again for the new period;
 *   - Download CSV: a line a division, employee and job, and a name that a
 *     spreadsheet would run as a formula kept as text;
 *   - a failed read says so and can be tried again;
 *   - printing shows the tab without its controls;
 *   - on a phone the page does not scroll sideways, and an employee's
 *     breakdown fits the screen; no page throws.
 *
 * Only this test's rows (company TESTLABB) are written, and they are taken off.
 */

const fs     = require('fs');
const http   = require('http');
const path   = require('path');
const Module = require('module');

let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('Playwright is not installed — skipping the labor analytics browser checks'); process.exit(0); }
let Pool;
try { ({ Pool } = require('pg')); }
catch { console.log('pg is not installed — skipping the labor analytics browser checks'); process.exit(0); }

const ROOT = path.resolve(__dirname, '..');
const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET   = 'labor-analytics-browser-secret';
process.env.DATABASE_URL = URL;
const CO = 'TESTLABB';

const pool = new Pool({ connectionString: URL, max: 4 });
const lazy = (text, params) => {
  let p = null;
  const go = () => (p = p || pool.query(text, params).then(r => r.rows));
  return { then: (a, b) => go().then(a, b), catch: b => go().catch(b) };
};
const neonShim = () => (strings, ...vals) => {
  if (typeof strings === 'string') return lazy(strings, vals[0] || []);
  const text = strings.reduce((q, s, i) => q + s + (i < vals.length ? '$' + (i + 1) : ''), '');
  return lazy(text, vals);
};
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') return { neon: neonShim };
  return origLoad.apply(this, arguments);
};

const jwt = require('jsonwebtoken');
const L = require(path.join(ROOT, 'api/lib/labor-metrics.js'));
const ROUTES = { '/api/labor-analytics': require(path.join(ROOT, 'api/labor-analytics.js')) };
const CALLS = [];          // every /api/labor-analytics request's query
let FAIL_NEXT = 0;         // answer the next N reads with a 500

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 600) : '')); }
};
const q = (text, params) => pool.query(text, params || []).then(r => r.rows);

// ── The company: invented people and round figures ──
const TODAY = L.todayIn(L.TZ);
const YEAR = Number(TODAY.slice(0, 4));
const LAST = YEAR - 1;
const XSS = 'Odd <img src=x onerror="window.__xss=1"> Name';
const FORMULA = '=HYPERLINK("http://x","y")';
const JOBS = {
  turf:   [['t1', 'Northside Park Fields', '26101'], ['t2', 'Riverbend School Track', '26102'], ['t3', 'Lakeview Soccer Complex', '26103']],
  paving: [['p1', 'Elm Street Overlay', '26201'], ['p2', 'County Lot Resurface', '26202']],
  kiewit: [['k1', 'Quarry Haul Road', '26301']],
  // Kiewit Mansio's k1 has Pinetree's job's id on purpose: a job of its own.
  mansio: [['k1', 'Mansio Lots 1-10', '26401'], ['m2', 'Mansio Lots 11-20', '26402']],
};
const PFX = { turf: 'fct_project_', paving: 'fct_paving_project_', kiewit: 'fct_kiewit_project_', mansio: 'fct_mansio_project_' };
const IDX = { turf: 'fct_projects_index', paving: 'fct_paving_projects_index', kiewit: 'fct_kiewit_projects_index', mansio: 'fct_mansio_projects_index' };
// [division, name, rate, days this year, days last year]
const PEOPLE = [
  ['turf', 'Sam Ortiz', 40, 30, 4], ['turf', 'Dana Pierce', 45, 26, 0], ['turf', 'Lee Moreno', 50, 22, 2],
  ['turf', 'Chris Abbott', 35, 18, 0], ['turf', 'Pat Reyes', 40, 16, 0], ['turf', 'Jordan Hale', 30, 12, 0],
  ['turf', 'Morgan Diaz', 45, 10, 0], ['turf', XSS, 30, 3, 0],
  ['paving', 'sam  ortiz', 40, 5, 0], ['paving', 'Robin Vance', 50, 24, 3], ['paving', 'Taylor Brooks', 45, 20, 0],
  ['paving', 'Casey Lund', 40, 14, 0],
  ['kiewit', 'Avery Cole', 55, 15, 0], ['kiewit', FORMULA, 50, 2, 0],
  ['mansio', 'Avery Cole', 55, 4, 0], ['mansio', 'Rae Quinn', 48, 6, 0],
];
const CLASSES = ['Operator', 'Laborer', 'Foreman'];
const CODES = ['0100', '0200', '0300'];
// Entries: a work day each, 8 hours (10 every fourth day), round the jobs.
const ENTRIES = [];
function workDay(year, n) {
  const d = new Date(Date.UTC(year, 2, 2));      // from early March
  let k = 0;
  for (;;) {
    if (d.getUTCDay() % 6 && ++k === n) return d.toISOString().slice(0, 10);
    d.setUTCDate(d.getUTCDate() + 1);
  }
}
PEOPLE.forEach(([div, name, rate, nThis, nLast], pi) => {
  const jobs = JOBS[div];
  for (let i = 1; i <= nThis; i++) {
    ENTRIES.push([div, jobs[(i + pi) % jobs.length][0], workDay(YEAR, i), name, i % 4 ? 8 : 10, rate, CODES[(i + pi) % 3], CLASSES[pi % 3]]);
  }
  for (let i = 1; i <= nLast; i++) ENTRIES.push([div, jobs[0][0], workDay(LAST, i), name, 8, rate, CODES[0], CLASSES[pi % 3]]);
});

function json(res, body, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}
function vercelCall(handler, method, headers, url) {
  return new Promise(resolve => {
    const u = new globalThis.URL(url || '/', 'http://x');
    const vreq = { method, headers, query: Object.fromEntries(u.searchParams), body: {} };
    const vres = {
      statusCode: 200, headers: {},
      setHeader(k, v) { this.headers[k] = v; },
      status(c) { this.statusCode = c; return this; },
      json(o) { resolve({ code: this.statusCode, headers: this.headers, body: o }); return this; },
      end() { resolve({ code: this.statusCode, headers: this.headers, body: null }); return this; },
    };
    Promise.resolve(handler(vreq, vres)).catch(err => resolve({ code: 500, headers: {}, body: { error: String(err.message) } }));
  });
}
const server = http.createServer((req, res) => {
  const u = new globalThis.URL(req.url, 'http://x');
  const p = decodeURIComponent(u.pathname);
  if (ROUTES[p]) {
    CALLS.push(u.search);
    if (FAIL_NEXT > 0) { FAIL_NEXT--; return json(res, { ok: false, error: 'The database is resting.' }, 500); }
    vercelCall(ROUTES[p], req.method, req.headers, req.url).then(r => {
      res.writeHead(r.code, Object.assign({ 'Content-Type': 'application/json' }, r.headers));
      res.end(r.body == null ? '' : JSON.stringify(r.body));
    });
    return;
  }
  if (p.startsWith('/api/')) return json(res, {});
  const f = path.join(ROOT, p === '/' ? 'index.html' : p);
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : f.endsWith('.css') ? 'text/css' : 'text/html; charset=utf-8' });
  res.end(fs.readFileSync(f));
});

async function cleanUp() {
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM daily_tracking WHERE company_code = $1', [CO]);
  await q('DELETE FROM users WHERE company_code = $1', [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}
async function seed() {
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Labor test', '{turf,paving,kiewit,mansio,executive}')", [CO]);
  for (const [div, list] of Object.entries(JOBS)) {
    await q('INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())', [`${CO}:${IDX[div]}`, JSON.stringify(list.map(j => j[0]))]);
    for (const [id, name, num] of list) {
      await q('INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())',
        [`${CO}:${PFX[div]}${id}`, JSON.stringify({ id, 'project-name': name, 'job-number': num, status: 'In Progress' })]);
    }
  }
  const vals = [], params = [];
  ENTRIES.forEach((e, i) => {
    const b = i * 8;
    vals.push(`($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7},$${b + 8},'${CO}','Production',NOW())`);
    params.push(...e);
  });
  await q(`INSERT INTO daily_tracking (division, project_id, date, employee, labor_hours, rate, cost_code, job_class, company_code, field_type, updated_at)
    VALUES ${vals.join(',')}`, params);
}
// The sign-in check reads the account behind the token (api/lib/auth.js).
async function signIn(username, roles) {
  const [{ id }] = await q(
    'INSERT INTO users (username, company_code, password_hash, role, division_roles) VALUES ($1, $2, $3, $4, $5) RETURNING id',
    [username, CO, 'x', 'level1', JSON.stringify(roles)]);
  const claims = { userId: id, username, companyCode: CO, companyName: 'Labor test', role: 'level1',
    divisionRoles: roles, allowedDivisions: Object.keys(roles), isPlatformAdmin: false };
  return { token: jwt.sign(claims, process.env.JWT_SECRET, { expiresIn: '1h' }), user: claims };
}
async function signedInPage(browser, who, opts) {
  const ctx = await browser.newContext(Object.assign({ viewport: { width: 1440, height: 1000 }, acceptDownloads: true }, opts || {}));
  await ctx.addInitScript(([t, u]) => {
    try {
      localStorage.setItem('fct_token', t);
      localStorage.setItem('fct_user', u);
      localStorage.setItem('fct_company_code', JSON.parse(u).companyCode);
      sessionStorage.setItem('fct_mathis_nudge_executive', '1');
    } catch { /* opaque origin */ }
  }, [who.token, JSON.stringify(who.user)]);
  const page = await ctx.newPage();
  page.errors = [];
  page.on('pageerror', e => page.errors.push(e.message));
  page.ctx = ctx;
  return page;
}
const until = (page, fn, arg, ms) => page.waitForFunction(fn, arg, { timeout: ms || 20000 });
const shot = (page, name) => (process.env.SHOTS ? page.screenshot({ path: path.join(process.env.SHOTS, name + '.png'), fullPage: true }) : null);
const rowsOf = (page, cls) => page.$$eval(`#laborView .la-main > tbody > tr.${cls}`, trs => trs.map(tr => {
  const nm = tr.children[0];
  const small = nm.querySelector('small');
  return { name: [...nm.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent).join('').trim(), small: small ? small.textContent : '',
    cells: [...tr.children].map(td => td.innerText.trim()), key: tr.getAttribute('data-key') };
}));
const fmt = (n, d) => Number(n).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });

(async () => {
  try { await pool.query('SELECT 1 FROM daily_tracking LIMIT 1'); }
  catch (err) {
    console.log(`no test Postgres at ${URL.replace(/:[^:@/]*@/, ':***@')} (${err.message.split('\n')[0]}) — skipping`);
    await pool.end();
    process.exit(0);
  }
  let browser;
  try { browser = await chromium.launch(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {}); }
  catch (err) {
    console.log(`no Chromium (${err.message.split('\n')[0]}) — skipping`);
    await pool.end();
    process.exit(0);
  }
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    await cleanUp();
    await seed();
    const exec = await signIn('labor-exec', { executive: 'level1' });
    // What the figures should be: worked out here from the entries.
    const sum = (list, f) => list.reduce((s, e) => s + f(e), 0);
    const of = (div, name, year) => ENTRIES.filter(e => e[0] === div && (!name || e[3] === name) && (!year || e[2].startsWith(year)));
    const hoursOf = list => sum(list, e => e[4]);
    const costOf = list => sum(list, e => e[4] * e[5]);

    console.log('\nExecutive → Labor');
    let page = await signedInPage(browser, exec);
    await page.goto(`${base}/executive.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('load');
    await page.waitForTimeout(300);
    ok('the page opens on the report, and Labor is not read until its tab is opened', CALLS.length === 0 && !await page.isVisible('#laborView'), CALLS);
    ok('the tab bar shows Report, Equipment and Labor',
      (await page.$$eval('#execTabs .exec-tab', bs => bs.map(b => b.textContent.trim()))).join('|') === 'Report|Equipment|Labor');
    await page.click('#execTabs [data-view="labor"]');
    await until(page, () => document.querySelector('#laborView .la-main'));
    ok('opening Labor reads all time', CALLS.length === 1 && CALLS[0] === '', CALLS);
    ok('…hides the report and its buttons, and puts #labor in the address',
      !await page.isVisible('#report') && !await page.isVisible('.action-btns') && page.url().endsWith('#labor'));

    let divs = await rowsOf(page, 'la-div');
    ok('it opens condensed: a row a division, in the report\'s order, and no employee',
      divs.map(d => d.name).join('|') === 'Turf Management|Paving|Kiewit Pinetree|Kiewit Mansio' && (await rowsOf(page, 'la-emp')).length === 0, divs.map(d => d.name));
    const turfAll = of('turf');
    ok('Turf\'s row: its hours and cost, a row a division',
      divs[0].cells[3] === fmt(hoursOf(turfAll), 1) && divs[0].cells[4] === '$' + fmt(costOf(turfAll), 2), divs[0].cells);
    ok('…its employee count and the one with most hours', /^8 employees · most hours: Sam Ortiz \(/.test(divs[0].small), divs[0].small);
    const allH = hoursOf(ENTRIES), allC = costOf(ENTRIES);
    ok('…its share of the company\'s hours', divs[0].cells[6].startsWith(fmt(hoursOf(turfAll) / allH * 100, 1) + '%'), divs[0].cells[6]);
    const foot = await page.$$eval('#laborView .la-total td', tds => tds.map(td => td.innerText.trim()));
    ok('the Company row: every division\'s hours and cost', foot[3] === fmt(allH, 1) && foot[4] === '$' + fmt(allC, 2), foot);
    const tiles = await page.$$eval('#laborView .la-tile', ts => ts.map(t => t.innerText.replace(/\s+/g, ' ').trim()));
    ok('the tiles: 14 employees (Sam once across Turf and Paving, Avery once across the two Kiewit divisions), the hours, the cost and who worked most',
      tiles.some(t => /^Employees 14 /i.test(t)) && tiles.some(t => t.toUpperCase().startsWith(`LABOR HOURS ${fmt(allH, 1)}`))
      && tiles.some(t => /^Most hours Sam Ortiz/i.test(t) && /Turf Management, Paving/.test(t)), tiles);
    await shot(page, 'labor-condensed');

    console.log('\nA division opens to its employees');
    await page.click('#laborView tr.la-div >> nth=0');
    let emps = await rowsOf(page, 'la-emp');
    const turfNames = PEOPLE.filter(p => p[0] === 'turf').map(p => p[1]);
    ok('Turf opens to its 8 employees, most hours first', emps.length === 8
      && JSON.stringify(emps.map(e => e.name)) === JSON.stringify(turfNames.slice().sort((a, b) => hoursOf(of('turf', b)) - hoursOf(of('turf', a)) || a.localeCompare(b))), emps.map(e => e.name));
    const sam = emps.find(e => e.name === 'Sam Ortiz');
    const samT = of('turf', 'Sam Ortiz');
    ok('an employee\'s row has the division tab\'s columns: avg rate, range, hours, cost, cost / hr, shares, days, last worked, jobs, top class',
      sam.cells[1] === '$40.00' && sam.cells[2] === '$40.00' && sam.cells[3] === fmt(hoursOf(samT), 1) && sam.cells[4] === '$' + fmt(costOf(samT), 2)
      && sam.cells[5] === '$40.00' && sam.cells[6].startsWith(fmt(hoursOf(samT) / hoursOf(turfAll) * 100, 1) + '%')
      && sam.cells[8] === String(new Set(samT.map(e => e[2])).size) && sam.cells[9] === samT.map(e => e[2]).sort().pop()
      && sam.cells[10] === '3' && sam.cells[11] === 'Operator', sam.cells);
    ok('one who also worked in another division says so', sam.small === 'also worked in Paving', sam.small);
    ok('Paving and Kiewit stay closed', (await rowsOf(page, 'la-div'))[1].key && (await page.$$('#laborView tr.la-emp')).length === 8);

    console.log('\nAn employee opens to their jobs, cost codes, job classes and months');
    await page.click(`#laborView tr.la-emp[data-key='${JSON.stringify(['e', 'turf', 'Sam Ortiz'])}']`);
    await until(page, () => document.querySelector('#laborView .la-detail'));
    const det = await page.$$eval('#laborView .la-detail section', ss => ss.map(s => ({ h: s.querySelector('h4').textContent,
      rows: [...s.querySelectorAll(':scope > .la-dscroll > table > tbody > tr')].map(tr => [...tr.children].map(td => td.innerText.trim())) })));
    const samJobs = JOBS.turf.map(([id, name, num]) => ({ id, name, num, list: samT.filter(e => e[1] === id) })).filter(j => j.list.length)
      .sort((a, b) => hoursOf(b.list) - hoursOf(a.list) || a.name.localeCompare(b.name));
    ok('Jobs: each job, its number, hours, cost, share and days, most hours first',
      det[0].h.startsWith('Jobs') && JSON.stringify(det[0].rows.map(r => [r[0].replace(/^▶/, ''), r[1], r[2], r[3], r[6]]))
        === JSON.stringify(samJobs.map(j => [j.name, j.num, fmt(hoursOf(j.list), 1), '$' + fmt(costOf(j.list), 2), String(new Set(j.list.map(e => e[2])).size)])),
      { got: det[0].rows, want: samJobs.map(j => j.name) });
    ok('Cost codes, Job classes and By month alongside', det.slice(1).map(s => s.h).join('|') === 'Cost codes|Job classes|By month'
      && det[3].rows.length === new Set(samT.map(e => e[2].slice(0, 7))).size && det[2].rows[0][0] === 'Operator', det.slice(1));

    const job = samJobs[0];
    const jobKey = JSON.stringify(['j', 'turf', 'Sam Ortiz', job.id]);
    const before = CALLS.length;
    await page.click(`#laborView tr.la-job[data-key='${jobKey}']`);
    await until(page, () => document.querySelector('#laborView tr.la-entries tfoot'));
    const call = CALLS[before] || '';
    ok('a job opens to the employee\'s daily entries on it, read when opened',
      CALLS.length === before + 1 && /entries=1/.test(call) && /division=turf/.test(call) && new URLSearchParams(call).get('employee') === 'Sam Ortiz'
      && new URLSearchParams(call).get('job') === job.id, CALLS.slice(before));
    const ent = await page.$$eval('#laborView tr.la-entries tbody tr', trs => trs.map(tr => [...tr.children].map(td => td.innerText.trim())));
    const entFoot = await page.$$eval('#laborView tr.la-entries tfoot td', tds => tds.map(td => td.innerText.trim()));
    ok('…a line a day, oldest first, adding up to the job\'s row', ent.length === job.list.length && ent[0][0] === job.list.map(e => e[2]).sort()[0]
      && entFoot[1] === fmt(hoursOf(job.list), 1) && entFoot[3] === '$' + fmt(costOf(job.list), 2), { ent: ent.slice(0, 3), entFoot });
    await shot(page, 'labor-employee-open');
    await page.focus(`#laborView tr.la-job[data-key='${jobKey}']`);
    await page.keyboard.press('Enter');
    ok('Enter on the job closes it again, and the focus stays on it', !await page.$('#laborView tr.la-entries')
      && await page.evaluate(k => document.activeElement && document.activeElement.getAttribute('data-key') === k, jobKey));
    await page.keyboard.press('Enter');
    await until(page, () => document.querySelector('#laborView tr.la-entries tfoot'));
    ok('…and Enter opens it, from what was read already', CALLS.length === before + 1, CALLS.slice(before));

    console.log('\nNames are text');
    const xss = emps.find(e => e.name === XSS);
    ok('a name with markup is shown as written, and nothing in it runs',
      Boolean(xss) && await page.evaluate(() => window.__xss === undefined && !document.querySelector('#laborView img')), xss);

    console.log('\nSorting and the search');
    await page.click('#laborView .la-main thead th[data-sort="name"]');
    emps = await rowsOf(page, 'la-emp');
    ok('a heading sorts the employees: Name, A to Z', JSON.stringify(emps.map(e => e.name)) === JSON.stringify(turfNames.slice().sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))), emps.map(e => e.name));
    await page.click('#laborView .la-main thead th[data-sort="name"]');
    emps = await rowsOf(page, 'la-emp');
    ok('…again, Z to A', emps[0].name === 'Sam Ortiz', emps.map(e => e.name));
    await page.click('#laborView .la-main thead th[data-sort="hours"]');
    await page.fill('#laborView .la-search', 'ortiz');
    divs = await rowsOf(page, 'la-div');
    emps = await rowsOf(page, 'la-emp');
    ok('the search opens the divisions with a match and hides the rest', divs.map(d => d.name).join('|') === 'Turf Management|Paving'
      && emps.map(e => e.name).join('|') === 'Sam Ortiz|sam  ortiz', { divs: divs.map(d => d.name), emps: emps.map(e => e.name) });
    ok('…and says how many match', /^2 of 16 employee rows match/.test(await page.innerText('#laborView .la-count')), await page.innerText('#laborView .la-count'));
    ok('…with the focus still in the search box', await page.evaluate(() => document.activeElement && document.activeElement.classList.contains('la-search')));
    await page.click('#laborView tr.la-div >> nth=1');
    ok('a division can be closed while the search runs', (await rowsOf(page, 'la-emp')).map(e => e.name).join('|') === 'Sam Ortiz');
    await page.fill('#laborView .la-search', '');
    divs = await rowsOf(page, 'la-div');
    ok('clearing it brings every division back, open as they were', divs.length === 4 && (await rowsOf(page, 'la-emp')).length === 8);
    await page.click('#laborView .la-collapse');
    ok('Close all closes them', (await rowsOf(page, 'la-emp')).length === 0 && !await page.$('#laborView .la-detail'));
    await page.click('#laborView .la-expand');
    ok('Open every division opens them all', (await rowsOf(page, 'la-emp')).length === 16);

    console.log('\nThe period');
    await page.click(`#laborView tr.la-emp[data-key='${JSON.stringify(['e', 'turf', 'Sam Ortiz'])}']`);
    await page.click(`#laborView tr.la-job[data-key='${jobKey}']`);
    await until(page, () => document.querySelector('#laborView tr.la-entries tfoot'));
    let n = CALLS.length;
    await page.selectOption('#laborView .la-period', String(LAST));
    await until(page, y => document.querySelector('#laborView .la-period-line') && document.querySelector('#laborView .la-period-line').textContent.startsWith(y), String(LAST));
    divs = await rowsOf(page, 'la-div');
    ok(`${LAST} is read when picked, and shows only its entries`, CALLS[n] === `?year=${LAST}` && divs[0].cells[3] === fmt(hoursOf(of('turf', null, String(LAST))), 1), { call: CALLS[n], cells: divs[0].cells });
    ok('…open divisions and employees stay open, and an open job is closed for the new period',
      (await rowsOf(page, 'la-emp')).length > 0 && await page.$('#laborView .la-detail') && !await page.$('#laborView tr.la-entries'));
    n = CALLS.length;
    await page.selectOption('#laborView .la-period', 'range');
    await page.fill('#laborView .la-from', `${YEAR}-04-01`);
    await page.dispatchEvent('#laborView .la-from', 'change');
    await page.fill('#laborView .la-to', `${YEAR}-03-01`);
    await page.dispatchEvent('#laborView .la-to', 'change');
    ok('a start after the end says so, and reads nothing', /start date is after the end date/.test(await page.innerText('#laborView .la-period-line'))
      && !CALLS.slice(n).some(c => /to=/.test(c)), CALLS.slice(n));
    await page.fill('#laborView .la-from', `${YEAR}-03-01`);
    await page.dispatchEvent('#laborView .la-from', 'change');
    await page.fill('#laborView .la-to', `${YEAR}-03-31`);
    await page.dispatchEvent('#laborView .la-to', 'change');
    await until(page, () => /^\d{4}-03-01 to \d{4}-03-31/.test((document.querySelector('#laborView .la-period-line') || {}).textContent || ''));
    const march = ENTRIES.filter(e => e[2] >= `${YEAR}-03-01` && e[2] <= `${YEAR}-03-31`);
    divs = await rowsOf(page, 'la-div');
    ok('a range of dates is read when picked', CALLS.slice(n).includes(`?from=${YEAR}-03-01&to=${YEAR}-03-31`)
      && divs[0].cells[3] === fmt(hoursOf(march.filter(e => e[0] === 'turf')), 1), { calls: CALLS.slice(n), cells: divs[0].cells });
    await page.selectOption('#laborView .la-period', 'all');
    await until(page, () => /^All time/.test((document.querySelector('#laborView .la-period-line') || {}).textContent || ''));

    console.log('\nDownload CSV');
    const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#laborView .la-csv')]);
    const text = fs.readFileSync(await dl.path(), 'utf8');
    const lines = text.trim().split(/\r\n/);
    ok('the file is named for the period', dl.suggestedFilename() === 'labor-analytics-all-time.csv', dl.suggestedFilename());
    ok('a line a division, employee and job, and the company', lines[0].startsWith('Level,Division,Employee,Job,Job #,Avg Rate')
      && lines.filter(l => l.startsWith('Division,')).length === 4 && lines.filter(l => l.startsWith('Employee,')).length === 16
      && lines.filter(l => l.startsWith('Job,')).length > 16 && lines[lines.length - 1].startsWith('Company,'), lines.slice(0, 4));
    ok('a name a spreadsheet would run as a formula is kept as text', text.includes(`"'=HYPERLINK(""http://x"",""y"")"`), lines.filter(l => /HYPERLINK/.test(l)));
    const samLine = lines.find(l => l.startsWith('Employee,Turf Management,Sam Ortiz,'));
    ok('…and an employee\'s line carries their figures', samLine && samLine.split(',')[8] === String(hoursOf(samT)) && samLine.split(',')[9] === String(costOf(samT)), samLine);

    console.log('\nA failed read');
    FAIL_NEXT = 1;
    await page.click('#laborView .la-reload');
    await until(page, () => document.querySelector('#laborView .la-msg.err'));
    ok('says so', /could not be read: The database is resting/.test(await page.innerText('#laborView')));
    await page.click('#laborView .la-retry');
    await until(page, () => document.querySelector('#laborView .la-main'));
    ok('…and Try again reads it again', (await rowsOf(page, 'la-div')).length === 4);

    console.log('\nPrinting');
    await page.click('#laborView .la-expand');
    await page.emulateMedia({ media: 'print' });
    ok('the tab prints without its controls, the tab bar or the report',
      await page.isVisible('#laborView .la-main') && !await page.isVisible('#laborView .la-csv') && !await page.isVisible('#laborView .la-search')
      && !await page.isVisible('#execTabs') && !await page.isVisible('#report'));
    await page.emulateMedia({ media: 'screen' });

    console.log('\nThe address');
    await page.click('#execTabs [data-view="report"]');
    ok('Report brings the report back and takes #labor off the address', await page.isVisible('#report') && !page.url().includes('#'));
    ok('no page error', page.errors.length === 0, page.errors);
    await page.ctx.close();

    page = await signedInPage(browser, exec);
    n = CALLS.length;
    await page.goto(`${base}/executive.html#labor`, { waitUntil: 'domcontentloaded' });
    await until(page, () => document.querySelector('#laborView .la-main'));
    ok('#labor in the address opens the tab straight away', await page.isVisible('#laborView') && CALLS.length === n + 1);
    await page.ctx.close();

    console.log('\nKiewit Mansio');
    page = await signedInPage(browser, exec);
    await page.goto(`${base}/executive.html#labor`, { waitUntil: 'domcontentloaded' });
    await until(page, () => document.querySelector('#laborView .la-main'));
    const manAll = of('mansio');
    const mRow = (await rowsOf(page, 'la-div')).find(d => d.name === 'Kiewit Mansio');
    ok('its row: its own hours, cost and two employees, Rae with most hours',
      Boolean(mRow) && mRow.key === JSON.stringify(['d', 'mansio']) && mRow.cells[3] === fmt(hoursOf(manAll), 1) && mRow.cells[4] === '$' + fmt(costOf(manAll), 2)
        && /^2 employees · most hours: Rae Quinn \(/.test(mRow.small), mRow);
    await page.click(`#laborView tr.la-div[data-key='${JSON.stringify(['d', 'mansio'])}']`);
    const mEmps = await rowsOf(page, 'la-emp');
    const avM = mEmps.find(e => e.key === JSON.stringify(['e', 'mansio', 'Avery Cole']));
    ok('it opens to its own employees, most hours first, and Avery\'s row says Avery also worked in Kiewit Pinetree',
      mEmps.map(e => e.name).join('|') === 'Rae Quinn|Avery Cole' && avM && avM.small === 'also worked in Kiewit Pinetree'
        && avM.cells[3] === fmt(hoursOf(of('mansio', 'Avery Cole')), 1), mEmps.map(e => [e.name, e.small, e.cells[3]]));
    await page.click(`#laborView tr.la-emp[data-key='${JSON.stringify(['e', 'mansio', 'Avery Cole'])}']`);
    await until(page, () => document.querySelector('#laborView .la-detail'));
    const k1Key = JSON.stringify(['j', 'mansio', 'Avery Cole', 'k1']);
    const avK1 = of('mansio', 'Avery Cole').filter(e => e[1] === 'k1');
    n = CALLS.length;
    await page.click(`#laborView tr.la-job[data-key='${k1Key}']`);
    await until(page, () => document.querySelector('#laborView tr.la-entries tfoot'));
    const mCall = new URLSearchParams(CALLS[n] || '');
    const mFoot = await page.$$eval('#laborView tr.la-entries tfoot td', tds => tds.map(td => td.innerText.trim()));
    ok('Avery\'s Mansio job reads Mansio\'s entries on it, not those of Pinetree\'s job of the same id',
      mCall.get('division') === 'mansio' && mCall.get('job') === 'k1' && mCall.get('employee') === 'Avery Cole'
        && (await page.$$('#laborView tr.la-entries tbody tr')).length === avK1.length && mFoot[1] === fmt(hoursOf(avK1), 1),
      { call: CALLS[n], foot: mFoot, want: avK1.length });
    ok('no page error', page.errors.length === 0, page.errors);
    await page.ctx.close();

    console.log('\nA phone');
    page = await signedInPage(browser, exec, { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    await page.goto(`${base}/executive.html#labor`, { waitUntil: 'domcontentloaded' });
    await until(page, () => document.querySelector('#laborView .la-main'));
    await page.tap('#laborView tr.la-div >> nth=0');
    await page.tap(`#laborView tr.la-emp[data-key='${JSON.stringify(['e', 'turf', 'Sam Ortiz'])}']`);
    await until(page, () => document.querySelector('#laborView .la-detail'));
    const fit = await page.evaluate(() => {
      const d = document.querySelector('#laborView .la-detail').getBoundingClientRect();
      const sc = document.querySelector('#laborView .la-scroll').getBoundingClientRect();
      return { page: document.documentElement.scrollWidth, win: window.innerWidth, left: d.left, right: d.right, scLeft: sc.left, scRight: sc.right };
    });
    ok('the page does not scroll sideways: the table scrolls in its own box', fit.page <= fit.win, fit);
    ok('an employee\'s breakdown fits the table\'s window', fit.left >= fit.scLeft - 1 && fit.right <= fit.scRight + 1, fit);
    await shot(page, 'labor-phone');
    ok('no page error on the phone', page.errors.length === 0, page.errors);
    await page.ctx.close();
  } catch (err) {
    failed++;
    console.log('  ✗ threw: ' + (err.stack || err.message));
  } finally {
    await cleanUp().catch(() => {});
    await browser.close().catch(() => {});
    server.close();
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
