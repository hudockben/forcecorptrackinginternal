#!/usr/bin/env node
'use strict';
/**
 * The Executive Report's "how it adds up" breakdown, in a real browser.
 *
 * Run: node scripts/test-executive-breakdown-browser.js
 *      (skips cleanly when playwright is not installed: npm i --no-save playwright)
 *
 * Every figure on the Executive Report's cards opens the breakdown the Turf
 * and Paving Home tabs open (executive-tiers.js copies their code, and
 * scripts/test-executive-tiers.js holds it to them and its figures to the
 * cards'). This checks what reaches the screen on executive.html:
 *
 *   - a hover over a tile, a division's figure or the All divisions row
 *     previews the jobs behind it, under a head that says whose figure it is,
 *     and goes when the pointer leaves;
 *   - the preview stops at a dozen jobs and says how many more; a click pins
 *     it open with every job, and it closes on ✕, Esc, a click elsewhere, a
 *     second click on its figure, or a change of period;
 *   - a figure with nothing behind it on a division's row opens nothing;
 *   - a job's name is text, never markup;
 *   - a tap opens it on a touch screen, where there is no hover;
 *   - it is not printed, and the report's email carries none of it.
 *
 * Harness: served over HTTP, /api/** stubbed; the stand-in jobs below are
 * made up, with round figures.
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

// ── What /api/executive/report sends ────────────────────────────────────────
// Turf: seventeen finished jobs (more than a preview lists), one of them with
// markup in its name, one in progress and one awarded. Paving: one of each.
// Kiewit: one awarded job and nothing else, so its Completed row has nothing
// to open.
const TRICKY = 'Hempfield <b>Softball</b> & Sons';
const job = (id, name, status, contract, o = {}) => ({
  id, 'project-name': name, status, 'start-date': o.start || '2026-02-01', 'end-date': o.end || '',
  contract, projected: contract * 0.8, bidItems: [{ quantity: '1', unit_cost: String(contract * 0.8) }],
  rows: o.rows || [], invoices: o.invoices || [],
});
const REPORT = {
  ok: true,
  generatedAt: '2026-12-13T12:00:00Z',
  divisions: [
    { key: 'turf', name: 'Turf Management', color: '#22c55e', left: { hidden: 0, early: 0, cutoff: '25019' }, jobs: [
      ...Array.from({ length: 16 }, (_, i) => job(String(25000 + i), `Archive Field ${String(i + 1).padStart(2, '0')}`, 'Complete', 100000,
        { end: '2026-06-30', rows: [['2026-03-02', 70000, 2, 0]], invoices: [{ date: '2026-07-01', amount: '100000' }] })),
      job('25100', TRICKY, 'Complete', 200000, { end: '2026-08-31', rows: [['2026-05-04', 150000, 3, 0]], invoices: [{ date: '2026-09-01', amount: '200000' }] }),
      job('26001', 'Franklin Regional', 'In Progress', 500000, { rows: [['2026-10-01', 120000, 4, 0]], invoices: [{ date: '2026-10-15', amount: '90000' }] }),
      job('26002', 'Moon Township', 'Awarded', 300000, { start: '2027-04-01' }),
    ] },
    { key: 'paving', name: 'Paving', color: '#60a5fa', left: { hidden: 0, early: 0, cutoff: '25019' }, jobs: [
      job('P1', 'Lot Resurface', 'Complete', 80000, { end: '2026-05-30', rows: [['2026-05-01', 50000, 2, 0]], invoices: [{ date: '2026-06-01', amount: '80000' }] }),
      job('P2', 'Main St Overlay', 'In Progress', 60000, { rows: [['2026-11-01', 20000, 1, 0]] }),
      job('P3', 'Parking Deck', 'Awarded', 40000, { start: '2027-03-01' }),
    ] },
    { key: 'kiewit', name: 'Kiewit Pinetree', color: '#f59e0b', left: { hidden: 0, early: 0, cutoff: '25019' }, jobs: [
      job('K1', 'Pinetree Phase 2', 'Awarded', 250000, { start: '2027-05-01' }),
    ] },
  ],
};

async function openPage(browser, ctxOpts) {
  // Tall enough to hold every card: a hover that scrolls the page first has
  // its preview closed by that scroll, as on the Home tab.
  const ctx  = await browser.newContext(ctxOpts || { viewport: { width: 1500, height: 2400 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.dismiss().catch(() => {}));
  await page.addInitScript(() => {
    localStorage.setItem('fct_token', 'x.y.z');
    localStorage.setItem('fct_user', JSON.stringify({ id: 7, username: 'tester', isPlatformAdmin: true, divisionRoles: { executive: 'admin' } }));
    localStorage.removeItem('fct_exec_period');
  });
  await page.route('**/api/**', route => {
    const p = new URL(route.request().url()).pathname;
    const body = p === '/api/executive/report' ? REPORT : { ok: true };
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
  await page.goto((await BASE) + '/executive.html');
  await page.waitForSelector('#tierSections .tier-card [data-sb]');
  return { ctx, page, errors };
}

// The open breakdown, as read: whether it is pinned, its head, its figure,
// its job names (the first cell's own text) and its "more" line.
const tipNow = page => page.evaluate(() => {
  const tips = [...document.querySelectorAll('.stage-tip')];
  const t = tips[0];
  if (!t) return { count: 0 };
  return {
    count: tips.length, pinned: t.classList.contains('pinned'),
    head: (t.querySelector('.stage-tip-head span') || {}).textContent || '',
    fig: ((t.querySelector('.stage-tip-fig strong') || {}).textContent || '').trim(),
    names: [...t.querySelectorAll('.stage-tip-table tbody tr')].map(tr => [...tr.children[0].childNodes]
      .filter(n => n.nodeType === 3).map(n => n.textContent).join('').trim()),
    more: ((t.querySelector('.stage-tip-more') || {}).textContent || '').trim(),
    markup: t.querySelectorAll('.stage-tip-table tbody b').length,
    stage: t.style.getPropertyValue('--stage'),
    onScreen: (() => { const r = t.getBoundingClientRect(); return r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight; })(),
  };
});
// A figure, by its card, its row (a division's key, 'all' for the All
// divisions row, null for the strip) and its key.
const figure = (page, tier, row, sb) => page.locator(
  `#tier-${tier} ${row === null ? '.stage-strip' : row === 'all' ? 'tr.tier-total' : `tr[data-division="${row}"]`} [data-sb="${sb}"]`);
const shownOf = async loc => (await loc.evaluate(el => (el.querySelector('.home-metric-value') || el).textContent.trim()));
const away = page => page.mouse.move(5, 5);

(async () => {
  const browser = await chromium.launch({ executablePath: fs.existsSync(CHROME) ? CHROME : undefined });
  try {
    // ── Desk: hover, pin, close ────────────────────────────────────────────
    console.log('\n[hover and click, at a desk]');
    {
      const { ctx, page, errors } = await openPage(browser);
      const keys = await page.evaluate(() => {
        const tds = [...document.querySelectorAll('#tierSections .tier-card td')];
        return { cells: tds.length, keyed: tds.filter(td => td.dataset.sb).length,
                 tiles: document.querySelectorAll('#tierSections .stage-strip .home-metric-item').length,
                 tilesKeyed: document.querySelectorAll('#tierSections .stage-strip .home-metric-item[data-sb]').length,
                 hint: (document.querySelector('#tierBar .stage-hint') || {}).textContent || '' };
      });
      ok('every figure on the cards — each tile, each cell — carries the key of its breakdown',
        keys.cells > 0 && keys.cells === keys.keyed && keys.tiles > 0 && keys.tiles === keys.tilesKeyed, JSON.stringify(keys));
      ok('the bar over the cards says how to open one', keys.hint === 'Hover or tap any figure to see how it adds up', keys.hint);

      // A tile: every division's jobs.
      const tile = figure(page, 'completed', null, 'done|*|contract');
      await tile.hover();
      let t = await tipNow(page);
      ok('hovering a tile previews its breakdown, not pinned', t.count === 1 && !t.pinned, JSON.stringify(t));
      ok('… headed with whose figure it is, showing the figure on the tile',
        t.head === 'All divisions · Completed · all years' && t.fig === await shownOf(tile), `${t.head} / ${t.fig}`);
      ok(`… a dozen jobs, and how many more`, t.names.length === 12 && t.more === '…and 6 more. Click the figure to see them all.',
        `${t.names.length} rows, "${t.more}"`);
      ok('… each named with its division', t.names.every(n => / · (Turf Management|Paving|Kiewit Pinetree)$/.test(n)), JSON.stringify(t.names));
      ok('… in the card\'s colour, on screen', t.stage === '#60a5fa' && t.onScreen, JSON.stringify([t.stage, t.onScreen]));
      ok('… and a name with markup in it reads as text', t.markup === 0 && t.names.includes(`${TRICKY} · Turf Management`), JSON.stringify(t.names));
      await away(page);
      ok('moving off the figure closes the preview', (await tipNow(page)).count === 0);

      // A division's figure: its jobs alone.
      const pav = figure(page, 'completed', 'paving', 'done|*|actual');
      await pav.hover();
      t = await tipNow(page);
      ok('a division\'s figure previews its own jobs, under their own names',
        t.head === 'Paving · Completed · all years' && t.fig === await shownOf(pav) && JSON.stringify(t.names) === '["Lot Resurface"]', JSON.stringify(t));
      // The All divisions row: the same as the strip.
      const tot = figure(page, 'in_progress', 'all', 'ip|*|gp');
      await tot.hover();
      t = await tipNow(page);
      ok('the All divisions row previews every division\'s',
        t.head === 'All divisions · In Progress · all years' && t.fig === await shownOf(tot) && t.names.length === 2, JSON.stringify(t));
      // Cost Booked and Invoiced vs Cost, by a division's name.
      const name = figure(page, 'cost_booked', 'turf', 'cost|*|year');
      await name.hover();
      t = await tipNow(page);
      ok('a division\'s name on Cost Booked lists the jobs whose entries it holds', t.head === 'Turf Management · Cost booked · all years'
        && t.names.length === 12 && /…and 6 more/.test(t.more), JSON.stringify([t.head, t.names.length, t.more]));
      const iv = figure(page, 'invoiced_vs_cost', 'paving', 'inv|*|diff');
      await iv.hover();
      t = await tipNow(page);
      ok('… and on Invoiced vs Cost, what each job billed less what was spent', t.head === 'Paving · Invoiced vs cost · all years'
        && t.fig === await shownOf(iv) && t.names.length === 2, JSON.stringify(t));
      // Nothing behind a figure: nothing opens.
      await away(page);
      await figure(page, 'completed', 'kiewit', 'done|*|contract').hover();
      ok('a division with nothing in a card opens nothing on its row', (await tipNow(page)).count === 0);
      await figure(page, 'awarded', 'kiewit', 'aw|*|contract').hover();
      ok('… while its figures that have something open as usual', (await tipNow(page)).names?.length === 1);

      // Click: pinned, every job; and each way it closes.
      await away(page);
      await tile.click();
      t = await tipNow(page);
      ok('a click pins the breakdown with every job', t.count === 1 && t.pinned && t.names.length === 18 && t.more === '', JSON.stringify([t.pinned, t.names.length, t.more]));
      await page.mouse.move(5, 5);
      ok('… and it stays when the pointer leaves', (await tipNow(page)).pinned === true);
      await figure(page, 'invoiced_vs_cost', 'paving', 'inv|*|amount').hover();
      ok('… with no preview of another figure over it', (await tipNow(page)).count === 1 && (await tipNow(page)).fig === t.fig);
      await page.click('.stage-tip .stage-tip-close');
      ok('✕ closes it', (await tipNow(page)).count === 0);
      await tile.click();
      await page.keyboard.press('Escape');
      ok('Esc closes it', (await tipNow(page)).count === 0);
      await tile.click();
      await page.mouse.click(5, 300);
      ok('a click elsewhere closes it', (await tipNow(page)).count === 0);
      await tile.click();
      await tile.click();
      ok('a second click on its figure closes it', (await tipNow(page)).count === 0);
      // A change of period draws the cards again: a pinned breakdown of the
      // old cards goes with them, even when the change comes by keyboard.
      await tile.click();
      await page.focus('#tierBar .stage-period select');
      await page.keyboard.press('ArrowDown');
      await page.waitForFunction(() => document.querySelector('#tierBar .stage-period select').value !== '');
      ok('a change of period closes a pinned breakdown', (await tipNow(page)).count === 0);
      // Newest year first: on to 2026, where the jobs finished.
      for (let i = 0; i < 4 && await page.$eval('#tierBar .stage-period select', s => s.value) !== '2026'; i++) {
        await page.keyboard.press('ArrowDown');
      }
      const year = await page.$eval('#tierBar .stage-period select', s => s.value);
      const yTile = figure(page, 'completed', null, 'done|*|jobs');
      await page.mouse.move(5, 5);
      await yTile.hover();
      t = await tipNow(page);
      ok('… and the new period\'s breakdowns name it', t.head === `All divisions · Completed · ${year}` && t.fig === await shownOf(yTile), t.head);
      await away(page);
      // Print: no breakdown on paper.
      await tile.click().catch(() => {});
      await page.emulateMedia({ media: 'print' });
      const printed = await page.evaluate(() => [...document.querySelectorAll('.stage-tip')].map(t => getComputedStyle(t).display));
      await page.emulateMedia({ media: 'screen' });
      ok('a breakdown open when the report is printed is not printed', printed.length > 0 && printed.every(d => d === 'none'), JSON.stringify(printed));
      await page.keyboard.press('Escape');
      // The email: the cards as read, and nothing of a breakdown.
      await tile.click();
      const mail = await page.evaluate(() => {
        let html = '';
        window.openReportEmailModal = o => { html = o.getHTML(); };
        emailExecutiveReport();
        return html;
      });
      ok('the email carries none of an open breakdown, nor the keys that open one',
        mail.includes('tier-card') && !mail.includes('class="stage-tip') && !mail.includes('data-sb=') && mail.includes('<td>All divisions</td>'), mail.length);
      ok('… while the page keeps them', await page.locator('#tierSections [data-sb]').count() > 100);
      ok('no error on the page', errors.length === 0, errors.join(' | '));
      await ctx.close();
    }

    // ── Touch: a tap pins it ───────────────────────────────────────────────
    console.log('\n[a tap, on a touch screen]');
    {
      const { ctx, page, errors } = await openPage(browser, { viewport: { width: 820, height: 1180 }, hasTouch: true, isMobile: true });
      const cell = figure(page, 'in_progress', 'turf', 'ip|*|profit');
      await cell.scrollIntoViewIfNeeded();
      await page.waitForTimeout(200);   // the scroll's own event, before the tap
      await cell.tap();
      const t = await tipNow(page);
      ok('a tap opens the breakdown pinned', t.count === 1 && t.pinned && t.head === 'Turf Management · In Progress · all years'
        && t.fig === await shownOf(cell), JSON.stringify(t));
      const cursor = await cell.evaluate(el => getComputedStyle(el).cursor);
      ok('… a figure looks tappable there', cursor === 'pointer', cursor);
      await page.touchscreen.tap(10, 10);
      ok('… and a tap elsewhere closes it', (await tipNow(page)).count === 0);
      ok('no error on the page', errors.length === 0, errors.join(' | '));
      await ctx.close();
    }
  } catch (e) {
    failed++;
    console.log('  ✗ threw: ' + (e && e.stack || e));
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
