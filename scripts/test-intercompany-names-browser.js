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
 * Checked over a stub server: the Financials job and division tables show each
 * name, job number, division and status as it is, with nothing made from one
 * and nothing run; a status chip holding an apostrophe or a backslash toggles
 * its jobs; and Edit, the invoice date and delete each reach the record whose
 * id holds an apostrophe. The page raises no error from the time it opens.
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

const ADMIN = { id: 7, username: 'office', role: 'admin', companyCode: 'FCT', companyName: 'Force Corp',
  isPlatformAdmin: true, allowedDivisions: ['turf', 'paving', 'kiewit', 'intercompany'],
  divisionRoles: { turf: 'admin', paving: 'admin', kiewit: 'admin', intercompany: 'admin' } };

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
      return json({ value: null, updated_at: null });
    }
    return json({ ok: true, value: null, rows: [], entries: [], employees: [], jobs: [] });
  });

  await page.goto((await BASE) + '/intercompany.html');
  await page.waitForFunction(() => typeof icBillingEntries !== 'undefined' && icBillingEntries.length === 3
    && document.querySelectorAll('#dashBody .icd-pend-date').length > 0, null, { timeout: 20000 });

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

  // ── Dashboard ▸ invoice and payment dates ───────────────────────────────────
  console.log('\n[Dashboard ▸ pending invoices]');
  await page.evaluate(() => switchTab('dashboard'));
  await page.waitForFunction(() => document.querySelectorAll('#dashBody .icd-pend-date').length >= 6, null, { timeout: 10000 });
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

  // ── Company Info ▸ delete an entry ──────────────────────────────────────────
  console.log('\n[Company Info ▸ delete]');
  await page.evaluate(() => switchTab('company-info'));
  await page.waitForFunction(() => document.querySelectorAll('#ciBody .ci-del-btn').length === 3, null, { timeout: 10000 });
  for (const e of ENTRIES.slice(0, 2)) {
    puts.length = 0;
    const before = await page.evaluate(() => icBillingEntries.length);
    await page.evaluate(id => {
      const b = [...document.querySelectorAll('#ciBody .ci-del-btn')].find(btn => {
        // The handler names the id; match it against the record it stands for.
        try { return new Function('deleteIcEntry', btn.getAttribute('onclick') + '; return false;')(x => { throw x; }); }
        catch (x) { return x === id; }
      });
      if (b) b.click();
    }, e.id);
    await sleep(300);
    const put = puts.filter(x => x.key === 'fct_intercompany_billing_entries').pop();
    ok(`delete on entry ${e.id} removes it, and only it`,
      put && put.value.length === before - 1 && !put.value.some(x => x.id === e.id), JSON.stringify(put && put.value.map(x => x.id)));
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

  await browser.close();
  server.close();
  console.log(`\n${failed === 0 ? '✓' : '✗'} ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); server.close(); process.exit(1); });
