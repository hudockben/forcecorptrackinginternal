#!/usr/bin/env node
'use strict';
/**
 * A job's Schedule lines read that job's own Projection Planner days
 * (ontology plan F2, owner's question 3, answer A), in a real browser.
 *
 * Run: node scripts/test-sched-planner-days-browser.js
 *      (skips cleanly when playwright is not installed; PW_CHROMIUM picks the
 *      browser)
 *
 * tracker.html over a stubbed API, two jobs with the same cost code and
 * their planner days saved on them:
 *   - Job A's line: At Risk at its first draw, on its own saved planner days
 *     (on the page before the fix: its calendar days, On Track, until a
 *     planner had been opened in the page);
 *   - Job B picked, its planner opened (Projection Planner button; every
 *     remaining day no work) and closed, Job A picked again: still At Risk,
 *     4.5 planned days (before: B's days, On Track);
 *   - the Job Summary's schedule section of A agrees;
 *   - A's planner opened: the planner shows A's days, A's line unchanged
 *     while it is open;
 *   - four of A's days marked no work, the planner closed with ✕ Close: the
 *     tab is drawn again at once and A's line reads its new status (before,
 *     it showed the old one until the next Refresh, tab switch or pick).
 *
 * No database. Invented names only.
 */
let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
const path = require('path');
const http = require('http');
const fs   = require('fs');
const ROOT = path.resolve(__dirname, '..');
const CHROME = process.env.PW_CHROMIUM || '/opt/pw-browsers/chromium-1194/chrome-linux/chrome';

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
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + (typeof d === 'string' ? d : JSON.stringify(d)) : '')); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

const day = n => { const d = new Date(); d.setHours(12, 0, 0, 0); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); };
const KEY = 'Site||Grade';
const planDay = (o = {}) => Object.assign({ employees: ['Test Worker One'], equipment: [], crew: {}, halfDay: false, noWork: false, noWorkReason: '', notes: '' }, o);
const rowsFor = (pid, n0) => [-5, -4, -3, -2, -1].map((n, i) => ({ id: `${pid}r${i}`, _projectId: pid, date: day(n),
  cost_code: 'Site', sub_code: 'Grade', quantity: '100', labor_hours: '8', rate: '30', employee: 'Test Worker One' }));
const bDays = {};
for (let n = 1; n <= 10; n++) bDays[day(n)] = planDay({ employees: [], noWork: true, noWorkReason: 'Rain' });
const JOBS = {
  pa: { id: 'pa', 'project-name': 'Sample Field Job A', 'job-number': 'T-101', status: 'In Progress', 'end-date': day(60),
    bidItems: [{ id: 'a1', cost_code: 'Site', sub_code: 'Grade', quantity: '1000', unit: 'SY' }],
    ppSchedule: { [KEY]: { [day(1)]: planDay(), [day(2)]: planDay(), [day(3)]: planDay(), [day(4)]: planDay(), [day(5)]: planDay({ halfDay: true }) } } },
  pb: { id: 'pb', 'project-name': 'Sample Field Job B', 'job-number': 'T-102', status: 'In Progress', 'end-date': day(10),
    bidItems: [{ id: 'b1', cost_code: 'Site', sub_code: 'Grade', quantity: '1000', unit: 'SY' }], ppSchedule: { [KEY]: bDays } },
};
// B has no rows: its planner fills in nothing (no crew), every day stays no work.
const ROWS = rowsFor('pa');

(async () => {
  let browser;
  try { browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] }); }
  catch (e) { console.log('chromium not available — skipping browser checks: ' + e.message); server.close(); process.exit(0); }
  console.log('\ntracker.html');
  const page = await browser.newPage({ viewport: { width: 1474, height: 889 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.dismiss().catch(() => {}));
  await page.addInitScript(() => {
    localStorage.setItem('fct_token', 'x.y.z');
    localStorage.setItem('fct_user', JSON.stringify({ id: 7, username: 'testuser7', role: 'admin',
      companyCode: 'FCT', isPlatformAdmin: true, allowedDivisions: ['turf', 'paving', 'kiewit'] }));
    localStorage.setItem('fct_division', 'turf');
  });
  const LISTS = { equipment: [], employees: [{ name: 'Test Worker One' }], suppliers: [] };
  await page.route('**/api/**', route => {
    const req = route.request();
    const u = new URL(req.url());
    const p = u.pathname;
    const m = req.method();
    const json = b => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(b) });
    if (p === '/api/daily-rows') {
      if (m !== 'GET') return json({ ok: true });
      if (u.searchParams.has('changedSince')) return json({ rows: [], gone: [], asOf: new Date().toISOString() });
      const pid = u.searchParams.get('projectId');
      return json({ rows: ROWS.filter(r => !pid || r._projectId === pid).map(r => ({ ...r })), hasMore: false, asOf: new Date().toISOString() });
    }
    if (p === '/api/data/_batch') {
      const keys = (u.searchParams.get('keys') || '').split(',');
      const values = {};
      for (const id of Object.keys(JOBS)) if (keys.includes('fct_project_' + id)) values['fct_project_' + id] = JSON.parse(JSON.stringify(JOBS[id]));
      if (keys.includes('fct_lists')) values.fct_lists = LISTS;
      return json({ values });
    }
    if (p === '/api/data/fct_projects_index') return json({ value: Object.keys(JOBS) });
    const jm = /^\/api\/data\/fct_project_(\w+)$/.exec(p);
    if (jm && m === 'GET') return json({ value: JOBS[jm[1]] ? JSON.parse(JSON.stringify(JOBS[jm[1]])) : null });
    if (p === '/api/data/fct_lists' && m === 'GET') return json({ value: LISTS });
    if (p.startsWith('/api/data/')) return m === 'GET' ? json({ value: null }) : json({ ok: true });
    if (p === '/api/deadlines') return json({ deadlines: [] });
    if (p === '/api/purchase-orders') return json({ purchaseOrders: [] });
    return json({});
  });

  await page.goto((await BASE) + '/tracker.html');
  await page.waitForFunction(() => typeof projectsList !== 'undefined' && projectsList.length === 2
    && (getProj('pa').dailyRows || []).length === 5, null, { timeout: 30000 });
  await sleep(300);

  const pick = id => page.evaluate(async id => {
    if (activeTab !== 'schedule') schedulesSwitchTab('schedule');
    await new Promise(r => setTimeout(r, 50));
    const sel = document.getElementById('sched-proj-select');
    sel.value = id;
    await renderScheduleTab();
  }, id);
  const lineA = () => page.evaluate(() => {
    const tr = document.querySelector('#sched-body tr[data-bikey="Site||Grade"]');
    const p = getProj('pa');
    const deadline = _schedGetDeadline(p);
    const c = _schedCalcRow(p.bidItems[0], _schedPaceForProject(p), _schedDaysRemaining(deadline), deadline, _schedPlannerDays(p));
    const tds = tr ? tr.querySelectorAll(':scope > td') : [];
    return { text: tr ? tr.textContent.replace(/\s+/g, ' ') : '', cell: tds.length ? tds[tds.length - 1].textContent.trim() : null,
      status: c.status, days: c.effectiveDaysLeft, pp: c.usingPPDays };
  });

  await pick('pa');
  const a0 = await lineA();
  ok('Job A\'s line at its first draw: At Risk, on its own saved planner days (4.5)',
    /At Risk/.test(a0.text) && a0.status === 'at-risk' && a0.days === 4.5 && a0.pp, a0);

  await pick('pb');
  await page.evaluate(() => document.getElementById('sched-pp-btn').click());
  await page.waitForFunction(() => !!document.getElementById('pp-overlay'), null, { timeout: 5000 }).catch(() => {});
  const bOpen = await page.evaluate(() => ({ open: _pp.open, id: _pp.projId,
    allNoWork: Object.values((_pp.schedule || {})['Site||Grade'] || {}).every(d => d.noWork) }));
  ok('Job B picked and its Projection Planner opened (every remaining day no work)', bOpen.open && bOpen.id === 'pb' && bOpen.allNoWork, bOpen);
  const aWhileB = await lineA();
  ok('  Job A\'s figures while B\'s planner is open: still At Risk, 4.5 days', aWhileB.status === 'at-risk' && aWhileB.days === 4.5, aWhileB);
  await page.evaluate(() => _ppClose());

  await pick('pa');
  const a1 = await lineA();
  ok('B\'s planner closed, Job A picked again: At Risk, 4.5 planned days (not B\'s days)',
    /At Risk/.test(a1.text) && a1.status === 'at-risk' && a1.days === 4.5, a1);
  const summary = await page.evaluate(() => {
    const out = _jsBidScheduleHtml(getProj('pa'));
    const d = document.createElement('div'); d.innerHTML = out ? out.section('') : '';
    const tr = d.querySelector('table.sched-table tbody tr');
    const td = tr ? tr.querySelectorAll('td') : [];
    return td.length ? td[td.length - 1].textContent.trim() : null;
  });
  ok('  the Job Summary\'s schedule table agrees: A\'s line At Risk', summary === 'At Risk', summary);

  await page.evaluate(() => document.getElementById('sched-pp-btn').click());
  await page.waitForFunction(() => !!document.getElementById('pp-overlay'), null, { timeout: 5000 }).catch(() => {});
  const aOpen = await page.evaluate(() => ({ open: _pp.open, id: _pp.projId,
    n: Object.values((_pp.schedule || {})['Site||Grade'] || {}).filter(d => !d.noWork).length }));
  const a2 = await lineA();
  ok('A\'s planner opened: it holds A\'s days, and A\'s line is on them', aOpen.open && aOpen.id === 'pa' && aOpen.n >= 5 && a2.pp && a2.days >= 4.5, { aOpen, a2 });

  // Four of A's planned days marked no work in the planner (its own buttons'
  // function), then the planner closed with its ✕ Close: the Schedule tab
  // behind it is drawn again at once, on the days as they now are. Before,
  // it kept the status it was drawn with until the next Refresh, tab switch
  // or job pick.
  const drawnBefore = (await lineA()).cell;
  await page.evaluate(() => {
    const today = _localDateStr();
    const days = Object.keys((_pp.schedule || {})['Site||Grade'] || {})
      .filter(ds => ds >= today && !_pp.schedule['Site||Grade'][ds].noWork).sort().slice(0, 4);
    days.forEach(ds => _ppSetNoWork(ds, 'Rain Day'));
  });
  const a3 = await lineA();
  const LABEL = { 'on-track': 'On Track', 'at-risk': 'At Risk', behind: 'Behind', complete: 'Complete' };
  ok('  four of A\'s days marked no work: its figures move at once (fewer planned days, a different status)',
    a3.days < a2.days && a3.status !== a2.status && !!LABEL[a3.status], { a2, a3 });
  await page.evaluate(() => {
    const b = [...document.querySelectorAll('#pp-overlay button')].find(x => /Close/.test(x.textContent));
    if (b) b.click(); else _ppClose();
  });
  await page.waitForFunction(want => {
    const tr = document.querySelector('#sched-body tr[data-bikey="Site||Grade"]');
    const tds = tr ? tr.querySelectorAll(':scope > td') : [];
    return tds.length > 0 && tds[tds.length - 1].textContent.trim() === want;
  }, LABEL[a3.status], { timeout: 3000 }).catch(() => {});
  const a4 = await lineA();
  ok('  the planner closed with ✕ Close: the tab is drawn again at once, and A\'s line reads its new status',
    drawnBefore !== LABEL[a3.status] && a4.cell === LABEL[a3.status], { drawnBefore, now: a4.cell, want: LABEL[a3.status], overlay: await page.evaluate(() => !!document.getElementById('pp-overlay')) });

  ok('no page errors', errors.length === 0, errors.slice(0, 3));
  await page.close();
  await browser.close();
  server.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); server.close(); process.exit(1); });
