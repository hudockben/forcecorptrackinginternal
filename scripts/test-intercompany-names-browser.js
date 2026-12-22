#!/usr/bin/env node
'use strict';
/**
 * Intercompany draws every division's job names, and the companies and billing
 * entries the divisions send it, as text, and its buttons still work when one
 * of those holds an apostrophe. In a real browser.
 *
 * Run: node scripts/test-intercompany-names-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser,
 *       default /opt/pw-browsers/chromium)
 *
 * intercompany.html's esc() escaped only the double quote, and Reports ▸
 * Financials draws every division's jobs with it: a job named
 * <img src=x onerror=…> ran its onerror for whoever ran the report, a name
 * such as Smith <Field> lost the <Field>, and "A &amp; B" showed as "A & B".
 *
 * Its click handlers passed ids into '…' strings with no JS-layer escape (the
 * company list's Edit and Remove, the dashboard's invoice and payment dates,
 * Company Info's delete), and the status chips escaped the apostrophe but not
 * a backslash. The companies and billing entries are written by the source
 * divisions too, so an apostrophe in one of those ids made its button do
 * nothing, and a crafted one ran its own script on click.
 *
 * The dashboard's top companies and its activity feed put each company's name
 * in a tooltip escaped for text only, so a " in a name ended the tooltip and
 * the rest of the name became attributes of the element: a crafted name added
 * a handler of its own. An entry's date went into the dashboard and into
 * Company Info as it was stored, so a date holding markup ran its script, and
 * so did the dates of the quarry and Kiewit rows Company Info pulls in. The
 * Company Info filter wrote each company's, quarry location's and Kiewit
 * job's id into its option's value escaped for text only, so a " in an id
 * cut the value short (picking it then matched nothing) and the rest became
 * attributes of the option.
 *
 * Analytics' Monthly Trend labelled each month with the first four characters
 * of an entry's date, unchecked, so a date that was not one put its markup in
 * the table, and a month past 12 read as "undefined". The Job Summary drew
 * each job's first and last dates as the rows and turf's inventory stored
 * them, and a date that still sorts inside the range can carry anything after
 * the day: its markup ran.
 *
 * Checked over a stub server: the Financials job and division tables show each
 * name, job number, division and status as it is, with nothing made from one
 * and nothing run; a status chip holding an apostrophe or a backslash toggles
 * its jobs; the dashboard shows each company's name as its tooltip and its
 * text, and each entry's date as it is, as text, as Company Info does on
 * every tab; Company Info's filter lists each company, location and job by
 * its id as stored, and picking one shows its rows; and Edit, the invoice date
 * and delete (on Company Info's trucking, dust, dust other billing and EES
 * tabs) each reach the record whose id holds an apostrophe. The page raises no
 * error from the time it opens. On a page of its own, with entries whose dates
 * are not dates: the Monthly Trend lists only real months, the Job Summary
 * shows each date as it is stored, as text, and the range bar's year chips
 * (which already took only real dates) still do.
 */
let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
const path = require('path');
const http = require('http');
const fs   = require('fs');
const ROOT   = path.resolve(__dirname, '..');
const CHROME = process.env.PW_CHROMIUM || '/opt/pw-browsers/chromium';

const server = http.createServer((req, res) => {
  const f = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : f.endsWith('.css') ? 'text/css' : 'text/html' });
  res.end(fs.readFileSync(f));
});
const BASE = new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + d : '')); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

// A name's handler, if it ever ran, adds its tag to window.__ran.
const ran = tag => `<img src=x onerror=window.__ran=(window.__ran||[]).concat(/${tag}/.source)>`;

const money = { contract: 100000, bid: 80000, actual: 50000, projected: 90000, profit: 10000,
  gpEarned: 5000, earned: 55000, pctDone: 0.55, complete: false, inProgress: true };
const JOBS = [
  { name: ran('job'), jobNumber: '<b>J-1</b>', division: 'turf', divisionName: ran('division'), status: `Owner's Hold` },
  { name: `Smith's "North" <Field> & Co`, jobNumber: 'J-2', division: 'paving', divisionName: 'Paving', status: 'In Progress' },
  { name: 'A &amp; B &lt;i&gt;', jobNumber: 'J&amp;3', division: 'kiewit', divisionName: 'Kiewit', status: 'Bid\\Hold <i>x</i>' },
  { name: 'Penn Cambria', jobNumber: 'J-4', division: 'kiewit', divisionName: 'Kiewit', status: 'In Progress' },
].map(j => ({ ...money, ...j }));
const DIVS = [
  { key: 'turf', name: ran('division'), jobs: 1, activeProjects: 1 },
  { key: 'paving', name: 'Paving', jobs: 1, activeProjects: 1 },
  { key: 'kiewit', name: 'Kiewit', jobs: 2, activeProjects: 2 },
];

// Ids as a division could write them: one with an apostrophe, one with a
// backslash, and one that is plain.
const TODAY = new Date().toISOString().slice(0, 10);
const COMPANIES = [
  { id: `co'1`, name: `O'Neil <Sod> & Seed`, divisions: ['trucking', ran('divtag')], notes: '' },
  { id: 'co\\2', name: 'Back\\slash Haulers', divisions: ['dust'], notes: '' },
  { id: 'co3', name: 'Plain Co', divisions: ['trucking'], notes: '' },
];
const ENTRIES = [
  { id: `e'1`, source: 'trucking', company_id: `co'1`, company_name: `O'Neil <Sod> & Seed`,
    actual_date: TODAY, total_hours: 2, total: 200, sent_at: TODAY + 'T08:00:00Z' },
  { id: 'e\\2', source: 'trucking', company_id: 'co\\2', company_name: 'Back\\slash Haulers',
    actual_date: TODAY, total_hours: 3, total: 300, sent_at: TODAY + 'T09:00:00Z' },
  { id: 'e3', source: 'trucking', company_id: 'co3', company_name: 'Plain Co',
    actual_date: TODAY, total_hours: 4, total: 400, sent_at: TODAY + 'T10:00:00Z' },
];
// Names the dashboard puts in a tooltip: one with quotes, and one crafted to
// close the tooltip and add a handler. And a date holding markup: it still
// starts with a date, so it falls in the range.
const QUOTED   = `Smith "Bros" Hauling`;
const CRAFTED  = `x" onmouseover="window.__ran=(window.__ran||[]).concat(/coname/.source)" data-x="`;
const BAD_DATE = TODAY + ran('date');
// An id crafted to close an attribute and add a handler.
const CRAFTED_ID = tag => `${tag}" onmouseover="window.__ran=(window.__ran||[]).concat(/${tag}/.source)" x="`;
ENTRIES.push(
  { id: 'e4', source: 'trucking', company_id: 'co4', company_name: QUOTED,
    actual_date: TODAY, total_hours: 5, total: 500, sent_at: TODAY + 'T11:00:00Z' },
  { id: 'e5', source: 'trucking', company_id: CRAFTED_ID('coid'), company_name: CRAFTED,
    actual_date: TODAY, total_hours: 6, total: 600, sent_at: TODAY + 'T12:00:00Z' },
  { id: 'e6', source: 'trucking', company_id: 'co3', company_name: 'Plain Co',
    actual_date: BAD_DATE, total_hours: 1, total: 100, sent_at: TODAY + 'T13:00:00Z' },
  // One entry for each of Company Info's dust tabs, its id holding an apostrophe.
  { id: `d'1`, source: 'dust', company_id: 'co3', company_name: 'Plain Co',
    actual_date: TODAY, total_hours: 2, v1_total: 150, total: 150, sent_at: TODAY + 'T14:00:00Z' },
  { id: `ob'1`, source: 'dust-other-billing', company_id: 'co3', company_name: 'Plain Co',
    actual_date: TODAY, material_total: 80, total: 80, sent_at: TODAY + 'T15:00:00Z' },
  { id: `ees'1`, source: 'dust-ees-other', company_id: 'co3', company_name: 'Plain Co',
    actual_date: TODAY, total_hours: 3, rate: 90, total: 270, billing: 'Billable', sent_at: TODAY + 'T16:00:00Z' },
);
const COMPANY_NAMES = [...new Set(ENTRIES.map(e => e.company_name))];
// What Company Info pulls in from the quarry and Kiewit divisions, as they
// store it: a location and a job whose ids are crafted, on dates holding markup.
const QUARRY_ROWS = [{ id: 'q1', date: TODAY + ran('qdate'), locationId: CRAFTED_ID('locid'),
  locationName: 'Pit "A" <North>', employeeId: 'qe1', employeeName: 'Quarry Hand', hours: 8, rate: 50 }];
const KIEWIT_ROWS = [{ id: 'k1', date: TODAY + ran('kdate'), _projectId: CRAFTED_ID('pid'),
  labor_hours: 8, rate: 40, employee: 'Kiewit Hand', cost_code: '01', sub_code: '02' }];

const ADMIN = { id: 7, username: 'office', role: 'admin', companyCode: 'FCT', companyName: 'Force Corp',
  isPlatformAdmin: true, allowedDivisions: ['turf', 'paving', 'kiewit', 'intercompany'],
  divisionRoles: { turf: 'admin', paving: 'admin', kiewit: 'admin', intercompany: 'admin' } };

// ── Dates that are not dates, on a page of their own ────────────────────────
// Billing entries whose date is not one, and the rows and inventory the Job
// Summary reads, with dates that still sort inside its range but carry markup
// after the day. Kept apart from the checks above, whose counts they would
// change.
const ODD_ENTRIES = [
  { id: 'w1', source: 'trucking', company_id: 'co3', company_name: 'Plain Co',
    actual_date: '<i>x-05-01', total_hours: 1, total: 100, sent_at: '2026-05-01T08:00:00Z' },
  { id: 'w2', source: 'trucking', company_id: 'co3', company_name: 'Plain Co',
    actual_date: '2026-13-05', total_hours: 1, total: 100, sent_at: '2026-05-01T09:00:00Z' },
  { id: 'w3', source: 'trucking', company_id: 'co3', company_name: 'Plain Co',
    actual_date: '2026-05-01', total_hours: 1, total: 100, sent_at: '2026-05-01T10:00:00Z' },
];
const ROW_DATE = '2026-05-01' + ran('rowdate');
const INV_DATE = '2026-06-01' + ran('invdate');

async function malformedDates(browser) {
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.accept().catch(() => {}));
  await page.addInitScript(user => {
    localStorage.setItem('fct_token', 'x.y.z');
    localStorage.setItem('fct_user', JSON.stringify(user));
    localStorage.setItem('fct_division', 'intercompany');
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 60000 ? 0 : every(fn, ms, ...rest));
  }, ADMIN);
  await page.route('**/api/**', route => {
    const req = route.request(), u = new URL(req.url()), p = u.pathname, m = req.method();
    const json = b => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    const div = u.searchParams.get('division');
    if (p === '/api/projects') return json({ projects: [{ id: 'p1', 'project-name': 'Job One', 'job-number': '101' }] });
    if (p === '/api/daily-rows') return json({ rows: div ? [] : [{ id: 'r1', _projectId: 'p1', date: ROW_DATE, labor_hours: 8, rate: 50 }], hasMore: false });
    if (p === '/api/trucking') return json({ truckingEntries: [] });
    if (p.startsWith('/api/data/')) {
      const key = decodeURIComponent(p.slice('/api/data/'.length));
      if (m === 'PUT') return json({ ok: true });
      if (key === 'fct_intercompany_billing_entries') return json({ value: ODD_ENTRIES, updated_at: null });
      if (key === 'fct_intercompany_companies') return json({ value: COMPANIES, updated_at: null });
      if (key === 'fct_inventory') return json({ value: [{ id: 'i1', date: INV_DATE, hours: 2, rate: 30 }], updated_at: null });
      return json({ value: null, updated_at: null });
    }
    return json({ ok: true, value: null, rows: [], entries: [], employees: [], jobs: [] });
  });
  await page.goto((await BASE) + '/intercompany.html');
  await page.waitForFunction(n => typeof icBillingEntries !== 'undefined' && icBillingEntries.length === n,
    ODD_ENTRIES.length, { timeout: 20000 });
  await page.evaluate(() => icSetPreset('all'));
  await sleep(300);

  console.log('\n[the range bar ▸ year chips]');
  const chips = await page.evaluate(() => {
    const el = document.getElementById('icRangePresets');
    return {
      years: [...el.querySelectorAll('button')].filter(b => /^icSetYear\(/.test(b.getAttribute('onclick') || '')).map(b => b.textContent),
      made: [...el.querySelectorAll('*')].filter(e => e.tagName !== 'BUTTON').map(e => e.outerHTML.slice(0, 60)),
    };
  });
  ok('a year chip is made only from a real year', JSON.stringify(chips.years) === '["2026"]', JSON.stringify(chips.years));
  ok('  and nothing in the bar is made from a date', chips.made.length === 0, JSON.stringify(chips.made));

  console.log('\n[Analytics ▸ Monthly Trend]');
  await page.evaluate(() => switchTab('analytics'));
  // The tab loads its data before it draws, so wait for the table itself.
  await page.waitForFunction(() => !!document.querySelector('#analyticsBody .an-trend-tbl'), null, { timeout: 10000 }).catch(() => {});
  const trend = await page.evaluate(() => {
    const t = document.querySelector('#analyticsBody .an-trend-tbl');
    const num = td => Number(td.textContent.replace(/[^\d.-]/g, ''));
    return t && {
      labels: [...t.querySelectorAll('tbody tr')].map(tr => tr.cells[0].firstChild && tr.cells[0].firstChild.textContent),
      counts: [...t.querySelectorAll('tbody tr')].map(tr => num(tr.cells[1])),
      total: num(t.querySelector('tfoot tr').cells[1]),
      made: [...t.querySelectorAll('tbody td *')].filter(e => !e.matches('.an-cur-badge')).map(e => e.outerHTML.slice(0, 60)),
    };
  });
  ok('each month row is a real month and year, and the entries with no real date share a No date row, last',
    !!trend && JSON.stringify(trend.labels) === '["May 2026","No date"]', JSON.stringify(trend && trend.labels));
  ok('  so the rows add up to the Total', !!trend && JSON.stringify(trend.counts) === '[1,2]' && trend.total === 3,
    JSON.stringify(trend && { counts: trend.counts, total: trend.total }));
  ok('  and nothing in the table is made from a date', !!trend && trend.made.length === 0, JSON.stringify(trend && trend.made));

  console.log('\n[Reports ▸ Job Summary]');
  await page.evaluate(() => { switchTab('reports'); switchRptSubTab('job-summary'); });
  await page.evaluate(() => {
    document.getElementById('jsStartDate').value = '2026-01-01';
    document.getElementById('jsEndDate').value = '2026-12-31';
    return runJobSummaryReport();
  });
  await sleep(600);   // any <img src=x> a date made has failed by now
  const js = await page.evaluate(() => {
    const body = document.getElementById('jsSummaryBody');
    const rows = [...body.querySelectorAll('tbody tr')].filter(tr => tr.cells.length > 2);
    return {
      dates: rows.map(tr => tr.cells[1].textContent),
      imgs: body.querySelectorAll('img').length,
    };
  });
  ok('a job\'s dates show as they are stored, as text', js.dates.includes(ROW_DATE), JSON.stringify(js.dates));
  ok('  and so do the infill inventory\'s', js.dates.includes(INV_DATE), JSON.stringify(js.dates));
  ok('  and nothing in the report is made from a date', js.imgs === 0, String(js.imgs));

  const left = await page.evaluate(() => (window.__ran || []).slice());
  ok('nothing in a date ran', left.length === 0, JSON.stringify(left));
  ok('no page errors', errors.length === 0, errors.slice(0, 4).join(' | '));
  await page.close();
}

(async () => {
  const browser = await chromium.launch({ executablePath: fs.existsSync(CHROME) ? CHROME : undefined });
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.accept().catch(() => {}));
  await page.addInitScript(user => {
    localStorage.setItem('fct_token', 'x.y.z');
    localStorage.setItem('fct_user', JSON.stringify(user));
    localStorage.setItem('fct_division', 'intercompany');
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 60000 ? 0 : every(fn, ms, ...rest));
  }, ADMIN);

  // The billing entries as the server holds them: each PUT replaces them.
  let billing = JSON.parse(JSON.stringify(ENTRIES));
  let companies = JSON.parse(JSON.stringify(COMPANIES));
  const puts = [];
  await page.route('**/api/**', route => {
    const req = route.request(), u = new URL(req.url()), p = u.pathname, m = req.method();
    const json = b => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    if (p === '/api/executive/financials') return json({ rows: JOBS, divisions: DIVS, range: null });
    if (p.startsWith('/api/data/')) {
      const key = decodeURIComponent(p.slice('/api/data/'.length));
      if (m === 'PUT') {
        const value = (JSON.parse(req.postData() || '{}') || {}).value;
        puts.push({ key, value });
        if (key === 'fct_intercompany_billing_entries') billing = value;
        if (key === 'fct_intercompany_companies') companies = value;
        return json({ ok: true });
      }
      if (key === 'fct_intercompany_billing_entries') return json({ value: billing, updated_at: null });
      if (key === 'fct_intercompany_companies') return json({ value: companies, updated_at: null });
      if (key === 'fct_quarry_daily') return json({ value: QUARRY_ROWS, updated_at: null });
      return json({ value: null, updated_at: null });
    }
    if (p === '/api/daily-rows' && u.searchParams.get('division') === 'kiewit') return json({ rows: KIEWIT_ROWS, hasMore: false });
    return json({ ok: true, value: null, rows: [], entries: [], employees: [], jobs: [] });
  });

  await page.goto((await BASE) + '/intercompany.html');
  await page.waitForFunction(n => typeof icBillingEntries !== 'undefined' && icBillingEntries.length === n
    && document.querySelectorAll('#dashBody .icd-pend-date').length > 0, ENTRIES.length, { timeout: 20000 });

  // ── Reports ▸ Financials ────────────────────────────────────────────────────
  console.log('\n[Reports ▸ Financials]');
  await page.evaluate(() => { switchTab('reports'); switchRptSubTab('financials'); });
  await page.evaluate(() => runIcFinancials());
  await page.waitForFunction(n => document.querySelectorAll('.ic-fin-jobs tbody tr').length === n, JOBS.length, { timeout: 10000 });
  await sleep(500);   // any <img src=x> a name made has failed by now

  const fin = await page.evaluate(() => ({
    jobs: [...document.querySelectorAll('.ic-fin-jobs tbody tr')].map(tr => [...tr.cells].slice(0, 4)
      .map(td => ({ text: td.textContent, kids: td.children.length }))),
    divs: [...document.querySelectorAll('.ic-fin-table:not(.ic-fin-jobs) tbody tr')].map(tr =>
      ({ text: tr.cells[0].textContent, kids: tr.cells[0].children.length })),
    options: [...document.querySelectorAll('#icFinFilters select option')].filter(o => o.value)
      .map(o => ({ value: o.value, text: o.textContent })),
    chips: [...document.querySelectorAll('#icFinFilters .ic-chip')].map(b => ({ text: b.textContent.trim(), kids: b.children.length })),
  }));
  for (const j of JOBS) {
    const row = fin.jobs.find(r => r[0].text === j.name);
    console.log(`  [${j.name}]`);
    ok('its job row names it as it is, as text', row && row[0].kids === 0, JSON.stringify(fin.jobs.map(r => r[0].text)));
    ok('  with its job number, division and status as they are',
      row && row[1].text === j.jobNumber && row[2].text === j.divisionName && row[3].text === j.status
      && row.every(c => c.kids === 0), JSON.stringify(row));
  }
  ok('the division summary names each division as it is, as text',
    DIVS.every(d => fin.divs.some(r => r.text === d.name && r.kids === 0)), JSON.stringify(fin.divs));
  ok('the division filter lists each division by its name, its value the key',
    DIVS.every(d => fin.options.some(o => o.value === d.key && o.text === d.name)), JSON.stringify(fin.options));
  ok('each status chip reads as the status, as text',
    [...new Set(JOBS.map(j => j.status))].every(s => fin.chips.some(c => c.text === s && c.kids === 0)),
    JSON.stringify(fin.chips));

  // A chip's onclick passes its status in a '…' string.
  const shownAfter = async status => {
    await page.evaluate(s => {
      const b = [...document.querySelectorAll('#icFinFilters .ic-chip')].find(x => x.textContent.trim() === s);
      if (b) b.click();
    }, status);
    await sleep(100);
    return page.evaluate(() => [...document.querySelectorAll('.ic-fin-jobs tbody tr')].map(tr => tr.cells[0].textContent));
  };
  for (const status of [`Owner's Hold`, 'Bid\\Hold <i>x</i>']) {
    const hidden = await shownAfter(status);
    const names = JOBS.filter(j => j.status !== status).map(j => j.name);
    ok(`clicking the "${status}" chip hides its jobs and only those`,
      hidden.length === names.length && names.every(n => hidden.includes(n)), JSON.stringify(hidden));
    const back = await shownAfter(status);
    ok('  and clicking it again brings them back', back.length === JOBS.length, JSON.stringify(back));
  }

  // ── Manage Lists ▸ companies ────────────────────────────────────────────────
  console.log('\n[Manage Lists ▸ companies]');
  await page.evaluate(() => openManageLists());
  await page.waitForFunction(n => document.querySelectorAll('#coListBody .co-item').length === n, COMPANIES.length, { timeout: 10000 });
  const items = await page.evaluate(() => [...document.querySelectorAll('#coListBody .co-item')].map(el => ({
    name: el.querySelector('.co-item-name').textContent,
    tags: [...el.querySelectorAll('.co-item-divs .div-tag')].map(t => ({ text: t.textContent, kids: t.children.length })),
  })));
  ok('each company is listed by its name', COMPANIES.every(c => items.some(i => i.name === c.name)), JSON.stringify(items.map(i => i.name)));
  ok('  and its division tags read as they are, as text',
    items[0] && items[0].tags.length === 2 && items[0].tags[1].text === COMPANIES[0].divisions[1] && items[0].tags.every(t => t.kids === 0),
    JSON.stringify(items[0] && items[0].tags));
  for (const [i, co] of COMPANIES.entries()) {
    const form = await page.evaluate(i => {
      document.querySelectorAll('#coListBody .co-item .btn-co-edit')[i].click();
      return { id: document.getElementById('coEditId').value, name: document.getElementById('coNameInput').value,
               heading: document.getElementById('coFormHeading').textContent };
    }, i);
    ok(`Edit on "${co.name}" (id ${co.id}) loads that company into the form`,
      form.id === co.id && form.name === co.name && form.heading === `Edit — ${co.name}`, JSON.stringify(form));
  }
  await page.evaluate(() => { resetCoForm(); document.querySelectorAll('#coListBody .co-item .btn-co-del')[0].click(); });
  await page.waitForFunction(n => document.querySelectorAll('#coListBody .co-item').length === n, COMPANIES.length - 1, { timeout: 5000 }).catch(() => {});
  const coPut = puts.filter(x => x.key === 'fct_intercompany_companies').pop();
  ok(`Remove on the company whose id is ${COMPANIES[0].id} removes it, and only it`,
    coPut && coPut.value.length === COMPANIES.length - 1 && !coPut.value.some(c => c.id === COMPANIES[0].id),
    JSON.stringify(coPut && coPut.value.map(c => c.id)));
  await page.evaluate(() => closeManageLists());

  // ── Dashboard ▸ company names and dates ─────────────────────────────────────
  console.log('\n[Dashboard ▸ company names and dates]');
  await page.evaluate(() => switchTab('dashboard'));
  await page.waitForFunction(() => document.querySelectorAll('#dashBody .icd-pend-date').length >= 6, null, { timeout: 10000 });
  await sleep(500);   // any <img src=x> a date made has failed by now
  const dash = await page.evaluate(() => {
    const read = sel => [...document.querySelectorAll('#dashBody ' + sel)].map(el => ({
      title: el.getAttribute('title'), text: el.textContent, kids: el.children.length,
      attrs: el.getAttributeNames().sort().join(','),
    }));
    return {
      cos: read('.icd-co-name'), feed: read('.icd-feed-co'), feedDates: read('.icd-feed-date'),
      pendDates: [...document.querySelectorAll('#dashBody .icd-pending-tbl tbody tr')].map(tr =>
        ({ text: tr.cells[1].textContent, kids: tr.cells[1].children.length })),
    };
  });
  for (const name of COMPANY_NAMES) {
    console.log(`  [${name.slice(0, 40)}]`);
    const asIs = x => x.title === name && x.text === name && x.kids === 0 && x.attrs === 'class,title';
    ok('the top companies list it with its name as the tooltip and the text, and no other attribute',
      dash.cos.some(asIs), JSON.stringify(dash.cos.filter(x => x.text.startsWith(name.slice(0, 5)))));
    ok('  and so does the activity feed', dash.feed.some(asIs),
      JSON.stringify(dash.feed.filter(x => x.text.startsWith(name.slice(0, 5)))));
  }
  ok('the activity feed shows a date holding markup as it is, as text',
    dash.feedDates.some(x => x.text === BAD_DATE && x.kids === 0), JSON.stringify(dash.feedDates.map(x => x.text)));
  ok('  and so does the table of entries awaiting an invoice',
    dash.pendDates.some(x => x.text === BAD_DATE && x.kids === 0), JSON.stringify(dash.pendDates.map(x => x.text)));

  // ── Dashboard ▸ invoice and payment dates ───────────────────────────────────
  console.log('\n[Dashboard ▸ pending invoices]');
  for (const e of ENTRIES.slice(0, 2)) {
    puts.length = 0;
    const set = await page.evaluate(id => {
      // Find the entry's row by its company (each entry has its own), and
      // fire its invoice date's onchange the way the date picker does.
      const entry = icBillingEntries.find(x => x.id === id);
      const mine = [...document.querySelectorAll('#dashBody .icd-pend-date')].filter(inp =>
        entry && inp.closest('tr') && inp.closest('tr').cells[2].textContent === entry.company_name);
      if (!mine.length) return { found: 0 };
      const inp = mine[0];
      inp.value = '2026-01-15';
      inp.dispatchEvent(new Event('change'));
      return { found: mine.length };
    }, e.id);
    await sleep(300);
    const put = puts.filter(x => x.key === 'fct_intercompany_billing_entries').pop();
    const saved = put && put.value.find(x => x.id === e.id);
    ok(`setting the invoice date on entry ${e.id} saves it to that entry`,
      set.found > 0 && saved && saved.invoice_sent_date === '2026-01-15', JSON.stringify({ set, saved }));
  }

  // ── Company Info ▸ dates, and delete an entry ───────────────────────────────
  // Clicks the ✕ whose handler names this id, and returns what was saved.
  const deleteVia = async id => {
    puts.length = 0;
    const before = await page.evaluate(() => icBillingEntries.length);
    const found = await page.evaluate(id => {
      const b = [...document.querySelectorAll('#ciBody .ci-del-btn')].find(btn => {
        // The handler names the id; match it against the record it stands for.
        try { return new Function('deleteIcEntry', btn.getAttribute('onclick') + '; return false;')(x => { throw x; }); }
        catch (x) { return x === id; }
      });
      if (b) b.click();
      return !!b;
    }, id);
    await sleep(300);
    const put = puts.filter(x => x.key === 'fct_intercompany_billing_entries').pop();
    return { found, before, put };
  };
  const removedOnly = (id, { found, before, put }) => [`delete on entry ${id} removes it, and only it`,
    found && put && put.value.length === before - 1 && !put.value.some(x => x.id === id),
    JSON.stringify({ found, saved: put && put.value.map(x => x.id) })];
  const tabCount = src => ENTRIES.filter(e => e.source === src).length;
  // Company Info's filter: the option for this id, and the rows shown once it
  // is picked (the filter is put back to all after).
  const pick = id => page.evaluate(id => {
    const sel = document.getElementById('ciCoFilter');
    const opt = [...sel.options].find(o => o.value === id);
    const r = { attrs: opt ? opt.getAttributeNames().join(',') : null, text: opt ? opt.textContent : null };
    sel.value = id;
    sel.dispatchEvent(new Event('change'));
    r.count = document.getElementById('ciCount').textContent;
    sel.value = 'all';
    sel.dispatchEvent(new Event('change'));
    return r;
  }, id);

  console.log('\n[Company Info ▸ trucking]');
  await page.evaluate(() => switchTab('company-info'));
  await page.waitForFunction(n => document.querySelectorAll('#ciBody .ci-del-btn').length === n,
    tabCount('trucking'), { timeout: 10000 });
  const ciDates = await page.evaluate(() => [...document.querySelectorAll('#ciBody tr:has(.ci-del-btn)')]
    .map(tr => ({ text: tr.cells[0].textContent, kids: tr.cells[0].children.length })));
  ok('an entry\'s date holding markup shows as it is, as text',
    ciDates.some(x => x.text === BAD_DATE && x.kids === 0), JSON.stringify(ciDates.map(x => x.text)));
  const coOpt = await pick(ENTRIES[4].company_id);
  ok('the company filter lists a company by its id as stored, and picking it shows its entry',
    coOpt.attrs === 'value' && coOpt.text === CRAFTED && coOpt.count === '1 entry', JSON.stringify(coOpt));
  for (const e of ENTRIES.slice(0, 2)) ok(...removedOnly(e.id, await deleteVia(e.id)));

  for (const [tab, label] of [['dust', 'dust'], ['dust-other-billing', 'dust other billing'], ['dust-ees-other', 'EES other']]) {
    console.log(`\n[Company Info ▸ ${label}]`);
    await page.evaluate(tab => switchCiDiv(tab), tab);
    const shown = await page.waitForFunction(n => document.querySelectorAll('#ciBody .ci-del-btn').length === n,
      tabCount(tab), { timeout: 10000 }).then(() => true, () => false);
    ok(`the tab lists its ${tabCount(tab)} entr${tabCount(tab) === 1 ? 'y' : 'ies'}`, shown);
    const e = ENTRIES.find(x => x.source === tab && x.id.includes(`'`));
    ok(...removedOnly(e.id, await deleteVia(e.id)));
  }

  for (const [tab, what, id, name, date] of [
    ['quarry', 'location', QUARRY_ROWS[0].locationId, QUARRY_ROWS[0].locationName, QUARRY_ROWS[0].date],
    ['kiewit', 'job', KIEWIT_ROWS[0]._projectId, 'Unassigned Project', KIEWIT_ROWS[0].date],
  ]) {
    console.log(`\n[Company Info ▸ ${tab}]`);
    await page.evaluate(tab => switchCiDiv(tab), tab);
    const shown = await page.waitForFunction(() => document.querySelectorAll('#ciBody .ci-mdet-row tbody tr').length > 0,
      null, { timeout: 10000 }).then(() => true, () => false);
    const dates = await page.evaluate(() => [...document.querySelectorAll('#ciBody .ci-mdet-row tbody tr')]
      .map(tr => ({ text: tr.cells[0].textContent, kids: tr.cells[0].children.length })));
    ok('its row shows its date holding markup as it is, as text',
      shown && dates.some(x => x.text === date && x.kids === 0), JSON.stringify(dates.map(x => x.text)));
    const opt = await pick(id);
    ok(`the filter lists the ${what} by its id as stored, and picking it shows its row`,
      opt.attrs === 'value' && opt.text === name && opt.count === '1 entry', JSON.stringify(opt));
  }

  // ── Nothing ran ─────────────────────────────────────────────────────────────
  console.log('\n[the page as a whole]');
  const left = await page.evaluate(() => ({
    ran: (window.__ran || []).slice(),
    made: [...document.querySelectorAll('img[src="x"], field, sod')].map(e => e.outerHTML.slice(0, 80)),
    handlers: [...document.querySelectorAll('*')].flatMap(e => e.getAttributeNames()
      .filter(a => /^on/i.test(a) && /__ran/.test(e.getAttribute(a))).map(a => e.tagName + '[' + a + ']')),
  }));
  ok('nothing in a name ran', left.ran.length === 0, JSON.stringify(left.ran));
  ok('no element and no handler on the page comes from a name', left.made.length === 0 && left.handlers.length === 0,
    JSON.stringify({ made: left.made.slice(0, 4), handlers: left.handlers.slice(0, 4) }));
  ok('no page errors from the time the page opened', errors.length === 0, errors.slice(0, 4).join(' | '));

  await malformedDates(browser);

  await browser.close();
  server.close();
  console.log(`\n${failed === 0 ? '✓' : '✗'} ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); server.close(); process.exit(1); });
