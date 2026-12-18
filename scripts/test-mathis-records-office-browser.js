#!/usr/bin/env node
'use strict';
/**
 * The office pages after PR 3, G3, in a real browser: a change confirmed
 * from a Mathis card posts { kind, division, ids } on the 'fct-records'
 * channel (mathis.js), and each page that shows the record reads it again
 * through the loader it already uses, where it is showing, and never under
 * the user's hand.
 *
 *   divisions.html  'people' (division 'company'): the Team Directory, when
 *                   it is open and no row is open for editing, and Manage
 *                   System's Scheduler list when that tab is showing;
 *                   'vacation': the Vacation tab; 'auto-report': Auto Reports
 *                   (the list on its tab, else the button's flag), a company
 *                   admin's only; 'branding': the Branding tab, unless what
 *                   is typed there is not saved yet.
 *   safety.html     'safety-doc' (division 'safety'): the documents, and the
 *                   sign rate on its tab (else read on its next visit); not
 *                   while a document is open in the viewer.
 *   scheduler.html  'sched-rows' (division 'scheduler') and 'people'
 *                   ('company'): the board, as Refresh reads it; not while a
 *                   section's checklist or a booking is open.
 *   payroll.html,
 *   timesheet.html  'vacation' ('company'): the vacation balances.
 *
 * Each page lists what it reads again in FCT_RECORDS_LISTENS. Another
 * division's message, or another kind, reads nothing; while a box has the
 * focus nothing is read until it leaves.
 *
 * The loaders are counted where the page calls them: each is a top-level
 * function of the page's script, wrapped in place.
 *
 * Run: node scripts/test-mathis-records-office-browser.js
 *      (skips cleanly when playwright is not installed; PW_CHROMIUM picks the browser binary)
 */
let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
const path = require('path');
const http = require('http');
const fs   = require('fs');

const ROOT = path.resolve(__dirname, '..');
const CHROME = process.env.PW_CHROMIUM || '/opt/pw-browsers/chromium';

const server = http.createServer((req, res) => {
  if (req.url.startsWith('/_vercel/')) { res.writeHead(200, { 'Content-Type': 'text/javascript' }); return res.end(''); }
  const f = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : f.endsWith('.css') ? 'text/css' : 'text/html' });
  res.end(fs.readFileSync(f));
});
const BASE = new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + (typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 600) : '')); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, timeout = 3000) {
  const end = Date.now() + timeout;
  for (;;) {
    let v;
    try { v = await fn(); } catch { v = false; }
    if (v || Date.now() > end) return v;
    await sleep(50);
  }
}

// A stand-in API: enough for each page to boot, never a write.
function answer(p, q, m, user) {
  if (p === '/api/auth/verify') return { ok: true, user };
  if (p === '/api/employees') return { employees: [{ name: 'Sam Ortiz', phone: '555-0101', email: '', supervisor_name: '', logins: [] }], people: [] };
  if (p === '/api/vacation') return { ok: true, people: [], balances: {}, years: {}, year: Number(q.year) || 2026 };
  if (p === '/api/email/report-schedules') return { ok: true, schedules: [], groups: [], divisions: [] };
  if (p === '/api/company/branding') return { ok: true, branding: { display_name: 'Fieldline Construction', phone: '555-0100' }, canEdit: true };
  if (p === '/api/company/users') return { users: [], ok: true };
  if (p === '/api/safety-documents') return { ok: true, documents: [], count: 0, docs: [] };
  if (p === '/api/safety-signatures') return { ok: true, rows: [], people: [], documents: [] };
  if (p === '/api/scheduler/board') return { jobs: [], employees: [], equipment: [], timeOff: {}, plannedAssignments: [], truckingAssignments: {}, unreadable: [] };
  if (p === '/api/timesheet-entries') return { entries: [], ok: true };
  if (p.startsWith('/api/data/')) return m === 'GET' ? { value: null } : { ok: true };
  return {};
}

async function openPage(browser, file, user) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const errors = [];
  const gets = [];
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));
  page.on('dialog', d => d.dismiss().catch(() => {}));
  await page.addInitScript(({ user }) => {
    localStorage.setItem('fct_token', 'x.y.z');
    localStorage.setItem('fct_user', JSON.stringify(user));
    localStorage.setItem('fct_division', Object.keys(user.divisionRoles)[0]);
  }, { user });
  await page.route('**/api/**', async route => {
    const req = route.request();
    const u = new URL(req.url());
    if (req.method() === 'GET') gets.push(u.pathname + u.search);
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(answer(u.pathname, Object.fromEntries(u.searchParams), req.method(), user)) });
  });
  await page.goto((await BASE) + '/' + file);
  await page.waitForLoadState('domcontentloaded');
  await sleep(1500);
  return { page, ctx, errors, gets };
}

const post = (page, d) => page.evaluate(d => new BroadcastChannel('fct-records').postMessage(d), d);
/** Wrap top-level loaders of the page's script so each call is counted (with its first argument). */
const count = (page, names) => page.evaluate(names => {
  window.__calls = window.__calls || {};
  for (const n of names) {
    const was = window[n];
    if (typeof was !== 'function') { window.__calls[n] = null; continue; }
    window.__calls[n] = [];
    window[n] = function () { window.__calls[n].push(arguments[0] === undefined ? null : arguments[0]); return was.apply(this, arguments); };
  }
}, names);
const calls = (page, n) => page.evaluate(n => (window.__calls && window.__calls[n]) || null, n);
const reset = page => page.evaluate(() => { for (const k of Object.keys(window.__calls || {})) if (window.__calls[k]) window.__calls[k].length = 0; });
const probe = page => page.evaluate(() => {
  const i = document.createElement('input');
  i.id = '__records_probe';
  document.body.appendChild(i);
  i.focus();
});
const unprobe = page => page.evaluate(() => { const i = document.getElementById('__records_probe'); if (i) { i.blur(); i.remove(); } });

const ADMIN = { id: 1, username: 'alex.r', name: 'alex.r', role: 'admin', companyCode: 'FCT', isPlatformAdmin: false,
  divisionRoles: { turf: 'admin', paving: 'admin', timesheet: 'level1', payroll: 'level3' }, allowedDivisions: ['turf', 'paving', 'timesheet', 'payroll'] };

async function divisions(browser) {
  console.log('\n[divisions.html]');
  const { page, ctx, errors } = await openPage(browser, 'divisions.html', ADMIN);
  const listens = await page.evaluate(() => window.FCT_RECORDS_LISTENS || null);
  ok('FCT_RECORDS_LISTENS is ["people","vacation","auto-report","branding"]', JSON.stringify(listens) === '["people","vacation","auto-report","branding"]', listens);
  await count(page, ['loadDirectory', 'loadSchedulerList', 'loadVacationList', 'loadAutoReports', 'brLoad']);
  const wrapped = await page.evaluate(() => Object.entries(window.__calls).filter(([, v]) => v === null).map(([k]) => k));
  ok('(setup) the loaders are the page\'s own top-level functions', wrapped.length === 0, wrapped);

  // The Team Directory.
  await page.evaluate(() => openDirectory());
  await sleep(400);
  await reset(page);
  await post(page, { kind: 'people', division: 'company', ids: ['Sam Ortiz'] });
  ok('a people message with the Team Directory open: it is read again', await until(async () => (await calls(page, 'loadDirectory')).length === 1),
    await calls(page, 'loadDirectory'));
  await reset(page);
  await post(page, { kind: 'people', division: 'paving', ids: ['Sam Ortiz'] });
  await post(page, { kind: 'po', division: 'company', ids: ['x'] });
  await sleep(600);
  ok('  a division\'s message, or another kind: nothing is read', (await calls(page, 'loadDirectory')).length === 0, await calls(page, 'loadDirectory'));
  await page.evaluate(() => { dirEditName = 'Sam Ortiz'; });
  await post(page, { kind: 'people', division: 'company', ids: ['Sam Ortiz'] });
  await sleep(600);
  ok('  a row open for editing: not read under it', (await calls(page, 'loadDirectory')).length === 0, await calls(page, 'loadDirectory'));
  await page.evaluate(() => { dirEditName = null; document.getElementById('dirModalBackdrop').classList.remove('open'); });
  await post(page, { kind: 'people', division: 'company', ids: ['Sam Ortiz'] });
  await sleep(600);
  ok('  the directory closed: nothing is read (it reads itself when opened)', (await calls(page, 'loadDirectory')).length === 0, await calls(page, 'loadDirectory'));

  // Manage System's tabs.
  await page.click('#addUserBtn');
  await sleep(300);
  const tab = async t => { await page.evaluate(t => switchUserSubTab(t), t); await sleep(400); await reset(page); };
  await tab('scheduler');
  await post(page, { kind: 'people', division: 'company', ids: ['Sam Ortiz'] });
  ok('Manage System on its Scheduler tab: a people message reads the crew list again', await until(async () => (await calls(page, 'loadSchedulerList')).length === 1),
    await calls(page, 'loadSchedulerList'));
  await tab('vacation');
  await post(page, { kind: 'vacation', division: 'company', ids: ['5'] });
  ok('on its Vacation tab: a vacation message reads the tab again', await until(async () => (await calls(page, 'loadVacationList')).length === 1),
    await calls(page, 'loadVacationList'));
  await reset(page);
  await probe(page);
  await post(page, { kind: 'vacation', division: 'company', ids: ['5'] });
  await sleep(600);
  ok('  with the focus in a box, nothing is read', (await calls(page, 'loadVacationList')).length === 0, await calls(page, 'loadVacationList'));
  await unprobe(page);
  ok('  and once it leaves, the tab is read', await until(async () => (await calls(page, 'loadVacationList')).length === 1), await calls(page, 'loadVacationList'));
  await reset(page);
  await post(page, { kind: 'people', division: 'company', ids: ['Sam Ortiz'] });
  await sleep(600);
  ok('  a people message on the Vacation tab reads neither list', (await calls(page, 'loadSchedulerList')).length === 0
    && (await calls(page, 'loadVacationList')).length === 0);
  await tab('reports');
  await post(page, { kind: 'auto-report', division: 'company', ids: ['3'] });
  ok('on its Reports tab: an auto-report message reads Auto Reports again, quietly', await until(async () => {
    const c = await calls(page, 'loadAutoReports');
    return c.length === 1 && c[0] && c[0].quiet === true && !c[0].flagsOnly;
  }), await calls(page, 'loadAutoReports'));
  await tab('vacation');
  await post(page, { kind: 'auto-report', division: 'company', ids: ['3'] });
  ok('  on another tab: only the flag on the Manage System button', await until(async () => {
    const c = await calls(page, 'loadAutoReports');
    return c.length === 1 && c[0] && c[0].flagsOnly === true;
  }), await calls(page, 'loadAutoReports'));
  await tab('branding');
  await post(page, { kind: 'branding', division: 'company', ids: [] });
  ok('on its Branding tab: a branding message reads the branding again', await until(async () => (await calls(page, 'brLoad')).length === 1), await calls(page, 'brLoad'));
  await until(() => page.evaluate(() => document.getElementById('br-footer') && !document.getElementById('br-footer').disabled), 2000);
  await page.click('#br-footer');
  await page.keyboard.type(' (draft)');
  await page.evaluate(() => document.activeElement.blur());
  await reset(page);
  await post(page, { kind: 'branding', division: 'company', ids: [] });
  await sleep(700);
  ok('  with something typed there and not saved: not read over it', (await calls(page, 'brLoad')).length === 0, await calls(page, 'brLoad'));
  ok('no page errors', !errors.length, errors);
  await ctx.close();

  // A login that is no company admin: the Auto Reports are not read for it.
  const lvl = Object.assign({}, ADMIN, { role: 'level3', divisionRoles: { paving: 'level3', timesheet: 'level1' }, allowedDivisions: ['paving', 'timesheet'] });
  const o = await openPage(browser, 'divisions.html', lvl);
  await count(o.page, ['loadAutoReports']);
  await post(o.page, { kind: 'auto-report', division: 'company', ids: ['3'] });
  await sleep(700);
  ok('a login that is not a company admin: an auto-report message reads nothing', ((await calls(o.page, 'loadAutoReports')) || []).length === 0, await calls(o.page, 'loadAutoReports'));
  await o.ctx.close();
}

async function safety(browser) {
  console.log('\n[safety.html]');
  const u = Object.assign({}, ADMIN, { divisionRoles: { safety: 'admin' }, allowedDivisions: ['safety'] });
  const { page, ctx, errors } = await openPage(browser, 'safety.html', u);
  const listens = await page.evaluate(() => window.FCT_RECORDS_LISTENS || null);
  ok('FCT_RECORDS_LISTENS is ["safety-doc"]', JSON.stringify(listens) === '["safety-doc"]', listens);
  await count(page, ['loadDocs', 'loadRate']);
  await post(page, { kind: 'safety-doc', division: 'safety', ids: ['sd-ladder'] });
  ok('a safety-doc message: the documents are read again', await until(async () => (await calls(page, 'loadDocs')).length === 1), await calls(page, 'loadDocs'));
  ok('  the sign rate is not read off its tab, only marked to be read', (await calls(page, 'loadRate')).length === 0
    && await page.evaluate(() => state.rate === null), await calls(page, 'loadRate'));
  await reset(page);
  await post(page, { kind: 'safety-doc', division: 'company', ids: ['sd-ladder'] });
  await post(page, { kind: 'people', division: 'safety', ids: ['x'] });
  await sleep(600);
  ok('  another division or kind: nothing', (await calls(page, 'loadDocs')).length === 0, await calls(page, 'loadDocs'));
  await page.evaluate(() => document.getElementById('viewer').classList.add('open'));
  await post(page, { kind: 'safety-doc', division: 'safety', ids: ['sd-ladder'] });
  await sleep(1300);
  ok('  a document open in the viewer: nothing is read under it', (await calls(page, 'loadDocs')).length === 0, await calls(page, 'loadDocs'));
  await page.evaluate(() => document.getElementById('viewer').classList.remove('open'));
  ok('  and once it closes, the documents are read', await until(async () => (await calls(page, 'loadDocs')).length === 1, 3000), await calls(page, 'loadDocs'));
  await page.evaluate(() => { state.tab = 'rate'; state.rateLoading = false; });
  await reset(page);
  await post(page, { kind: 'safety-doc', division: 'safety', ids: ['sd-ladder'] });
  ok('on the sign rate\'s tab: the rate is read again too', await until(async () => (await calls(page, 'loadRate')).length === 1), await calls(page, 'loadRate'));
  ok('no page errors', !errors.length, errors);
  await ctx.close();
}

async function scheduler(browser) {
  console.log('\n[scheduler.html]');
  const u = Object.assign({}, ADMIN, { divisionRoles: { scheduler: 'admin' }, allowedDivisions: ['scheduler'] });
  const { page, ctx, errors } = await openPage(browser, 'scheduler.html', u);
  const listens = await page.evaluate(() => window.FCT_RECORDS_LISTENS || null);
  ok('FCT_RECORDS_LISTENS is ["sched-rows","people"]', JSON.stringify(listens) === '["sched-rows","people"]', listens);
  await count(page, ['refreshData', 'flushSaves']);
  await post(page, { kind: 'sched-rows', division: 'scheduler', ids: ['paving::hv'] });
  ok('a sched-rows message: the board is read again', await until(async () => (await calls(page, 'refreshData')).length === 1), await calls(page, 'refreshData'));
  await reset(page);
  await post(page, { kind: 'people', division: 'company', ids: ['Sam Ortiz'] });
  ok('a people message (the crew list): the board is read again', await until(async () => (await calls(page, 'refreshData')).length === 1), await calls(page, 'refreshData'));
  await reset(page);
  await post(page, { kind: 'sched-rows', division: 'paving', ids: ['paving::hv'] });
  await post(page, { kind: 'people', division: 'scheduler', ids: ['x'] });
  await sleep(600);
  ok('  another division: nothing', (await calls(page, 'refreshData')).length === 0, await calls(page, 'refreshData'));
  await page.evaluate(() => { _rowPick = { division: 'paving' }; });
  await post(page, { kind: 'sched-rows', division: 'scheduler', ids: ['paving::hv'] });
  await sleep(1300);
  ok('  a section\'s checklist open: nothing is read under it', (await calls(page, 'refreshData')).length === 0, await calls(page, 'refreshData'));
  await page.evaluate(() => { _rowPick = null; });
  ok('  and once it closes, the board is read', await until(async () => (await calls(page, 'refreshData')).length === 1, 3000), await calls(page, 'refreshData'));
  await reset(page);
  await page.evaluate(() => { _dirtyAssign = true; });
  await post(page, { kind: 'sched-rows', division: 'scheduler', ids: ['paving::hv'] });
  ok('  with unsaved bookings: they are saved first, then the board is read', await until(async () => (await calls(page, 'flushSaves')).length === 1
    && (await calls(page, 'refreshData')).length === 1), [await calls(page, 'flushSaves'), await calls(page, 'refreshData')]);
  await page.evaluate(() => { _dirtyAssign = false; });
  ok('no page errors', !errors.length, errors);
  await ctx.close();
}

async function vacationPages(browser) {
  for (const [file, roles] of [['payroll.html', { payroll: 'level3', timesheet: 'level1' }], ['timesheet.html', { timesheet: 'level1' }]]) {
    console.log(`\n[${file}]`);
    const u = Object.assign({}, ADMIN, { role: 'level1', divisionRoles: roles, allowedDivisions: Object.keys(roles) });
    const { page, ctx, errors } = await openPage(browser, file, u);
    const listens = await page.evaluate(() => window.FCT_RECORDS_LISTENS || null);
    ok('FCT_RECORDS_LISTENS includes "vacation"', Array.isArray(listens) && listens.includes('vacation'), listens);
    await count(page, ['refreshVacation']);
    await post(page, { kind: 'vacation', division: 'company', ids: ['5'] });
    ok('a vacation message: the balances are read again', await until(async () => (await calls(page, 'refreshVacation')).length === 1), await calls(page, 'refreshVacation'));
    await reset(page);
    await post(page, { kind: 'vacation', division: 'paving', ids: ['5'] });
    await post(page, { kind: 'people', division: 'company', ids: ['5'] });
    await sleep(600);
    ok('  another division or kind: nothing', (await calls(page, 'refreshVacation')).length === 0, await calls(page, 'refreshVacation'));
    await probe(page);
    await post(page, { kind: 'vacation', division: 'company', ids: ['5'] });
    await sleep(600);
    ok('  with the focus in a box, nothing is read', (await calls(page, 'refreshVacation')).length === 0, await calls(page, 'refreshVacation'));
    await unprobe(page);
    ok('  and once it leaves, the balances are read', await until(async () => (await calls(page, 'refreshVacation')).length === 1), await calls(page, 'refreshVacation'));
    ok('no page errors', !errors.length, errors);
    await ctx.close();
  }
}

(async () => {
  const browser = await chromium.launch({ executablePath: CHROME });
  try {
    await divisions(browser);
    await safety(browser);
    await scheduler(browser);
    await vacationPages(browser);
  } catch (err) {
    failed++;
    console.log('  ✗ threw: ' + (err && err.stack || err));
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
