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
 *   timesheet.html  'timesheet' (G4, division 'timesheet' or 'payroll'): the
 *                   list of entries, through loadEntries; not while the form
 *                   is saving.
 *   payroll.html    'timesheet' (G4, division 'payroll' or 'timesheet'): the
 *                   grid, through applyFilters; not while an edit, split or
 *                   bulk window is open.
 *
 *   coding.html     'timesheet' (G4, division 'payroll'): the crew's days,
 *                   through load(); not while a day is open on the sheet.
 *
 * And the two pages' saves of an entry: the Timesheet's form, Payroll's Edit
 * and its drive apply send the entry's updated_at as they read it
 * (expectUpdatedAt), and say so when the server answers 409 'changed'; a card
 * that changes the entry open in the form or the Edit window is said there.
 * The Coding sheet's Save sends the day's updated_at too, and a day a card
 * changed while it was open on the sheet is not saved over until reopened.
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

async function timesheetPages(browser) {
  // G4: an entry changed from a card. Each page reads its own list again.
  for (const [file, roles, loader] of [['timesheet.html', { timesheet: 'level1' }, 'loadEntries'],
    ['payroll.html', { payroll: 'level3', timesheet: 'level1' }, 'applyFilters']]) {
    console.log(`\n[${file}: timesheet entries]`);
    const u = Object.assign({}, ADMIN, { role: 'level1', divisionRoles: roles, allowedDivisions: Object.keys(roles) });
    const { page, ctx, errors } = await openPage(browser, file, u);
    const listens = await page.evaluate(() => window.FCT_RECORDS_LISTENS || null);
    ok('FCT_RECORDS_LISTENS includes "timesheet" (and still "vacation")', Array.isArray(listens) && listens.includes('timesheet') && listens.includes('vacation'), listens);
    await count(page, [loader]);
    const n = async () => ((await calls(page, loader)) || []).length;
    await post(page, { kind: 'timesheet', division: file === 'payroll.html' ? 'payroll' : 'timesheet', ids: ['5'] });
    ok(`an entry's message: ${loader} reads the list again`, await until(async () => (await n()) === 1), await calls(page, loader));
    await post(page, { kind: 'timesheet', division: file === 'payroll.html' ? 'timesheet' : 'payroll', ids: ['5'] });
    ok('  the other side\'s message too (one\'s own entry changed by payroll, or payroll\'s by its owner)', await until(async () => (await n()) === 2), await calls(page, loader));
    await reset(page);
    await post(page, { kind: 'timesheet', division: 'paving', ids: ['5'] });
    await post(page, { kind: 'vacation', division: 'company', ids: ['5'] });
    await post(page, { kind: 'people', division: 'company', ids: ['5'] });
    await sleep(600);
    ok('  another division or kind: the list is not read', (await n()) === 0, await calls(page, loader));
    await probe(page);
    await post(page, { kind: 'timesheet', division: 'payroll', ids: ['5'] });
    await sleep(600);
    ok('  with the focus in a box, nothing is read', (await n()) === 0, await calls(page, loader));
    await unprobe(page);
    ok('  and once it leaves, the list is read', await until(async () => (await n()) === 1), await calls(page, loader));
    await reset(page);
    if (file === 'timesheet.html') {
      await page.evaluate('formWriting = true');
      await post(page, { kind: 'timesheet', division: 'timesheet', ids: ['5'] });
      await sleep(800);
      ok('  while the form is saving, nothing is read', (await n()) === 0, await calls(page, loader));
      await page.evaluate('formWriting = false');
      ok('  and once it has saved, the list is read', await until(async () => (await n()) === 1, 4000), await calls(page, loader));
    } else {
      await page.evaluate(() => document.getElementById('editBackdrop').classList.add('open'));
      await post(page, { kind: 'timesheet', division: 'payroll', ids: ['5'] });
      await sleep(800);
      ok('  while an edit window is open, nothing is read', (await n()) === 0, await calls(page, loader));
      await page.evaluate(() => document.getElementById('editBackdrop').classList.remove('open'));
      ok('  and once it closes, the grid is read', await until(async () => (await n()) === 1, 4000), await calls(page, loader));
    }
    ok('no page errors', !errors.length, errors);
    await ctx.close();
  }
}

// ── A form open while a card changes its entry ──────────────────────────────
// The pages send the entry's updated_at as expectUpdatedAt on every save, so
// the server refuses (409 'changed') a copy read before a change made
// somewhere else instead of writing it back over the change; and when a card
// changes the entry open in the form or the Edit window, the page says so.
const READ_AT = '2026-12-15T14:00:00.123Z';
async function openWith(browser, file, user, routes) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const errors = [];
  const puts = [];
  const dialogs = [];
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));
  page.on('dialog', d => { dialogs.push(d.message()); (d.type() === 'confirm' ? d.accept() : d.dismiss()).catch(() => {}); });
  await page.addInitScript(({ user }) => {
    localStorage.setItem('fct_token', 'x.y.z');
    localStorage.setItem('fct_user', JSON.stringify(user));
    localStorage.setItem('fct_division', Object.keys(user.divisionRoles)[0]);
  }, { user });
  await page.route('**/api/**', async route => {
    const req = route.request();
    const u = new URL(req.url());
    const q = Object.fromEntries(u.searchParams);
    if (req.method() === 'PUT' && u.pathname === '/api/timesheet-entries') {
      const body = JSON.parse(req.postData() || '{}');
      puts.push({ id: q.id, body });
      const saved = routes(u.pathname, q, 'PUT', body);
      if (saved !== undefined) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(saved) });
      return route.fulfill({ status: 409, contentType: 'application/json',
        body: JSON.stringify({ error: 'changed', message: 'This entry changed since it was read. Nothing was saved.', entry: Object.assign({ id: q.id }, body) }) });
    }
    const own = routes(u.pathname, q, req.method());
    const out = own !== undefined ? own : answer(u.pathname, q, req.method(), user);
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(out) });
  });
  await page.goto((await BASE) + '/' + file);
  await page.waitForLoadState('domcontentloaded');
  await sleep(1500);
  return { page, ctx, errors, puts, dialogs };
}
const SUPS = { supervisors: [{ id: 7, name: 'lee.c' }] };

async function staleSaves(browser) {
  console.log('\n[timesheet.html: a draft open in the form]');
  const draft = { id: '41', user_id: 1, username: 'alex.r', entry_type: 'time_off', status: 'draft', work_date: '2026-12-15',
    time_off_type: 'sick', time_off_hours: 8, supervisor_id: 7, supervisor_name: 'lee.c', notes: '', updated_at: READ_AT };
  const u = Object.assign({}, ADMIN, { role: 'level1', divisionRoles: { timesheet: 'level1' }, allowedDivisions: ['timesheet'] });
  const t = await openWith(browser, 'timesheet.html', u, (p, q, m) => {
    if (m === 'PUT') return undefined;
    if (p === '/api/timesheet-entries') return { ok: true, entries: q.status === 'draft' ? [draft] : [] };
    if (p === '/api/timesheet-supervisors') return SUPS;
    return undefined;
  });
  await t.page.evaluate(() => editEntry('41'));
  await sleep(300);
  await t.page.evaluate(() => { document.getElementById('formMsg').textContent = ''; });
  await post(t.page, { kind: 'timesheet', division: 'timesheet', ids: ['99'] });
  await sleep(400);
  ok('another entry\'s message: the form says nothing', !(await t.page.evaluate(() => document.getElementById('formMsg').textContent)));
  await post(t.page, { kind: 'timesheet', division: 'timesheet', ids: ['41'] });
  ok('a card changed the draft open in the form: the form says so', await until(() => t.page.evaluate(() =>
    /changed from Mathis since you opened it/.test(document.getElementById('formMsg').textContent))), await t.page.evaluate(() => document.getElementById('formMsg').textContent));
  await t.page.evaluate(() => saveDraft());
  const put = t.puts[0];
  ok('Save Draft sends the draft\'s updated_at as it was read (expectUpdatedAt)', put && put.id === '41' && put.body.expectUpdatedAt === READ_AT, t.puts);
  const fm = await t.page.evaluate(() => document.getElementById('formMsg').textContent);
  ok('  answered 409 "changed": the form says the draft changed elsewhere and nothing more was saved', /changed somewhere else/.test(fm) && /Nothing more was saved/.test(fm)
    && !/Saved/.test(fm.replace('Nothing more was saved', '')), fm);
  ok('no page errors', !t.errors.length, t.errors);
  await t.ctx.close();

  console.log('\n[timesheet.html: a split day saved, the break moving between its jobs]');
  // Saving job 1 with the break takes it off job 2 (the handler's
  // releaseSiblingLunch): the answer names job 2's row as released, with its
  // updated_at before and after. The form's next PUT, job 2's, carries the new
  // one, so the form's own save is never refused by its own first write; a
  // row someone else changed first (its "before" is not what the form read)
  // keeps the time the form read, and is refused.
  const AT = { a1: '2026-12-15T14:00:00.100Z', a2: '2026-12-15T15:00:00.100Z', b1: '2026-12-15T14:00:00.200Z', b2: '2026-12-15T15:00:00.200Z' };
  const s2 = await openWith(browser, 'timesheet.html', u, (pth, q, m) => {
    if (m === 'PUT' && q.id === '61') return { ok: true, entry: { id: '61', updated_at: AT.a2 }, released: [{ id: '62', was: s2was, updated_at: AT.b2 }] };
    if (m === 'PUT' && q.id === '62') return { ok: true, entry: { id: '62', updated_at: '2026-12-15T15:00:01.000Z' } };
    if (pth === '/api/timesheet-entries') return { ok: true, entries: [] };
    return undefined;
  });
  let s2was = AT.b1;
  const twice = () => s2.page.evaluate(async ({ AT }) => {
    editingIds = { 0: '61', 1: '62' };
    editingAt = { 61: AT.a1, 62: AT.b1 };
    await writeEntry({ entry_type: 'daily', lunch_break: true }, 0);
    await writeEntry({ entry_type: 'daily', lunch_break: false }, 1);
  }, { AT });
  await twice();
  ok('job 2\'s PUT carries the time job 1\'s write left it at', s2.puts.length === 2 && s2.puts[0].body.expectUpdatedAt === AT.a1
    && s2.puts[1].id === '62' && s2.puts[1].body.expectUpdatedAt === AT.b2, s2.puts);
  s2.puts.length = 0;
  s2was = '2026-12-15T14:30:00.000Z';
  await twice();
  ok('  job 2 changed elsewhere before that: its PUT keeps the time the form read (and is refused)', s2.puts.length === 2
    && s2.puts[1].body.expectUpdatedAt === AT.b1, s2.puts);
  ok('no page errors', !s2.errors.length, s2.errors);
  await s2.ctx.close();

  console.log('\n[payroll.html: an entry open in Edit, and a drive applied]');
  const filedOff = { id: '52', user_id: 3, username: 'casey.r', entry_type: 'time_off', status: 'submitted', work_date: '2026-12-14',
    time_off_type: 'sick', time_off_hours: 8, supervisor_id: 7, supervisor_name: 'lee.c', notes: '', updated_at: READ_AT };
  const coded = { id: '53', user_id: 3, username: 'casey.r', entry_type: 'daily', status: 'submitted', work_date: '2026-12-11', division: 'paving',
    job_id: 'oak', job_label: 'Oak Street Resurface', start_time: '07:00', end_time: '15:30', lunch_break: true, operated_equipment: false,
    computed_hours: 8, travel_hours: 0, travel_to_site_hours: 0, travel_to_shop_hours: 0, supervisor_id: 7, supervisor_name: 'lee.c', notes: '',
    coded_source: 'precode', proposed_split: [{ cost_code: '02-100', sub_code: 'A', labor_hours: 9 }], proposed_travel_hours: 1, coded_for_hours: 9,
    coded_by_name: 'lee.c', updated_at: READ_AT };
  const pu = Object.assign({}, ADMIN, { role: 'level1', divisionRoles: { payroll: 'level3', timesheet: 'level1' }, allowedDivisions: ['payroll', 'timesheet'] });
  const p = await openWith(browser, 'payroll.html', pu, pth => (pth === '/api/timesheet-supervisors' ? SUPS : undefined));
  await p.page.evaluate(`allEntries = ${JSON.stringify([filedOff, coded])}; filtered = allEntries.slice();`);
  await p.page.evaluate(() => openEdit('52'));
  await sleep(400);
  await p.page.evaluate(() => { document.getElementById('editMsg').textContent = ''; });
  await post(p.page, { kind: 'timesheet', division: 'payroll', ids: ['99'] });
  await sleep(400);
  ok('another entry\'s message: the Edit window says nothing', !(await p.page.evaluate(() => document.getElementById('editMsg').textContent)));
  await post(p.page, { kind: 'timesheet', division: 'payroll', ids: ['52'] });
  ok('a card changed the entry open in Edit: the window says so', await until(() => p.page.evaluate(() =>
    /changed from Mathis since this window opened/.test(document.getElementById('editMsg').textContent))), await p.page.evaluate(() => document.getElementById('editMsg').textContent));
  await p.page.evaluate(() => saveEdit());
  const ep = p.puts.find(x => x.id === '52');
  ok('Edit\'s Save sends the entry\'s updated_at as it was read', ep && ep.body.expectUpdatedAt === READ_AT, p.puts);
  const em = await p.page.evaluate(() => document.getElementById('editMsg').textContent);
  ok('  answered 409 "changed": the window says so, nothing saved, and stays open', /changed somewhere else/.test(em) && /Nothing was saved/.test(em)
    && await p.page.evaluate(() => document.getElementById('editBackdrop').classList.contains('open')), em);
  await p.page.evaluate(() => closeEdit());
  await sleep(300);
  // (The 409 read the grid again; the stand-in API's grid is empty.)
  await p.page.evaluate(`allEntries = ${JSON.stringify([filedOff, coded])}; filtered = allEntries.slice();`);
  await p.page.evaluate(() => applyProposedTravel('53'));
  const tp = p.puts.find(x => x.id === '53');
  ok('applying a coder\'s drive (a PUT built from the grid\'s copy) sends that copy\'s updated_at', tp && tp.body.expectUpdatedAt === READ_AT
    && Number(tp.body.travel_to_site_hours) === 1, p.puts);
  ok('  answered 409 "changed": it says so, nothing applied', p.dialogs.some(m => /changed somewhere else/.test(m) && /Nothing was applied/.test(m)), p.dialogs);
  ok('no page errors', !p.errors.length, p.errors);
  await p.ctx.close();
}

// coding.html (G4): the coder's list of his crew's days, read again on a
// 'timesheet' ('payroll') message when no day is open on the sheet and no box
// has the focus; a day open on the sheet that a card changed says so and its
// Save is refused until it is opened again; and the sheet's Save sends the
// day's updated_at as it read it (expectUpdatedAt), so a day changed since is
// answered 409 and keeps that change.
async function codingSheet(browser) {
  console.log('\n[coding.html: the crew\'s days, and a day open on the sheet]');
  const day = { id: '71', user_id: 3, username: 'casey.r', entry_type: 'daily', status: 'submitted', work_date: '2026-12-15', division: 'paving',
    job_id: 'oak', job_label: 'Oak Street Resurface', start_time: '07:00', end_time: '15:30', lunch_break: true, operated_equipment: false,
    computed_hours: 8, travel_hours: 0, travel_to_site_hours: 0, travel_to_shop_hours: 0, supervisor_id: 7, supervisor_name: 'lee.c', notes: '',
    coded_source: 'precode', proposed_split: [{ cost_code: '02-100', sub_code: 'A', labor_hours: 8 }], coded_for_hours: 8, coded_by_name: 'lee.c',
    names_me: true, updated_at: READ_AT };
  const u = Object.assign({}, ADMIN, { username: 'lee.c', name: 'lee.c', role: 'level1', divisionRoles: { payroll: 'level2' }, allowedDivisions: ['payroll'] });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const errors = [];
  const posts = [];
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));
  page.on('dialog', d => d.dismiss().catch(() => {}));
  await page.addInitScript(({ user }) => {
    localStorage.setItem('fct_token', 'x.y.z');
    localStorage.setItem('fct_user', JSON.stringify(user));
  }, { user: u });
  await page.route('**/api/**', async route => {
    const req = route.request();
    const url = new URL(req.url());
    const q = Object.fromEntries(url.searchParams);
    const json = (status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (req.method() === 'POST' && url.pathname === '/api/timesheet-entries' && q.action === 'precode') {
      posts.push({ id: q.id, body: JSON.parse(req.postData() || '{}') });
      return json(409, { error: 'This day changed since you opened it. Your codes were not saved: close it and open it again.' });
    }
    if (url.pathname === '/api/timesheet-entries' && q.action === 'send_targets') return json(200, { targets: [{ id: 9, name: 'pat.a' }] });
    if (url.pathname === '/api/timesheet-entries') return json(200, { entries: q.scope === 'crew' ? [day] : [] });
    if (url.pathname === '/api/timesheet-job-costcodes') return json(200, { cost_codes: [{ cost_code: '02-100', sub_codes: ['A'] }] });
    if (url.pathname === '/api/equipment') return json(200, { equipment: [] });
    if (url.pathname === '/api/timesheet-supervisors') return json(200, SUPS);
    return json(200, {});
  });
  await page.goto((await BASE) + '/coding.html');
  await page.waitForLoadState('domcontentloaded');
  await sleep(1500);
  await count(page, ['load']);
  const n = async () => (await calls(page, 'load') || []).length;
  await post(page, { kind: 'timesheet', division: 'payroll', ids: ['71'] });
  ok('a payroll timesheet message: the list is read again (load)', await until(async () => (await n()) === 1), await calls(page, 'load'));
  await sleep(300);
  await reset(page);
  await post(page, { kind: 'timesheet', division: 'timesheet', ids: ['71'] });
  await post(page, { kind: 'fuel', division: 'payroll', ids: ['71'] });
  await sleep(600);
  ok('  the Timesheet\'s own message, or another kind: nothing is read', (await n()) === 0, await calls(page, 'load'));
  await probe(page);
  await post(page, { kind: 'timesheet', division: 'payroll', ids: ['71'] });
  await sleep(600);
  ok('  with the focus in a box, nothing is read', (await n()) === 0, await calls(page, 'load'));
  await unprobe(page);
  ok('  and once it leaves, the list is read', await until(async () => (await n()) === 1), await calls(page, 'load'));
  await sleep(300);

  await page.evaluate(() => openSheet('71'));
  await until(() => page.evaluate(() => Boolean(sheet && sheet.codesState !== 'loading')));
  await reset(page);
  await post(page, { kind: 'timesheet', division: 'payroll', ids: ['99'] });
  await sleep(600);
  const msgOf = () => page.evaluate(() => (document.getElementById('sheetMsg') || {}).textContent || '');
  ok('a day open on the sheet: another day\'s message says nothing there, and nothing is read under it', !(await msgOf()) && (await n()) === 0,
    [await msgOf(), await calls(page, 'load')]);
  await post(page, { kind: 'timesheet', division: 'payroll', ids: ['71'] });
  ok('a card changed the day open on the sheet: the sheet says so', await until(async () => /changed from Mathis since you opened it/.test(await msgOf())), await msgOf());
  ok('  its Save is off', await page.evaluate(() => document.getElementById('saveBtn').disabled));
  await page.evaluate(() => saveCoding());
  await sleep(400);
  ok('  and Save, called anyway, sends nothing and keeps saying why', posts.length === 0 && /changed from Mathis/.test(await msgOf()), [posts, await msgOf()]);
  ok('  the list is not read while the sheet is open', (await n()) === 0, await calls(page, 'load'));
  await page.evaluate(() => closeSheet());
  ok('  closed: the list is read', await until(async () => (await n()) === 1, 4000), await calls(page, 'load'));
  await sleep(300);

  await page.evaluate(() => openSheet('71'));
  await until(() => page.evaluate(() => Boolean(sheet && sheet.codesState !== 'loading')));
  ok('opened again: not marked changed, Save on', !(await page.evaluate(() => sheet.stale)) && !(await page.evaluate(() => document.getElementById('saveBtn').disabled)),
    [await page.evaluate(() => sheet.stale), await msgOf()]);
  await page.evaluate(() => saveCoding());
  await until(() => posts.length === 1);
  ok('  Save sends the day\'s updated_at as the sheet read it (expectUpdatedAt)', posts.length === 1 && posts[0].id === '71' && posts[0].body.expectUpdatedAt === READ_AT
    && Array.isArray(posts[0].body.split) && posts[0].body.split.length === 1, posts);
  ok('  answered 409: the sheet says so and stays open', await until(async () => /changed since you opened it/.test(await msgOf()))
    && await page.evaluate(() => Boolean(sheet)), await msgOf());
  ok('no page errors', !errors.length, errors);
  await ctx.close();
}

// A day changed where this browser heard nothing of it (a card confirmed on
// another device, another coder, payroll): the sheet's Save is answered 409,
// and closed and opened again the sheet is the day as it is now, its Save
// sending that copy's updated_at, never the refused one again. The same when
// a card's change is heard here and the day is closed and opened again at
// once. The stand-in server compares expectUpdatedAt as the handler does.
async function codingSheetReopened(browser) {
  console.log('\n[coding.html: a day changed since the sheet opened, opened again]');
  const AT2 = '2026-12-16T11:00:00.222Z';
  const AT3 = '2026-12-16T12:00:00.333Z';
  let cur = { id: '71', user_id: 3, username: 'casey.r', entry_type: 'daily', status: 'submitted', work_date: '2026-12-15', division: 'paving',
    job_id: 'oak', job_label: 'Oak Street Resurface', start_time: '07:00', end_time: '15:30', lunch_break: true, operated_equipment: false,
    computed_hours: 8, travel_hours: 0, travel_to_site_hours: 0, travel_to_shop_hours: 0, supervisor_id: 7, supervisor_name: 'lee.c', notes: '',
    coded_source: 'precode', proposed_split: [{ cost_code: '02-100', sub_code: 'A', labor_hours: 8 }], coded_for_hours: 8, coded_by_name: 'lee.c',
    names_me: true, updated_at: READ_AT };
  const changeTo = (at, code, sub) => { cur = Object.assign({}, cur, { updated_at: at, proposed_split: [{ cost_code: code, sub_code: sub, labor_hours: 8 }] }); };
  const u = Object.assign({}, ADMIN, { username: 'lee.c', name: 'lee.c', role: 'level1', divisionRoles: { payroll: 'level2' }, allowedDivisions: ['payroll'] });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const errors = [];
  const posts = [];
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));
  page.on('dialog', d => d.dismiss().catch(() => {}));
  await page.addInitScript(({ user }) => {
    localStorage.setItem('fct_token', 'x.y.z');
    localStorage.setItem('fct_user', JSON.stringify(user));
  }, { user: u });
  let n = 0;
  await page.route('**/api/**', async route => {
    const req = route.request();
    const url = new URL(req.url());
    const q = Object.fromEntries(url.searchParams);
    const json = (status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (req.method() === 'POST' && url.pathname === '/api/timesheet-entries' && q.action === 'precode') {
      const body = JSON.parse(req.postData() || '{}');
      posts.push({ id: q.id, body });
      if (body.expectUpdatedAt && Date.parse(body.expectUpdatedAt) !== Date.parse(cur.updated_at)) {
        return json(409, { error: 'This day changed since you opened it. Your codes were not saved: close it and open it again.' });
      }
      cur = Object.assign({}, cur, { proposed_split: body.split, updated_at: `2026-12-17T08:00:00.${String(++n).padStart(3, '0')}Z` });
      return json(200, { ok: true, entry: cur });
    }
    if (url.pathname === '/api/timesheet-entries' && q.action === 'send_targets') return json(200, { targets: [{ id: 9, name: 'pat.a' }] });
    if (url.pathname === '/api/timesheet-entries') return json(200, { entries: q.scope === 'crew' ? [cur] : [] });
    if (url.pathname === '/api/timesheet-job-costcodes') return json(200, { cost_codes: ['02-100', '03-200', '04-300'].map(c => ({ cost_code: c, sub_codes: ['A', 'B', 'C'] })) });
    if (url.pathname === '/api/equipment') return json(200, { equipment: [] });
    if (url.pathname === '/api/timesheet-supervisors') return json(200, SUPS);
    return json(200, {});
  });
  await page.goto((await BASE) + '/coding.html');
  await page.waitForLoadState('domcontentloaded');
  await sleep(1500);
  const ready = () => until(() => page.evaluate(() => Boolean(sheet && sheet.codesState !== 'loading')), 4000);
  const seen = () => page.evaluate(() => ({ at: sheet && sheet.entry.updated_at, rows: sheet ? sheet.rows.map(r => `${r.cost_code}/${r.sub_code}`) : null,
    saveOff: Boolean((document.getElementById('saveBtn') || {}).disabled), stale: Boolean(sheet && sheet.stale) }));
  const msgOf = () => page.evaluate(() => (document.getElementById('sheetMsg') || {}).textContent || '');

  await page.evaluate(() => openSheet('71'));
  await ready();
  changeTo(AT2, '03-200', 'B');
  await page.evaluate(() => saveCoding());
  await until(() => posts.length === 1);
  ok('changed on another device: Save is answered 409, and the sheet says so', posts.length === 1 && posts[0].body.expectUpdatedAt === READ_AT
    && await until(async () => /changed since you opened it/.test(await msgOf())), [posts, await msgOf()]);
  await page.evaluate(() => { closeSheet(); openSheet('71'); });
  await ready();
  const s1 = await seen();
  ok('  closed and opened again at once: the day as it is now (its time and its codes)', s1.at === AT2 && JSON.stringify(s1.rows) === '["03-200/B"]' && !s1.saveOff, s1);
  await page.evaluate(() => saveCoding());
  await until(() => posts.length === 2);
  ok('  its Save sends that copy\'s time, and lands', posts.length === 2 && posts[1].body.expectUpdatedAt === AT2
    && await until(() => page.evaluate(() => !sheet)), posts[1] && posts[1].body);

  await page.evaluate(() => openSheet('71'));
  await ready();
  changeTo(AT3, '04-300', 'C');
  await post(page, { kind: 'timesheet', division: 'payroll', ids: ['71'] });
  ok('a card\'s change heard while the day is open: the sheet says so', await until(async () => /changed from Mathis since you opened it/.test(await msgOf())), await msgOf());
  await page.evaluate(() => { closeSheet(); openSheet('71'); });
  await ready();
  const s2 = await seen();
  ok('  closed and opened again at once: the day as it is now, not marked changed, Save on', s2.at === AT3 && JSON.stringify(s2.rows) === '["04-300/C"]'
    && !s2.saveOff && !s2.stale && !(await msgOf()), [s2, await msgOf()]);
  await page.evaluate(() => saveCoding());
  await until(() => posts.length === 3);
  ok('  its Save sends that copy\'s time, and lands', posts.length === 3 && posts[2].body.expectUpdatedAt === AT3
    && await until(() => page.evaluate(() => !sheet)), posts[2] && posts[2].body);
  ok('no page errors', !errors.length, errors);
  await ctx.close();
}

(async () => {
  const browser = await chromium.launch({ executablePath: CHROME });
  try {
    await divisions(browser);
    await safety(browser);
    await scheduler(browser);
    await vacationPages(browser);
    await timesheetPages(browser);
    await staleSaves(browser);
    await codingSheet(browser);
    await codingSheetReopened(browser);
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
