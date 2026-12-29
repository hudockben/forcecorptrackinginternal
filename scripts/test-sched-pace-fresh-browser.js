#!/usr/bin/env node
'use strict';
/**
 * The Schedule tab shows a colleague's changed daily entry without a reload
 * (ontology plan F1, owner's question 2, answer A), in a real browser.
 *
 * Run: node scripts/test-sched-pace-fresh-browser.js
 *      (skips cleanly when playwright is not installed; PW_CHROMIUM picks the
 *      browser)
 *
 * tracker.html over a stubbed API, as the daily-rows feed harnesses serve it:
 * the 90-day read answers with its time (asOf), which starts the change feed;
 * the feed's read (changedSince=) answers with the rows changed since.
 *
 *   1. The Schedule tab drawn for a job: Running Qty 500 SY on Site / Grade.
 *   2. The feed brings a colleague's change to one of its rows (300 → 100):
 *      merged where the row stands (the same row object, still three rows),
 *      and the open Schedule tab drawn again by the merge itself, with no
 *      click (FEED FIGURES, outside the live rows block): Running Qty
 *      300 SY, 15% done.
 *   3. The tab drawn again as the page draws it, no reload: ↻ Refresh, then
 *      another change and another tab and back, then another change and a
 *      'job' records message (another tab's change to the job). Each shows
 *      the rows as they are now: 300, 240 and 300 SY.
 *      Before the fix the sums were kept per job while the job had as many
 *      rows as before, so a draw still showed 500 SY. Nothing empties such
 *      a cache now, so with one back step 2's redraw would show 500 too.
 *   4. 2,000 rows on the job: the time a draw of the tab's detail takes, and
 *      the share of it the sums now worked out at every draw take (reported;
 *      well under 100 ms).
 *
 * The live rows feed's own block draws only an open Daily Tracking; FEED
 * FIGURES draws the open Schedule tab again after a merge that changed rows
 * (step 2). No database. Invented names only.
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
const ROW = (id, n, qty) => ({ id, _projectId: 'p1', date: day(n), employee: 'Test Foreman One',
  cost_code: 'Site', sub_code: 'Grade', labor_hours: '24', rate: '30', quantity: String(qty), equipment: 'Test Dozer 1' });
const JOB = { id: 'p1', 'project-name': 'Sample Field Job A', 'job-number': 'T-100', status: 'In Progress',
  'end-date': day(60), bidItems: [{ id: 'b1', cost_code: 'Site', sub_code: 'Grade', quantity: '2000', unit: 'SY' }] };

(async () => {
  let browser;
  try { browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] }); }
  catch (e) { console.log('chromium not available — skipping browser checks: ' + e.message); server.close(); process.exit(0); }

  console.log('\ntracker.html');
  let serverRows = [ROW('r1', -9, 300), ROW('r2', -8, 100), ROW('r3', -7, 100)];
  let asOfN = 0;
  const asOf = () => new Date(Date.UTC(2026, 11, 28, 12, 0, asOfN++)).toISOString();
  let feed = [];        // rows the next feed read carries
  let feedReads = 0;
  const LISTS = { equipment: [], employees: [], suppliers: [] };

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
  await page.route('**/api/**', route => {
    const req = route.request();
    const u = new URL(req.url());
    const p = u.pathname;
    const m = req.method();
    const json = b => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(b) });
    if (p === '/api/daily-rows') {
      if (m !== 'GET') return json({ ok: true });
      if (u.searchParams.has('changedSince')) {
        feedReads++;
        const rows = feed.splice(0);
        return json({ rows, gone: [], asOf: asOf(), moneyHidden: false });
      }
      return json({ rows: serverRows.map(r => ({ ...r })), hasMore: false, asOf: asOf() });
    }
    if (p === '/api/data/_batch') {
      const keys = (u.searchParams.get('keys') || '').split(',');
      const values = {};
      if (keys.includes('fct_project_p1')) values.fct_project_p1 = JSON.parse(JSON.stringify(JOB));
      if (keys.includes('fct_lists')) values.fct_lists = LISTS;
      return json({ values });
    }
    if (p === '/api/data/fct_projects_index') return json({ value: ['p1'] });
    if (p === '/api/data/fct_project_p1' && m === 'GET') return json({ value: JSON.parse(JSON.stringify(JOB)) });
    if (p === '/api/data/fct_lists' && m === 'GET') return json({ value: LISTS });
    if (p.startsWith('/api/data/')) return m === 'GET' ? json({ value: null }) : json({ ok: true });
    if (p === '/api/deadlines') return json({ deadlines: [] });
    if (p === '/api/purchase-orders') return json({ purchaseOrders: [] });
    return json({});
  });

  await page.goto((await BASE) + '/tracker.html');
  await page.waitForFunction(() => typeof projectsList !== 'undefined' && projectsList.length === 1
    && (projectsList[0].dailyRows || []).length === 3 && typeof _drFeedCursor === 'string', null, { timeout: 30000 });
  // The job's older rows have landed: until then the feed holds its rows
  // for it aside (_drHistoryWaiting), merged once they do.
  await page.waitForFunction(() => typeof _drHistoryWaiting !== 'undefined' && !_drHistoryWaiting.has(projectsList[0]),
    null, { timeout: 30000 });
  await sleep(200);

  const running = () => page.evaluate(() => {
    const tr = document.querySelector('#sched-body tr[data-bikey="Site||Grade"]');
    if (!tr) return null;
    const td = tr.querySelectorAll('td');
    return { qty: td[2] ? td[2].textContent.replace(/\s+/g, ' ').trim() : null,
      pct: td[3] ? td[3].textContent.replace(/\s+/g, ' ').trim() : null };
  });
  const showSchedule = () => page.evaluate(async () => {
    schedulesSwitchTab('schedule');
    const sel = document.getElementById('sched-proj-select');
    await new Promise(r => setTimeout(r, 50));
    sel.value = 'p1';
    await renderScheduleTab();
  });

  // ── 1. drawn ──
  await showSchedule();
  await page.waitForFunction(() => !!document.querySelector('#sched-body tr[data-bikey="Site||Grade"]'), null, { timeout: 10000 });
  const first = await running();
  ok('the Schedule tab draws the job: Running Qty 500 SY, 25%', first && /^500(\.0)? ?SY$/.test(first.qty) && /25/.test(first.pct), first);

  // ── 2. a colleague's change arrives on the feed ──
  await page.evaluate(() => { projectsList[0].dailyRows.find(r => r.id === 'r1').__held = true; });
  serverRows = serverRows.map(r => (r.id === 'r1' ? { ...r, quantity: '100' } : r));
  feed = [serverRows.find(r => r.id === 'r1')];
  const f0 = feedReads;
  const nav0 = await page.evaluate(() => performance.getEntriesByType('navigation').length + ':' + (window.__noReload = window.__noReload || Math.random()));
  await page.evaluate(() => { window.__row0 = document.querySelector('#sched-body tr[data-bikey="Site||Grade"]'); });
  await page.evaluate(() => _pollDailyRows());
  const held = await page.evaluate(() => {
    const rows = projectsList[0].dailyRows;
    const r1 = rows.find(r => r.id === 'r1');
    return { n: rows.length, qty: r1 && r1.quantity, same: Boolean(r1 && r1.__held) };
  });
  ok('the feed read brings the change and merges it where the row stands (same row, still three rows, 100)',
    feedReads === f0 + 1 && held.n === 3 && held.qty === '100' && held.same, { feedReads: feedReads - f0, held });
  // Nothing clicked: the merge draws the open Schedule tab again by itself.
  await page.waitForFunction(() => {
    const tr = document.querySelector('#sched-body tr[data-bikey="Site||Grade"]');
    return tr && tr !== window.__row0 && /^300/.test(tr.querySelectorAll('td')[2].textContent.trim());
  }, null, { timeout: 5000 }).catch(() => {});
  const afterFeed = await running();
  const redrawn = await page.evaluate(() => document.querySelector('#sched-body tr[data-bikey="Site||Grade"]') !== window.__row0);
  ok('  and draws the open Schedule tab again by itself, no click (FEED FIGURES): Running Qty 300 SY, 15%',
    redrawn && afterFeed && /^300(\.0)? ?SY$/.test(afterFeed.qty) && /15/.test(afterFeed.pct), { redrawn, afterFeed });

  // ── 3. the tab drawn again, no reload ──
  await page.evaluate(() => {
    window.__row1 = document.querySelector('#sched-body tr[data-bikey="Site||Grade"]');
    const b = [...document.querySelectorAll('#tab-schedule button')].find(x => /Refresh/.test(x.textContent));
    b.click();
  });
  await page.waitForFunction(() => {
    const tr = document.querySelector('#sched-body tr[data-bikey="Site||Grade"]');
    return tr && tr !== window.__row1;
  }, null, { timeout: 5000 }).catch(() => {});
  const afterRefresh = await running();
  const refreshed = await page.evaluate(() => document.querySelector('#sched-body tr[data-bikey="Site||Grade"]') !== window.__row1);
  ok('↻ Refresh draws it again: Running Qty 300 SY, 15%', refreshed && afterRefresh && /^300(\.0)? ?SY$/.test(afterRefresh.qty) && /15/.test(afterRefresh.pct),
    { refreshed, afterRefresh });

  // Another change, then another tab and back.
  serverRows = serverRows.map(r => (r.id === 'r2' ? { ...r, quantity: '40' } : r));
  feed = [serverRows.find(r => r.id === 'r2')];
  await page.evaluate(() => _pollDailyRows());
  await page.evaluate(() => { const b = document.querySelector('.tab-btn[data-tab="daily"]') || document.querySelector('.tab-btn[data-tab="home"]'); if (b) b.click(); });
  await sleep(200);
  await page.evaluate(() => schedulesSwitchTab('schedule'));
  await page.waitForFunction(() => {
    const tr = document.querySelector('#sched-body tr[data-bikey="Site||Grade"]');
    return tr && !/^300/.test(tr.querySelectorAll('td')[2].textContent.trim());
  }, null, { timeout: 5000 }).catch(() => {});
  const afterTab = await running();
  ok('another change (100 → 40), then another tab and back to Schedule: Running Qty 240 SY, 12%',
    afterTab && /^240(\.0)? ?SY$/.test(afterTab.qty) && /12/.test(afterTab.pct), afterTab);

  // Another change, then a 'job' records message (another tab saved the job).
  serverRows = serverRows.map(r => (r.id === 'r3' ? { ...r, quantity: '160' } : r));
  feed = [serverRows.find(r => r.id === 'r3')];
  await page.evaluate(() => _pollDailyRows());
  await page.evaluate(() => {
    const ch = new BroadcastChannel('fct-records');
    ch.postMessage({ kind: 'job', division: 'turf', ids: ['p1'] });
    setTimeout(() => ch.close(), 100);
  });
  await page.waitForFunction(() => {
    const tr = document.querySelector('#sched-body tr[data-bikey="Site||Grade"]');
    return tr && !/^240/.test(tr.querySelectorAll('td')[2].textContent.trim());
  }, null, { timeout: 8000 }).catch(() => {});
  const afterJob = await running();
  ok('another change (100 → 160), then a \'job\' records message: Running Qty 300 SY',
    afterJob && /^300(\.0)? ?SY$/.test(afterJob.qty), afterJob);
  const nav1 = await page.evaluate(() => performance.getEntriesByType('navigation').length + ':' + window.__noReload);
  ok('  all without a reload (the same document throughout)', nav0 === nav1, [nav0, nav1]);

  // ── 4. 2,000 rows: the time a draw takes ──
  const t = await page.evaluate(() => {
    const p = projectsList[0];
    const keep = p.dailyRows;
    const rows = [];
    const d0 = new Date(); d0.setHours(12, 0, 0, 0);
    for (let i = 0; i < 2000; i++) {
      const d = new Date(d0); d.setDate(d.getDate() - 1 - (i % 60));
      rows.push({ id: 'big' + i, _projectId: 'p1', date: d.toISOString().slice(0, 10), cost_code: 'Site', sub_code: 'Grade',
        quantity: String(1 + (i % 3)), labor_hours: '8', rate: '30', employee: 'Test Worker ' + (i % 25), equipment: 'Test Machine ' + (i % 12) });
    }
    p.dailyRows = rows;
    const time = (fn, n) => {
      for (let i = 0; i < 5; i++) fn();
      const ts = [];
      for (let i = 0; i < n; i++) { const a = performance.now(); fn(); ts.push(performance.now() - a); }
      ts.sort((x, y) => x - y);
      return { median: ts[Math.floor(n / 2)], worst: ts[n - 1] };
    };
    const sums = time(() => _schedPaceForProject(p), 40);
    const detail = time(() => renderScheduleProjectDetail(p), 15);
    p.dailyRows = keep;
    return { sums, detail };
  });
  console.log(`  (measured) 2,000 rows: the sums ${t.sums.median.toFixed(2)} ms a draw (slowest ${t.sums.worst.toFixed(2)} ms); `
    + `the tab's whole detail ${t.detail.median.toFixed(1)} ms a draw (slowest ${t.detail.worst.toFixed(1)} ms)`);
  ok('2,000 rows: the sums worked out at every draw add well under 100 ms to a draw (median under 25 ms)',
    t.sums.median < 25, t.sums);

  ok('no page errors', errors.length === 0, errors.slice(0, 3));
  await page.close();
  await browser.close();
  server.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); server.close(); process.exit(1); });
