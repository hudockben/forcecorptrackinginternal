#!/usr/bin/env node
'use strict';
/**
 * The Material list on a bid line, in a real browser: its Qty column, and a PO
 * number followed to its order on the Purchase Orders tab.
 *
 * Run: node scripts/test-bid-material-po-jump-browser.js
 *      (Chromium at PW_CHROMIUM or /opt/pw-browsers/chromium; skips when
 *       playwright or Chromium is missing)
 *
 * The yellow Material tag under a sub code opens a list of what was booked to
 * it. That list said what each entry cost and where it came from, and to see
 * how much was bought, or the order itself, someone had to leave the bid, find
 * the Purchase Orders tab, search the number and open its deliveries. Now each
 * entry has its quantity, and a PO entry's number is a link that does the
 * rest. scripts/test-bid-material-tag.js holds the helpers to their rules in
 * jsdom; this follows the link for real, on tracker.html, paving.html and
 * kiewit-pinetree.html, against an API that keeps a job and its orders in
 * memory:
 *
 *  - the list: named columns that stay in sight while it scrolls, a quantity
 *    on every entry that has one and a dash on one that has none, PO numbers
 *    that read as links, and all of it inside the list's own width, the note
 *    under an amount an imported total capped included: on one line that note
 *    pushed the amounts a sideways scroll away
 *  - a click on a PO number: the list and the bid page close, the Purchase
 *    Orders tab is showing, searched down to that order with its filters
 *    cleared and its deliveries open, and the delivery the entry came off is
 *    picked out and on screen. Paving and Kiewit draw a tab a moment after
 *    they show it, which took the mark straight off again
 *  - where it lands: the tab from its top when the delivery shows from there;
 *    the order's own row at the top with the delivery under it when it is
 *    further down; a delivery too far down a long order for both, on its own
 *  - an order whose number another job's order shares, an order split between
 *    jobs, a delivery entered on Daily Tracking, and an order with no number
 *    on a later page of the list
 *  - the keyboard and a touch screen follow the link as a mouse does; a click
 *    on the invoice # beside it follows nothing
 *  - a double click follows it once. Its second click lands on whatever the
 *    first one put under the pointer, which on the Purchase Orders tab was as
 *    often as not an invoice # box of the order just opened: focused, its
 *    number selected, the next key typed over it. That click is let go by,
 *    and a click there half a second later is an ordinary one again
 *  - an order deleted since the list was opened is not followed: the list is
 *    read again in its place
 *  - a phone has no Purchase Orders tab, so no links, and still room for
 *    every column
 *  - none of it saves anything, and nothing throws; an edit typed into the
 *    bid and not saved yet is sent as the link closes the bid page, and the
 *    delivery is still picked out when that save comes back
 */
let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
const http = require('http');
const fs   = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const CHROME = [process.env.PW_CHROMIUM, '/opt/pw-browsers/chromium', '/opt/pw-browsers/chromium-1194/chrome-linux/chrome']
  .find(p => p && fs.existsSync(p));
if (!CHROME) { console.log('no Chrome/Chromium on this box — skipping'); process.exit(0); }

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

const PAGES = [
  { file: 'tracker.html',         division: 'turf',   lists: 'fct_lists',
    index: 'fct_projects_index',        project: 'fct_project_' },
  { file: 'paving.html',          division: 'paving', lists: 'fct_paving_lists',
    index: 'fct_paving_projects_index', project: 'fct_paving_project_' },
  { file: 'kiewit-pinetree.html', division: 'kiewit', lists: 'fct_kiewit_lists',
    index: 'fct_kiewit_projects_index', project: 'fct_kiewit_project_' },
];

// ── The job ──────────────────────────────────────────────────────────────────
// Stone base on a standing order, twenty-two tickets of it, with a hand load
// and a few bags picked up at a store; fabric on an order whose number another
// job's order shares, and on a row off an imported sheet whose Total Cost has
// room for only half of it; and pipe three ways: on an order split with another
// job, entered on Daily Tracking, and on an old order that never got a number.
const BASE_CC = 'Base Stabilization';
const TONS = [22.41, 23.08, 21.77, 24.15, 22.93, 23.61, 22.05, 21.48, 23.32, 22.87, 24.02,
  23.44, 22.16, 21.93, 23.75, 22.58, 23.11, 24.3, 22.69, 21.84, 23.5, 22.27];
const ticket = i => 'T-' + (55100 + i * 7);

function fixture() {
  const rows = [], stone = [];
  TONS.forEach((q, i) => {
    const id = 'r' + (i + 1), day = String(3 + i).padStart(2, '0');
    rows.push({ id, _projectId: 'p1', date: `2026-11-${day}`, field_type: 'Material', employee: 'Sam', cost_code: BASE_CC, sub_code: '#6 Stone',
      material: '#6 Stone', supplier: 'New Enterprise Stone & Lime', po_num: 'PO-0031',
      units_purchased: String(q), unit_cost: '13.5150', material_cost: String(Math.round(q * 13.515 * 100) / 100), quantity: '' });
    // The eighth ticket is still waiting on its invoice.
    stone.push({ id: 'l' + (i + 1), invoice_num: i === 7 ? '' : ticket(i), date: `2026-11-${day}`, qty: String(q), unit_cost: '12.75',
      tax: '', tax_pct: '6', employee: 'Sam', po_row_id: id });
  });
  const mat = (id, sc, date, cost, extra) => Object.assign({ id, _projectId: 'p1', date, field_type: 'Material', employee: 'Lee',
    cost_code: sc === 'Pipe' ? 'Drainage' : BASE_CC, sub_code: sc, po_num: '', units_purchased: '', unit_cost: '', material_cost: String(cost), quantity: '' }, extra);
  rows.push(
    // A lump sum typed on a job row: no quantity anywhere.
    mat('rj1', '#6 Stone', '2026-11-05', 148.2, { material: 'Stone, hand load', supplier: 'Home Depot' }),
    // Typed on a job row with the row's Quantity and no Units Purchased.
    mat('rj2', '#6 Stone', '2026-11-26', 96.4, { material: 'Bagged stone', supplier: 'Home Depot', quantity: '2' }),
    mat('rf1', 'Fabric', '2026-11-04', 11320.79, { material: 'Geotextile fabric', supplier: 'Hanson Supply', po_num: 'PO-0040',
      units_purchased: '10800', unit_cost: '1.0482' }),
    // Off an imported sheet: ten hours at $50 and $800 of fabric, under a Total
    // Cost of $900. Only $400 of the fabric is in the job's Actual Cost.
    mat('rc1', 'Fabric', '2026-11-02', 800, { field_type: 'Labor', material: 'Fabric, imported sheet', supplier: 'Bulk Soils', po_num: 'REF-88120',
      labor_hours: '10', rate: '50', quantity: '31.5', total_cost: '900' }),
    mat('rp1', 'Pipe', '2026-11-05', 540, { material: 'HDPE pipe', supplier: 'Pipe Co', po_num: 'PO-0050', units_purchased: '60', unit_cost: '9' }),
    mat('rp2', 'Pipe', '2026-11-06', 740, { material: 'Fittings', supplier: 'Pipe Co', po_num: 'PO-0060', units_purchased: '40', unit_cost: '18.5' }),
    mat('rp3', 'Pipe', '2026-01-06', 200, { material: 'Stone dust', supplier: 'Quarry', units_purchased: '8', unit_cost: '25' }),
    Object.assign(mat('rq1', 'Pipe', '2026-11-05', 900, { material: 'HDPE pipe', supplier: 'Pipe Co', po_num: 'PO-0050', units_purchased: '100', unit_cost: '9' }),
      { _projectId: 'p2', cost_code: 'Storm', sub_code: 'Pipe' }));

  const order = (id, num, title, date, extra) => Object.assign({ id, po_number: num, title, supplier: 'Pipe Co', status: 'approved', date_created: date,
    project_id: 'p1', cost_code: 'Drainage', sub_code: 'Pipe', lines: [] }, extra);
  const line = (id, inv, date, qty, cost, row, extra) => Object.assign({ id, invoice_num: inv, date, qty: String(qty), unit_cost: String(cost),
    tax: '', tax_pct: '', employee: 'Sam', po_row_id: row }, extra);
  const blob = [
    order('po31', 'PO-0031', '#6 Stone', '2026-11-01', { supplier: 'New Enterprise Stone & Lime', cost_code: BASE_CC, sub_code: '#6 Stone', lines: stone }),
    order('po40', 'PO-0040', 'Geotextile', '2026-10-20', { supplier: 'Hanson Supply', cost_code: BASE_CC, sub_code: 'Fabric',
      lines: [line('lf1', 'F-900', '2026-11-04', 10800, 1.0482, 'rf1')] }),
    // Another job's order under the same number, raised later, so listed
    // first. Its one delivery has the id this job's has, as two orders copied
    // from one would: only the order tells them apart.
    order('po40b', 'PO-0040', 'Line paint', '2026-11-08', { supplier: 'Acme', status: 'pending', project_id: 'p2', cost_code: '', sub_code: '',
      lines: [line('lf1', 'X-1', '2026-11-08', 3, 40, null)] }),
    // The other job's order, with this job taking sixty feet of it.
    order('po50', 'PO-0050', 'HDPE pipe', '2026-10-25', { project_id: 'p2', cost_code: 'Storm', sub_code: 'Pipe',
      splits: [{ id: 's1', project_id: 'p1', cost_code: 'Drainage', sub_code: 'Pipe' }],
      lines: [line('ls2', 'P-200', '2026-11-05', 100, 9, 'rq1'), line('ls1', 'P-201', '2026-11-05', 60, 9, 'rp1', { split: 's1' })] }),
    order('po60', 'PO-0060', 'Fittings', '2026-10-28', { status: 'pending',
      lines: [line('dr-rp2', '', '2026-11-06', 40, 18.5, 'rp2', { source: 'daily', employee: 'Lee', cost_code: 'Drainage', sub_code: 'Pipe' })] }),
    // Raised in January and never numbered: the last of the list, on its second page.
    order('po70', '', 'Stone dust', '2026-01-05', { supplier: 'Quarry', lines: [line('ln1', 'Q-7', '2026-01-06', 8, 25, 'rp3')] }),
  ];
  for (let i = 0; i < 14; i++) {
    blob.push(order('pox' + i, 'PO-01' + String(i).padStart(2, '0'), 'Other ' + i, '2026-11-0' + (1 + i % 9), { supplier: 'Acme', status: 'pending', cost_code: '', sub_code: '' }));
  }
  const projects = {
    p1: { id: 'p1', 'project-name': 'Hempfield Baseball', 'job-number': '26053', status: 'In Progress', bidItems: [
      { id: 'b1', cost_code: BASE_CC, sub_code: '#6 Stone', unit: 'TON', quantity: '4005', unit_cost: '30' },
      { id: 'b2', cost_code: BASE_CC, sub_code: 'Fabric', unit: 'SF', quantity: '108000', unit_cost: '0.12' },
      { id: 'b3', cost_code: 'Drainage', sub_code: 'Pipe', unit: 'LF', quantity: '400', unit_cost: '22' },
    ] },
    p2: { id: 'p2', 'project-name': 'Lincoln Stadium', 'job-number': '26061', status: 'In Progress', bidItems: [
      { id: 'c1', cost_code: 'Storm', sub_code: 'Pipe', unit: 'LF', quantity: '900', unit_cost: '20' },
    ] },
  };
  return { rows, blob, projects };
}

/* One of the division pages, signed in as an admin, on that job. `writes`
   collects every request that would change something on the server, after the
   page's own start-up. */
async function open(browser, cfg, context) {
  const { rows, blob, projects } = fixture();
  const LISTS = { equipment: [], employees: [{ name: 'Sam' }, { name: 'Lee' }],
    suppliers: [{ name: 'New Enterprise Stone & Lime' }, { name: 'Hanson Supply' }, { name: 'Pipe Co' }, { name: 'Acme' }] };
  const ctx  = await browser.newContext(context);
  const page = await ctx.newPage();
  const errors = [], writes = [];
  let booted = false;
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.accept().catch(() => {}));
  await page.addInitScript(({ division }) => {
    localStorage.setItem('fct_token', 'x.y.z');
    localStorage.setItem('fct_user', JSON.stringify({ id: 7, username: 'tester', role: 'admin', companyCode: 'FCT',
      isPlatformAdmin: true, allowedDivisions: ['turf', 'paving', 'kiewit'] }));
    localStorage.setItem('fct_division', division);
  }, { division: cfg.division });
  const stamp = '2026-11-10T00:00:01.000Z';
  await page.route('**/api/**', route => {
    const req = route.request(), u = new URL(req.url()), p = u.pathname, m = req.method();
    const json = b => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(b) });
    const reconcile = p === '/api/purchase-orders' && m === 'POST' && u.searchParams.get('reconcile') === '1';
    if (booted && m !== 'GET' && !reconcile) writes.push(m + ' ' + p + u.search);
    if (p === '/api/daily-rows') return m === 'GET' ? json({ rows: rows.map(r => ({ ...r })), hasMore: false }) : json({ ok: true });
    if (p === '/api/purchase-orders') {
      const list = JSON.parse(JSON.stringify(blob));
      return m === 'GET' ? json({ purchaseOrders: list, updatedAt: stamp }) : json({ ok: true, changed: 0, purchaseOrders: list, updatedAt: stamp });
    }
    if (p === '/api/data/_batch') {
      const values = {}, versions = {};
      (u.searchParams.get('keys') || '').split(',').forEach(k => {
        if (k === cfg.lists) values[k] = LISTS;
        else if (k.startsWith(cfg.project) && projects[k.slice(cfg.project.length)]) values[k] = projects[k.slice(cfg.project.length)];
        if (values[k] !== undefined) versions[k] = '2026-11-10 00:00:01.000000';
      });
      // Each record's version, where the page asks for them (versions=1).
      return json(u.searchParams.get('versions') === '1' ? { values, versions } : { values });
    }
    if (p === '/api/bid-items' && m === 'PUT') return json({ ok: true, version: '2026-11-10 00:00:02.000000' });
    if (p === '/api/data/_keys') return json({ ids: ['p1', 'p2'] });
    if (p === '/api/data/' + cfg.index) return json({ value: ['p1', 'p2'] });
    if (p === '/api/data/' + cfg.lists && m === 'GET') return json({ value: LISTS });
    if (p.startsWith('/api/data/')) return json({ value: null });
    return json({});
  });
  await page.goto((await BASE) + '/' + cfg.file);
  await page.waitForFunction(() => typeof projectsList !== 'undefined' && projectsList.length === 2
    && projectsList.every(p => Array.isArray(p.dailyRows)) && projectsList.reduce((n, p) => n + p.dailyRows.length, 0) === 30
    && typeof purchaseOrders !== 'undefined' && purchaseOrders.length === 20, null, { timeout: 20000 });
  await sleep(400);
  booted = true;
  return { page, ctx, errors, writes };
}

/* What is on screen, for the checks below. */
const state = page => page.evaluate(() => {
  const rect = el => { if (!el) return null; const b = el.getBoundingClientRect(); return { top: b.top, bottom: b.bottom }; };
  const flash = [...document.querySelectorAll('tr.po-line-flash')];
  const box   = flash[0] && flash[0].querySelector('[data-line-id]');
  const lines = box && document.getElementById('po-lines-' + box.dataset.poId);
  const search = document.querySelector('#po-root .po-global-search');
  const wash  = flash[0] ? getComputedStyle(flash[0].cells[0]).backgroundColor : '';
  // …against a delivery of the same order that is not picked out.
  const other = lines && [...lines.querySelectorAll('input[data-line-field="invoice_num"]')].map(i => i.closest('tr')).find(tr => tr !== flash[0]);
  return {
    activeTab, tabOn: !!document.querySelector('.tab-btn[data-tab="po"].active'),
    panelOn: document.getElementById('tab-po').classList.contains('active'),
    bid: getComputedStyle(document.getElementById('bid-fullscreen')).display, bidViewProjId,
    pops: document.querySelectorAll('.bid-mat-pop').length,
    poSearch, box: search ? search.value : null, searchAt: rect(search), filters: Object.keys(poFilters).length, poPage,
    marked: flash.length, po: box ? box.dataset.poId : null, line: box ? box.dataset.lineId : null,
    at: rect(flash[0]), head: rect(lines && lines.previousElementSibling),
    open: lines ? getComputedStyle(lines).display : null, wash, washOff: other ? getComputedStyle(other.cells[0]).backgroundColor : null,
    text: flash[0] ? flash[0].innerText.replace(/\s+/g, ' ').trim() : '',
    values: flash[0] ? [...flash[0].querySelectorAll('input')].map(i => i.value) : [],
    bars: Math.max(0, ...[...document.querySelectorAll('header, .tab-bar')].map(b => b.getBoundingClientRect().bottom)),
    height: window.innerHeight, scrollY: Math.round(window.scrollY),
    drawn: [...document.querySelectorAll('#po-root tr[id^="po-lines-"]')].map(tr => tr.id.slice(9) + ':' + getComputedStyle(tr).display),
    pager: (document.querySelector('#po-root').innerText.match(/Page \d+ of \d+/) || [''])[0],
  };
});

/* The bid page open over whatever tab is showing, and the list for one of its
   lines. */
async function list(page, item) {
  await page.evaluate(() => { if (bidViewProjId !== 'p1') openBidView('p1'); });
  await page.waitForSelector(`#bid-fullscreen .bid-mat-tag[data-mat-item="${item}"]`, { timeout: 5000 });
  if (!(await page.locator('.bid-mat-pop').count())) await page.click(`.bid-mat-tag[data-mat-item="${item}"]`);
  await page.waitForSelector('.bid-mat-pop', { timeout: 5000 });
  return page.locator('.bid-mat-pop');
}

/* Follow the PO number of the entry that came off delivery `line`. */
async function follow(page, item, line, how) {
  const pop  = await list(page, item);
  const link = pop.locator(`.bmp-po[data-po-line="${line}"]`);
  if (how === 'enter')    { await link.focus(); await page.keyboard.press('Enter'); }
  else if (how === 'tap') { await link.scrollIntoViewIfNeeded(); await link.tap(); }
  else await link.click();
  await page.waitForFunction(() => activeTab === 'po' && !bidViewProjId && document.querySelector('tr.po-line-flash'), null, { timeout: 5000 })
    .catch(() => {});
  // Past a tab that draws itself a moment after it is shown, and past the half
  // second in which a second click at the same spot is taken for the other
  // half of a double click: these checks click faster than anyone could.
  await sleep(560);
  return state(page);
}

/* A double click on the PO number of delivery `line`, with the list first slid
   over so that the number sits just where `spot` (a selector on the Purchase
   Orders tab) will be once the link has landed. Where that is, a single click
   from the same start finds out first. */
async function twice(page, item, line, spot) {
  const centre = sel => page.evaluate(q => { const el = document.querySelector(q); if (!el) return null;
    const b = el.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; }, sel);
  const home = async () => { await page.click('.tab-btn[data-tab="home"]'); await sleep(150); };
  await home();
  await follow(page, item, line);
  const to = await centre(spot);
  await home();
  const pop = await list(page, item);
  const at = await pop.evaluate((el, { line, to }) => {
    const a = el.querySelector(`.bmp-po[data-po-line="${line}"]`);
    if (!a || !to) return null;
    const b = a.getBoundingClientRect();
    el.style.left = (parseFloat(el.style.left) + to.x - (b.left + b.width / 2)) + 'px';
    el.style.top  = (parseFloat(el.style.top)  + to.y - (b.top + b.height / 2)) + 'px';
    const c = a.getBoundingClientRect(), x = c.left + c.width / 2, y = c.top + c.height / 2;
    return { x, y, onLink: document.elementFromPoint(x, y) === a };
  }, { line, to });
  if (!at) return { at, to };
  await page.mouse.move(at.x, at.y);
  await page.mouse.down(); await page.mouse.up();
  await sleep(110);
  await page.mouse.down({ clickCount: 2 }); await page.mouse.up({ clickCount: 2 });
  await sleep(250);
  const s = await state(page);
  const hit = await page.evaluate(({ x, y, spot }) => {
    const want = document.querySelector(spot), under = document.elementFromPoint(x, y), ae = document.activeElement;
    return { onSpot: !!want && (under === want || want.contains(under)),
      focus: ae && ae !== document.body ? ae.tagName + (ae.dataset.lineField ? '[' + ae.dataset.lineField + ']' : '') : '',
      picked: (ae && typeof ae.selectionStart === 'number' ? ae.value.slice(ae.selectionStart, ae.selectionEnd) : '') + String(getSelection()) };
  }, { x: at.x, y: at.y, spot });
  return Object.assign(s, hit, { at2: at });
}

/* The fabric line's list, and in it the entry an imported total capped. */
async function capped(page) {
  await page.keyboard.press('Escape');
  const pop = await list(page, 'b2');
  const C = await pop.evaluate(el => {
    const tr = [...el.querySelectorAll('tbody tr')].find(r => /imported sheet/.test(r.innerText));
    if (!tr) return null;
    const amt = tr.children[4], note = amt.querySelector('.bmp-sub'), box = el.getBoundingClientRect();
    return { cells: [...tr.children].map(c => c.innerText.replace(/\s+/g, ' ').trim()), link: !!tr.querySelector('.bmp-po'),
      fits: el.scrollWidth <= el.clientWidth, wide: el.scrollWidth + ' in ' + el.clientWidth,
      amountRight: Math.round(amt.getBoundingClientRect().right), noteRight: note ? Math.round(note.getBoundingClientRect().right) : null,
      boxRight: Math.round(box.right), screen: window.innerWidth };
  });
  await page.keyboard.press('Escape');
  return C;
}
const CAPPED = '11/02/2026 | Job row (ref REF-88120) | Bulk Soils Fabric, imported sheet | 31.5 | $400.00 of $800.00 on the row, capped by its imported Total Cost';
const within = C => !!C && C.fits && C.noteRight !== null && C.noteRight <= C.boxRight && C.amountRight <= C.boxRight && C.boxRight <= C.screen;

const inView = s => !!s.at && s.at.top >= s.bars - 1 && s.at.bottom <= s.height + 1;
const there  = (s, po, line) => s.marked === 1 && s.po === po && s.line === line && s.open === 'table-row';
const onTab  = s => s.activeTab === 'po' && s.tabOn && s.panelOn && s.bid === 'none' && s.bidViewProjId === null && s.pops === 0;
const brief  = s => ({ tab: s.activeTab, bid: s.bid, pops: s.pops, search: s.poSearch, page: s.poPage, marked: s.marked, po: s.po, line: s.line,
  at: s.at && [Math.round(s.at.top), Math.round(s.at.bottom)], head: s.head && Math.round(s.head.top), bars: Math.round(s.bars), y: s.scrollY });

async function desktop(browser, cfg) {
  console.log(`\n${cfg.file}`);
  const { page, ctx, errors, writes } = await open(browser, cfg, { viewport: { width: 1474, height: 800 } });

  // ── The list ──────────────────────────────────────────────────────────────
  let pop = await list(page, 'b1');
  const L = await pop.evaluate(el => {
    const cells = tr => [...tr.children].map(c => c.innerText.replace(/\s+/g, ' ').trim());
    const trs = [...el.querySelectorAll('tbody tr')];
    const link = el.querySelector('.bmp-po'), plain = [...el.querySelectorAll('.bmp-from')].find(f => !f.querySelector('button'));
    const cs = getComputedStyle(link);
    const headBottom = () => el.querySelector('.bmp-head').getBoundingClientRect().bottom;
    const thTop = () => el.querySelector('thead th').getBoundingClientRect().top;
    const before = { head: headBottom(), th: thTop(), box: el.getBoundingClientRect().top };
    el.scrollTop = 260;
    const after = { head: headBottom(), th: thTop(), thBottom: el.querySelector('thead th').getBoundingClientRect().bottom,
      firstRow: trs[0].getBoundingClientRect().bottom, scrolled: el.scrollTop };
    el.scrollTop = 0;
    return {
      head: [...el.querySelectorAll('thead th')].map(c => c.innerText.trim().toUpperCase()), rows: trs.length,
      widths: trs.every(tr => tr.children.length === 5),
      first: cells(trs[0]), lump: cells(trs.find(tr => /hand load/.test(tr.innerText))), bags: cells(trs.find(tr => /Bagged stone/.test(tr.innerText))),
      waiting: cells(trs.find(tr => /no invoice #/.test(tr.innerText))),
      qtyAlign: getComputedStyle(trs[0].children[3]).textAlign, qtyTitle: el.querySelector('thead th.bmp-num').title,
      links: el.querySelectorAll('.bmp-po').length, linkText: link.textContent, linkTag: link.tagName + ':' + link.type,
      cursor: cs.cursor, underline: cs.textDecorationLine, colour: cs.color, plainColour: getComputedStyle(plain).color,
      arrow: getComputedStyle(link, '::after').content,
      fits: el.scrollWidth <= el.clientWidth, onScreen: el.getBoundingClientRect().right <= window.innerWidth,
      before, after,
    };
  });
  ok('the list has named columns: date, source, supplier and material, quantity, amount',
    L.head.join(' | ') === 'DATE | SOURCE | SUPPLIER / MATERIAL | QTY | AMOUNT', L.head.join(' | '));
  ok('…and a cell under each for every one of the 24 entries', L.rows === 24 && L.widths, L.rows);
  ok('a ticket shows its tons beside its money',
    L.first.join(' | ') === `11/03/2026 | PO-0031 Inv ${ticket(0)} | New Enterprise Stone & Lime #6 Stone | 22.41 | $302.87`, L.first.join(' | '));
  ok('…the one still waiting on its invoice too', L.waiting[3] === '21.48' && /no invoice #/.test(L.waiting[1]), L.waiting.join(' | '));
  ok('a lump sum typed on a job row, with no quantity, shows a dash', L.lump[3] === '—' && L.lump[4] === '$148.20', L.lump.join(' | '));
  ok('material typed on a job row with a Quantity and no Units Purchased shows that', L.bags[3] === '2' && L.bags[1] === 'Job row — no PO',
    L.bags.join(' | '));
  ok('the quantities sit on the right, and their heading says which quantity they are',
    L.qtyAlign === 'right' && /Units Purchased/.test(L.qtyTitle), L.qtyAlign + ' / ' + L.qtyTitle);
  ok('each of the 22 tickets\' PO number is a link, and the two job rows have none',
    L.links === 22 && L.linkText === 'PO-0031' && L.linkTag === 'BUTTON:button', L.links + ' ' + L.linkText + ' ' + L.linkTag);
  ok('…that reads as one: its own colour, underlined, an arrow after it, a pointer over it',
    L.cursor === 'pointer' && /underline/.test(L.underline) && L.colour !== L.plainColour && /→/.test(L.arrow),
    [L.cursor, L.underline, L.colour, L.plainColour, L.arrow].join(' / '));
  ok('the list is no wider than its box, and its box is on the screen', L.fits && L.onScreen);
  ok('the column names sit right under the list\'s head', Math.abs(L.before.th - L.before.head) <= 1, L.before);
  ok('…and stay there while the entries scroll beneath them',
    L.after.scrolled > 200 && Math.abs(L.after.th - L.before.th) <= 1 && Math.abs(L.after.head - L.before.head) <= 1 && L.after.firstRow < L.after.thBottom,
    L.after);

  // A click on the invoice # is no click on the link.
  await pop.locator('tbody tr').first().locator('td:nth-child(2) .bmp-sub').click();
  await sleep(250);
  let s = await state(page);
  ok('a click on an invoice # follows nothing: the list stays, on the bid page', s.pops === 1 && s.bid === 'flex' && s.activeTab !== 'po', brief(s));

  // ── An amount an imported total capped ────────────────────────────────────
  const C = await capped(page);
  ok('an amount capped by an imported Total Cost says so under it, the row\'s Quantity beside it and no link on a number someone typed',
    !!C && C.cells.join(' | ') === CAPPED && C.link === false, C && C.cells.join(' | '));
  ok('…and that note wraps under its amount: the list is still no wider than its box', within(C), C);

  // ── A click on a PO number ────────────────────────────────────────────────
  // Which tickets to follow is read off the tab itself, drawn from its top
  // with the order open: where each delivery sits there says where following
  // it should land, whatever this page's header and type make of the layout.
  await page.keyboard.press('Escape');
  await page.evaluate(() => { closeBidView(); openPurchaseOrder('po31'); });
  await sleep(200);
  const G = await page.evaluate(() => {
    window.scrollTo(0, 0);
    const lines = document.getElementById('po-lines-po31');
    return { bars: Math.max(0, ...[...document.querySelectorAll('header, .tab-bar')].map(b => b.getBoundingClientRect().bottom)),
      height: window.innerHeight, head: lines.previousElementSibling.getBoundingClientRect().top,
      rows: [...lines.querySelectorAll('input[data-line-field="invoice_num"]')].map(i => {
        const b = i.closest('tr').getBoundingClientRect();
        return { id: i.dataset.lineId, top: b.top, bottom: b.bottom };
      }) };
  });
  const foot = G.height - 72, room = foot - G.bars;
  const fromTop = G.rows.filter(r => r.bottom <= foot).pop();                                          // shows from the top of the tab
  const atFoot  = G.rows.find(r => r.bottom > foot && r.bottom <= G.height);                           // shows, but down in the last of the window
  const below   = G.rows.find(r => r.top >= G.height && r.bottom - G.head <= room);                    // off the foot; fits with its order's row
  const tooFar  = G.rows.filter(r => r.bottom - G.head > room).pop();                                  // too far down the order for both
  ok('(the order has a delivery of each kind to follow: in sight from the top, down at the foot, below it, and too far down)',
    G.rows.length === 22 && !!fromTop && !!atFoot && !!below && !!tooFar && tooFar.id === 'l22'
    && new Set([fromTop.id, atFoot.id, below.id, tooFar.id]).size === 4,
    { fromTop: fromTop && fromTop.id, atFoot: atFoot && atFoot.id, below: below && below.id, tooFar: tooFar && tooFar.id, bars: G.bars, head: G.head });
  const n = id => Number(id.slice(1)) - 1;
  await page.click('.tab-btn[data-tab="home"]');
  await sleep(150);

  // Off the foot of the window from the top of the tab, and near enough to
  // its order's row for both to be on screen. From another tab.
  s = await follow(page, 'b1', below.id);
  ok('a click on a PO number closes the list and the bid page, and shows the Purchase Orders tab', onTab(s), brief(s));
  ok('…searched down to that order, with its deliveries open', s.poSearch === 'PO-0031' && s.box === 'PO-0031' && s.poPage === 0
    && s.drawn.join() === 'po31:table-row', [s.poSearch, s.box, s.poPage, s.drawn.join()].join(' / '));
  ok('…and the delivery the entry came off picked out: that ticket, that day, those tons',
    there(s, 'po31', below.id) && s.values.includes(ticket(n(below.id))) && s.values.includes(`2026-11-${String(3 + n(below.id)).padStart(2, '0')}`)
    && s.values.includes(String(TONS[n(below.id)])), Object.assign(brief(s), { values: s.values }));
  ok('…with a wash of colour on it that the deliveries either side do not have',
    /^rgba?\(/.test(s.wash) && s.washOff !== null && s.wash !== s.washOff, s.wash + ' / ' + s.washOff);
  ok('…on screen, under the page\'s header and tabs', inView(s), brief(s));
  ok('…with its order\'s own row on screen above it, the window scrolled no further than that takes',
    !!s.head && s.head.top >= s.bars - 1 && s.head.top <= s.bars + 12 && s.scrollY > 0, brief(s));
  ok('…and clear of the foot of the window', s.at.bottom <= s.height - 71, brief(s));

  // In sight from the top of the tab. Followed with the Purchase Orders tab
  // already the one underneath, and scrolled down by the last link.
  s = await follow(page, 'b1', fromTop.id);
  ok('a delivery that shows from the top of the tab leaves it there, search box and all',
    onTab(s) && there(s, 'po31', fromTop.id) && s.scrollY === 0 && inView(s) && !!s.searchAt && s.searchAt.top >= s.bars - 1, brief(s));
  // (Told by its tons, which no two tickets share: one of them has no number.)
  ok('…with only that delivery picked out, not the last one followed', s.marked === 1 && s.values.includes(String(TONS[n(fromTop.id)]))
    && !s.values.includes(String(TONS[n(below.id)])), s.values);

  // In the window from the top, but down in its last 72px, where the Mathis
  // button sits over the right end of a row.
  s = await follow(page, 'b1', atFoot.id);
  ok('a delivery down at the very foot of the window is brought up clear of it, under its order\'s row',
    onTab(s) && there(s, 'po31', atFoot.id) && inView(s) && s.at.bottom <= s.height - 71 && s.scrollY > 0
    && !!s.head && s.head.top >= s.bars - 1 && s.head.top <= s.bars + 12, brief(s));

  // The last ticket of twenty-two, from another tab: on its own.
  await page.click('.tab-btn[data-tab="home"]');
  await sleep(150);
  s = await follow(page, 'b1', tooFar.id);
  ok('the last delivery of a long order is on screen too, its order\'s row given up for it', onTab(s) && there(s, 'po31', 'l22') && inView(s)
    && s.values.includes(ticket(21)) && !!s.head && s.head.top < s.bars, brief(s));

  // ── Filters left on the tab ───────────────────────────────────────────────
  await page.evaluate(() => { poFilters = { status: new Set(['pending']) }; poSearch = 'zzz'; poPage = 1; renderPOTab(); });
  await page.click('.tab-btn[data-tab="home"]');
  await sleep(150);
  s = await follow(page, 'b2', 'lf1');
  ok('filters and a search left on the tab are cleared for the order', onTab(s) && s.filters === 0 && s.poSearch === 'PO-0040' && s.box === 'PO-0040',
    Object.assign(brief(s), { filters: s.filters }));
  ok('a number another job\'s order shares leaves both on the tab, this job\'s open and its delivery picked out',
    there(s, 'po40', 'lf1') && inView(s) && s.drawn.join() === 'po40b:none,po40:table-row' && s.values.includes('F-900') && s.values.includes('10800'),
    Object.assign(brief(s), { drawn: s.drawn, values: s.values }));
  await page.evaluate(() => _togglePOLines('po40b'));
  await page.click('.tab-btn[data-tab="home"]');
  await sleep(150);
  s = await follow(page, 'b2', 'lf1');
  ok('…and with the other job\'s order open too, its delivery under the same id, it is still this job\'s that is picked out',
    s.drawn.join() === 'po40b:table-row,po40:table-row' && there(s, 'po40', 'lf1') && s.values.includes('F-900') && !s.values.includes('X-1'),
    Object.assign(brief(s), { drawn: s.drawn, values: s.values }));

  // ── An order split between jobs, a Daily Tracking delivery, no number ─────
  pop = await list(page, 'b3');
  const pipe = await pop.evaluate(el => [...el.querySelectorAll('tbody tr')].map(tr =>
    [...tr.children].map(c => c.innerText.replace(/\s+/g, ' ').trim()).join(' | ') + ' @' + ((tr.querySelector('.bmp-po') || { dataset: {} }).dataset.poLine || '')));
  ok('the pipe line lists its three orders, the one with no number saying so', pipe.join('\n')
    === ['01/06/2026 | PO (no number) Inv Q-7 | Quarry Stone dust | 8 | $200.00 @ln1',
         '11/05/2026 | PO-0050 Inv P-201 | Pipe Co HDPE pipe | 60 | $540.00 @ls1',
         '11/06/2026 | PO-0060 no invoice # | Pipe Co Fittings | 40 | $740.00 @dr-rp2'].join('\n'), pipe.join('\n'));
  s = await follow(page, 'b3', 'ls1');
  ok('an order split with another job: this job\'s delivery is the one picked out, not the other job\'s',
    onTab(s) && there(s, 'po50', 'ls1') && inView(s) && s.values.includes('P-201') && !s.values.includes('P-200') && /Hempfield Baseball/.test(s.text),
    Object.assign(brief(s), { text: s.text.slice(0, 120) }));
  s = await follow(page, 'b3', 'dr-rp2');
  ok('a delivery entered on Daily Tracking is found on its order as any other', onTab(s) && there(s, 'po60', 'dr-rp2') && inView(s)
    && /from Daily Tracking/.test(s.text), Object.assign(brief(s), { text: s.text.slice(0, 120) }));
  s = await follow(page, 'b3', 'ln1');
  ok('an order with no number cannot be searched for: the whole list, on the page it falls on',
    onTab(s) && s.poSearch === '' && s.poPage === 1 && s.pager === 'Page 2 of 2', [s.poSearch, s.poPage, s.pager].join(' / '));
  ok('…open there, its delivery picked out and on screen', there(s, 'po70', 'ln1') && inView(s) && s.values.includes('Q-7'), brief(s));

  // ── A double click ────────────────────────────────────────────────────────
  // On a delivery in sight from the top, with a ticket number to select.
  const box = 'tr.po-line-flash input[data-line-field="invoice_num"]';
  let d = await twice(page, 'b1', 'l2', box);
  ok('(the PO number is double clicked just where its delivery\'s invoice # box will be)', !!d.at2 && d.at2.onLink && d.onSpot, d.at2);
  ok('a double click on a PO number follows it once, to the same order and delivery', onTab(d) && there(d, 'po31', 'l2') && inView(d)
    && d.values.includes(ticket(1)), brief(d));
  ok('…and its second click, landing on that invoice # box, is let go by: nothing focused, nothing selected to type over',
    d.focus === '' && d.picked === '', { focus: d.focus, picked: d.picked });
  await sleep(350);   // the rest of the half second
  await page.mouse.click(d.at2.x, d.at2.y);
  const typed = await page.evaluate(() => { const ae = document.activeElement; return ae && ae.dataset ? ae.dataset.lineField + ':' + ae.dataset.lineId : ''; });
  ok('…while a click on that box once the half second is up is an ordinary click, and takes it', typed === 'invoice_num:l2', typed);
  await page.evaluate(() => document.activeElement.blur());
  // Over the arrow at the head of the order's own row, where a click shuts it.
  d = await twice(page, 'b1', 'l2', '#po-arrow-po31');
  ok('a double click whose second click lands on the arrow that shuts an order leaves it open, its delivery picked out',
    !!d.at2 && d.at2.onLink && d.onSpot && onTab(d) && there(d, 'po31', 'l2') && d.focus === '', Object.assign(brief(d), { open: d.open, at2: d.at2 }));

  // ── The keyboard ──────────────────────────────────────────────────────────
  s = await follow(page, 'b1', 'l3', 'enter');
  ok('Enter on a PO number follows it as a click does', onTab(s) && there(s, 'po31', 'l3') && inView(s) && s.values.includes(ticket(2)), brief(s));

  // ── An order deleted since the list was opened ────────────────────────────
  await page.click('.tab-btn[data-tab="home"]');
  await sleep(150);
  pop = await list(page, 'b3');
  await page.evaluate(() => { purchaseOrders = purchaseOrders.filter(o => o.id !== 'po60'); });
  await pop.locator('.bmp-po[data-po-line="dr-rp2"]').click();
  await sleep(300);
  s = await state(page);
  const again = await page.evaluate(() => {
    const el = document.querySelector('.bid-mat-pop');
    const tr = el && [...el.querySelectorAll('tbody tr')].find(r => /Fittings/.test(r.innerText));
    return tr ? { from: tr.querySelector('.bmp-from').innerText.trim(), link: !!tr.querySelector('.bmp-po'), links: el.querySelectorAll('.bmp-po').length } : null;
  });
  // (The Purchase Orders tab, out of sight, is as the last link left it.)
  ok('an order deleted since the list was opened is not followed: the bid page stays, on the tab it was over',
    s.bid === 'flex' && s.bidViewProjId === 'p1' && s.activeTab === 'home' && !s.tabOn && !s.panelOn && s.poSearch === 'PO-0031', brief(s));
  ok('…and the list is read again, the entry now a job row with no link, the other two still links',
    s.pops === 1 && !!again && again.from === 'Job row (ref PO-0060)' && again.link === false && again.links === 2, again);
  await page.keyboard.press('Escape');
  await page.evaluate(() => closeBidView());

  ok('following the links saved nothing', writes.length === 0, writes.join(' | '));

  // ── An edit to the bid, not saved yet ─────────────────────────────────────
  // A bid line saves itself 600ms after the last key. The link is followed
  // inside that: the bid page sends the line as it closes (where the page
  // asks for the version written, versions=1 first in its address).
  await page.click('.tab-btn[data-tab="home"]');
  await sleep(150);
  await page.evaluate(() => openBidView('p1'));
  await page.fill(`#bid-fullscreen input[oninput*="'b1','quantity'"]`, '4010');
  s = await follow(page, 'b1', 'l4');
  const sentBy = writes.filter(w => /^PUT \/api\/bid-items\?(versions=1&)?id=b1&projectId=p1&/.test(w)).length;
  await sleep(1200);
  const later = await state(page);
  const lineSaves = writes.filter(w => /^PUT \/api\/bid-items\?(versions=1&)?id=b1&projectId=p1&/.test(w));
  ok('an edit to the bid not saved yet is sent as the link closes the bid page, once',
    onTab(s) && sentBy === 1 && lineSaves.length === 1 && await page.evaluate(() => getProj('p1').bidItems.find(b => b.id === 'b1').quantity === '4010'),
    writes.join(' | '));
  ok('…and the delivery is still picked out when that save has come back', onTab(later) && there(later, 'po31', 'l4') && inView(later)
    && later.values.includes(ticket(3)), brief(later));

  ok('no page errors', errors.length === 0, errors.join(' | '));
  await ctx.close();
}

/* An iPad on its side: a finger, not a mouse. */
async function touch(browser, cfg) {
  const { page, ctx, errors } = await open(browser, cfg, { viewport: { width: 1180, height: 820 }, hasTouch: true, isMobile: true });
  const pop = await list(page, 'b1');
  const T = await pop.evaluate(el => {
    const link = el.querySelector('.bmp-po'), b = link.getBoundingClientRect();
    const pad = getComputedStyle(link, '::before');
    return { coarse: matchMedia('(pointer: coarse)').matches, links: el.querySelectorAll('.bmp-po').length,
      target: pad.content !== 'none' ? { top: parseFloat(pad.top), bottom: parseFloat(pad.bottom), left: parseFloat(pad.left), right: parseFloat(pad.right) } : null,
      high: b.height };
  });
  ok(`${cfg.file}: on a touch screen a PO number's tap target reaches past it, further up than down toward the invoice #`,
    T.coarse && T.links === 22 && !!T.target && T.target.top <= -6 && T.target.left <= -6 && T.target.right <= -6 && T.target.bottom > T.target.top
    && T.high - T.target.top - T.target.bottom >= 20, T);
  const s = await follow(page, 'b1', 'l6', 'tap');
  ok(`${cfg.file}: …and a tap on it follows it`, onTab(s) && there(s, 'po31', 'l6') && inView(s) && s.values.includes(ticket(5)), brief(s));
  ok(`${cfg.file}: no page errors on a touch screen`, errors.length === 0, errors.join(' | '));
  await ctx.close();
}

/* A phone: the Purchase Orders tab is one of the desktop-only tabs. */
async function phone(browser, cfg) {
  const { page, ctx, errors } = await open(browser, cfg, { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const pop = await list(page, 'b1');
  const P = await pop.evaluate(el => {
    const tab = document.querySelector('.tab-btn[data-tab="po"]');
    const first = el.querySelector('tbody tr');
    return { tab: tab ? getComputedStyle(tab).display : 'missing', links: el.querySelectorAll('.bmp-po').length, buttons: el.querySelectorAll('tbody button').length,
      from: first.querySelector('.bmp-from').innerText.replace(/\s+/g, '').trim(), cells: first.children.length,
      qty: first.children[3].innerText.trim(), amount: first.children[4].innerText.trim(),
      fits: el.scrollWidth <= el.clientWidth, right: Math.round(el.getBoundingClientRect().right), wide: window.innerWidth,
      amountRight: Math.round(first.children[4].getBoundingClientRect().right) };
  });
  ok(`${cfg.file}: a phone has no Purchase Orders tab, so a PO number there is plain text: nowhere to land`,
    P.tab === 'none' && P.links === 0 && P.buttons === 0 && P.from === 'PO-0031', P);
  ok(`${cfg.file}: …and every column still fits its width, the amount on screen with the quantity beside it`,
    P.fits && P.cells === 5 && P.qty === '22.41' && P.amount === '$302.87' && P.right <= P.wide && P.amountRight <= P.wide, P);
  const C = await capped(page);
  ok(`${cfg.file}: …an amount with a note under it too`, !!C && C.cells.join(' | ') === CAPPED && within(C), C);
  ok(`${cfg.file}: no page errors on a phone`, errors.length === 0, errors.join(' | '));
  await ctx.close();
}

(async () => {
  const t0 = Date.now();
  let browser = null;
  try {
    browser = await chromium.launch({ executablePath: CHROME });
    for (const cfg of PAGES) {
      try { await desktop(browser, cfg); }
      catch (e) { failed++; console.log('  ✗ ' + cfg.file + ' threw: ' + (e && e.stack || e)); }
    }
    console.log('\na touch screen, and a phone');
    for (const cfg of PAGES) {
      for (const part of [touch, phone]) {
        try { await part(browser, cfg); }
        catch (e) { failed++; console.log('  ✗ ' + cfg.file + ' ' + part.name + ' threw: ' + (e && e.stack || e)); }
      }
    }
  } catch (e) {
    failed++;
    console.log('  ✗ threw: ' + (e && e.stack || e));
  } finally {
    if (browser) await browser.close().catch(() => {});
    server.close();
    console.log(`\n(${Math.round((Date.now() - t0) / 1000)}s)`);
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
  }
})();
