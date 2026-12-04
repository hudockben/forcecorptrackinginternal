#!/usr/bin/env node
'use strict';
/**
 * The Home tab's "how it adds up" breakdown, in a real browser.
 *
 * Run: node scripts/test-home-stage-breakdown-browser.js
 *      (skips cleanly when playwright is not installed: npm i --no-save playwright)
 *
 * On Turf and Paving every figure in the Jobs by Stage & Year sections — the
 * totals tiles and each cell of each year row — lists, on hover, the jobs it
 * was summed from, each job's share, and the arithmetic. A click or tap pins
 * the list open with every job. scripts/test-home-metrics.js checks the sums
 * behind it; this checks what reaches the screen:
 *
 *   - every figure's breakdown shows that figure, and its job rows add up to
 *     it (to the dollar per row, since each row is rounded on its own);
 *   - a Jobs figure lists exactly that many jobs, each with the date that put
 *     it in its year, and a job whose entries span years shows the split;
 *   - the hover preview stops at a dozen jobs and says how many more; pinned,
 *     it lists them all;
 *   - a job name is shown as text, never parsed as markup;
 *   - a pinned breakdown closes on ✕, Esc, a click elsewhere or a second click
 *     on its figure, and follows its figure through a redraw with the new
 *     numbers;
 *   - a tap opens it on a touch screen, where there is no hover;
 *   - a tile's label too long for one line — Bid to Actual Variance, on a
 *     narrow tile — takes a second line and leaves its figure level with the
 *     others of its row.
 *
 * Harness traps (see test-haul-browser.js): served over HTTP, not file://, and
 * fct_division must match the page or it bounces to divisions.html.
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
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + d : '')); }
};

const TOKEN = 'x.y.z';
const PAGES = [
  { file: 'tracker.html', division: 'turf',   lists: 'fct_lists',
    index: 'fct_projects_index',        project: 'fct_project_' },
  { file: 'paving.html',  division: 'paving', lists: 'fct_paving_lists',
    index: 'fct_paving_projects_index', project: 'fct_paving_project_' },
];

// ── The book ────────────────────────────────────────────────────────────────
const line = (bid, co) => [{ id: 'b1', cost_code: '100', sub_code: 'Turf', quantity: 1, unit_cost: bid, unit: 'LS',
  change_orders: co ? [{ id: 'co1', qty_delta: co }] : [] }];
const job = (id, name, status, contract, bid, o = {}) => ({
  id, 'project-name': name, status, 'contract-value': contract ? String(contract) : '',
  'start-date': o.start || '', 'end-date': o.end || '', bidItems: line(bid, o.co),
});
// The name is markup on purpose: it must come out as text.
const TRICKY = 'Hempfield <b>Softball</b> & Sons';
// A job with its invoices, [date, amount], and Invoiced to Date kept in step.
const billed = (j, ...inv) => ({ ...j, invoiced: String(inv.reduce((s, [, a]) => s + a, 0)),
  invoices: inv.map(([date, amount], i) => ({ id: `${j.id}-i${i}`, date, amount: String(amount), number: String(1001 + i), note: '' })) });
const PROJECTS = [
  job('ip1', 'Franklin Regional Multi', 'In Progress', 2150000, 1500000),
  // No dates on the job, so its first daily entry (2025) sets its year, and
  // its spend splits across both years.
  // Billed $5,000 in 2025: its invoiced stays with it, in its 2025 row.
  billed(job('ip2', TRICKY, 'In Progress', 900000, 700000, { co: 0.1 }), ['2025-11-15', 5000]),
  // A school paying ahead: $60,000 billed before the work starts.
  billed(job('aw1', 'Mt Lebanon', 'Awarded', 596600, 450000, { start: '2027-03-15', end: '2027-07-01' }), ['2026-10-01', 60000]),
  job('aw2', 'Moon Township', 'Awarded', 1200000, 900000),
  job('sc1', 'Seneca Valley', 'Substantially Complete', 700000, 500000),
  job('c1', 'Peters Twp Field', 'Complete', 1100000, 850000),
  // Brought in this year: every entry stamped 2026, the real year on the job.
  job('imp1', 'Imported Field', 'Complete', 300000, 250000, { start: '2025-05-01', end: '2025-09-30' }),
  // Seventeen jobs finished in 2024 — more than the hover preview lists.
  ...Array.from({ length: 16 }, (_, i) => job('old' + i, `Archive Field ${String(i + 1).padStart(2, '0')}`,
    'Complete', 100000 + i * 1000, 80000, { end: `2024-0${1 + (i % 9)}-15` })),
  job('nc1', 'No Contract Job', 'Complete', 0, 100000, { end: '2024-09-01' }),
  job('bid1', 'Bidding Job', 'Bidding', 500000, 400000),
];
const ROWS = [
  ['ip1', '2026-04-10', 200000], ['ip1', '2026-06-02', 150000],
  ['ip2', '2025-10-02', 300000], ['ip2', '2026-05-01', 100000],
  ['sc1', '2026-05-02', 300000], ['sc1', '2026-09-30', 150000],
  ['c1',  '2025-05-03', 400000], ['c1',  '2025-08-20', 420000],
  ['imp1', '2026-03-15', 120000], ['imp1', '2026-03-16', 110000],
].map(([pid, date, cost], i) => ({ id: 'r' + i, _projectId: pid, date, cost_code: '100', sub_code: 'Turf',
  total_cost: String(cost), labor_hours: '8', rate: '30', quantity: '1' }));

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const money = s => {
  const t = String(s || '').replace(/[^0-9.\-]/g, '');
  return t === '' || t === '-' ? null : parseFloat(t);
};

async function openPage(browser, cfg, ctxOpts) {
  const ctx  = await browser.newContext(ctxOpts || { viewport: { width: 1500, height: 1000 } });
  const page = await ctx.newPage();
  const errors = [];
  const puts = [];   // job records the page saved: { key, value }
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.dismiss().catch(() => {}));
  await page.addInitScript(({ t, division }) => {
    localStorage.setItem('fct_token', t);
    localStorage.setItem('fct_user', JSON.stringify({ id: 7, username: 'hudockben', role: 'admin',
      companyCode: 'FCT', isPlatformAdmin: true, allowedDivisions: ['turf', 'paving', 'kiewit'] }));
    localStorage.setItem('fct_division', division);
  }, { t: TOKEN, division: cfg.division });
  await page.route('**/api/**', route => {
    const req = route.request();
    const u   = new URL(req.url());
    const p   = u.pathname;
    const m   = req.method();
    const json = b => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(b) });
    if (p === '/api/daily-rows') {
      if (m !== 'GET') return json({ ok: true });
      const since = u.searchParams.get('since') || '';
      return json({ rows: ROWS.filter(r => r.date >= since).map(r => ({ ...r })), hasMore: false });
    }
    if (p === '/api/data/_batch') {
      const keys = (u.searchParams.get('keys') || '').split(',');
      const values = {};
      for (const pr of PROJECTS) if (keys.includes(cfg.project + pr.id)) values[cfg.project + pr.id] = pr;
      if (keys.includes(cfg.lists)) values[cfg.lists] = { equipment: [], employees: [], suppliers: [] };
      return json({ values });
    }
    if (p === '/api/data/' + cfg.index) return json({ value: PROJECTS.map(pr => pr.id) });
    if (m === 'PUT' && p.startsWith('/api/data/' + cfg.project)) {
      puts.push({ key: p.slice('/api/data/'.length), value: (JSON.parse(req.postData() || '{}') || {}).value });
      return json({ ok: true });
    }
    if (p.startsWith('/api/data/')) return json({ value: null });
    return json({});
  });
  await page.goto((await BASE) + '/' + cfg.file);
  await page.waitForFunction(({ n, r }) => typeof projectsList !== 'undefined' && projectsList.length === n
    && getAllDailyRows().length === r, { n: PROJECTS.length, r: ROWS.length }, { timeout: 20000 });
  // Draw once more with every row in, wherever the background backfill got to.
  await page.evaluate(() => { activeTab = 'home'; renderHomeTab(); });
  await page.waitForSelector('#home-content .stage-card');
  return { ctx, page, errors, puts };
}

// Scrolls a figure to the middle of the screen and waits out the scroll event.
async function centre(page, key) {
  await page.evaluate(k => document.querySelector(`#home-content [data-sb="${k}"]`).scrollIntoView({ block: 'center' }), key);
  await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
}

// The tiles of every Jobs by Stage & Year strip, in the rows they fall into on
// the screen: the lines each label takes, the room left over its first line
// inside its tile, and where its figure stands.
const stripRows = page => page.evaluate(() => [...document.querySelectorAll('#home-content .stage-strip')].flatMap(strip => {
  const rows = new Map();
  for (const tile of strip.querySelectorAll('.home-metric-item')) {
    const label = tile.querySelector('.home-metric-label');
    const range = document.createRange();
    range.selectNodeContents(label);
    const lines = [...range.getClientRects()].filter(r => r.width > 0);
    const box   = tile.getBoundingClientRect();
    const row   = Math.round(box.top);
    if (!rows.has(row)) rows.set(row, []);
    rows.get(row).push({
      label: label.textContent.trim(),
      lines: new Set(lines.map(r => Math.round(r.top))).size,
      above: Math.round(Math.min(...lines.map(r => r.top)) - box.top),
      value: Math.round(tile.querySelector('.home-metric-value').getBoundingClientRect().top),
    });
  }
  return [...rows.values()];
}));

// A label too long for its tile takes a second line, and the figure under it
// stays level with the others of its row. Pushed down by its label, In
// Progress's Bid to Actual Variance stood a line below its seven neighbours.
async function labelsStayLevel(page, where) {
  const rows  = await stripRows(page);
  const tiles = rows.flat();
  const long  = tiles.filter(t => t.lines > 1);
  ok(`${where}: Bid to Actual Variance takes two lines on a tile too narrow for one (control)`,
    long.some(t => t.label === 'Bid to Actual Variance') && long.every(t => t.lines === 2), JSON.stringify(long));
  const off = rows.filter(r => new Set(r.map(t => t.value)).size > 1);
  ok(`  and every figure stays level with the others of its row (${tiles.length} tiles)`,
    tiles.length >= 20 && !off.length, JSON.stringify(off));
  ok('  its first line inside its tile, clear of the top edge',
    long.length > 0 && long.every(t => t.above >= 3), JSON.stringify(long));
}

async function run(browser, cfg) {
  console.log(`\n${cfg.file}`);
  const { ctx, page, errors, puts } = await openPage(browser, cfg);
  const tip    = () => page.locator('.stage-tip');
  const pinned = () => page.locator('.stage-tip.pinned');
  const fig    = key => page.locator(`#home-content [data-sb="${key}"]`);
  const away   = () => page.mouse.move(5, 5);
  const close  = async () => { await page.keyboard.press('Escape'); await away(); };
  // A scroll closes the breakdown. Playwright scrolls a figure into view
  // before pointing at it, and scrolls again when the sticky tab bar covers
  // it, so a figure left at the top edge has its breakdown closed by the
  // harness's own scroll the moment it opens. Centre it first, and let that
  // scroll's event land, before pointing.
  const settle = key => centre(page, key);
  const hover  = async key => { await settle(key); await fig(key).hover(); };
  const click  = async key => { await settle(key); await fig(key).click(); };

  // ── A label on two lines ──
  // In Progress has eight tiles across: Bid to Actual Variance does not fit one line there.
  await labelsStayLevel(page, 'eight tiles across');

  // ── Every figure adds up ──
  const keys = await page.$$eval('#home-content [data-sb]', els => els.map(e => e.dataset.sb));
  ok(`every figure is wired to a breakdown (${keys.length})`, keys.length > 60, keys.length);
  const bad = [];
  for (const key of keys) {
    await click(key);
    if (!(await pinned().count())) { bad.push(`${key}: did not open`); continue; }
    const r = await page.evaluate(k => {
      const a  = document.querySelector(`#home-content [data-sb="${k}"]`);
      const t  = document.querySelector('.stage-tip.pinned');
      const shown = (a.querySelector('.home-metric-value') || a).innerText.trim();
      return {
        shown,
        head:  t.querySelector('.stage-tip-fig strong').innerText.trim(),
        rows:  t.querySelectorAll('tbody tr').length,
        hl:    [...t.querySelectorAll('tbody td.hl')].map(td => td.innerText.trim()),
        total: (t.querySelector('tfoot td.hl') || {}).innerText,
      };
    }, key);
    const f = key.split('|')[2];
    // A year of Invoiced vs Cost lists that year's invoices, its head what was
    // billed in it; a row's Year cell elsewhere lists the same jobs as its
    // Jobs count: exactly that many.
    if (key.startsWith('inv|') && f === 'year') {
      if (!/^\$/.test(r.head) || !r.rows) bad.push(`${key}: ${r.rows} rows for ${r.head}`);
    } else if (f === 'year' || f === 'jobs') {
      if (money(r.head) !== r.rows || (f === 'jobs' && money(r.shown) !== r.rows)) {
        bad.push(`${key}: ${r.rows} rows for ${r.head} / ${r.shown}`);
      }
    } else if (r.head !== r.shown) {
      bad.push(`${key}: breakdown says ${r.head}, figure says ${r.shown}`);
    } else if (r.shown === '—' && /^(done|ip|aw)\|/.test(key) && r.hl.some(v => v !== '—')) {
      bad.push(`${key}: reads — but its lines say ${r.hl.join(', ')}`);
    } else if (['contract', 'bid', 'actual', 'variance', 'profit', 'gp', 'invoiced'].includes(f)) {
      const vals = r.hl.map(money).filter(v => v !== null);
      const sum  = vals.reduce((s, v) => s + v, 0);
      const want = money(r.shown);
      if (want !== null && Math.abs(sum - want) > vals.length) bad.push(`${key}: rows sum to ${sum}, figure ${want}`);
      if (r.rows > 1 && r.total !== undefined && r.total.trim() !== r.shown) bad.push(`${key}: total row ${r.total} ≠ ${r.shown}`);
    }
    await close();
  }
  ok('  each shows its figure, and its job rows add up to it', !bad.length, bad.slice(0, 6).join(' | '));

  // ── The jobs and the dates behind a year ──
  await hover('ip|2025|year');
  const y25 = await tip().innerText();
  ok('hovering a year lists its jobs, each with the date that put it there',
    y25.includes('first daily entry 10/02/2025') && !(await pinned().count()), y25.slice(0, 200));
  ok('  and says the row\'s contract and bid budget are its jobs\', its spend and invoices counting in the year each is dated',
    y25.includes("The contract and bid budget on this row are these jobs'; spend counts in the year each daily entry is dated, "
      + "and invoices in the year each is dated, whatever job they are on.")
    && !/counted whole/.test(y25), y25.slice(0, 400));
  await away();
  ok('  the preview goes when the pointer leaves', !(await tip().count()));

  await hover('ip|2025|actual');
  const spend = await tip().innerText();
  ok('a carryover job shows how its spend splits across years, and only its 2025 spend counts in 2025',
    spend.includes('entries: 2025 $300,000 · 2026 $100,000') && /\$300,000/.test(spend) && !spend.includes('$400,000'),
    spend.slice(0, 300));
  ok('  shown as text, never parsed as markup',
    spend.includes(TRICKY) && (await page.locator('.stage-tip b').count()) === 0);
  await away();

  // Its $100,000 dated 2026 counts in 2026, where it started none: a row of
  // spend alone, whose breakdown names the job and the year it counts in.
  await hover('ip|2026|actual');
  const spend26 = await tip().innerText();
  ok('  its $100,000 dated 2026 counts in In Progress\'s 2026, listed under its name as started in 2025, only that spend here',
    spend26.includes(TRICKY) && spend26.includes('started in 2025 — only its spend dated here counts here')
    && spend26.includes('entries: 2025 $300,000 · 2026 $100,000'), spend26.slice(0, 500));
  await away();
  // A school can pay before the work starts: Awarded carries an Invoiced figure.
  const awCols = await page.$$eval('#home-content .stage-card', cards => {
    const c = cards.find(x => /Awarded/.test(x.querySelector('.stage-name').textContent));
    return c ? [...c.querySelectorAll('thead th')].map(th => th.textContent.trim()) : null;
  });
  ok('Awarded has an Invoiced column, after Contract, and an Invoiced tile',
    !!awCols && awCols.indexOf('Invoiced Revenue') === awCols.indexOf('Contract') + 1
    && (await page.locator('#home-content [data-sb="aw|*|invoiced"]').count()) === 1, JSON.stringify(awCols));

  // Invoiced counts where each invoice is dated: the carryover's $5,000,
  // billed in 2025, in In Progress's 2025, none in its 2026 of spend alone;
  // Awarded's $60,000, billed 10/01/2026 ahead of the work, in 2026 — a row
  // of invoicing alone — not 2027, the year Mt Lebanon is set to start.
  const shownAt = k => page.evaluate(k => {
    const a = document.querySelector(`#home-content [data-sb="${k}"]`);
    return a ? (a.querySelector('.home-metric-value') || a).innerText.trim() : null;
  }, k);
  const inv = { ip25: await shownAt('ip|2025|invoiced'), ip26: await shownAt('ip|2026|invoiced'), ipAll: await shownAt('ip|*|invoiced'),
                aw26: await shownAt('aw|2026|invoiced'), aw26jobs: await shownAt('aw|2026|jobs'),
                aw27: await shownAt('aw|2027|invoiced'), awAll: await shownAt('aw|*|invoiced'),
                awSub: await page.evaluate(() => { const a = document.querySelector('#home-content [data-sb="aw|*|invoiced"]'); return a ? a.innerText : ''; }) };
  ok('an invoice counts in the year it is dated: the carryover\'s $5,000, billed in 2025, in In Progress\'s 2025 and its total, none in its 2026 of spend alone',
    inv.ip25 === '$5,000' && inv.ip26 === '$0' && inv.ipAll === '$5,000', JSON.stringify(inv));
  ok('  Awarded\'s Invoiced: Mt Lebanon\'s $60,000, billed 10/01/2026 ahead of its 2027 start, in 2026 — a row of no job — not 2027; '
    + 'on its tile, "1 job billed ahead of the work"',
    inv.aw26 === '$60,000' && inv.aw26jobs === '0' && inv.aw27 === '$0' && inv.awAll === '$60,000'
    && inv.awSub.includes('1 job billed ahead of the work'), JSON.stringify(inv));

  await hover('aw||year');
  ok('a job with no dates says so', (await tip().innerText()).includes('no dates set'));
  await away();

  await hover('done|2025|year');
  const imported = await tip().innerText();
  ok('a job brought in this year counts in the year on its own dates, not its entries\' 2026 stamps',
    imported.includes('Imported Field') && imported.includes('Projected Completion 09/30/2025'), imported.slice(0, 300));
  await away();

  await hover('ip|*|bid');
  const bid = await tip().innerText();
  ok('the bid budget splits bid lines from change orders',
    /Bid Lines/i.test(bid) && /Change Orders/i.test(bid) && bid.includes('$70,000'), bid.slice(0, 300));
  ok('  and only cost figures carry the split of a job\'s entries by year', !bid.includes('entries:'));
  await away();

  await hover('ip|*|gp');
  const gp = await tip().innerText();
  ok('GP earned shows each job\'s % complete, earned share and cost to date',
    /% Complete/i.test(gp) && /Earned/i.test(gp) && /Cost to Date/i.test(gp), gp.slice(0, 200));
  await away();

  // Seventeen jobs: the preview stops at twelve, by contract, so the one with
  // none is below the cut there — its note still says it adds nothing.
  await hover('done|2024|contract');
  ok('a job with no contract is said to add nothing',
    /1 job with no contract value adds nothing to this figure/.test(await tip().innerText()));
  await click('done|2024|contract');
  const c24 = await pinned().innerText();
  ok('  and, pinned, is listed last, marked as such',
    /No Contract Job\s*no contract value — adds nothing here\s*—\s*Total/.test(c24), c24.slice(-200));
  await close();

  // ── A long list ──
  await hover('done|2024|jobs');
  const previewRows = await page.locator('.stage-tip tbody tr').count();
  const more = await page.locator('.stage-tip-more').innerText().catch(() => '');
  ok('the hover preview lists a dozen jobs and counts the rest',
    previewRows === 12 && /and 5 more/.test(more), `${previewRows} rows, "${more}"`);
  await click('done|2024|jobs');
  ok('  pinned, it lists all seventeen', (await page.locator('.stage-tip.pinned tbody tr').count()) === 17);

  // ── Closing a pinned breakdown ──
  // The pointer stays where the ✕ was, over a figure once the panel goes, and
  // on its next frame the browser fires mouseover there: that figure's hover
  // preview opens, before this check when the machine is loaded. So "closes
  // it" means no pinned breakdown, as in the checks below. The pointer then
  // leaves, and the preview with it.
  await page.click('.stage-tip-close');
  ok('✕ closes it', !(await pinned().count()));
  await away();
  await click('ip|*|contract');
  await page.mouse.click(5, 300);
  ok('a click elsewhere closes it', !(await pinned().count()));
  await click('ip|*|contract');
  await fig('ip|*|contract').click();
  ok('a second click on its figure closes it', !(await pinned().count()));
  await click('ip|*|contract');
  await page.keyboard.press('Escape');
  ok('Esc closes it', !(await pinned().count()));
  await away();

  // ── A redraw under a pinned breakdown ──
  await click('ip|*|contract');
  const before = await page.locator('.stage-tip.pinned .stage-tip-fig strong').innerText();
  await page.evaluate(() => { getProj('ip1')['contract-value'] = '2250000'; renderHomeTab(); });
  const after = await page.locator('.stage-tip.pinned .stage-tip-fig strong').innerText().catch(() => '');
  ok('a redraw keeps a pinned breakdown open, with the new figure',
    before === '$3,050,000' && after === '$3,150,000', `${before} → ${after}`);
  await close();

  // ── Set years: filing jobs under a year without touching their dates ──
  const jobsIn = key => page.evaluate(k => {
    const el = document.querySelector(`#home-content [data-sb="${k}"]`);
    return el ? Number(el.innerText) : 0;
  }, key);
  const yearsRow = name => page.locator('#home-years-body tbody tr', { hasText: name });
  const filters  = () => page.$eval('#home-years-body .home-years-filters',
    f => [...f.querySelectorAll('select')].map(s => s.value));
  await click('done|2024|year');
  const setBtn = page.locator('.stage-tip.pinned .stage-tip-act button');
  ok('a year\'s pinned breakdown offers Set years for its jobs',
    (await setBtn.count()) === 1 && (await setBtn.innerText()).includes('these 17 jobs'));
  await setBtn.click();
  ok('  which opens on that stage and year, listing those jobs',
    (await page.locator('#home-years-overlay.open').count()) === 1 && !(await pinned().count())
    && (await filters()).join('|') === 'done|2024'
    && (await page.locator('#home-years-body tbody tr').count()) === 17);
  const before24 = await jobsIn('done|2024|jobs');
  await yearsRow('Archive Field 01').locator('input[type=checkbox]').check();
  await yearsRow('Archive Field 02').locator('input[type=checkbox]').check();
  const bulkTo = await page.$eval('#home-years-bulk-year', s => s.value);
  await page.click('#home-years-body .home-years-bulk button');
  const after24 = await jobsIn('done|2024|jobs'), now23 = await jobsIn('done|2023|jobs');
  ok('ticking two jobs and moving them files both under a year — the year before, by default',
    bulkTo === '2023' && after24 === before24 - 2 && now23 === 2, `${bulkTo}: 2024 ${before24} → ${after24}, 2023 ${now23}`);
  const listed = await page.$$eval('#home-years-body tbody tr', trs => trs.map(t => t.innerText.replace(/\s+/g, ' ')));
  ok('  they stay listed, marked as moved, now counted by a year set by hand',
    listed.length === 17 && listed.filter(t => /moved/.test(t)).length === 2
    && listed.some(t => t.includes('Archive Field 01') && t.includes('2023') && t.includes('year set by hand')),
    listed.slice(0, 2).join(' / '));
  await page.waitForTimeout(900);   // a job's save is debounced
  const saved = puts.filter(x => x.value && x.value['home-year'] === '2023');
  ok('  each is saved with its year, and its dates are left as they were',
    saved.length === 2 && saved.every(x => /^2024-0\d-15$/.test(x.value['end-date']) && x.value['start-date'] === ''),
    JSON.stringify(saved.map(x => [x.key, x.value['home-year'], x.value['end-date']])));
  await yearsRow('Archive Field 03').locator('select').selectOption('2025');
  ok('a single job can be set from its own row', (await jobsIn('done|2025|jobs')) === 3, await jobsIn('done|2025|jobs'));
  await yearsRow('Archive Field 01').locator('select').selectOption('');
  ok('"From dates" puts a job back under the year its dates give',
    (await jobsIn('done|2023|jobs')) === 1 && (await page.evaluate(() => getProj('old0')['home-year'])) === '');
  await page.keyboard.press('Escape');
  ok('Esc closes the panel', !(await page.locator('#home-years-overlay.open').count()));
  await page.mouse.move(5, 5);

  await settle('done|2024|year');
  await page.click('.stage-years-btn');
  const thisYear = String(await page.evaluate(() => new Date().getFullYear()));
  ok('Set years on the section heading opens on every stage, this year',
    (await filters()).join('|') === '|' + thisYear, (await filters()).join('|'));
  await page.click('#home-years-overlay .home-years-foot .btn');
  ok('  and Done closes it', !(await page.locator('#home-years-overlay.open').count()));

  await page.evaluate(() => { perm.canEdit = false; renderHomeTab(); });
  await click('done|2024|year');
  ok('someone who cannot edit jobs is offered no Set years',
    !(await page.locator('.stage-years-btn').count()) && !(await page.locator('.stage-tip.pinned .stage-tip-act').count()));
  await close();
  await page.evaluate(() => { perm.canEdit = true; renderHomeTab(); });

  // Awarded counts each job whole: its Proj. Profit header says so, not that
  // cost counts where it is dated, as Completed's and In Progress's do.
  const heads = await page.$$eval('#home-content .stage-card', cards => Object.fromEntries(cards.map(c => {
    const th = [...c.querySelectorAll('thead th')].find(t => /Profit|^GP$/.test(t.textContent.trim()));
    return [c.querySelector('.stage-name').textContent.trim(), th ? th.title : null];
  })));
  ok("Awarded's Proj. Profit header says each job counts whole; Completed's GP header that cost counts where it is dated",
    /each job counted whole/.test(heads.Awarded || '') && !/dated/.test(heads.Awarded || '') && /dated/.test(heads.Completed || ''),
    JSON.stringify(heads));
  ok("  In Progress's Proj. Profit header says its cost still to come counts with the job, its spend to date where it is dated",
    /^Contract less projected final cost: a job's contract and its cost still to come count where the job does, its spend to date where each daily entry is dated\.$/
      .test(heads['In Progress'] || ''), JSON.stringify(heads));

  ok('no page errors', !errors.length, errors.join(' | '));
  await ctx.close();

  // ── Rows of cost alone ──
  // A completed job finished in June 2026 with an entry dated 2023: Completed
  // has a 2023 row of its cost alone, no job in it. And May 2026, where In
  // Progress and Completed count no job but the carryover and Seneca Valley
  // have entries dated: every tile reads as its breakdown's head does — a
  // variance with no bid budget a dash, as its rows are.
  PROJECTS.push(job('cx1', 'Old Charge Field', 'Complete', 200000, 150000, { end: '2026-06-30' }));
  ROWS.push({ id: 'rx1', _projectId: 'cx1', date: '2023-04-11', cost_code: '100', sub_code: 'Turf', total_cost: '25000',
    labor_hours: '8', rate: '30', quantity: '1' });
  try {
    const alone = await openPage(browser, cfg);
    const ap = alone.page;
    const centreIn = async key => { await centre(ap, key); };
    await centreIn('done|2023|year');
    await ap.locator('#home-content [data-sb="done|2023|year"]').click();
    const t23 = await ap.evaluate(() => {
      const t = document.querySelector('.stage-tip.pinned');
      return t && { act: (t.querySelector('.stage-tip-act') || {}).innerText || '', rows: t.querySelectorAll('tbody tr').length,
                    cost: (document.querySelector('#home-content [data-sb="done|2023|actual"]') || {}).innerText };
    });
    await ap.keyboard.press('Escape'); await ap.mouse.move(5, 5);
    ok('a year holding only the cost of a job counted in another (Completed\'s 2023, $25,000) lists no job, and offers no Set years for its 0 jobs',
      !!t23 && t23.rows === 0 && t23.act === '' && t23.cost === '$25,000', JSON.stringify(t23));
    await ap.evaluate(() => setHomePeriod('2026', '05'));
    await ap.waitForFunction(() => /May 2026/.test((document.querySelector('#home-content .stage-stack') || {}).innerText || ''), null, { timeout: 5000 });
    const mayKeys = (await ap.$$eval('#home-content [data-sb]', els => els.map(e => e.dataset.sb))).filter(k => /^(done|ip)\|/.test(k));
    const mayBad = [];
    for (const key of mayKeys) {
      await centre(ap, key);
      await ap.locator(`#home-content [data-sb="${key}"]`).click();
      const r = await ap.evaluate(k => {
        const a = document.querySelector(`#home-content [data-sb="${k}"]`), t = document.querySelector('.stage-tip.pinned');
        if (!t) return null;
        return { shown: (a.querySelector('.home-metric-value') || a).innerText.trim(),
                 head: t.querySelector('.stage-tip-fig strong').innerText.trim(),
                 hl: [...t.querySelectorAll('tbody td.hl')].map(td => td.innerText.trim()) };
      }, key);
      await ap.keyboard.press('Escape'); await ap.mouse.move(5, 5);
      const f = key.split('|')[2];
      if (!r) { mayBad.push(`${key}: did not open`); continue; }
      if (f !== 'year' && f !== 'jobs' && r.head !== r.shown) mayBad.push(`${key}: breakdown says ${r.head}, figure says ${r.shown}`);
      if (r.shown === '—' && r.hl.some(v => v !== '—')) mayBad.push(`${key}: reads — but its lines say ${r.hl.join(', ')}`);
      if (['actual', 'variance', 'profit', 'gp', 'invoiced'].includes(f) && money(r.shown) !== null) {
        const sum = r.hl.map(money).filter(v => v !== null).reduce((a, v) => a + v, 0);
        if (Math.abs(sum - money(r.shown)) > r.hl.length) mayBad.push(`${key}: rows sum to ${sum}, figure ${r.shown}`);
      }
    }
    const ipVar = await ap.evaluate(() => (document.querySelector('#home-content [data-sb="ip|*|variance"] .home-metric-value') || {}).innerText);
    const ipInv = await ap.evaluate(() => (document.querySelector('#home-content [data-sb="ip|*|invoiced"] .home-metric-value') || {}).innerText);
    ok('  May 2026 holds no job in progress: its Invoiced reads $0 — the carryover\'s $5,000, its spend dated here, stays with it',
      ipInv === '$0', ipInv);
    ok('May 2026, In Progress and Completed holding only cost dated there on jobs counted in other months: every figure reads as '
      + 'its breakdown does — Variance "—", with no bid budget, on its lines too — and each breakdown adds up',
      mayKeys.length > 10 && !mayBad.length && ipVar === '—', `${mayKeys.length} figures; ${mayBad.slice(0, 4).join(' | ')}; Variance ${ipVar}`);
    ok('  with no page errors (control)', !alone.errors.length, alone.errors.join(' | '));
    await alone.ctx.close();
  } finally {
    PROJECTS.pop();
    ROWS.pop();
  }

  // ── Named for where it counts; history keyed in late ──
  // November Long, started 01/10/2026, has spend dated in January and
  // November 2026, and June Finisher, finished 06/30/2026, cost dated in
  // February: a month or a quarter that leaves a job out names it by its own
  // month there ("started in Jan 2026"), not by the year it shares with the
  // period. Lima Imported and Kilo Imported, completed and filed under 2023
  // with Set years, have every entry dated in 2026 — history keyed in late,
  // counted with the job: Lima, with no Projected Completion, in "2023, month
  // not set"; Kilo, its Projected Completion 07/01/2023, in Jul 2023. Their
  // lines, the breakdown's text, the Actual Cost header and the card's note
  // say so, under All years, 2023, Q3 2023, 2026 and Q1 2026.
  const EXTRA = [
    job('nl1', 'November Long', 'In Progress', 300000, 250000, { start: '2026-01-10' }),
    job('jf1', 'June Finisher', 'Complete', 200000, 150000, { end: '2026-06-30' }),
    { ...job('li1', 'Lima Imported', 'Complete', 150000, 120000), 'home-year': '2023' },
    { ...job('ki1', 'Kilo Imported', 'Complete', 60000, 40000, { end: '2023-07-01' }), 'home-year': '2023' },
  ];
  const EXTRA_ROWS = [['nl1', '2026-01-15', 50000], ['nl1', '2026-11-15', 20000],
                      ['jf1', '2026-02-10', 40000], ['jf1', '2026-06-20', 60000],
                      ['li1', '2026-03-01', 70000], ['li1', '2026-03-02', 30000],
                      ['ki1', '2026-02-10', 20000], ['ki1', '2026-02-11', 10000]]
    .map(([pid, date, cost], i) => ({ id: 'rn' + i, _projectId: pid, date, cost_code: '100', sub_code: 'Turf',
      total_cost: String(cost), labor_hours: '8', rate: '30', quantity: '1' }));
  PROJECTS.push(...EXTRA);
  ROWS.push(...EXTRA_ROWS);
  try {
    const nm = await openPage(browser, cfg);
    const np = nm.page;
    // A figure's breakdown, pinned, as text; '' where it has none.
    const pinnedText = async key => {
      await np.waitForSelector(`#home-content [data-sb="${key}"]`, { timeout: 5000 });
      await centre(np, key);
      await np.locator(`#home-content [data-sb="${key}"]`).click();
      const t = await np.evaluate(() => { const e = document.querySelector('.stage-tip.pinned'); return e ? e.innerText : ''; });
      await np.keyboard.press('Escape'); await np.mouse.move(5, 5);
      return t;
    };
    // A job's line in a breakdown: its name and the lines under it.
    const lineOf = (text, name) => {
      const i = text.indexOf(name);
      return i < 0 ? '' : text.slice(i).split('\n').slice(0, 5).join(' / ');
    };
    const doneCard = fn => np.evaluate(fn => {
      const a = document.querySelector('#home-content [data-sb^="done|"]');
      const card = a && a.closest('.stage-card');
      if (!card) return '';
      if (fn === 'note') { const n = card.querySelector('.stage-note'); return n ? n.innerText : ''; }
      const th = [...card.querySelectorAll('th')].find(t => t.textContent.trim() === 'Actual Cost');
      return th ? th.title : '';
    }, fn);
    const LATE_LINE = 'filed under 2023 with Set years, every entry dated after it: counted with the job';
    const LATE_HOW  = 'A completed job filed under a year with Set years, every entry dated after that year — history keyed in late — '
                    + 'counts them with the job.';
    const BOTH_IN   = '$130,000 here is history keyed in late: 2 jobs filed with Set years under a year every entry is dated after '
                    + 'count their cost with them.';
    const bothAway  = where => `$130,000 dated in ${where} is history keyed in late, on 2 jobs filed with Set years under an earlier year: `
                    + 'it counts there, with the jobs.';

    const all23 = await pinnedText('done|2023|actual');
    ok('history keyed in late: under All years, Lima Imported\'s $100,000, every entry dated 2026, counts in 2023 — its line says so',
      lineOf(all23, 'Lima Imported').includes(LATE_LINE) && lineOf(all23, 'Kilo Imported').includes(LATE_LINE), lineOf(all23, 'Lima Imported'));
    ok('  and the breakdown\'s text names it as the one exception to each entry counting where it is dated',
      all23.includes(LATE_HOW), all23.slice(0, 700));
    const allTot = await pinnedText('done|*|actual');
    ok('  its line in the totals\' breakdown says so too', lineOf(allTot, 'Lima Imported').includes(LATE_LINE) && allTot.includes(LATE_HOW),
      lineOf(allTot, 'Lima Imported'));
    const head = await doneCard('head');
    ok('  as does the Actual Cost header',
      head.includes('History keyed in late — a completed job filed under a year with Set years, every entry dated after that year — counts them with the job.'), head);
    const noteAll = await doneCard('note');
    ok('  and the card\'s note: "$130,000 here is history keyed in late: 2 jobs … count their cost with them."', noteAll.includes(BOTH_IN), noteAll);
    const allBid = await pinnedText('done|2023|bid');
    ok('  (control) a figure that is not cost — its bid budget — carries neither', allBid.includes('Lima Imported')
      && !allBid.includes(LATE_LINE) && !allBid.includes('history keyed in late'), lineOf(allBid, 'Lima Imported'));

    await np.evaluate(() => setHomePeriod('2023', ''));
    const r23 = await pinnedText('done|2023-?|actual');
    ok('2023: in its "month not set" row, Lima Imported\'s line and the breakdown say the same',
      lineOf(r23, 'Lima Imported').includes(LATE_LINE) && r23.includes(LATE_HOW), lineOf(r23, 'Lima Imported'));
    const jul23 = await pinnedText('done|2023-07|actual');
    ok('  and in Jul 2023, the month of its Projected Completion, Kilo Imported\'s $30,000 counts with it: "counted with the job"',
      lineOf(jul23, 'Kilo Imported').includes(LATE_LINE) && jul23.includes(LATE_HOW) && /\$30,000/.test(lineOf(jul23, 'Kilo Imported')),
      lineOf(jul23, 'Kilo Imported'));
    const note23 = await doneCard('note');
    ok('  and the note, that $130,000 here is history keyed in late', note23.includes(BOTH_IN), note23);

    await np.evaluate(() => setHomePeriod('2023', 'Q3'));
    const noteQ3 = await doneCard('note');
    ok('Q3 2023: Kilo Imported, in July, holds its $30,000 dated 2026, and the note says why',
      noteQ3.includes('$30,000 here is history keyed in late: 1 job filed with Set years under a year every entry is dated after counts its cost with it.'),
      noteQ3);

    await np.evaluate(() => setHomePeriod('2026', ''));
    const note26 = await doneCard('note');
    ok('2026: their $130,000 dated in 2026 is not on Completed, and its note says where it counts', note26.includes(bothAway('2026')), note26);
    const nov26 = await pinnedText('ip|2026-11|actual');
    ok('  (control) 2026\'s November row names November Long by the month it started in, Jan 2026',
      lineOf(nov26, 'November Long').includes('started in Jan 2026 — only its spend dated here counts here'), lineOf(nov26, 'November Long'));

    await np.evaluate(() => setHomePeriod('2026', '11'));
    const novRow = await pinnedText('ip|2026-11|actual');
    ok('November 2026: November Long, started in January, is named by its month there — "started in Jan 2026", not "started in 2026"',
      lineOf(novRow, 'November Long').includes('started in Jan 2026 — only its spend dated here counts here'), lineOf(novRow, 'November Long'));
    const novTile = await pinnedText('ip|*|actual');
    ok('  in the Actual Spend tile\'s breakdown too', lineOf(novTile, 'November Long').includes('started in Jan 2026 — only its spend dated here counts here'),
      lineOf(novTile, 'November Long'));

    await np.evaluate(() => setHomePeriod('2026', 'Q1'));
    const febRow = await pinnedText('done|2026-02|actual');
    ok('Q1 2026: June Finisher, its February cost counting there, is named "finished in Jun 2026"',
      lineOf(febRow, 'June Finisher').includes('finished in Jun 2026 — only its cost dated here counts here'), lineOf(febRow, 'June Finisher'));
    const q1note = await doneCard('note');
    ok('  and the note says the $130,000 of history keyed in late dated in Q1 2026 counts where the jobs are filed',
      q1note.includes(bothAway('Q1 2026')), q1note);
    await np.evaluate(() => setHomePeriod('2026', 'Q2'));
    const q2note = await doneCard('note');
    ok('  (control) Q2 2026, with none of their entries, says nothing of them', !q2note.includes('history keyed in late'), q2note);
    ok('  with no page errors', !nm.errors.length, nm.errors.join(' | '));
    await nm.ctx.close();
  } finally {
    PROJECTS.splice(-EXTRA.length);
    ROWS.splice(-EXTRA_ROWS.length);
  }

  // ── Invoices by their dates ──
  // Billed Over Years, finished 06/30/2026, its cost dated 03/01/2026, was
  // billed $40,000 on 12/10/2025, $100,000 on 04/15/2026 and $20,000 on an
  // invoice still to be dated, which counts with the job. Mt Lebanon, set to
  // start 03/15/2027, was billed $60,000 on 10/01/2026, ahead of the work.
  // Each invoice counts in the year, or month, it is dated — on Completed and
  // on Awarded alike — and Left to Bill is a contract less all its job has
  // billed, whatever the dates.
  const BILLED = billed(job('bo1', 'Billed Over Years', 'Complete', 200000, 150000, { end: '2026-06-30' }),
    ['2025-12-10', 40000], ['2026-04-15', 100000], ['', 20000]);
  PROJECTS.push(BILLED);
  ROWS.push({ id: 'rb0', _projectId: 'bo1', date: '2026-03-01', cost_code: '100', sub_code: 'Turf', total_cost: '50000',
    labor_hours: '8', rate: '30', quantity: '1' });
  try {
    const ib = await openPage(browser, cfg);
    const bp = ib.page;
    const shown = k => bp.evaluate(k => {
      const a = document.querySelector(`#home-content [data-sb="${k}"]`);
      return a ? (a.querySelector('.home-metric-value') || a).innerText.trim() : null;
    }, k);
    // A figure's breakdown, pinned: a job's line — the lines under its name,
    // its cells — and the breakdown's text, note and total.
    const lineIn = async (key, name) => {
      try { await bp.waitForSelector(`#home-content [data-sb="${key}"]`, { timeout: 3000 }); } catch (e) { return null; }
      await centre(bp, key);
      await bp.locator(`#home-content [data-sb="${key}"]`).click();
      const r = await bp.evaluate(name => {
        const t = document.querySelector('.stage-tip.pinned');
        if (!t) return null;
        const tx = e => (e ? e.textContent.replace(/\s+/g, ' ').trim() : '');
        const tr = [...t.querySelectorAll('tbody tr')].find(x => x.children[0].textContent.includes(name));
        const nameOf = x => { const c = x.children[0].cloneNode(true); c.querySelectorAll('.stage-tip-sub').forEach(e => e.remove()); return tx(c); };
        return { heads: [...t.querySelectorAll('thead th')].map(tx).slice(1), subs: tr ? [...tr.querySelectorAll('.stage-tip-sub')].map(tx) : null,
                 cells: tr ? [...tr.children].slice(1).map(tx) : null, how: tx(t.querySelector('.stage-tip-how')),
                 note: tx(t.querySelector('.stage-tip-note')), foot: tx(t.querySelector('tfoot')),
                 names: [...t.querySelectorAll('tbody tr')].map(nameOf) };
      }, name);
      await bp.keyboard.press('Escape'); await bp.mouse.move(5, 5);
      return r;
    };
    const tileOf = k => bp.evaluate(k => { const a = document.querySelector(`#home-content [data-sb="${k}"]`); return a ? a.innerText.replace(/\s+/g, ' ').trim() : ''; }, k);
    const noteOf = sk => bp.evaluate(sk => {
      const a = document.querySelector(`#home-content [data-sb^="${sk}|"]`);
      const n = a && a.closest('.stage-card').querySelector('.stage-note');
      return n ? n.innerText.replace(/\s+/g, ' ').trim() : '';
    }, sk);
    const cell = (r, h) => (r && r.cells ? r.cells[r.heads.indexOf(h)] : null);

    // Every year
    const all = { d25: await shown('done|2025|invoiced'), d26: await shown('done|2026|invoiced'), dAll: await shown('done|*|invoiced') };
    ok('an invoice counts in the year it is dated: Billed Over Years, finished in 2026, has its $40,000 billed 12/10/2025 in Completed\'s '
      + '2025, its 2026 invoice and the one with no date in 2026 ($120,000), all $160,000 in the total',
      all.d25 === '$40,000' && all.d26 === '$120,000' && all.dAll === '$160,000', JSON.stringify(all));
    const r25 = await lineIn('done|2025|invoiced', 'Billed Over Years');
    ok('  its 2025 breakdown lists it named for where it counts, "finished in 2026 — only its invoices dated here count here", '
      + 'with how its invoices split, and says it adds only those',
      !!r25 && same(r25.subs, ['finished in 2026 — only its invoices dated here count here',
                               'invoices: 2025 $40,000 · 2026 $100,000 · no date $20,000'])
      && cell(r25, 'Invoiced Revenue') === '$40,000' && cell(r25, 'Contract') === '—' && cell(r25, 'Left to Bill') === '—'
      && r25.note.includes('1 job finished in another year adds only its invoices dated here.')
      && /and invoices of 1 other/.test(r25.foot), JSON.stringify(r25));
    const r26 = await lineIn('done|2026|invoiced', 'Billed Over Years');
    ok('  in 2026, its own line: $120,000 here, the split under its name, and Left to Bill its $200,000 contract less all $160,000 it has '
      + 'billed, $40,000 — not less the $120,000 counted here',
      !!r26 && same(r26.subs, ['invoices: 2025 $40,000 · 2026 $100,000 · no date $20,000'])
      && cell(r26, 'Invoiced Revenue') === '$120,000' && cell(r26, 'Contract') === '$200,000' && cell(r26, 'Left to Bill') === '$40,000'
      && r26.how.includes('one with no date with its job') && r26.how.includes("Left to Bill is a job's contract value less all it has billed to date"),
      JSON.stringify(r26));
    const doneNoteAll = await noteOf('done');
    ok('  and Completed\'s note says so: invoices count in the year each is dated; 1 job has invoices dated outside the year it finished in',
      doneNoteAll.includes('Cost counts in the year each daily entry is dated, and invoices in the year each is dated; a job\'s contract and '
        + 'bid budget stay in the year it finished.')
      && doneNoteAll.includes('1 job has invoices dated outside the year it finished in: hover Invoiced Revenue to see where they count.'), doneNoteAll);
    const awNoteAll = await noteOf('aw');
    ok('Awarded under every year: Mt Lebanon, set to start in 2027, has its $60,000 in 2026, the year it was billed, and the note says why',
      awNoteAll === 'Invoices count in the year each is dated; a job\'s contract and bid budget stay in the year it is set to start. '
        + '1 job has invoices dated outside the year it is set to start in: hover Invoiced Revenue to see where they count.', awNoteAll);
    const invTh = await bp.evaluate(() => {
      const a = document.querySelector('#home-content [data-sb^="done|"]');
      const th = a && [...a.closest('.stage-card').querySelectorAll('thead th')].find(x => x.textContent.trim() === 'Invoiced Revenue');
      return th ? th.title : null;
    });
    ok('  the Invoiced column\'s header says each invoice counts where it is dated, one with no date with its job',
      invTh === 'Billed: each invoice counted in the year — by month, the month — it is dated, whatever year its job is counted in; '
        + 'one with no date counts with its job.', String(invTh));
    const dTot = await lineIn('done|*|invoiced', 'Billed Over Years');
    ok('  Completed\'s Invoiced breakdown over every year: each job\'s invoices added up, and in the rows each invoice where it is dated',
      !!dTot && dTot.how.startsWith("Each job's invoices added up: what it has billed to date. In the rows, each invoice counts in the year it "
        + "is dated, one with no date with its job. Left to Bill is a job's contract value less all it has billed to date, on a job with a contract; a job billed past its contract shows by how much, and takes nothing off another's."),
      JSON.stringify(dTot && dTot.how));
    const awJobs = await lineIn('aw|*|jobs', 'Mt Lebanon'), awYr = await lineIn('aw|2027|year', 'Mt Lebanon');
    ok('  Awarded\'s Jobs breakdown says a job counts in its one year, its invoices where each is dated — the totals\' and a year\'s',
      !!awJobs && awJobs.how.includes('Each job counts in its one year: its contract, bid budget and projected profit with it, while its invoices '
        + 'count in the year each is dated.')
      && !!awYr && awYr.how.includes("The contract, bid budget and projected profit on this row are these jobs'; invoices count in the year "
        + 'each is dated, whatever job they are on.'), JSON.stringify([awJobs && awJobs.how, awYr && awYr.how]));
    const awInvAll = await lineIn('aw|*|invoiced', 'Mt Lebanon');
    ok('  Awarded\'s Invoiced breakdown names what was billed ahead of the work as Invoiced, not Left to Bill',
      !!awInvAll && awInvAll.how.endsWith("Left to Bill is a job's contract value less all it has billed to date, on a job with a contract; a job billed past its contract shows by how much, and takes nothing off another's. "
        + 'On an awarded job, Invoiced Revenue is what was billed before the work started — a school paying ahead.')
      && !awInvAll.how.includes('On an awarded job it is'), JSON.stringify(awInvAll && awInvAll.how));
    const awP26 = await lineIn('aw|2026|profit', 'Mt Lebanon');
    ok('  a row of invoices alone lists no job under Projected Profit: Mt Lebanon\'s invoice carries no profit',
      (await shown('aw|2026|profit')) !== null && (!awP26 || !awP26.names.length), JSON.stringify(awP26));
    const aw26 = await lineIn('aw|2026|invoiced', 'Mt Lebanon');
    ok('  its 2026 breakdown names it "set to start in 2027 — only its invoices dated here count here", and says it adds only those',
      !!aw26 && same(aw26.subs, ['set to start in 2027 — only its invoices dated here count here'])
      && cell(aw26, 'Invoiced Revenue') === '$60,000' && aw26.note.includes('1 job set to start in another year adds only its invoices dated here.'),
      JSON.stringify(aw26));
    const aw27 = await lineIn('aw|2027|invoiced', 'Mt Lebanon');
    ok('  in 2027 it counts as a job, its invoice outside the row, and Left to Bill is its contract less the $60,000 billed ahead',
      !!aw27 && cell(aw27, 'Invoiced Revenue') === '$0' && cell(aw27, 'Contract') === '$596,600' && cell(aw27, 'Left to Bill') === '$536,600'
      && same(aw27.subs, ['invoices: 2026 $60,000']), JSON.stringify(aw27));

    // 2026, by month
    await bp.evaluate(() => setHomePeriod('2026', ''));
    const m = { jun: await shown('done|2026-06|invoiced'), apr: await shown('done|2026-04|invoiced'), tot: await shown('done|*|invoiced'),
                awOct: await shown('aw|2026-10|invoiced'), awOctJobs: await shown('aw|2026-10|jobs'), awTot: await shown('aw|*|invoiced') };
    ok('2026 by month: Billed Over Years\' April invoice in Apr 2026, its undated one with it in Jun 2026, its December 2025 one '
      + 'left out ($120,000 in all); Mt Lebanon\'s $60,000 in Awarded\'s Oct 2026, of no job',
      m.jun === '$20,000' && m.apr === '$100,000' && m.tot === '$120,000' && m.awOct === '$60,000' && m.awOctJobs === '0' && m.awTot === '$60,000',
      JSON.stringify(m));
    const jun = await lineIn('done|2026-06|invoiced', 'Billed Over Years');
    ok('  its June line: the undated $20,000 counts with it, its April invoice is shown, and the 2025 one left out of 2026',
      !!jun && same(jun.subs, ['invoices: Apr 2026 $100,000 · no date $20,000 · outside 2026 $40,000']) && cell(jun, 'Invoiced Revenue') === '$20,000',
      JSON.stringify(jun));
    const doneNote26 = await noteOf('done');
    ok('  Completed\'s note: 1 job finished in 2026 has invoices dated in other months, $40,000 of them outside 2026, and Invoiced vs Cost has '
      + 'all that was billed in 2026',
      doneNote26.includes('1 job finished in 2026 has invoices dated in other months, $40,000 of them outside 2026.')
      && doneNote26.endsWith('Invoiced vs Cost, below, has all that was billed in 2026.'), doneNote26);
    const awNote26 = await noteOf('aw');
    ok('  Awarded\'s: $60,000 invoiced here is dated in 2026 on 1 job set to start outside it',
      awNote26 === 'Invoices count in the month each is dated; a job\'s contract and bid budget stay in the month it is set to start. '
        + '$60,000 invoiced here is dated in 2026 on 1 job set to start outside it. Invoiced vs Cost, below, has all that was billed in 2026.',
      awNote26);
    const oct = await lineIn('aw|2026-10|invoiced', 'Mt Lebanon');
    ok('  and its October breakdown names Mt Lebanon by the month it is set to start, "set to start in Mar 2027"',
      !!oct && same(oct.subs, ['set to start in Mar 2027 — only its invoices dated here count here'])
      && oct.note.includes('1 job set to start in another month adds only its invoices dated here.'), JSON.stringify(oct));
    const dTile26 = await tileOf('done|*|invoiced'), dInv26 = await lineIn('done|*|invoiced', 'Billed Over Years');
    ok('  Completed\'s Invoiced tile and breakdown: Left to Bill is $740,000 — Seneca Valley\'s $700,000 and Billed Over Years\' $200,000 '
      + 'less all $160,000 it billed — not less the $120,000 counted in 2026',
      dTile26.includes('$740,000 left to bill') && !!dInv26 && dInv26.foot.endsWith('$740,000') && cell(dInv26, 'Left to Bill') === '$40,000',
      JSON.stringify([dTile26, dInv26 && dInv26.foot]));
    ok('  and it lists the two jobs counted in 2026, not Imported Field, whose cost alone is dated in 2026',
      !!dInv26 && same(dInv26.names.slice().sort(), ['Billed Over Years', 'Seneca Valley']) && !/adds only/.test(dInv26.note)
      && !/ and invoices of /.test(dInv26.foot), JSON.stringify(dInv26 && [dInv26.names, dInv26.note, dInv26.foot]));
    const awTile = await bp.evaluate(() => { const a = document.querySelector('#home-content [data-sb="aw|*|invoiced"]'); return a ? a.innerText : ''; });
    ok('  Awarded\'s Invoiced tile: $60,000, "1 job billed ahead of the work", though no awarded job is set to start in 2026',
      awTile.includes('$60,000') && awTile.includes('1 job billed ahead of the work'), awTile);

    // 2027: Mt Lebanon counts, its invoice is outside the year.
    await bp.evaluate(() => setHomePeriod('2027', ''));
    const awNote27 = await noteOf('aw'), aw27t = await shown('aw|*|invoiced');
    ok('2027: Mt Lebanon counts in Mar 2027 with nothing invoiced in it, its $60,000 outside 2027, and the note says so',
      aw27t === '$0' && awNote27.includes('1 job set to start in 2027 has invoices dated in other months, $60,000 of them outside 2027.'),
      `${aw27t} / ${awNote27}`);
    const awTile27 = await tileOf('aw|*|invoiced');
    ok('  its Invoiced tile says the job was billed outside 2027, not "nothing billed yet"',
      awTile27.includes('1 job billed outside 2027') && !awTile27.includes('nothing billed yet'), awTile27);
    const awTot27 = await lineIn('aw|*|invoiced', 'Mt Lebanon');
    ok('  and the totals\' line says where its invoice is: "invoices: outside 2027 $60,000"',
      !!awTot27 && same(awTot27.subs, ['invoices: outside 2027 $60,000']) && cell(awTot27, 'Invoiced Revenue') === '$0'
      && cell(awTot27, 'Left to Bill') === '$536,600', JSON.stringify(awTot27));
    const mar = await lineIn('aw|2027-03|invoiced', 'Mt Lebanon');
    ok('  its March line: invoiced $0 here, "invoices: outside 2027 $60,000", Left to Bill $536,600',
      !!mar && cell(mar, 'Invoiced Revenue') === '$0' && cell(mar, 'Left to Bill') === '$536,600' && same(mar.subs, ['invoices: outside 2027 $60,000']),
      JSON.stringify(mar));

    // 2025: Billed Over Years is left out, its December invoice in.
    await bp.evaluate(() => setHomePeriod('2025', ''));
    const dec = await lineIn('done|2025-12|invoiced', 'Billed Over Years');
    ok('2025: Billed Over Years\' line says what 2025 leaves out — its 2026 invoice and, with the job, the one with no date: $120,000',
      !!dec && same(dec.subs, ['finished in Jun 2026 — only its invoices dated here count here',
                               'invoices: Dec 2025 $40,000 · outside 2025 $120,000']) && cell(dec, 'Invoiced Revenue') === '$40,000',
      JSON.stringify(dec));
    const act25 = await lineIn('done|*|actual', 'Imported Field');
    ok('  Actual Cost lists the jobs finished in 2025, not Billed Over Years, which has only an invoice here, and says nothing of it',
      !!act25 && same(act25.names.slice().sort(), ['Imported Field', 'Peters Twp Field']) && !/adds only/.test(act25.note)
      && !/ and cost of /.test(act25.foot), JSON.stringify(act25 && [act25.names, act25.note, act25.foot]));
    ok('  and Imported Field\'s totals\' line, $0 here, says where its cost is: "entries: outside 2025 $230,000"',
      !!act25 && same(act25.subs, ['entries: outside 2025 $230,000'])
      && act25.cells[act25.heads.findIndex(h => /^Actual/.test(h))] === '$0', JSON.stringify(act25));
    await bp.evaluate(() => setHomePeriod('2025', 'Q4'));
    const dTileQ4 = await tileOf('done|*|invoiced');
    ok('Q4 2025: no job finished in it, so Completed\'s Invoiced tile says its $40,000 is invoices of jobs counted elsewhere',
      dTileQ4.includes('$40,000') && dTileQ4.includes('invoices of jobs counted elsewhere'), dTileQ4);
    ok('  with no page errors', !ib.errors.length, ib.errors.join(' | '));
    await ib.ctx.close();
  } finally {
    PROJECTS.pop();
    ROWS.pop();
  }

  // ── Invoices of a job with no date, or no month, or from before invoices were dated ──
  // A dated invoice gives no job a year, as a dated entry does. Hillside
  // Academy, awarded with no Start Date, was billed $50,000 on 11/01/2026;
  // Undated Field, complete with no dates, $10,000 on 02/01/2026. Hand Filed
  // Field, filed under 2026 with Set years, its Projected Completion in 2025,
  // has no month in 2026; it was billed $30,000 on 05/10/2026. Legacy Billed
  // has only the Invoiced to Date keyed in before invoices were dated.
  const NO_DATE = [
    billed(job('nd1', 'Hillside Academy', 'Awarded', 400000, 300000), ['2026-11-01', 50000]),
    billed(job('nd2', 'Undated Field', 'Complete', 80000, 60000), ['2026-02-01', 10000]),
    { ...billed(job('hf1', 'Hand Filed Field', 'Complete', 150000, 120000, { end: '2025-11-30' }), ['2026-05-10', 30000]), 'home-year': '2026' },
    { ...job('lg1', 'Legacy Billed', 'Complete', 90000, 70000, { end: '2024-05-01' }), invoiced: '85000' },
  ];
  const NO_DATE_ROWS = [{ id: 'rn0', _projectId: 'hf1', date: '2025-11-10', cost_code: '100', sub_code: 'Turf', total_cost: '20000',
    labor_hours: '8', rate: '30', quantity: '1' }];
  PROJECTS.push(...NO_DATE);
  ROWS.push(...NO_DATE_ROWS);
  try {
    const nd = await openPage(browser, cfg);
    const np = nd.page;
    const noteIn = sk => np.evaluate(sk => {
      const a = document.querySelector(`#home-content [data-sb^="${sk}|"]`);
      const n = a && a.closest('.stage-card').querySelector('.stage-note');
      return n ? n.innerText.replace(/\s+/g, ' ').trim() : '';
    }, sk);
    const subsOf = async (key, name) => {
      try { await np.waitForSelector(`#home-content [data-sb="${key}"]`, { timeout: 3000 }); } catch (e) { return null; }
      await centre(np, key);
      await np.locator(`#home-content [data-sb="${key}"]`).click();
      const r = await np.evaluate(name => {
        const t = document.querySelector('.stage-tip.pinned');
        const tr = t && [...t.querySelectorAll('tbody tr')].find(x => x.children[0].textContent.includes(name));
        return tr ? [...tr.querySelectorAll('.stage-tip-sub')].map(e => e.textContent.replace(/\s+/g, ' ').trim()) : null;
      }, name);
      await np.keyboard.press('Escape'); await np.mouse.move(5, 5);
      return r;
    };

    // Every year
    const awAll = await noteIn('aw'), doneAll = await noteIn('done');
    ok('a job with no date has no year for its invoices to be dated outside of: Awarded\'s note under every year names Hillside Academy '
      + 'apart from Mt Lebanon',
      awAll === 'Invoices count in the year each is dated; a job\'s contract and bid budget stay in the year it is set to start. '
        + '1 job has invoices dated outside the year it is set to start in, and 1 with no date has dated invoices: hover Invoiced Revenue to see '
        + 'where they count.', awAll);
    ok('  and Completed\'s says "1 job with no date has dated invoices" of Undated Field, not that it finished outside their year',
      doneAll.includes('1 job with no date has dated invoices: hover Invoiced Revenue to see where they count.')
      && !doneAll.includes('invoices dated outside the year it finished in'), doneAll);
    const legacy = await subsOf('done|2024|invoiced', 'Legacy Billed');
    ok('  a job billed before invoices were dated has its Invoiced to Date under its name as an invoice with no date',
      same(legacy, ['invoices: no date $85,000']), JSON.stringify(legacy));

    // 2026
    await np.evaluate(() => setHomePeriod('2026', ''));
    const aw26 = await noteIn('aw'), done26 = await noteIn('done');
    ok('2026: Awarded\'s note says its $110,000 is on 2 jobs, 1 set to start outside 2026 and 1 with no date — not 2 set to start outside it',
      aw26 === 'Invoices count in the month each is dated; a job\'s contract and bid budget stay in the month it is set to start. '
        + '$110,000 invoiced here is dated in 2026 on 2 jobs: 1 set to start outside it, 1 with no date. '
        + 'Invoiced vs Cost, below, has all that was billed in 2026.', aw26);
    ok('  and Completed\'s says Undated Field\'s $10,000 is on 1 job with no date',
      done26.includes('$10,000 invoiced here is dated in 2026 on 1 job with no date.') && !done26.includes('invoiced here is dated in 2026 on 1 job finished outside it'),
      done26);
    const hill = await subsOf('aw|*|invoiced', 'Hillside Academy');
    ok('  its breakdown names Hillside Academy as set to start with no date',
      same(hill, ['set to start with no date — only its invoices dated here count here']), JSON.stringify(hill));

    // Q2 2026: Hand Filed Field has no month there; its May invoice is in it.
    await np.evaluate(() => setHomePeriod('2026', 'Q2'));
    const doneQ2 = await noteIn('done');
    ok('Q2 2026: Hand Filed Field, in 2026 with no month, has its May invoice here, and the note says it is of a job with no month',
      doneQ2.includes('$30,000 invoiced here is dated in Q2 2026 on 1 job in 2026 with no month.'), doneQ2);
    ok('  with no page errors', !nd.errors.length, nd.errors.join(' | '));
    await nd.ctx.close();
  } finally {
    PROJECTS.splice(-NO_DATE.length);
    ROWS.splice(-NO_DATE_ROWS.length);
  }

  // ── A touch screen ──
  const touch = await openPage(browser, cfg, { viewport: { width: 1024, height: 768 }, hasTouch: true, isMobile: true });
  await centre(touch.page, 'ip|*|actual');
  await touch.page.locator('#home-content [data-sb="ip|*|actual"]').tap();
  ok('a tap opens the breakdown where there is no hover',
    (await touch.page.locator('.stage-tip.pinned').count()) === 1);
  await labelsStayLevel(touch.page, 'on a touch screen, the tiles over several rows');
  ok('  with no page errors', !touch.errors.length, touch.errors.join(' | '));
  await touch.ctx.close();
}

(async () => {
  const browser = await chromium.launch(fs.existsSync(CHROME) ? { executablePath: CHROME } : {});
  try {
    for (const cfg of PAGES) await run(browser, cfg);
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
