#!/usr/bin/env node
'use strict';
/**
 * A job's contract split by year (Turf), in a real browser.
 *
 * Run: node scripts/test-contract-years-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser,
 *       default /opt/pw-browsers/chromium)
 *
 * Woodland Hills ran from November 2025 into 2026: most of its cost is dated
 * 2025, and the job counts on Home's Completed card in 2026, the year of its
 * Projected Completion — so 2025 showed its cost as a loss. The office splits
 * its contract between the years by hand on the job's card (the user's call
 * of 2026-12-02), "Split by cost" filling it in from each year's share of the
 * cost to check. Checked here, on tracker.html over a stub server that stores
 * what is saved:
 *
 *   - the card: one line where there is no split; "Split across years" draws
 *     the years the job ran in, filled in by cost, the last year the rest;
 *     a year's part keyed — the rest, the shares and the notes follow in
 *     place, the box keeps the caret — and saved with its bid budget fixed;
 *     a change to the contract lands in the last year; ✕, an earlier or a
 *     later year, and all in one year again, asked first; no boxes or
 *     buttons for a viewer;
 *   - Home: Completed's 2025 row carries the 2025 part of the contract and of
 *     the bid budget against the cost dated 2025, 2026 the job with the rest;
 *     the totals whole, Left to Bill on the whole contract; the breakdown
 *     names the part and how the contract splits, and its rows add up to the
 *     figure; 2025 chosen, the part has no month, in "2025, month not set",
 *     and the card says why;
 *   - the breakdowns of a book with parts in it (review of 2026-12-02): a
 *     part is no job's cost alone — its notes and its total say so — an In
 *     Progress part with spend is no job with "nothing earned", Invoiced
 *     gives each job's contract whole, as Left to Bill is worked, its columns
 *     adding up, and a quarter with no part lists no part; the GP tile of a
 *     year holding parts alone says so;
 *   - the card's notes following its status and dates as they change;
 *   - no split while the job's older entries load — the years come from them
 *     — a year skipped offered back, and ✕ asking first where a part is keyed.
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
const clone = v => JSON.parse(JSON.stringify(v));

// Woodland Hills: $1,000,000, a bid budget of $900,000, $600,000 of cost dated
// 12/01/2025 and $300,000 dated 03/13/2026, finished by its Projected
// Completion 06/09/2026, $700,000 invoiced. Baseball, in progress, unsplit.
const PROJECTS = [
  { id: 'wh', 'project-name': 'Woodland Hills', status: 'Complete', site: 'Woodland Hills', 'contract-amount': '1000000',
    'start-date': '2025-11-03', 'end-date': '2026-06-09', invoiced: '700000',
    invoices: [{ id: 'w1', date: '2026-03-31', amount: '700000', number: '1002', note: '' }],
    bidItems: [{ id: 'bwh', cost_code: '100', sub_code: 'Turf', quantity: 1, unit_cost: 900000, unit: 'LS', change_orders: [] }] },
  { id: 'bb', 'project-name': 'Hempfield Baseball', status: 'In Progress', site: 'Hempfield', 'contract-amount': '500000',
    'start-date': '2026-04-06', 'end-date': '2026-08-28', invoiced: '',
    bidItems: [{ id: 'bbb', cost_code: '100', sub_code: 'Turf', quantity: 1, unit_cost: 400000, unit: 'LS', change_orders: [] }] },
];
const ROWS = [['wh', '2025-12-01', 600000], ['wh', '2026-03-13', 300000], ['bb', '2026-04-20', 50000]]
  .map(([pid, date, cost], i) => ({ id: 'r' + i, _projectId: pid, date, cost_code: '100', sub_code: 'Turf', quantity: '1',
    total_cost: String(cost), labor_hours: '8', rate: '30' }));

const ADMIN  = { id: 7, username: 'office', role: 'admin', companyCode: 'FCT', isPlatformAdmin: true, allowedDivisions: ['turf', 'paving', 'kiewit'] };
const VIEWER = { id: 8, username: 'viewer', role: 'level1', companyCode: 'FCT', allowedDivisions: ['turf'], divisionRoles: { turf: 'level1' } };

function makeStore(projects = PROJECTS, rows = ROWS) {
  return { index: { ids: projects.map(p => p.id), _ts: 1000 }, rows,
           blobs: Object.fromEntries(projects.map(p => ['fct_project_' + p.id, clone(p)])), puts: [] };
}
const dailyRows = list => list.map(([pid, date, cost], i) => ({ id: pid + i, _projectId: pid, date, cost_code: '100', sub_code: 'Turf', quantity: '1',
  total_cost: String(cost), labor_hours: '8', rate: '30' }));
async function openPage(browser, store, user = ADMIN, ctxOpts = {}) {
  const ctx  = await browser.newContext({ viewport: { width: 1500, height: 1000 }, locale: 'en-US', ...ctxOpts });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(u => {
    localStorage.setItem('fct_token', 'x.y.z');
    localStorage.setItem('fct_user', JSON.stringify(u));
    localStorage.setItem('fct_division', 'turf');
    localStorage.removeItem('fct_home_period_turf');
    ['turf', 'paving', 'kiewit', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 60000 ? 0 : every(fn, ms, ...rest));
    // The tab hidden and shown again, as coming back to it runs the jobs poll (pollNow).
    let vis = 'visible';
    Object.defineProperty(Document.prototype, 'visibilityState', { configurable: true, get: () => vis });
    Object.defineProperty(Document.prototype, 'hidden', { configurable: true, get: () => vis !== 'visible' });
    window.__setVis = v => { vis = v; document.dispatchEvent(new Event('visibilitychange')); };
  }, user);
  await page.route('**/api/**', async route => {
    const req = route.request(), u = new URL(req.url()), p = u.pathname, m = req.method();
    const json = (b, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    if (p === '/api/daily-rows') {
      if (m !== 'GET') return json({ ok: true });
      const since = u.searchParams.get('since') || '', pid = u.searchParams.get('projectId') || '';
      // The read of every row — the backfill of those more than 90 days old — held where the store says;
      // the read of the last 90 days, counted, and held where it says.
      if (!since && !pid && store.hold) await store.hold;
      if (since && !pid) { store.recentReads = (store.recentReads || 0) + 1; if (store.holdRecent) await store.holdRecent; }
      return json({ rows: store.rows.filter(r => (!pid || r._projectId === pid) && (!since || r.date >= since)).map(r => ({ ...r })), hasMore: false });
    }
    if (p === '/api/purchase-orders') return json(m === 'GET' ? { purchaseOrders: [], updatedAt: null } : { ok: true });
    if (p === '/api/deadlines') return json(m === 'GET' ? { deadlines: [] } : { ok: true });
    if (p === '/api/job-overtime') return json({ jobs: {} });
    if (p === '/api/data/_batch') {
      const keys = (u.searchParams.get('keys') || '').split(','), values = {};
      keys.forEach(k => { if (store.blobs[k] !== undefined) values[k] = clone(store.blobs[k]); });
      if (keys.includes('fct_lists')) values.fct_lists = { equipment: [], employees: [], suppliers: [] };
      return json({ values });
    }
    if (p === '/api/data/fct_projects_index') {
      if (m === 'PUT') { try { store.index = JSON.parse(req.postData() || '{}').value; } catch { /* kept */ } return json({ ok: true }); }
      return json({ value: clone(store.index) });
    }
    if (m === 'PUT' && p.startsWith('/api/data/fct_project_')) {
      const k = decodeURIComponent(p.slice('/api/data/'.length));
      try { store.blobs[k] = JSON.parse(req.postData() || '{}').value; store.puts.push(k); } catch { /* kept */ }
      return json({ ok: true });
    }
    if (p.startsWith('/api/data/')) return json({ value: null });
    return json({});
  });
  await page.goto((await BASE) + '/tracker.html');
  await page.waitForFunction(({ n, r }) => typeof projectsList !== 'undefined' && projectsList.length === n
    && typeof getAllDailyRows === 'function' && getAllDailyRows().length === r, { n: store.index.ids.length, r: store.waitRows != null ? store.waitRows : store.rows.length }, { timeout: 30000 });
  return { ctx, page, errors };
}
async function openCard(page, id) {
  await page.evaluate(id => goToProject(id), id);
  await page.evaluate(() => new Promise(r => setTimeout(() => requestAnimationFrame(() => r()), 50)));
  await page.evaluate(id => { const c = document.getElementById('pcard-' + id); if (c && !c.classList.contains('expanded')) toggleCard(id); }, id);
  await page.waitForFunction(id => { const c = document.getElementById('pcard-' + id); return c && c.classList.contains('expanded'); }, id, { timeout: 10000 });
  await page.evaluate(id => document.getElementById('cyr-block-' + id).scrollIntoView({ block: 'center' }), id);
}
// One run of the jobs poll, as coming back to the tab runs it; the server's
// list stamp moved first (bump), as any save of a job moves it.
async function pollNow(page, store, bump = true) {
  if (bump) store.index = { ...store.index, _ts: (store.index._ts || 0) + 1 };
  await page.evaluate(() => { window.__setVis('hidden'); window.__setVis('visible'); });
}
async function until(cond, ms = 5000) { const end = Date.now() + ms; while (Date.now() < end) { if (await cond()) return true; await sleep(100); } return false; }
const stored = (store, id) => store.blobs['fct_project_' + id] || {};
const blockText = (page, id) => page.evaluate(id => { const b = document.getElementById('cyr-block-' + id); return b ? b.textContent.replace(/\s+/g, ' ').trim() : ''; }, id);
const cellText = (page, id, key) => page.evaluate(([id, key]) => {
  const td = document.querySelector(`#cyr-block-${id} [data-cyr-cell="${key}"]`);
  return td ? td.textContent.replace(/\s+/g, ' ').trim() : null;
}, [id, key]);
// Every save of the page's landed.
async function quiet(page) {
  await page.evaluate(() => document.activeElement && document.activeElement.blur && document.activeElement.blur());
  return until(() => page.evaluate(() => !_projSavesPending()));
}
async function homeStage(page, stageName) {
  await page.evaluate(() => document.querySelector('.tab-btn[data-tab="home"]').click());
  await page.waitForSelector('#home-content .stage-card');
  return page.evaluate(name => {
    const tx = e => (e ? e.textContent.replace(/\s+/g, ' ').trim() : '');
    const card = [...document.querySelectorAll('#home-content .stage-card')].find(c => tx(c.querySelector('.stage-name')) === name);
    if (!card) return null;
    const heads = [...card.querySelectorAll('.stage-table thead th')].map(tx);
    const rows = {};
    card.querySelectorAll('.stage-table tbody tr').forEach(tr => {
      const cs = [...tr.children].map(tx);
      rows[cs[0]] = Object.fromEntries(heads.map((h, i) => [h, cs[i]]));
    });
    const tiles = Object.fromEntries([...card.querySelectorAll('.home-metric-item')].map(t => [tx(t.querySelector('.home-metric-label')),
      { value: tx(t.querySelector('.home-metric-value')), sub: tx(t.querySelector('.home-metric-sub')) }]));
    return { rows, tiles, note: tx(card.querySelector('.stage-note')) };
  }, stageName);
}
// A figure's breakdown, pinned open: its head figure, its job rows' cells, the total row.
// A scroll closes a breakdown, and a click scrolls its figure into view: the
// figure is centred first, and that scroll let land, before it is clicked.
async function breakdown(page, key) {
  await page.keyboard.press('Escape');
  await page.mouse.move(5, 5);
  await page.evaluate(k => document.querySelector(`#home-content [data-sb="${k}"]`).scrollIntoView({ block: 'center' }), key);
  await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
  await page.locator(`#home-content [data-sb="${key}"]`).click();
  await page.waitForSelector('.stage-tip.pinned', { timeout: 5000 });
  const got = await page.evaluate(() => {
    const tx = e => (e ? e.textContent.replace(/\s+/g, ' ').trim() : '');
    const tip = document.querySelector('.stage-tip.pinned');
    return { fig: tx(tip.querySelector('.stage-tip-fig strong')), how: tx(tip.querySelector('.stage-tip-how')),
             rows: [...tip.querySelectorAll('tbody tr')].map(tr => ({ name: tx(tr.children[0]), html: tr.children[0].innerHTML, cells: [...tr.children].slice(1).map(tx) })),
             heads: [...tip.querySelectorAll('thead th')].map(tx),
             foot: [...tip.querySelectorAll('tfoot td')].map(tx), note: tx(tip.querySelector('.stage-tip-note')) };
  });
  await page.keyboard.press('Escape');
  await page.mouse.move(5, 5);
  return got;
}
const dollars = s => Number(String(s || '').replace(/[^0-9.-]/g, '')) * (/^-/.test(String(s || '').trim()) ? 1 : 1);

(async () => {
  const browser = await chromium.launch({ executablePath: fs.existsSync(CHROME) ? CHROME : undefined });
  try {
    console.log('\n══════════ the card: no split, then split across years ══════════');
    const store = makeStore();
    const o = await openPage(browser, store);
    const { page } = o;
    const dialogs = [];
    page.on('dialog', d => { dialogs.push(d.message()); d.accept().catch(() => {}); });
    await openCard(page, 'wh');
    const one = await blockText(page, 'wh');
    ok('no split: one line — all of the contract counts in 2026, the year Home\'s Completed card counts the job in, by its Projected Completion — and "Split across years"',
      /^Contract by year ?All \$1,000,000\.00 counts in 2026, the year Home's Completed card counts it in \(Projected Completion 06\/09\/2026\)\. Split across years/.test(one), one);
    await page.click('#cyr-block-wh button:has-text("Split across years")');
    await page.waitForSelector('#cyr-block-wh tr[data-cyr="2025"] input');
    const in25 = await page.inputValue('#cyr-block-wh tr[data-cyr="2025"] input');
    // Done: its projected cost is its cost, $900,000; 2025's $600,000 of it is two thirds.
    ok('split across 2025 and 2026, filled in by cost: 2025 two thirds of the contract ($666,666.67), 2026 the rest',
      in25 === '666666.67' && await cellText(page, 'wh', '2026|amount') === '$333,333.33 the rest'
      && await cellText(page, 'wh', '2025|share') === '66.7%' && await cellText(page, 'wh', '2026|share') === '33.3%'
      && await cellText(page, 'wh', '2025|bid') === '$600,000.00' && await cellText(page, 'wh', '2026|bid') === '$300,000.00',
      JSON.stringify({ in25, rest: await cellText(page, 'wh', '2026|amount'), bid25: await cellText(page, 'wh', '2025|bid') }));
    await quiet(page);
    ok('  saved on the job: 2026 the rest, 2025 its part and its bid budget',
      same(stored(store, 'wh')['contract-years'], { rest: '2026', years: [{ year: '2025', amount: '666666.67', bid: '600000' }] }),
      JSON.stringify(stored(store, 'wh')['contract-years']));
    // Keyed by hand: $650,000 for 2025.
    await page.click('#cyr-block-wh tr[data-cyr="2025"] input');
    await page.keyboard.press('Control+A');
    await page.keyboard.type('650000');
    const typing = await page.evaluate(() => ({ focus: document.activeElement && document.activeElement.getAttribute('aria-label'), value: document.activeElement && document.activeElement.value }));
    ok('2025 keyed as $650,000: the rest, the shares and the bid budgets follow in place, the box keeping the caret',
      typing.focus === 'Contract for 2025' && typing.value === '650000' && await cellText(page, 'wh', '2026|amount') === '$350,000.00 the rest'
      && await cellText(page, 'wh', '2025|share') === '65.0%' && await cellText(page, 'wh', '2025|bid') === '$585,000.00'
      && await cellText(page, 'wh', '2025|gp') === '$50,000.00',
      JSON.stringify({ typing, rest: await cellText(page, 'wh', '2026|amount'), gp: await cellText(page, 'wh', '2025|gp') }));
    await quiet(page);
    ok('  saved: 2025 $650,000, its bid budget fixed in step at $585,000',
      same(stored(store, 'wh')['contract-years'], { rest: '2026', years: [{ year: '2025', amount: '650000', bid: '585000' }] }),
      JSON.stringify(stored(store, 'wh')['contract-years']));

    console.log('\n══════════ Home: each year its part ══════════');
    const done = await homeStage(page, 'Completed');
    const r25 = done && done.rows['2025'], r26 = done && done.rows['2026'];
    ok('Completed\'s 2025 row carries the 2025 part — $650,000, its bid budget $585,000 — against the $600,000 dated 2025: GP $50,000, not a loss',
      !!r25 && r25.Jobs === '0' && r25.Contract === '$650,000' && r25['Bid Budget'] === '$585,000' && r25['Actual Cost'] === '$600,000' && r25.GP === '$50,000',
      JSON.stringify(r25));
    ok('  2026 holds the job with the rest: $350,000 against the $300,000 dated 2026',
      !!r26 && r26.Jobs === '1' && r26.Contract === '$350,000' && r26['Bid Budget'] === '$315,000' && r26['Actual Cost'] === '$300,000' && r26.GP === '$50,000',
      JSON.stringify(r26));
    ok('  the totals whole — $1,000,000, GP $100,000 — and Left to Bill the whole contract less all it billed: $300,000',
      done.tiles['Contract Value'].value === '$1,000,000' && done.tiles['Gross Profit'].value === '$100,000'
      && /^\$300,000 left to bill$/.test(done.tiles['Invoiced Revenue'].sub), JSON.stringify(done.tiles));
    ok('  the card says the contract is split by year, and where to see it — and the rule it gives for contracts says so too',
      /1 job counted here has its contract split by year on its card: each year's part of it, and of the bid budget, counts in that year — hover Contract to see the parts\./.test(done.note)
      && /a job's contract and bid budget stay in the year it finished, unless split by year on its card\./.test(done.note),
      done.note);
    const b25 = await breakdown(page, 'done|2025|contract');
    ok('  hovered, 2025\'s Contract names the part: finished in 2026, its 2025 part counts here, how the contract splits, this row\'s in bold',
      b25.fig === '$650,000' && b25.rows.length === 1 && /finished in 2026 — its contract is split by year on its card: its 2025 part counts here/.test(b25.rows[0].name)
      && /contract by year: <strong>2025 \$650,000<\/strong> · 2026 \$350,000/.test(b25.rows[0].html) && b25.rows[0].cells[0] === '$650,000',
      JSON.stringify(b25.rows));
    const bBid = await breakdown(page, 'done|2025|bid');
    ok('  and 2025\'s Bid Budget its part of the budget, its bid lines and change orders adding up to it',
      bBid.fig === '$585,000' && bBid.rows.length === 1 && bBid.rows[0].cells[2] === '$585,000' && bBid.rows[0].cells[0] === '$585,000',
      JSON.stringify(bBid));
    const bGP = await breakdown(page, 'done|*|profit');
    ok('  the totals\' GP lists the job once, whole', bGP.fig === '$100,000' && bGP.rows.length === 1 && bGP.rows[0].cells.includes('$1,000,000'),
      JSON.stringify(bGP.rows));
    // 2025 chosen: the part has no month.
    await page.selectOption('#home-content .stage-period select', '2025');
    await until(() => page.evaluate(() => /2025, month not set/.test(document.querySelector('#home-content .stage-card').textContent)));
    const d25 = await homeStage(page, 'Completed');
    ok('2025 chosen: the 2025 part in "2025, month not set" — a part has no month — and December the cost dated there; the card says so',
      !!d25.rows['2025, month not set'] && d25.rows['2025, month not set'].Contract === '$650,000' && d25.rows['Dec 2025'] && d25.rows['Dec 2025']['Actual Cost'] === '$600,000'
      && /\$650,000 of contract here is the 2025 part of 1 job finished outside 2025, split by year on its card: a part has no month, so it is in the "2025, month not set" row, and in no quarter or month\./.test(d25.note),
      JSON.stringify({ rows: d25.rows, note: d25.note }));
    ok('  and the Invoiced tile says what it holds: parts of contracts of jobs counted elsewhere',
      d25.tiles['Invoiced Revenue'].sub === 'parts of contracts of jobs counted elsewhere', JSON.stringify(d25.tiles['Invoiced Revenue']));
    await page.selectOption('#home-content .stage-period select', '');
    await until(() => page.evaluate(() => !/month not set/.test(document.querySelector('#home-content .stage-card').textContent)));

    console.log('\n══════════ the card again: a change to the contract, years added and taken off ══════════');
    await page.evaluate(() => document.querySelector('.tab-btn[data-tab="info"]').click());
    await openCard(page, 'wh');
    await page.fill('#pcard-wh input[oninput*="revised-amount"]', '1100000');
    ok('the contract revised to $1,100,000: 2025 keeps its $650,000, 2026 takes the change',
      await cellText(page, 'wh', '2026|amount') === '$450,000.00 the rest' && await page.inputValue('#cyr-block-wh tr[data-cyr="2025"] input') === '650000',
      await cellText(page, 'wh', '2026|amount'));
    await page.click('#cyr-block-wh button:has-text("+ Later year")');
    await page.waitForSelector('#cyr-block-wh tr[data-cyr="2027"]');
    ok('+ Later year: 2027 takes the rest, 2026 keeps what it had ($450,000), fixed',
      await cellText(page, 'wh', '2027|amount') === '$0.00 the rest' && await page.inputValue('#cyr-block-wh tr[data-cyr="2026"] input') === '450000',
      JSON.stringify({ y27: await cellText(page, 'wh', '2027|amount'), y26: await page.inputValue('#cyr-block-wh tr[data-cyr="2026"] input') }));
    await page.click('#cyr-block-wh button:has-text("+ Earlier year")');
    await page.waitForSelector('#cyr-block-wh tr[data-cyr="2024"]');
    ok('+ Earlier year: 2024, with nothing in it yet', await page.inputValue('#cyr-block-wh tr[data-cyr="2024"] input') === '',
      await blockText(page, 'wh'));
    await page.click('#cyr-block-wh tr[data-cyr="2024"] .cyr-x');
    await page.click('#cyr-block-wh tr[data-cyr="2026"] .cyr-x');
    await page.waitForSelector('#cyr-block-wh tr[data-cyr="2026"]', { state: 'detached' });
    ok('✕ takes a year off, its part to the rest: 2025 $650,000, 2027 the rest $450,000',
      await cellText(page, 'wh', '2027|amount') === '$450,000.00 the rest' && !(await page.$('#cyr-block-wh tr[data-cyr="2024"]')),
      await blockText(page, 'wh'));
    await page.click('#cyr-block-wh button:has-text("All in one year")');
    await page.waitForSelector('#cyr-block-wh .cyr-one');
    await quiet(page);
    ok('All in one year, asked first: the split gone from the card and the job',
      /Count all of this job's contract in one year again/.test(dialogs[dialogs.length - 1] || '') && !('contract-years' in stored(store, 'wh'))
      && /^Contract by year ?All \$1,100,000\.00 counts in 2026/.test(await blockText(page, 'wh')),
      JSON.stringify({ dialogs, kept: stored(store, 'wh')['contract-years'] }));
    ok('no page errors', !o.errors.length, o.errors.join(' | '));
    await o.ctx.close();

    console.log('\n══════════ Home: the breakdowns of a book with parts in it ══════════');
    // Woodland Hills split as keyed; Peters Twp and Hempfield Softball finished
    // in 2025 and billed then; Franklin in progress since October 2025, its
    // 2025 part keyed, 2026 the rest; Maple Track started September 2026,
    // its 2026 part keyed, 2027 the rest.
    const BOOK = [
      { ...clone(PROJECTS[0]), 'contract-years': { rest: '2026', years: [{ year: '2025', amount: '650000', bid: '585000' }] } },
      { id: 'pt', 'project-name': 'Peters Twp', status: 'Complete', site: 'Peters', 'contract-amount': '500000',
        'start-date': '2025-06-02', 'end-date': '2025-08-30', invoiced: '500000',
        invoices: [{ id: 'p1', date: '2025-09-15', amount: '500000', number: '2001', note: '' }],
        bidItems: [{ id: 'bpt', cost_code: '100', sub_code: 'Turf', quantity: 1, unit_cost: 400000, unit: 'LS', change_orders: [] }] },
      { id: 'hs', 'project-name': 'Hempfield Softball', status: 'Complete', site: 'Hempfield', 'contract-amount': '200000',
        'start-date': '2025-08-04', 'end-date': '2025-10-15', invoiced: '100000',
        invoices: [{ id: 'h1', date: '2025-11-01', amount: '100000', number: '2002', note: '' }],
        bidItems: [{ id: 'bhs', cost_code: '100', sub_code: 'Turf', quantity: 1, unit_cost: 150000, unit: 'LS', change_orders: [] }] },
      { id: 'fr', 'project-name': 'Franklin', status: 'In Progress', site: 'Franklin', 'contract-amount': '1000000',
        'start-date': '2025-10-01', 'end-date': '2026-10-30', invoiced: '',
        'contract-years': { rest: '2026', years: [{ year: '2025', amount: '300000', bid: '262500' }] },
        bidItems: [{ id: 'bfr', cost_code: '100', sub_code: 'Turf', quantity: 1, unit_cost: 875000, unit: 'LS', change_orders: [] }] },
      { id: 'mt', 'project-name': 'Maple Track', status: 'In Progress', site: 'Maple', 'contract-amount': '500000',
        'start-date': '2026-09-01', 'end-date': '2027-06-30', invoiced: '',
        'contract-years': { rest: '2027', years: [{ year: '2026', amount: '50000', bid: '40000' }] },
        bidItems: [{ id: 'bmt', cost_code: '100', sub_code: 'Turf', quantity: 1, unit_cost: 400000, unit: 'LS', change_orders: [] }] },
    ];
    const bs = makeStore(BOOK, dailyRows([['wh', '2025-12-01', 600000], ['wh', '2026-03-13', 300000], ['pt', '2025-07-15', 350000],
      ['hs', '2025-09-20', 120000], ['fr', '2025-11-15', 200000], ['fr', '2026-04-15', 150000], ['mt', '2026-10-15', 100000]]));
    const b = await openPage(browser, bs);
    const bp = b.page;
    await homeStage(bp, 'Completed');
    // A money column adds up: its job rows (a dash adding nothing) to its total.
    const adds = (bd, col) => bd.rows.reduce((t, r) => t + (r.cells[col] === '—' ? 0 : Math.round(dollars(r.cells[col]))), 0) === Math.round(dollars(bd.foot[col + 1]));
    const c25 = await breakdown(bp, 'done|2025|contract');
    const wh25 = c25.rows.find(r => /^Woodland Hills/.test(r.name));
    ok('Completed 2025, Contract Value: Woodland Hills listed for its 2025 part, the total saying so — not "cost of 1 other" — and adding up',
      c25.fig === '$1,350,000' && !!wh25 && wh25.cells[0] === '$650,000' && /its 2025 part counts here/.test(wh25.name)
      && c25.foot[0] === 'Total · 2 jobs and part of the contract of 1 other' && c25.foot[1] === '$1,350,000' && adds(c25, 0)
      && /1 job finished in another year adds its part of a contract split by year on its card\./.test(c25.note)
      && !/adds only its cost dated here/.test(c25.note),
      JSON.stringify({ fig: c25.fig, foot: c25.foot, note: c25.note, rows: c25.rows.map(r => [r.name, r.cells]) }));
    const p25 = await breakdown(bp, 'done|2025|profit');
    ok('  and its GP: the part with the cost dated 2025, said so',
      p25.foot[0] === 'Total · 2 jobs and part of the contract of 1 other'
      && /1 job finished in another year adds its part of a contract split by year on its card, with any cost dated here\./.test(p25.note)
      && !/adds only its cost dated here/.test(p25.note),
      JSON.stringify({ foot: p25.foot, note: p25.note }));
    const i25 = await breakdown(bp, 'done|2025|invoiced');
    ok('Completed 2025, Invoiced: each job\'s contract beside what it billed and has left to bill — every column adding up to its total, no part it does not list',
      same(i25.heads, ['Job', 'Contract', 'Invoiced Revenue', 'Left to Bill']) && i25.rows.length === 2
      && same(i25.rows.map(r => r.cells), [['$500,000', '$500,000', '$0'], ['$200,000', '$100,000', '$100,000']])
      && i25.foot[1] === '$700,000' && adds(i25, 0) && adds(i25, 1) && adds(i25, 2),
      JSON.stringify({ heads: i25.heads, rows: i25.rows.map(r => [r.name, r.cells]), foot: i25.foot }));
    const i26 = await breakdown(bp, 'done|2026|invoiced');
    ok('  2026: Woodland Hills\' contract whole, as Left to Bill is worked — $1,000,000, billed $700,000, $300,000 left — the line saying how it splits by year',
      i26.rows.length === 1 && same(i26.rows[0].cells, ['$1,000,000', '$700,000', '$300,000'])
      && /contract split by year on its card, billed whole: 2025 \$650,000 · 2026 \$350,000/.test(i26.rows[0].name),
      JSON.stringify(i26.rows.map(r => [r.name, r.cells])));
    await homeStage(bp, 'In Progress');
    const g26 = await breakdown(bp, 'ip|2026|gp');
    const fr26 = g26.rows.find(r => /^Franklin/.test(r.name));
    ok('In Progress 2026, GP Earned: Franklin\'s 2026 part — the rest — with its spend dated 2026, and no "nothing earned" beside what it earned',
      !!fr26 && /its 2026 part, the rest, counts here, with its spend dated here/.test(fr26.name) && !/nothing earned/.test(fr26.name),
      JSON.stringify(g26.rows.map(r => [r.name, r.cells])));
    const ic26 = await breakdown(bp, 'ip|2026|contract');
    ok('  its Contract Value: Maple Track with its 2026 part, Franklin\'s part — "adds its part", not "only its spend"',
      ic26.fig === '$750,000' && ic26.foot[0] === 'Total · 1 job and part of the contract of 1 other' && adds(ic26, 0)
      && /1 job started in another year adds its part of a contract split by year on its card\./.test(ic26.note) && !/only its spend/.test(ic26.note),
      JSON.stringify({ fig: ic26.fig, foot: ic26.foot, note: ic26.note, rows: ic26.rows.map(r => [r.name, r.cells]) }));
    const YEAR = '#home-content .stage-period select[aria-label="Period: year"]';
    const PART = '#home-content .stage-period select[aria-label="Period: part of the year"]';
    await bp.selectOption(YEAR, '2027');
    await until(() => bp.evaluate(() => /2027, month not set/.test(document.querySelector('#home-content').textContent)));
    const ip27 = await homeStage(bp, 'In Progress');
    const r27 = ip27 && ip27.rows['2027, month not set'];
    ok('2027 chosen: Maple Track\'s rest in "2027, month not set"; the GP tile says it is parts of contracts of jobs counted elsewhere, and the card that 2027 takes the rest',
      !!r27 && r27.Contract === '$450,000'
      && ip27.tiles['GP Earned to Date'].sub === 'parts of contracts of jobs counted elsewhere' && ip27.tiles['Actual Spend'].value === '$0'
      && /\$450,000 of contract here is the 2027 part of 1 job started outside 2027, split by year on its card, 2027 taking the rest of it: a part has no month/.test(ip27.note),
      JSON.stringify(ip27 && { rows: ip27.rows, gp: ip27.tiles['GP Earned to Date'], spend: ip27.tiles['Actual Spend'], note: ip27.note }));
    const g27 = await breakdown(bp, 'ip|*|gp');
    ok('  its GP breakdown: no "nothing earned" beside what the part earned',
      g27.rows.length === 1 && !/nothing earned/.test(g27.rows[0].name) && /its 2027 part, the rest, counts here/.test(g27.rows[0].name),
      JSON.stringify(g27.rows.map(r => [r.name, r.cells])));
    await bp.selectOption(YEAR, '2025');
    await until(() => bp.evaluate(() => !!document.querySelector('#home-content .stage-period select[aria-label="Period: part of the year"]')));
    await bp.selectOption(PART, 'Q4');
    await until(() => bp.evaluate(() => !!document.querySelector('#home-content [data-sb="done|2025-12|actual"]')
      && !document.querySelector('#home-content [data-sb="done|2025-?|contract"]')));
    const q4 = await breakdown(bp, 'done|*|contract');
    ok('Q4 2025 chosen: Completed\'s Contract Value lists no part — none has a month — so not Woodland Hills, whose cost dated December counts here',
      q4.fig === '$200,000' && !q4.rows.some(r => /Woodland Hills/.test(r.name)) && q4.rows.some(r => /^Hempfield Softball/.test(r.name)),
      JSON.stringify({ fig: q4.fig, rows: q4.rows.map(r => [r.name, r.cells]) }));
    ok('  no page errors', !b.errors.length, b.errors.join(' | '));
    await b.ctx.close();

    console.log('\n══════════ the card: its notes follow its status and dates ══════════');
    const LIVE = [{ ...clone(PROJECTS[0]), status: 'In Progress', 'contract-years': { rest: '2026', years: [{ year: '2025', amount: '650000', bid: '585000' }] } }];
    const ls = makeStore(LIVE, dailyRows([['wh', '2025-12-01', 600000], ['wh', '2026-03-13', 300000]]));
    const l = await openPage(browser, ls);
    await openCard(l.page, 'wh');
    const before = await blockText(l.page, 'wh');
    await l.page.selectOption(`#pcard-wh select[onchange*="'status'"]`, 'Complete');
    await until(async () => /Completed card counts it in/.test(await blockText(l.page, 'wh')));
    const done1 = await blockText(l.page, 'wh');
    await l.page.fill(`#pcard-wh input[onchange*="'end-date'"]`, '2027-01-30');
    await until(async () => /counts in 2027/.test(await blockText(l.page, 'wh')));
    const done2 = await blockText(l.page, 'wh');
    ok('in progress: the job itself counts in 2025, by its Start Date',
      /the job itself counts in 2025, the year Home's In Progress card counts it in \(Start Date 11\/03\/2025\)/.test(before), before);
    ok('  marked Complete on its card: the notes name 2026, the year Home\'s Completed card counts it in, by its Projected Completion',
      /the job itself counts in 2026, the year Home's Completed card counts it in \(Projected Completion 06\/09\/2026\)/.test(done1), done1);
    ok('  its Projected Completion moved to 01/30/2027: 2027, which has no part — and the card says so',
      /the job itself counts in 2027, the year Home's Completed card counts it in \(Projected Completion 01\/30\/2027\)/.test(done2)
      && /Home counts this job in 2027, which has no part here: its row there carries none of the contract\./.test(done2), done2);
    ok('  no page errors', !l.errors.length, l.errors.join(' | '));
    await l.ctx.close();

    console.log('\n══════════ the card: no split while the older entries load; a year skipped offered back ══════════');
    // Started 10/01/2024, finished 11/12/2026: its 2024 and 2025 entries are
    // more than 90 days old, read after the page's first read of the rows.
    const LJ = [{ id: 'lj', 'project-name': 'Long Job', status: 'Complete', site: 'Long', 'contract-amount': '1000000',
      'start-date': '2024-10-01', 'end-date': '2026-11-12', invoiced: '',
      bidItems: [{ id: 'blj', cost_code: '100', sub_code: 'Turf', quantity: 1, unit_cost: 900000, unit: 'LS', change_orders: [] }] }];
    const hs2 = makeStore(LJ, dailyRows([['lj', '2024-11-01', 200000], ['lj', '2025-06-01', 400000], ['lj', '2026-11-12', 300000]]));
    let release = () => {};
    hs2.hold = new Promise(r => { release = r; });
    hs2.waitRows = 1;
    const h = await openPage(browser, hs2);
    const hp = h.page;
    const hDialogs = [];
    hp.on('dialog', d => { hDialogs.push(d.message()); d.accept().catch(() => {}); });
    await openCard(hp, 'lj');
    const waiting = await blockText(hp, 'lj');
    const off = await hp.$eval('#cyr-block-lj button', bt => bt.disabled);
    await hp.evaluate(() => cyrSplit('lj'));
    const keptWhile = await hp.evaluate(() => getProj('lj')['contract-years'] || null);
    ok('its entries more than 90 days old still loading: "Split across years" waits, and says why — the years come from them',
      off === true && /Daily entries more than 90 days old are still loading: Split across years waits for them/.test(waiting) && keptWhile === null,
      JSON.stringify({ off, waiting, keptWhile }));
    release();
    await until(() => hp.evaluate(() => _drHistoryIn(getProj('lj')) && !!document.querySelector('#cyr-block-lj button')
      && !document.querySelector('#cyr-block-lj button').disabled), 15000);
    await hp.click('#cyr-block-lj button:has-text("Split across years")');
    await hp.waitForSelector('#cyr-block-lj tr[data-cyr="2025"] input');
    await quiet(hp);
    const sp = stored(hs2, 'lj')['contract-years'];
    ok('  once they are in: split across 2024, 2025 and 2026 — the year in the middle, all of it more than 90 days back, with it — each filled in by cost',
      !!sp && sp.rest === '2026' && same(sp.years.map(y => y.year), ['2024', '2025']) && sp.years.every(y => Number(y.amount) > 0),
      JSON.stringify(sp));
    await hp.click('#cyr-block-lj tr[data-cyr="2025"] .cyr-x');
    await hp.waitForSelector('#cyr-block-lj tr[data-cyr="2025"]', { state: 'detached' });
    const gapText = await blockText(hp, 'lj');
    ok('  ✕ on 2025, its part keyed: asked first, the part named — then "+ 2025" offers the year back, the card saying the job ran in it',
      /^Take 2025 off the split\? Its \$444,444\.4\d goes to 2026, which takes the rest\.$/.test(hDialogs[hDialogs.length - 1] || '')
      && /The job ran in 2025 too, which has no part here: \+ 2025 adds it\./.test(gapText) && !!(await hp.$('#cyr-block-lj button:has-text("+ 2025")')),
      JSON.stringify({ dialogs: hDialogs, gapText }));
    await hp.click('#cyr-block-lj button:has-text("+ 2025")');
    await hp.waitForSelector('#cyr-block-lj tr[data-cyr="2025"] input');
    await quiet(hp);
    const back = stored(hs2, 'lj')['contract-years'];
    ok('  "+ 2025": the year back between 2024 and 2026, with nothing in it yet',
      !!back && !!sp && same(back.years.map(y => [y.year, y.amount]), [['2024', sp.years[0].amount], ['2025', '']])
      && await hp.inputValue('#cyr-block-lj tr[data-cyr="2025"] input') === '',
      JSON.stringify(back));
    await hp.fill('#cyr-block-lj tr[data-cyr="2025"] input', '-50000');
    await until(async () => /2025 has a part below zero\./.test(await blockText(hp, 'lj')));
    ok('  a part keyed below zero is said to be', /2025 has a part below zero\./.test(await blockText(hp, 'lj')), await blockText(hp, 'lj'));
    // A split that skips two years the job ran in, as one kept on the job can.
    await hp.evaluate(() => { const p = getProj('lj'); p['contract-years'] = { rest: '2026', years: [{ year: '2023', amount: '' }] }; _cyrRender(p); });
    const two = await blockText(hp, 'lj');
    ok('  two years skipped: both named, each with its button',
      /The job ran in 2024 and 2025 too, which have no part here: \+ 2024 and \+ 2025 add them\./.test(two)
      && !!(await hp.$('#cyr-block-lj button:has-text("+ 2024")')) && !!(await hp.$('#cyr-block-lj button:has-text("+ 2025")')), two);
    const asked = hDialogs.length;
    await hp.click('#cyr-block-lj tr[data-cyr="2023"] .cyr-x');
    await hp.waitForSelector('#cyr-block-lj .cyr-one');
    ok('  ✕ on the only year besides the rest, nothing keyed in it: asked first all the same — the split ends, the contract back in one year',
      hDialogs.length === asked + 1 && /^Take 2023 off the split\? It is the only year besides 2026: the split ends/.test(hDialogs[hDialogs.length - 1] || '')
      && await hp.evaluate(() => !getProj('lj')['contract-years']), JSON.stringify(hDialogs.slice(asked)));
    ok('  no page errors', !h.errors.length, h.errors.join(' | '));
    await h.ctx.close();

    console.log('\n══════════ the card: no split in the while a reload of the jobs reads their rows ══════════');
    const rs = makeStore(LJ, dailyRows([['lj', '2024-11-01', 200000], ['lj', '2025-06-01', 400000], ['lj', '2026-11-12', 300000]]));
    const r = await openPage(browser, rs);
    const rp = r.page;
    rp.on('dialog', d => d.accept().catch(() => {}));
    await openCard(rp, 'lj');
    await until(() => rp.evaluate(() => !!document.querySelector('#cyr-block-lj button') && !document.querySelector('#cyr-block-lj button').disabled));
    await pollNow(rp, rs, false);   // the poll's first run only takes the list's stamp
    await sleep(800);
    let releaseRecent = () => {};
    rs.holdRecent = new Promise(res => { releaseRecent = res; });
    await rp.evaluate(() => { window.__oldP = getProj('lj'); });
    const reads = rs.recentReads || 0;
    await pollNow(rp, rs);
    const swapped = await until(() => rp.evaluate(() => getProj('lj') !== window.__oldP), 8000)
      && await until(() => Promise.resolve((rs.recentReads || 0) > reads), 5000);
    const drawn = await rp.evaluate(() => { const b = document.querySelector('#cyr-block-lj button'); return b ? { text: b.textContent, off: b.disabled } : null; });
    if (drawn && !drawn.off) await rp.click('#cyr-block-lj button:has-text("Split across years")');
    await sleep(400);
    const madeInWindow = await rp.evaluate(() => getProj('lj')['contract-years'] || null);
    const windowText = await blockText(rp, 'lj');
    ok('a reload of the jobs under way, its read of their rows not yet answered: the button drawn before it makes no split, and the card says it waits',
      swapped && madeInWindow === null && /still loading: Split across years waits for them/.test(windowText),
      JSON.stringify({ swapped, drawn, madeInWindow, windowText }));
    rs.holdRecent = null;
    releaseRecent();
    const on = await until(() => rp.evaluate(() => getProj('lj').dailyRows.length === 3 && _drHistoryIn(getProj('lj'))
      && !!document.querySelector('#cyr-block-lj button') && !document.querySelector('#cyr-block-lj button').disabled), 15000);
    ok('  its rows in: Split across years on again', on, await blockText(rp, 'lj'));
    ok('  no page errors', !r.errors.length, r.errors.join(' | '));
    await r.ctx.close();

    console.log('\n══════════ Home: a $0 rest outside the period; a job filed under a year with no part ══════════');
    // Live Zero: in progress since March 2026, all its contract keyed to 2026,
    // 2027 the rest at $0 — "+ Later year" — with its cost still to come: 30
    // of its 100 SY done for $100,000. Filed Late: finished, filed under 2023
    // with Set years, its contract split 2024 / 2025.
    const ZERO = [
      { id: 'lz', 'project-name': 'Live Zero', status: 'In Progress', site: 'Zero', 'contract-amount': '500000',
        'start-date': '2026-03-02', 'end-date': '2027-05-28', invoiced: '',
        'contract-years': { rest: '2027', years: [{ year: '2026', amount: '500000', bid: '400000' }] },
        bidItems: [{ id: 'blz', cost_code: '100', sub_code: 'Turf', quantity: 100, unit_cost: 4000, unit: 'SY', change_orders: [] }] },
      { id: 'fl', 'project-name': 'Filed Late', status: 'Complete', site: 'Filed', 'contract-amount': '300000',
        'start-date': '2024-03-01', 'end-date': '2025-06-30', 'home-year': '2023', invoiced: '',
        'contract-years': { rest: '2025', years: [{ year: '2024', amount: '100000' }] },
        bidItems: [{ id: 'bfl', cost_code: '100', sub_code: 'Turf', quantity: 1, unit_cost: 250000, unit: 'LS', change_orders: [] }] },
    ];
    const zs = makeStore(ZERO, [{ id: 'lz0', _projectId: 'lz', date: '2026-04-10', cost_code: '100', sub_code: 'Turf', quantity: '30',
      total_cost: '100000', labor_hours: '8', rate: '30' }, ...dailyRows([['fl', '2024-04-01', 80000], ['fl', '2025-05-01', 120000]])]);
    const z = await openPage(browser, zs);
    const zp = z.page;
    await homeStage(zp, 'In Progress');
    await zp.selectOption(YEAR, '2026');
    await until(() => zp.evaluate(() => !!document.querySelector('#home-content [data-sb="ip|2026-03|contract"]')));
    const z26 = await homeStage(zp, 'In Progress');
    const zb = await breakdown(zp, 'ip|*|profit');
    const lz = zb.rows.find(r => /^Live Zero/.test(r.name));
    ok('2026 chosen: Live Zero, its 2027 rest at $0 outside the year with its cost still to come — the card counts it as split, and its line names the rest',
      /1 job counted here has its contract split by year on its card/.test(z26.note) && !!lz && /contract by year: Mar 2026 \$500,000 · 2027 \$0, the rest/.test(lz.name),
      JSON.stringify({ note: z26.note, rows: zb.rows.map(x => [x.name, x.cells]) }));
    await zp.selectOption(YEAR, '2023');
    await until(() => zp.evaluate(() => !!document.querySelector('#home-content [data-sb^="done|2023"]')));
    const f23 = await homeStage(zp, 'Completed');
    ok('2023 chosen: Filed Late, filed under 2023, which holds no part of its contract — the Gross Profit tile says so, not "cost of jobs counted elsewhere"',
      !!f23 && f23.tiles['Completed Jobs'].value === '1' && f23.tiles['Gross Profit'].sub === 'cost of jobs with no part of their contract here',
      JSON.stringify(f23 && f23.tiles));
    ok('  no page errors', !z.errors.length, z.errors.join(' | '));
    await z.ctx.close();

    console.log('\n══════════ a viewer ══════════');
    // Gap Job: its split skips 2025, a year it ran in.
    const GAP = { id: 'gj', 'project-name': 'Gap Job', status: 'Complete', site: 'Gap', 'contract-amount': '600000',
      'start-date': '2024-10-01', 'end-date': '2026-05-29', invoiced: '',
      'contract-years': { rest: '2026', years: [{ year: '2024', amount: '100000' }] },
      bidItems: [{ id: 'bgj', cost_code: '100', sub_code: 'Turf', quantity: 1, unit_cost: 500000, unit: 'LS', change_orders: [] }] };
    const vs = makeStore([...PROJECTS, GAP], [...ROWS, ...dailyRows([['gj', '2024-11-01', 50000], ['gj', '2025-05-01', 100000], ['gj', '2026-04-01', 50000]])]);
    vs.blobs.fct_project_wh['contract-years'] = { rest: '2026', years: [{ year: '2025', amount: '650000', bid: '585000' }] };
    const v = await openPage(browser, vs, VIEWER);
    await openCard(v.page, 'wh');
    const vt = await blockText(v.page, 'wh');
    ok('a viewer sees each year\'s part — no box, no button',
      /2025\$650,000\.0065\.0%/.test(vt.replace(/\s/g, '')) && /\$350,000\.00 the rest/.test(vt)
      && await v.page.$$eval('#cyr-block-wh input, #cyr-block-wh button', els => els.length) === 0, vt);
    await openCard(v.page, 'gj');
    const gt = await blockText(v.page, 'gj');
    ok('  and of a year the split skips, that the job ran in it — no word of a button it does not have',
      /The job ran in 2025 too, which has no part here\./.test(gt) && !/\+ 2025/.test(gt)
      && await v.page.$$eval('#cyr-block-gj button', els => els.length) === 0, gt);
    ok('  no page errors', !v.errors.length, v.errors.join(' | '));
    await v.ctx.close();
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
