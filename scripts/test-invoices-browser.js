#!/usr/bin/env node
'use strict';
/**
 * A job's invoices, dated, in a real browser: the project card's Invoices
 * list, what it saves, and where the money it carries is read.
 *
 * Run: node scripts/test-invoices-browser.js
 *      (skips cleanly when playwright is not installed: npm i --no-save playwright)
 *      PW_CHROMIUM=/path/to/chrome picks the browser binary.
 *
 * Woodland Hills ran over the new year: worked November 2025 to February
 * 2026, billed in December and again in March. On each division page (Turf,
 * Paving, Kiewit) its card's Invoices list is used as a person would:
 *
 *   - Add Invoice puts a row at the foot with the cursor in its date box; a
 *     date, an invoice number, an amount typed key by key and a note are
 *     taken, the box being typed in keeping the cursor; Invoiced to Date —
 *     no longer typed into — is their total, and the years under the list
 *     set what was billed in each year against the cost dated in it;
 *   - the job saved carries its invoices and, kept in step, Invoiced to Date;
 *   - deleting an invoice asks first: No keeps it, Yes takes it off;
 *   - a job keyed in before invoices were dated shows its one figure as a
 *     row with no date, marked, its note box saying where it came from;
 *     dated, it is saved as the job's first invoice;
 *   - without edit rights (a level1 viewer) the list is read-only.
 *
 * Then, on Turf and Paving, the Home tab: Invoiced vs Cost after Cost Booked,
 * year by year and, with 2026 chosen, month by month — what was billed in
 * each against what Cost Booked has spent there — its breakdown listing the
 * jobs; and the Invoiced figure on Completed and In Progress, with what is
 * left to bill. And on every page, Financials over a year: Invoiced in Range
 * what was billed that year.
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
  const f = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : 'text/html' });
  res.end(fs.readFileSync(f));
});
const BASE = new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + d : '')); }
};
const same  = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sleep = ms => new Promise(r => setTimeout(r, ms));

const PAGES = [
  { file: 'tracker.html',         division: 'turf',   lists: 'fct_lists',        index: 'fct_projects_index',        project: 'fct_project_',        home: true },
  { file: 'paving.html',          division: 'paving', lists: 'fct_paving_lists', index: 'fct_paving_projects_index', project: 'fct_paving_project_', home: true },
  { file: 'kiewit-pinetree.html', division: 'kiewit', lists: 'fct_kiewit_lists', index: 'fct_kiewit_projects_index', project: 'fct_kiewit_project_', home: false },
];

const PROJECTS = [
  { id: 'wh', 'project-name': 'Woodland Hills', status: 'In Progress', 'contract-amount': '170000', invoiced: '',
    'start-date': '2025-11-03', 'end-date': '2026-06-09', site: 'Woodland Hills',
    bidItems: [{ id: 'b1', cost_code: '100', sub_code: 'Turf', quantity: 1, unit_cost: 164970.64, unit: 'LS', change_orders: [] }] },
  { id: 'lg', 'project-name': 'Old Job', status: 'Complete', 'contract-amount': '2000', invoiced: '1800',
    'start-date': '2025-05-01', 'end-date': '2025-06-30',
    bidItems: [{ id: 'b2', cost_code: '100', sub_code: 'Turf', quantity: 1, unit_cost: 1900, unit: 'LS', change_orders: [] }] },
];
const ROWS = [
  { id: 'r1', _projectId: 'wh', date: '2025-11-12', cost_code: '100', sub_code: 'Turf', quantity: '1', total_cost: '500', labor_hours: '8', rate: '30' },
  { id: 'r2', _projectId: 'wh', date: '2026-02-03', cost_code: '100', sub_code: 'Turf', quantity: '1', total_cost: '700', labor_hours: '8', rate: '30' },
  { id: 'r3', _projectId: 'lg', date: '2025-05-05', cost_code: '100', sub_code: 'Turf', quantity: '1', total_cost: '1200', labor_hours: '8', rate: '30' },
];

async function openPage(browser, cfg, user) {
  // en-US: a date box takes month, day, then year, as the keys typed below.
  const ctx  = await browser.newContext({ viewport: { width: 1500, height: 1000 }, locale: 'en-US' });
  const page = await ctx.newPage();
  const errors = [], saved = {};
  let idxTs = 1000;
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(({ division, user }) => {
    localStorage.setItem('fct_token', 'x.y.z');
    localStorage.setItem('fct_user', JSON.stringify(user));
    localStorage.setItem('fct_division', division);
    ['turf', 'paving', 'kiewit', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    // The minute's poll of every list is not run: it reads the jobs back after
    // a save of the page's own, and the Project Dashboard drawn again closes
    // the card being typed in. Here a person types and reads; the poll's wait
    // for a save not landed is checked in scripts/test-invoices.js.
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 60000 ? 0 : every(fn, ms, ...rest));
  }, { division: cfg.division, user });
  await page.route('**/api/**', async route => {
    const req = route.request();
    const u = new URL(req.url());
    const p = u.pathname, m = req.method();
    const json = (b, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    if (p === '/api/daily-rows') {
      if (m !== 'GET') return json({ ok: true });
      const since = u.searchParams.get('since') || '', pid = u.searchParams.get('projectId') || '';
      const rows = ROWS.filter(r => (!pid || r._projectId === pid) && (!since || r.date >= since));
      return json({ rows: rows.map(r => ({ ...r })), hasMore: false });
    }
    if (p === '/api/purchase-orders') return json(m === 'GET' ? { purchaseOrders: [], updatedAt: null } : { ok: true });
    if (p === '/api/deadlines') return json(m === 'GET' ? { deadlines: [] } : { ok: true });
    if (p === '/api/job-overtime') return json({ jobs: {} });
    if (p === '/api/data/_batch') {
      const keys = (u.searchParams.get('keys') || '').split(',');
      const values = {};
      for (const pr of PROJECTS) {
        const k = cfg.project + pr.id;
        if (keys.includes(k)) values[k] = JSON.parse(JSON.stringify(saved[k] || pr));
      }
      if (keys.includes(cfg.lists)) values[cfg.lists] = { equipment: [], employees: [], suppliers: [] };
      return json({ values });
    }
    if (p === '/api/data/' + cfg.index) {
      if (m === 'PUT') { try { idxTs = JSON.parse(req.postData() || '{}').value._ts || idxTs; } catch { /* kept */ } return json({ ok: true }); }
      return json({ value: { ids: PROJECTS.map(pr => pr.id), _ts: idxTs } });
    }
    if (m === 'PUT' && p.startsWith('/api/data/')) {
      const k = decodeURIComponent(p.slice('/api/data/'.length));
      if (k.startsWith(cfg.project)) { try { saved[k] = JSON.parse(req.postData() || '{}').value; } catch { /* kept */ } }
      return json({ ok: true });
    }
    if (p.startsWith('/api/data/')) return json({ value: null });
    return json({});
  });
  await page.goto((await BASE) + '/' + cfg.file);
  await page.waitForFunction(n => typeof projectsList !== 'undefined' && projectsList.length === n
    && typeof getAllDailyRows === 'function' && getAllDailyRows().length === 3, PROJECTS.length, { timeout: 30000 });
  await page.evaluate(() => (typeof _drBackfillDone !== 'undefined' ? _drBackfillDone : null));
  return { ctx, page, errors, saved };
}

const ADMIN = { id: 7, username: 'office', role: 'admin', companyCode: 'FCT', isPlatformAdmin: true, allowedDivisions: ['turf', 'paving', 'kiewit'] };
const VIEWER = d => ({ id: 8, username: 'viewer', role: 'level1', companyCode: 'FCT', allowedDivisions: [d], divisionRoles: { [d]: 'level1' } });

// The job's card opened as a click on it from Home opens it (goToProject).
// Paving draws the dashboard once more a moment after the tab is shown (a
// setTimeout of its tab switch), which can land after goToProject has opened
// the card, and closes it: the card is opened again then, as a person would.
async function openCard(page, id) {
  await page.evaluate(id => goToProject(id), id);
  await page.evaluate(() => new Promise(r => setTimeout(() => requestAnimationFrame(() => r()), 50)));
  await page.evaluate(id => { const c = document.getElementById('pcard-' + id); if (c && !c.classList.contains('expanded')) toggleCard(id); }, id);
  await page.waitForFunction(id => { const c = document.getElementById('pcard-' + id); return c && c.classList.contains('expanded'); }, id, { timeout: 10000 });
  await page.evaluate(id => document.getElementById('inv-block-' + id).scrollIntoView({ block: 'center' }), id);
}
const block = (page, id) => page.evaluate(id => {
  const tx = e => (e ? e.textContent.replace(/\s+/g, ' ').trim() : '');
  const b = document.getElementById('inv-block-' + id);
  const total = document.getElementById('inv-total-' + id);
  return {
    total: total ? total.value : null, totalDisabled: total ? total.disabled : null,
    rows: [...b.querySelectorAll('.inv-table tbody tr')].map(tr => ({
      id: tr.dataset.inv, undated: tr.classList.contains('inv-undated'),
      boxes: [...tr.querySelectorAll('input')].map(i => i.value), disabled: [...tr.querySelectorAll('input')].every(i => i.disabled),
      note: tr.querySelectorAll('input')[3] ? tr.querySelectorAll('input')[3].placeholder : '', del: Boolean(tr.querySelector('.del-btn')),
      // The date box as drawn: with no edge, an edge, or the no-date yellow one.
      mark: (() => {
        const i = tr.querySelector('input[type="date"]');
        if (!i) return null;
        const cs = getComputedStyle(i);
        if (cs.borderTopStyle === 'none' || !parseFloat(cs.borderTopWidth)) return 'no edge';
        const probe = document.createElement('span');
        probe.style.color = 'var(--yellow)';
        document.body.appendChild(probe);
        const yellow = getComputedStyle(probe).color;
        probe.remove();
        return cs.borderTopColor === yellow ? 'yellow edge' : 'edge';
      })() })),
    years: [...b.querySelectorAll('.inv-years-table tr')].map(tr => [...tr.children].map(c => tx(c)).join(' ')),
    add: Boolean(b.querySelector('.inv-add')), empty: tx(b.querySelector('.inv-empty')), note: tx(b.querySelector('.inv-years-note')),
  };
}, id);
const box = (id, n, k) => `#inv-block-${id} .inv-table tbody tr:nth-child(${n}) td:nth-child(${k}) input`;
const savedOf = (o, cfg, id) => o.saved[cfg.project + id];
async function savedComes(o, cfg, id, cond, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = savedOf(o, cfg, id); if (v && cond(v)) return v; await sleep(100); }
  return savedOf(o, cfg, id);
}
const lines = v => (v && Array.isArray(v.invoices) ? v.invoices.map(l => [l.date, l.amount, l.number || '', l.note || '']) : null);

async function runPage(browser, cfg) {
  console.log(`\n${cfg.file}`);
  const o = await openPage(browser, cfg, ADMIN);
  const { page } = o;
  try {
    await openCard(page, 'wh');
    let b = await block(page, 'wh');
    ok('a job not yet billed: Invoiced to Date is empty and not typed into, the list says there is nothing yet, Add Invoice is there',
      b.total === '' && b.totalDisabled === true && b.rows.length === 0 && b.empty.startsWith('No invoices yet.') && b.add, JSON.stringify(b));

    // ── Add two invoices, one a year ──
    await page.click('#inv-block-wh .inv-add');
    const focus1 = await page.evaluate(() => { const a = document.activeElement; return a && a.type === 'date' && a.closest('tr') && a.closest('tr').dataset.inv; });
    b = await block(page, 'wh');
    ok('Add Invoice puts a row at the foot, marked as having no date, the cursor in its date box',
      b.rows.length === 1 && b.rows[0].undated && Boolean(focus1) && focus1 === b.rows[0].id, JSON.stringify([b.rows, focus1]));
    // The no-date yellow is for a box left undated: the one with the cursor
    // shows the page's focus colour, as every box being typed in does.
    const focusEdge = await page.evaluate(() => {
      const a = document.activeElement;
      const probe = document.createElement('span');
      probe.style.color = 'var(--green)';
      document.body.appendChild(probe);
      const green = getComputedStyle(probe).color;
      probe.remove();
      return a && a.type === 'date' ? [getComputedStyle(a).borderTopColor, green] : null;
    });
    ok('  its date box, with the cursor in it, drawn in the focus colour, not the no-date yellow',
      b.rows[0].mark === 'edge' && Boolean(focusEdge) && focusEdge[0] === focusEdge[1], JSON.stringify([b.rows[0].mark, focusEdge]));
    await page.fill(box('wh', 1, 1), '2025-12-15');
    await page.fill(box('wh', 1, 2), '1001');
    await page.click(box('wh', 1, 3));
    const kept = [];
    for (const ch of '3000') {
      await page.keyboard.type(ch);
      kept.push(await page.evaluate(() => { const a = document.activeElement; return a && a.getAttribute('aria-label') === 'Amount' ? a.value : null; }));
    }
    ok('an amount typed key by key keeps the cursor in its box, every key taken', same(kept, ['3', '30', '300', '3000']), JSON.stringify(kept));
    b = await block(page, 'wh');
    ok('  Invoiced to Date follows as it is typed, and the row is dated', b.total === '$3,000.00' && !b.rows[0].undated, JSON.stringify(b));
    await page.click('#inv-block-wh .inv-add');
    await page.fill(box('wh', 2, 1), '2026-03-31');
    await page.fill(box('wh', 2, 2), '1002');
    await page.fill(box('wh', 2, 3), '2000');
    await page.fill(box('wh', 2, 4), 'final <b>bill</b>');
    b = await block(page, 'wh');
    ok('two invoices, one a year: Invoiced to Date is both', b.total === '$5,000.00', b.total);
    ok('  the years under the list set what was billed in each against the cost dated in it, newest first',
      same(b.years, ['Year Invoiced Cost Invoiced − Cost', '2026 $2,000.00 $700.00 $1,300.00', '2025 $3,000.00 $500.00 $2,500.00',
                     'Total $5,000.00 $1,200.00 $3,800.00']), JSON.stringify(b.years));
    let sv = await savedComes(o, cfg, 'wh', v => (v.invoices || []).length === 2 && v.invoices[1].note === 'final <b>bill</b>');
    ok('the job saved carries its invoices, and Invoiced to Date kept in step',
      same(lines(sv), [['2025-12-15', '3000', '1001', ''], ['2026-03-31', '2000', '1002', 'final <b>bill</b>']]) && sv.invoiced === '5000',
      JSON.stringify(sv && { invoices: sv.invoices, invoiced: sv.invoiced }));
    // A colleague's save draws the Project Dashboard anew (the poll): the card
    // being filled in stays open, its list as it was.
    await page.evaluate(() => renderProjectInfoComputed());
    b = await block(page, 'wh');
    ok('a redraw of the Project Dashboard keeps the card being filled in open, its invoices as they were',
      await page.evaluate(() => document.getElementById('pcard-wh').classList.contains('expanded')) && b.rows.length === 2 && b.total === '$5,000.00',
      JSON.stringify(b.total));
    ok('  a note is kept as typed, and shown as text', (await page.inputValue(box('wh', 2, 4))) === 'final <b>bill</b>'
      && !(await page.evaluate(() => document.querySelector('#inv-block-wh .inv-table b'))));

    // ── Delete, asked first ──
    let asked = '';
    page.once('dialog', d => { asked = d.message(); d.dismiss().catch(() => {}); });
    await page.click('#inv-block-wh .inv-table tbody tr:nth-child(1) .del-btn');
    b = await block(page, 'wh');
    ok('deleting an invoice asks first, naming it; No keeps it',
      /Delete the invoice 1001 for \$3,000\.00 dated 12\/15\/2025\?/.test(asked) && b.rows.length === 2 && b.total === '$5,000.00', JSON.stringify([asked, b.total]));
    page.once('dialog', d => d.accept().catch(() => {}));
    await page.click('#inv-block-wh .inv-table tbody tr:nth-child(1) .del-btn');
    b = await block(page, 'wh');
    sv = await savedComes(o, cfg, 'wh', v => (v.invoices || []).length === 1);
    ok('  Yes takes it off, Invoiced to Date and the save following',
      b.rows.length === 1 && b.total === '$2,000.00' && same(lines(sv), [['2026-03-31', '2000', '1002', 'final <b>bill</b>']]) && sv.invoiced === '2000',
      JSON.stringify([b.total, lines(sv)]));
    // Put December's back, for the figures read below.
    await page.click('#inv-block-wh .inv-add');
    await page.fill(box('wh', 2, 1), '2025-12-15');
    await page.fill(box('wh', 2, 3), '3000');
    await savedComes(o, cfg, 'wh', v => (v.invoices || []).length === 2 && v.invoiced === '5000');

    // ── The old figure ──
    await openCard(page, 'lg');
    b = await block(page, 'lg');
    ok('a job keyed in before invoices were dated shows its figure as one row with no date, marked, saying where it came from',
      b.total === '$1,800.00' && b.rows.length === 1 && b.rows[0].undated && b.rows[0].boxes[2] === '1800' && b.rows[0].boxes[0] === ''
      && b.rows[0].note === 'Carried over from Invoiced to Date', JSON.stringify(b.rows));
    // Drawn so: the page's own rule for a box in a table cell drew these
    // boxes with no edge, and so the yellow on none.
    ok('  its date box drawn with the no-date yellow edge, the boxes of a dated row with an edge of their own',
      b.rows[0].mark === 'yellow edge' && (await block(page, 'wh')).rows.every(r => r.mark === 'edge'),
      JSON.stringify([b.rows[0].mark, (await block(page, 'wh')).rows.map(r => r.mark)]));
    ok('  and the years under the list say it counts in no year until dated',
      b.years.includes('No date $1,800.00 — —') && b.note.includes('$1,800.00 invoiced has no date, so it counts in no year'), JSON.stringify([b.years, b.note]));
    await page.fill(box('lg', 1, 1), '2025-06-30');
    sv = await savedComes(o, cfg, 'lg', v => Array.isArray(v.invoices));
    b = await block(page, 'lg');
    ok('dated, it is saved as the job\'s first invoice, Invoiced to Date unchanged',
      same(lines(sv), [['2025-06-30', '1800', '', '']]) && sv.invoices[0].id === 'invoiced-to-date' && sv.invoiced === '1800'
      && !b.rows[0].undated && b.years.includes('2025 $1,800.00 $1,200.00 $600.00'), JSON.stringify([lines(sv), b.years]));

    // ── Home ──
    if (cfg.home) {
      await page.evaluate(() => { document.querySelector('.tab-btn[data-tab="home"]').click(); });
      await page.waitForSelector('#home-content .stage-card');
      const card = () => page.evaluate(() => {
        const tx = e => (e ? e.textContent.replace(/\s+/g, ' ').trim() : '');
        const cards = [...document.querySelectorAll('#home-content .stage-stack > .stage-card')];
        const c = cards.find(x => tx(x.querySelector('.stage-name')) === 'Invoiced vs Cost');
        return { order: cards.map(x => tx(x.querySelector('.stage-name'))), basis: c ? tx(c.querySelector('.stage-basis')) : null,
          tiles: c ? [...c.querySelectorAll('.home-metric-item')].map(t => [tx(t.querySelector('.home-metric-label')), tx(t.querySelector('.home-metric-value')), tx(t.querySelector('.home-metric-sub'))]) : [],
          rows: c ? [...c.querySelectorAll('.stage-table tbody tr')].map(tr => [...tr.children].map(td => tx(td))) : [],
          note: c ? tx(c.querySelector('.stage-note')) : null, empty: c ? tx(c.querySelector('.stage-empty')) : null };
      });
      let h = await card();
      ok('Home: Invoiced vs Cost follows Cost Booked, by year of invoice',
        same(h.order.slice(-2), ['Cost Booked', 'Invoiced vs Cost']) && h.basis === 'by year of invoice', JSON.stringify([h.order, h.basis]));
      ok('  each year what was billed in it against the cost booked there, and the one less the other',
        same(h.rows, [['2026', '$2,000', '$700', '$1,300', '65.0%'], ['2025', '$4,800', '$1,700', '$3,100', '64.6%']]), JSON.stringify(h.rows));
      ok('  its tiles: invoiced, cost booked, and what was billed over cost',
        same(h.tiles, [['Invoiced', '$6,800', '3 invoices on 2 jobs'], ['Cost Booked', '$2,400', 'as the card above'],
                       ['Invoiced Less Cost', '$4,400', '64.7% of what was invoiced']]), JSON.stringify(h.tiles));
      await page.selectOption('#home-content .stage-period select', '2026');
      await page.waitForFunction(() => /by month of invoice/.test(document.querySelector('#home-content').textContent));
      h = await card();
      ok('2026 chosen: month by month — February\'s spend not billed until March',
        same(h.rows, [['Mar 2026', '$2,000', '$0', '$2,000', '100.0%'], ['Feb 2026', '$0', '$700', '-$700', '—']])
        && h.tiles[0][1] === '$2,000' && h.tiles[1][1] === '$700', JSON.stringify([h.rows, h.tiles]));
      // Scrolled to first, as a person would: a scroll closes a pinned
      // breakdown, and a click's own scroll into view comes after it opens.
      await page.evaluate(() => document.querySelector('#home-content [data-sb="inv|*|amount"]').scrollIntoView({ block: 'center' }));
      await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 50)))));
      await page.click('#home-content [data-sb="inv|*|amount"]');
      const tip = await page.evaluate(() => {
        const t = document.querySelector('.stage-tip.pinned');
        return t ? [...t.querySelectorAll('tbody tr')].map(tr => [...tr.children].map(td => td.innerText.replace(/\s+/g, ' ').trim()).join(' | ')) : null;
      });
      ok('  its Invoiced figure, clicked, lists the jobs billed in the period',
        same(tip, ['Woodland Hills now In Progress | $2,000 | 1']), JSON.stringify(tip));
      await page.keyboard.press('Escape');
      // A period with cost and no invoice of its own, every invoice dated —
      // February's spend, billed in March — is the card's own comparison:
      // work done and not yet billed. It read "No invoices yet".
      const PART = '#home-content .stage-period select[aria-label="Period: part of the year"]';
      await page.selectOption(PART, '02');
      await page.waitForFunction(() => /Feb 2026/.test(document.querySelector('#home-content').textContent));
      h = await card();
      ok('February 2026 — cost booked, no invoice dated in it: Invoiced $0 against the cost, not "No invoices yet"',
        same(h.rows, [['Feb 2026', '$0', '$700', '-$700', '—']]) && h.tiles[0][1] === '$0' && /^none dated in /.test(h.tiles[0][2])
        && h.tiles[1][1] === '$700' && h.tiles[2][1] === '-$700' && !h.empty, JSON.stringify([h.rows, h.tiles, h.empty]));
      // History keyed in late: a job filed under 2023 with Set years, its
      // entries dated January 2026, so they count in 2023 — Cost Booked says
      // no cost counts in January. The card under it said no daily entry was
      // dated in January.
      await page.evaluate(() => {
        const row = (id, date, cost) => ({ id, _projectId: 'hk', date, cost_code: '100', sub_code: 'Turf', quantity: '1', total_cost: cost, labor_hours: '8', rate: '30' });
        projectsList.push({ id: 'hk', 'project-name': 'History Keyed', status: 'Complete', 'home-year': '2023', bidItems: [], invoices: [],
          dailyRows: [row('h1', '2026-01-12', '6000'), row('h2', '2026-01-13', '4000')] });
        renderHomeTab();
      });
      await page.selectOption(PART, '01');
      await page.waitForFunction(() => /January 2026/.test(document.querySelector('#home-content').textContent));
      h = await card();
      const costEmpty = await page.evaluate(() => {
        const c = [...document.querySelectorAll('#home-content .stage-stack > .stage-card')]
          .find(x => x.querySelector('.stage-name').textContent.trim() === 'Cost Booked');
        const e = c && c.querySelector('.stage-empty');
        return e ? e.textContent.replace(/\s+/g, ' ').trim() : null;
      });
      ok('January 2026 — its only entries filed under 2023 with Set years, no invoice dated in it: no cost counts there, as Cost Booked says, not "no daily entry dated"',
        costEmpty === 'No cost counts in January 2026.' && h.empty === 'No invoice dated in January 2026, and no cost counts in it.',
        JSON.stringify([costEmpty, h.empty]));
      // A credit memo the only invoice dated in January: what was invoiced
      // there is negative. Its Invoiced Less Cost said "nothing invoiced" beside
      // the Invoiced tile counting the invoice.
      await page.evaluate(() => {
        projectsList.push({ id: 'cm', 'project-name': 'Credit Memo Job', status: 'Complete', bidItems: [], dailyRows: [],
          invoices: [{ id: 'cm1', date: '2026-01-20', amount: '-500', number: 'CM-1', note: 'credit' }] });
        renderHomeTab();
      });
      await page.waitForFunction(() => /January 2026/.test(document.querySelector('#home-content').textContent));
      h = await card();
      ok('  a credit the only invoice dated in it: Invoiced -$500 on 1 invoice, and Invoiced Less Cost says more was credited than invoiced, not "nothing invoiced"',
        same(h.tiles[0], ['Invoiced', '-$500', '1 invoice on 1 job']) && same(h.tiles[2], ['Invoiced Less Cost', '-$500', 'more credited than invoiced']),
        JSON.stringify(h.tiles));
      await page.evaluate(() => { projectsList = projectsList.filter(p => p.id !== 'cm'); renderHomeTab(); });
      await page.evaluate(() => { projectsList = projectsList.filter(p => p.id !== 'hk'); renderHomeTab(); });
      await page.selectOption(PART, '');
      await page.selectOption('#home-content .stage-period select', '');
      await page.waitForFunction(() => /by year of invoice/.test(document.querySelector('#home-content').textContent));
      const stage = await page.evaluate(() => {
        const tx = e => (e ? e.textContent.replace(/\s+/g, ' ').trim() : '');
        const out = {};
        document.querySelectorAll('#home-content .stage-stack > .stage-card').forEach(c => {
          const t = [...c.querySelectorAll('.home-metric-item')].find(x => tx(x.querySelector('.home-metric-label')) === 'Invoiced Revenue'
            && x.dataset.sb && !x.dataset.sb.startsWith('inv|'));
          if (t) out[tx(c.querySelector('.stage-name'))] = [tx(t.querySelector('.home-metric-value')), tx(t.querySelector('.home-metric-sub'))];
        });
        return out;
      });
      ok('Completed and In Progress carry what their jobs have invoiced, and what is left to bill on their contracts',
        same(stage, { 'Completed': ['$1,800', '$200 left to bill'], 'In Progress': ['$5,000', '$165,000 left to bill'] }), JSON.stringify(stage));

      // Two more completed jobs: one billed past its contract (a change order
      // billed and never keyed into the revised amount), one with its
      // retention still to bill. Added up as one figure, the one cancelled
      // the other and the tile read "$200 left to bill".
      await page.evaluate(() => {
        const job = (id, name, contract, billed) => ({ id, 'project-name': name, status: 'Complete', 'contract-amount': contract,
          dailyRows: [], bidItems: [], invoices: [{ id: id + '1', date: '2025-08-01', amount: billed, number: '', note: '' }] });
        projectsList.push(job('ob', 'Over Billed', '50000', '60000'), job('rd', 'Retention Due', '40000', '30000'));
        renderHomeTab();
      });
      const doneTile = await page.evaluate(() => {
        const tx = e => (e ? e.textContent.replace(/\s+/g, ' ').trim() : '');
        const c = [...document.querySelectorAll('#home-content .stage-stack > .stage-card')].find(x => tx(x.querySelector('.stage-name')) === 'Completed');
        const t = c && [...c.querySelectorAll('.home-metric-item')].find(x => tx(x.querySelector('.home-metric-label')) === 'Invoiced Revenue');
        return t ? [tx(t.querySelector('.home-metric-value')), tx(t.querySelector('.home-metric-sub')), t.dataset.sb] : null;
      });
      ok('a job billed past its contract takes nothing off another\'s: what is left to bill and what was billed over, each its own',
        doneTile && same(doneTile.slice(0, 2), ['$91,800', '$10,200 left to bill · $10,000 over contract']), JSON.stringify(doneTile));
      if (doneTile) {
        const at = `#home-content [data-sb="${doneTile[2]}"]`;
        await page.evaluate(sel => document.querySelector(sel).scrollIntoView({ block: 'center' }), at);
        await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 50)))));
        await page.click(at);
        const left = await page.evaluate(() => {
          const t = document.querySelector('.stage-tip.pinned');
          const last = tr => { const c = [...tr.children]; return c[c.length - 1].innerText.replace(/\s+/g, ' ').trim(); };
          return t ? { rows: [...t.querySelectorAll('tbody tr')].map(last), total: [...t.querySelectorAll('tfoot tr')].map(last) } : null;
        });
        ok('  its breakdown\'s Left to Bill, job by job, and a total that adds up the same way',
          left && same(left.rows, ['$10,000 over', '$10,000', '$200']) && same(left.total, ['$10,200 · $10,000 over']), JSON.stringify(left));
        await page.keyboard.press('Escape');
      }
      await page.evaluate(() => { projectsList = projectsList.filter(p => p.id !== 'ob' && p.id !== 'rd'); renderHomeTab(); });
    }

    // ── Financials over a year ──
    await page.evaluate(() => analyticsSwitchTab('financials'));
    await page.waitForSelector('#fin-preset');
    const finYear = async preset => {
      await page.selectOption('#fin-preset', preset);
      return page.evaluate(() => {
        const t = document.querySelector('#fin-table table');
        const hs = [...t.querySelectorAll('thead th')].map(th => th.textContent.trim());
        const out = {};
        t.querySelectorAll('tbody tr').forEach(tr => {
          const cs = [...tr.children].map(td => td.textContent.replace(/\s+/g, ' ').trim());
          const name = tr.querySelector('.pt-name').textContent.trim();
          out[name] = { inv: cs[hs.indexOf('Invoiced in Range')], net: cs[hs.indexOf('Net in Range')], act: cs[hs.indexOf('Actual in Range')] };
        });
        return out;
      });
    };
    const f25 = await finYear('y2025'), f26 = await finYear('y2026');
    ok('Financials, all of 2025: what each job billed that year, against what it spent',
      f25['Woodland Hills'].inv === '$3,000.00' && f25['Woodland Hills'].act === '$500.00' && f25['Woodland Hills'].net.startsWith('$2,500.00')
      && f25['Old Job'].inv === '$1,800.00', JSON.stringify(f25));
    ok('  all of 2026: the March invoice against February\'s spend, the old job in no row',
      f26['Woodland Hills'].inv === '$2,000.00' && f26['Woodland Hills'].act === '$700.00' && !f26['Old Job'], JSON.stringify(f26));

    // ── An arrow key in a new invoice's empty year ──
    // Month and day typed, then ArrowUp in the year: Chromium starts it at
    // this year. Given a min it started there instead, 1900, and the invoice
    // counted in 1900; ArrowDown, from a max of 2999, in 2999. Its 9999 now
    // is no date, and the line is left flagged to be dated.
    await openCard(page, 'wh');
    const thisYear = await page.evaluate(() => new Date().getFullYear());
    const arrowed = async key => {
      await page.click('#inv-block-wh .inv-add');
      for (const k of ['1', '2', '1', '5', key]) await page.keyboard.press(k);
      const id = await page.evaluate(() => { const a = document.activeElement; return a && a.type === 'date' ? a.closest('tr').dataset.inv : null; });
      const at = await page.evaluate(id => {
        const l = (getProj('wh').invoices || []).find(x => x.id === id);
        const tr = document.querySelector(`#inv-block-wh tr[data-inv="${id}"]`);
        return { date: l ? l.date : null, undated: tr ? tr.classList.contains('inv-undated') : null };
      }, id);
      return { id, ...at };
    };
    const up = await arrowed('ArrowUp');
    ok('12 15 typed in a new invoice\'s date box, then ArrowUp in its empty year: dated this year, as Chromium has it',
      Boolean(up.id) && up.date === thisYear + '-12-15' && up.undated === false, JSON.stringify(up));
    const down = await arrowed('ArrowDown');
    ok('  ArrowDown there: no year it could count in — the line left with no date, flagged to be dated',
      Boolean(down.id) && down.date === '' && down.undated === true, JSON.stringify(down));
    sv = await savedComes(o, cfg, 'wh', v => (v.invoices || []).some(l => l.id === up.id && l.date) && (v.invoices || []).some(l => l.id === down.id));
    const savedLine = id => (sv && sv.invoices || []).find(l => l.id === id) || {};
    ok('  and saved so', savedLine(up.id).date === thisYear + '-12-15' && savedLine(down.id).date === '', JSON.stringify(sv && sv.invoices));
    ok('no page errors (control)', !o.errors.length, o.errors.join(' | '));
  } finally {
    await o.ctx.close();
  }

  // ── Without edit rights ──
  const v = await openPage(browser, cfg, VIEWER(cfg.division));
  try {
    await openCard(v.page, 'lg');
    const b = await block(v.page, 'lg');
    ok('a level1 viewer sees the invoices, read-only: no Add Invoice, no delete, every box disabled',
      !b.add && b.rows.length === 1 && b.rows.every(r => r.disabled && !r.del) && b.total === '$1,800.00', JSON.stringify(b));
    ok('  with no page errors (control)', !v.errors.length, v.errors.join(' | '));
  } finally {
    await v.ctx.close();
  }
}

(async () => {
  const browser = await chromium.launch({ executablePath: fs.existsSync(CHROME) ? CHROME : undefined });
  try {
    for (const cfg of PAGES) await runPage(browser, cfg);
  } catch (e) {
    failed++;
    console.log('  ✗ the run stopped: ' + (e && e.stack || e));
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
