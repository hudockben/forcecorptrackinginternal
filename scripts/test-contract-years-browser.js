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
 *     and the card says why.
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

function makeStore(projects = PROJECTS) {
  return { index: { ids: projects.map(p => p.id), _ts: 1000 },
           blobs: Object.fromEntries(projects.map(p => ['fct_project_' + p.id, clone(p)])), puts: [] };
}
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
  }, user);
  await page.route('**/api/**', async route => {
    const req = route.request(), u = new URL(req.url()), p = u.pathname, m = req.method();
    const json = (b, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    if (p === '/api/daily-rows') {
      if (m !== 'GET') return json({ ok: true });
      const since = u.searchParams.get('since') || '', pid = u.searchParams.get('projectId') || '';
      return json({ rows: ROWS.filter(r => (!pid || r._projectId === pid) && (!since || r.date >= since)).map(r => ({ ...r })), hasMore: false });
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
    && typeof getAllDailyRows === 'function' && getAllDailyRows().length === r, { n: store.index.ids.length, r: ROWS.length }, { timeout: 30000 });
  return { ctx, page, errors };
}
async function openCard(page, id) {
  await page.evaluate(id => goToProject(id), id);
  await page.evaluate(() => new Promise(r => setTimeout(() => requestAnimationFrame(() => r()), 50)));
  await page.evaluate(id => { const c = document.getElementById('pcard-' + id); if (c && !c.classList.contains('expanded')) toggleCard(id); }, id);
  await page.waitForFunction(id => { const c = document.getElementById('pcard-' + id); return c && c.classList.contains('expanded'); }, id, { timeout: 10000 });
  await page.evaluate(id => document.getElementById('cyr-block-' + id).scrollIntoView({ block: 'center' }), id);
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
             heads: [...tip.querySelectorAll('thead th')].map(tx) };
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
      && /^\$300,000 left to bill$/.test(done.tiles.Invoiced.sub), JSON.stringify(done.tiles));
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
      d25.tiles.Invoiced.sub === 'parts of contracts of jobs counted elsewhere', JSON.stringify(d25.tiles.Invoiced));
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

    console.log('\n══════════ a viewer ══════════');
    const vs = makeStore();
    vs.blobs.fct_project_wh['contract-years'] = { rest: '2026', years: [{ year: '2025', amount: '650000', bid: '585000' }] };
    const v = await openPage(browser, vs, VIEWER);
    await openCard(v.page, 'wh');
    const vt = await blockText(v.page, 'wh');
    ok('a viewer sees each year\'s part — no box, no button',
      /2025\$650,000\.0065\.0%/.test(vt.replace(/\s/g, '')) && /\$350,000\.00 the rest/.test(vt)
      && await v.page.$$eval('#cyr-block-wh input, #cyr-block-wh button', els => els.length) === 0, vt);
    ok('  no page errors', !v.errors.length, v.errors.join(' | '));
    await v.ctx.close();
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
