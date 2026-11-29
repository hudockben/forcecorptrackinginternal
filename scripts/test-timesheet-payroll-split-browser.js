#!/usr/bin/env node
'use strict';
/**
 * The split on the employee's card, in the page that ships.
 *
 * Run: node scripts/test-timesheet-payroll-split-browser.js   (no database)
 *      PW_CHROMIUM=/path/to/chrome to use a particular browser.
 *
 * timesheet.html's "My Recent Entries" against a mocked API: the list it is
 * handed carries payroll_split (see attachPayrollSplit in
 * api/timesheet-entries.js, and scripts/test-timesheet-payroll-split-sql.js
 * for what the server puts in it). Checks the page asks for it, draws each
 * piece where a driver can read it — customer or job, grid, window, hours —
 * draws nothing for a day posted as filed or not yet approved, and escapes
 * what it draws.
 *
 * Served over HTTP, not file://, and with allowedDivisions on the stubbed user:
 * without either the page never loads its list (see test-haul-browser.js).
 */
let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
const path = require('path');
const http = require('http');
const fs   = require('fs');
const ROOT = path.resolve(__dirname, '..');

const server = http.createServer((req, res) => {
  const f = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) {
    res.writeHead(404); return res.end('no');
  }
  res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : 'text/html' });
  res.end(fs.readFileSync(f));
});
const BASE = new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));

let passed = 0, failed = 0;
const ok = (l, c, d) => { if (c) { passed++; console.log('  ✓ ' + l); } else { failed++; console.log('  ✗ ' + l + (d ? '  — ' + d : '')); } };
const eq = (l, got, want) => ok(l, JSON.stringify(got) === JSON.stringify(want),
  `got ${JSON.stringify(got)}, wanted ${JSON.stringify(want)}`);

const USER = { id: 81, username: 'mbarr', role: 'level1', companyCode: 'FCT', allowedDivisions: ['timesheet'] };

const day = (o) => Object.assign({
  user_id: 81, username: 'mbarr', entry_type: 'daily', status: 'approved', division: 'dust',
  start_time: '06:00', end_time: '16:30', computed_hours: 10, travel_hours: 0, lunch_break: true,
  submitted_at: '2026-11-20T21:40:00Z', approved_at: '2026-11-23T14:05:00Z', approved_by_name: 'office',
}, o);

const ENTRIES = [
  day({ id: 1, work_date: '2026-11-20', job_label: 'Final Touch', payroll_split: [
    { division: 'dust', grid: 'dust', label: 'Final Touch', start: '06:00', end: '11:00', hours: 5 },
    { division: 'dust', grid: 'ob',   label: 'Final Touch', start: '11:00', end: '16:30', hours: 5.5 },
    { division: 'dust', grid: 'ees',  label: 'Final Touch', start: '16:30', end: '17:15', hours: 0.75 },
  ] }),
  day({ id: 2, work_date: '2026-11-19', job_label: 'CNX', start_time: '07:00', end_time: '15:00', computed_hours: 7.5,
    payroll_split: [{ division: 'dust', grid: 'ob', label: 'Final Touch', start: '07:00', end: '15:00', hours: 8 }] }),
  day({ id: 3, work_date: '2026-11-18', division: 'paving', job_label: 'Hempfield Fields · 26019', computed_hours: 11,
    payroll_split: [
      { division: 'paving', label: 'Hempfield Fields · 26019', hours: 7 },
      { division: 'dust', grid: 'ob', label: 'Final Touch', start: '12:00', end: '16:00', hours: 4 },
    ] }),
  day({ id: 4, work_date: '2026-11-17', division: 'trucking', job_label: 'Antero', computed_hours: 8.5,
    payroll_split: [
      { division: 'trucking', label: 'Antero', start: '06:00', end: '10:00', hours: 3.5 },
      { division: 'trucking', label: 'EQT',    start: '10:00', end: '15:00', hours: 5 },
    ] }),
  day({ id: 5, work_date: '2026-11-16', job_label: 'Plain Day Co' }),
  // Not approved: whatever rides along, it is not a split yet.
  day({ id: 6, work_date: '2026-11-21', status: 'submitted', job_label: 'Pending Co', approved_at: null,
    payroll_split: [{ division: 'dust', grid: 'ob', label: 'Should Not Show', start: '07:00', end: '15:00', hours: 8 }] }),
  // A label is office-typed text, and the card draws it.
  day({ id: 7, work_date: '2026-11-22', job_label: 'Escape Co', payroll_split: [
    { division: 'dust', grid: 'dust', label: '<img src=x onerror="window.__xss=1">', start: '06:00', end: '09:00', hours: 3 },
    { division: 'dust', grid: 'ob',   label: 'Escape Co', start: '09:00', end: '16:30', hours: 7.5 },
  ] }),
];

const SEEN = [];
function mockApi(page) {
  return page.route('**/api/**', route => {
    const u = new URL(route.request().url());
    const json = b => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(b) });
    if (u.pathname === '/api/timesheet-entries') {
      SEEN.push(u.search);
      return json({ entries: u.searchParams.get('status') === 'draft' ? [] : ENTRIES });
    }
    if (u.pathname === '/api/timesheet-supervisors') return json({ supervisors: [], is_driver: false });
    if (u.pathname === '/api/timesheet-jobs') return json({ jobs: [] });
    if (u.pathname === '/api/equipment')      return json({ equipment: [] });
    return json({});
  });
}

// Each card's split block, read the way the driver reads it.
const cards = page => page.$$eval('#entriesList .entry', els => els.map(el => ({
  meta:  (el.querySelector('.entry-meta') || {}).textContent || '',
  title: (el.querySelector('.entry-split-title') || {}).textContent || null,
  lines: [...el.querySelectorAll('.entry-split li')].map(li => li.textContent.replace(/\s+/g, ' ').trim()),
})));
const card = (all, label) => all.find(c => c.meta.includes(label)) || {};

(async () => {
  const launch = process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {};
  const browser = await chromium.launch(launch);
  const page = await browser.newPage({ viewport: { width: 360, height: 900 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.clock.setFixedTime(new Date('2026-11-29T10:00:00'));
  await page.addInitScript(u => {
    localStorage.setItem('fct_token', 'x.y.z');
    localStorage.setItem('fct_user', JSON.stringify(u));
  }, USER);
  await mockApi(page);
  await page.goto((await BASE) + '/timesheet.html');
  await page.waitForFunction(() => document.querySelectorAll('#entriesList .entry').length > 0);

  console.log('\n[the page asks]');
  const recent = SEEN.find(s => /status=submitted_approved/.test(s)) || '';
  ok('the pay-period slice asks for the split', /[?&]include=payroll_split(&|$)/.test(recent), recent);

  console.log('\n[what the driver reads]');
  let all = await cards(page);
  const c1 = card(all, 'Final Touch');
  eq('a split day is headed as one', c1.title, 'Split by payroll');
  eq('each haul: hours, customer, grid, window', c1.lines, [
    '5.00 h Final Touch · Dust Control Tracking (06:00–11:00)',
    '5.50 h Final Touch · Other Billing (11:00–16:30)',
    '0.75 h Final Touch · Other Billing - Non Billable (16:30–17:15)',
  ]);
  const c2 = card(all, 'CNX');
  eq('a day moved whole says it moved', c2.title, 'Moved by payroll');
  eq('and to where', c2.lines, ['8.00 h Final Touch · Other Billing (07:00–15:00)']);
  const c3 = card(all, 'Hempfield');
  eq('a paving day sent partly to dust names the division it went to', c3.lines, [
    '7.00 h Hempfield Fields · 26019',
    '4.00 h Final Touch · Dust Control · Other Billing (12:00–16:00)',
  ]);
  const c4 = card(all, 'Antero');
  eq('a trucking day\'s hauls need no grid name', c4.lines, [
    '3.50 h Antero (06:00–10:00)',
    '5.00 h EQT (10:00–15:00)',
  ]);
  eq('a day posted as filed has no split block', card(all, 'Plain Day Co').title, null);
  eq('a day still in review has none, whatever came with it', card(all, 'Pending Co').title, null);

  console.log('\n[it escapes what it draws]');
  const c7 = card(all, 'Escape Co');
  ok('the label reads as text', (c7.lines[0] || '').includes('<img src=x'), c7.lines[0]);
  eq('and is not markup', await page.$$eval('#entriesList img', els => els.length), 0);
  eq('nothing ran', await page.evaluate(() => window.__xss), undefined);

  console.log('\n[a phone]');
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  ok('no sideways scroll at 360px', overflow <= 0, `${overflow}px too wide`);

  console.log('\n[Show older entries]');
  SEEN.length = 0;
  await page.click('#toggleScopeBtn');
  await page.waitForFunction(() => /All entries/.test(document.getElementById('entriesScope').textContent));
  await page.waitForFunction(() => document.querySelectorAll('#entriesList .entry-split').length > 0);
  const older = SEEN.find(s => !/status=/.test(s));
  ok('the all-entries read asks for the split too', older != null && /[?&]include=payroll_split(&|$)/.test(older), JSON.stringify(SEEN));
  all = await cards(page);
  eq('and the split is still drawn', card(all, 'Final Touch').lines.length, 3);

  eq('no page errors', errors, []);
  await browser.close();
  server.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error('FATAL', err); server.close(); process.exit(1); });
