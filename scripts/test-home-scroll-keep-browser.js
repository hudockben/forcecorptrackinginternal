#!/usr/bin/env node
'use strict';
/**
 * The Home tab keeps the stage card being read where it stands on the screen
 * as the tab is drawn anew under the reader, in a real browser.
 *
 * Run: node scripts/test-home-scroll-keep-browser.js
 *      (skips cleanly when playwright is not installed: npm i --no-save playwright)
 *      KEEP_ONLY=turf,phone runs only that page (turf, paving) or scenario
 *      (band, control, phone, grow, grow-phone, foot, foot-phone, foot-pin,
 *      foot-pin-phone);
 *      KEEP_DEBUG=1 prints what each passing check measured too.
 *
 * Jobs by Stage & Year is a stack of cards: Completed, In Progress, Awarded,
 * Cost Booked and Invoiced vs Cost. While the daily entries older than 90
 * days cannot be read from the server, one line goes first in the stack,
 * over the cards, and it goes once a try again reads them. Each time the tab is drawn anew, and the
 * browser has nothing to hold the scroll to: a figure a PM was reading, or
 * about to tap, moved by the line's height, and a card being read moved as a
 * card above it grew with the older entries landing. The page now holds,
 * across a draw, the card the reader is on: the first card whose foot is
 * below the top of what the reader can see — the foot of the sticky header
 * and tab bar, and on a phone showing part of a page laid out wider than its
 * screen, the top of the screen itself — or, every card being above that,
 * the last card's foot.
 *
 * Turf (tracker.html) and Paving (paving.html) run the same code, so both are
 * checked, on one book: four completed jobs dated 2022 to 2025, a completed
 * job with no dates and no entries (a "No date" row), a completed job with no
 * dates whose only entry, from 2021, is older than 90 days, three jobs in
 * progress with nine entries in the last 90 days, an award, and three
 * upcoming deadlines. The page reads the daily rows of the last 90 days, then
 * all of them: a recovery pass, answered at once, and two seconds on the
 * older rows' read, held here until the page has been scrolled where a check
 * wants it, then answered 500 (the line comes) or with every row. The page's
 * try again, two seconds after a failure, is held in turn, then answered with
 * every row (the line goes, and Completed gains its 2021 row).
 *
 *   - on a 1400 × 950 screen, scrolled with the mouse wheel until Completed's
 *     head is under the sticky header and tab bar (the card's top between 0
 *     and the bars' foot), its first year row on the screen: that row stays
 *     within 2 px as the line comes and as it goes; and (control) scrolled
 *     until the card's top is above the top of the window, as the page kept
 *     it before;
 *   - on a 390 × 844 phone, where the page is laid out about 500 px wide and
 *     so taller than the screen, which shows part of it: scrolled with touch
 *     drags until Completed's head is above the screen while the card's top
 *     is not above the top of the window, the screen part way down it, the
 *     figure of the card's first year row on the screen stays within 2 px as
 *     the line comes and as it goes, and so does the breakdown a real tap
 *     pinned open on it, open and on its figure throughout: the page's own
 *     scroll does not close it; (control) the reader's own touch scroll then
 *     closes it;
 *   - on a 1400 × 950 screen, scrolled with the mouse wheel past Completed,
 *     In Progress's head just under the bars, and on the phone with touch
 *     drags until Completed's foot is just above the screen: the older rows
 *     landing at the first try (no line) give Completed its 2021 row
 *     (control), and In Progress stays within 2 px;
 *   - on a 1400 × 950 screen scrolled to the very foot of the page, every
 *     card above the screen: the Activity Log stays within 2 px as the line
 *     comes and as it goes, and the Upcoming Deadlines, once shown, never
 *     show "Loading…" again — each draw keeps them as last drawn until they
 *     are read again;
 *   - on a 390 × 844 phone, a smaller book shown as Q4 2026, the page's foot
 *     close under the cards: scrolled with touch drags to the very foot of
 *     the page, then back down the screen until Invoiced vs Cost's November
 *     row is at its top — the window still at its foot, the screen part way
 *     up it — with a breakdown a real tap pinned open on the row's Invoiced
 *     figure. The try again landing takes the line, and the cards' notes on
 *     the entries that could not load, away: the page is drawn shorter by
 *     more than the window was from its foot, so the browser pulls the window
 *     up to the new foot and moves the screen down within it. The row stays
 *     within 1 px on the screen, and the breakdown open on its figure, within
 *     2 px of where it was; (control) the reader's own scroll then closes it
 *     — with the mouse wheel, since a touch off the breakdown closes it by
 *     itself;
 *   - on a 1400 × 1150 screen, the smaller book, scrolled with the mouse
 *     wheel to the very foot of the page, a breakdown a real click pinned
 *     open on Invoiced vs Cost's November Invoiced figure, on the screen: the
 *     try again landing draws the page shorter by more than the window was
 *     from its foot, above the figure — what changes below it about evens
 *     out — so the browser's pull of the window up to the new foot (863 →
 *     787 on Turf) keeps the figure where it stood by itself (control), and
 *     the page's keep scrolls by nothing. The
 *     breakdown stays open on its figure, within 2 px of where it was;
 *     (control) the reader's own scroll then, with the mouse wheel, closes
 *     it. On the phone the same, at the very foot with the screen at the
 *     bottom of the window — what comes under the cards hidden by the test,
 *     so that the screen there shows the rows: the window pulled up 1435 →
 *     1308, the screen still at its bottom, the card's head goes 11 px down
 *     the screen, which the keep cannot scroll the window after; the
 *     breakdown stays open on its figure, moved with it.
 *
 * Up to fa8e8c1 the page got the first four of these wrong, and those checks
 * fail on it: it kept the cards in place only where the first card's top was
 * above the top of the window (the layout viewport), and only by that card's
 * top. So with Completed's head under the bars on a desktop screen, or above
 * a phone's screen while its top was not above the window's, the line moved
 * every figure by its height, a pinned breakdown with its figure; a card
 * above the one being read, growing, moved that one by as much; and each draw
 * put "Loading…" in the Upcoming Deadlines until they were read again, which
 * shortened the page: at its foot the browser's clamp of the scroll undid the
 * keeping, and the Activity Log moved by the line's height as it came, and
 * by more as it went. Checks marked (control) pass on it too.
 *
 * Up to 38ce949 the page read where the part held stands in the window (the
 * layout viewport), not on the screen, so on the phone near the foot of the
 * page the screen's move down the window passed for the row's own: it
 * scrolled by 12 px down, which the window at its new foot could not go, the
 * November row went up the screen by 87 px, and the browser's own scroll
 * closed the breakdown. Those two checks of the foot-phone scenario fail on
 * it; its controls pass.
 *
 * Up to b7302ba the page marked as its own (_homeScrolledTo) only the keep's
 * scroll, where that moved the window: the browser's pull of the window to
 * the foot of a page drawn shorter, made as the tab is written, went
 * unmarked where the keep then scrolled by nothing (the desktop) or asked
 * the window down past its new foot (the phone), and its one scroll event
 * closed the breakdown. The check that it stays open fails on it, on the
 * desktop and on the phone; the controls pass.
 *
 * Harness (see test-home-stage-period-browser.js): served over HTTP, every API
 * stubbed, and fct_division must match the page or it bounces to
 * divisions.html. Scrolling is real input: the mouse wheel, and on the phone
 * touch drags sent through the DevTools protocol (each held still a moment
 * before it lifts, so that it does not fling) and a touchscreen tap. A touch
 * scroll moves the screen within the window first, then the window. On the
 * phone what is on the screen is read against the visual viewport. The
 * deadlines are counted as the page asks for them and as each answer is
 * written in place, and watched after every change to the page. The
 * scenarios run in browser contexts of their own, three side by side, and
 * print once all are done.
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
  res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : f.endsWith('.css') ? 'text/css' : 'text/html' });
  res.end(fs.readFileSync(f));
});
const BASE = new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l + (process.env.KEEP_DEBUG && d ? '  — ' + d : '')); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + d : '')); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
// A promise and the function that settles it.
const deferred = () => { let open; const p = new Promise(r => { open = r; }); return { p, open }; };

const TOKEN = 'x.y.z';
const PAGES = [
  { file: 'tracker.html', division: 'turf',   lists: 'fct_lists',        index: 'fct_projects_index',        project: 'fct_project_' },
  { file: 'paving.html',  division: 'paving', lists: 'fct_paving_lists', index: 'fct_paving_projects_index', project: 'fct_paving_project_' },
];

// ── The book ────────────────────────────────────────────────────────────────
const line = bid => [{ id: 'b1', cost_code: '100', sub_code: 'Turf', quantity: 1, unit_cost: bid, unit: 'LS', change_orders: [] }];
const job = (id, name, status, contract, bid, o = {}) => ({
  id, 'project-name': name, status, 'contract-value': String(contract),
  'start-date': o.start || '', 'end-date': o.end || '', bidItems: line(bid),
});
const PROJECTS = [
  // Completed, each in the year of its Projected Completion: its row is there
  // whatever entries are in hand.
  job('c1', 'Meadow Park',       'Complete', 420000, 330000, { start: '2025-04-01', end: '2025-07-20' }),
  job('c2', 'Hillcrest Field',   'Complete', 380000, 300000, { start: '2024-04-01', end: '2024-08-15' }),
  job('c3', 'Lakeview Complex',  'Complete', 510000, 400000, { start: '2023-05-01', end: '2023-09-30' }),
  job('c4', 'Ridge Commons',     'Complete', 290000, 230000, { start: '2022-04-01', end: '2022-06-30' }),
  // No dates and no entries: the "No date" row, always.
  job('c5', 'Unscheduled Plot',  'Complete',  90000,  70000),
  // No dates, and one entry, from 2021: in "No date" until that entry is
  // read, then in a 2021 row of its own, a year no other job counts in.
  job('c6', 'Old Entry Field',   'Complete', 150000, 120000),
  job('ip1', 'Riverside Sod',     'In Progress', 600000, 450000, { start: '2026-05-04', end: '2027-04-30' }),
  job('ip2', 'California Sod',    'In Progress', 350000, 280000, { start: '2026-08-03', end: '2026-12-18' }),
  job('ip3', 'Franklin Regional', 'In Progress', 900000, 700000, { start: '2025-10-06', end: '2026-12-20' }),
  job('aw1', 'Lakeside Fields',   'Awarded',     300000, 240000, { start: '2027-03-01', end: '2027-07-01' }),
];
// Nine entries in the last 90 days: the Activity Log lists eight, and the
// older ones landing change none of them.
const ROWS = [
  ['c1', '2025-06-02', 150000], ['c1', '2025-07-15', 120000],
  ['c2', '2024-06-10', 210000],
  ['c3', '2023-07-12', 280000],
  ['c4', '2022-05-20', 160000],
  ['c6', '2021-05-03', 95000],
  ['ip3', '2025-10-08', 120000],
  ['ip1', '2026-09-08', 40000], ['ip1', '2026-10-05', 35000], ['ip1', '2026-11-02', 30000], ['ip1', '2026-11-23', 22000],
  ['ip2', '2026-09-14', 26000], ['ip2', '2026-10-19', 31000], ['ip2', '2026-11-16', 18000],
  ['ip3', '2026-09-21', 45000], ['ip3', '2026-11-09', 38000],
].map(([pid, date, cost], i) => ({ id: 'r' + (i + 1), _projectId: pid, date, field_type: 'Labor', employee: 'Crew',
  cost_code: '100', sub_code: 'Turf', total_cost: String(cost), labor_hours: '8', rate: '30', quantity: '1' }));
// Upcoming Deadlines, as the server lists them: far taller than "Loading…".
const DEADLINES = [
  ['Pay application for Riverside Sod', '2026-12-04', 'Riverside Sod'],
  ['Order sod for California Sod', '2026-12-08', 'California Sod'],
  ['Punch list walk, Franklin Regional', '2026-12-11', 'Franklin Regional'],
].map(([message, d, project], i) => ({ id: 61 + i, message, deadline_date: d, project_name: project,
  author_user: 'hudockben', created_at: '2026-11-2' + i + 'T15:00:00Z' }));
// The book, shown as the page first shows it: every year.
const BOOK = { projects: PROJECTS, rows: ROWS, deadlines: DEADLINES, period: null };
// A smaller one, for the page's foot to come close under the cards: Old Entry
// Field, whose only entry is from 2021, and Riverside Sod, in progress, with
// its four entries in the last 90 days and two invoices, dated October and
// November 2026; no deadlines. Shown as Q4 2026, where the 2021 entry makes
// no row: what is under the cards is short enough that, the window scrolled
// to its foot, the screen can show the rows of Invoiced vs Cost, the last
// card, a month each.
const SMALL = {
  projects: PROJECTS.filter(p => p.id === 'c6' || p.id === 'ip1').map(p => (p.id !== 'ip1' ? p : { ...p, invoices: [
    { id: 'iv1', date: '2026-10-15', amount: '80000', number: '1041', note: '' },
    { id: 'iv2', date: '2026-11-16', amount: '60000', number: '1042', note: '' },
  ] })),
  rows: ROWS.filter(r => r._projectId === 'c6' || r._projectId === 'ip1'),
  deadlines: [],
  period: { year: '2026', part: 'Q4' },
};

// ── The page ────────────────────────────────────────────────────────────────
// Reads of the daily rows with no 'since', steered: the recovery pass's (the
// first) answered at once; the older rows' (the second) held until `come` is
// opened, then answered 500 (`fail`) or with every row; the try again after a
// failure (the third) held until `go` is opened, then answered with every
// row; any later one answered at once. `asked`, `tryAsked`: opened as the
// second and the third are asked for.
const gates = fail => {
  const g = { asked: deferred(), come: deferred(), tryAsked: deferred(), go: deferred() };
  g.full = n => (n === 2 ? (g.asked.open(), g.come.p.then(() => (fail ? 'fail' : 'ok')))
               : n === 3 ? (g.tryAsked.open(), g.go.p.then(() => 'ok')) : 'ok');
  g.free = () => { g.come.open(); g.go.open(); };
  return g;
};

async function openPage(ctx, cfg, g, book = BOOK) {
  const page = await ctx.newPage();
  const errors = [];
  let full = 0;   // reads of the daily rows with no 'since' and no job
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.dismiss().catch(() => {}));
  await page.addInitScript(({ t, division, period }) => {
    localStorage.setItem('fct_token', t);
    localStorage.setItem('fct_user', JSON.stringify({ id: 7, username: 'hudockben', role: 'admin',
      companyCode: 'FCT', isPlatformAdmin: true, allowedDivisions: ['turf', 'paving', 'kiewit'] }));
    localStorage.setItem('fct_division', division);
    // The period the stage cards show, where the book has one (HOME_PERIOD_KEY).
    if (period) localStorage.setItem('fct_home_period_' + division, JSON.stringify(period));
    // Mathis's greeting, seen: no bubble over the page.
    ['turf', 'paving', 'kiewit', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    // The Upcoming Deadlines: how many times the page asked for them, how many
    // answers it wrote in place, and — looked at after every change to the
    // page — whether they have been shown, and how often "Loading…" stood
    // there after that.
    const dl = window.__dl = { asked: 0, written: 0, shown: false, loadingAfter: 0 };
    const fetch0 = window.fetch;
    window.fetch = function (input, init) {
      const url = String(typeof input === 'string' ? input : (input && input.url) || '');
      const method = String((init && init.method) || 'GET').toUpperCase();
      if (/\/api\/deadlines(\?|$)/.test(url) && method === 'GET') dl.asked++;
      return fetch0.apply(this, arguments);
    };
    new MutationObserver(recs => {
      recs.forEach(r => { if (r.type === 'childList' && r.target && r.target.id === 'deadline-posts') dl.written++; });
      const el = document.getElementById('deadline-posts');
      if (!el) return;
      if (/Loading/.test(el.textContent)) { if (dl.shown) dl.loadingAfter++; }
      else if (el.querySelector('.dl-post')) dl.shown = true;
    }).observe(document, { childList: true, subtree: true });
  }, { t: TOKEN, division: cfg.division, period: book.period });
  await page.route('**/api/**', async route => {
    const req = route.request();
    const u   = new URL(req.url());
    const p   = u.pathname;
    const m   = req.method();
    // Not answered once the page has gone (a held read, at the end).
    const json = b => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    if (p === '/api/daily-rows') {
      if (m !== 'GET') return json({ ok: true });
      const since = u.searchParams.get('since') || '';
      const pid = u.searchParams.get('projectId') || '';
      let rows = book.rows;
      if (pid) rows = rows.filter(r => r._projectId === pid);
      else if (since) rows = rows.filter(r => r.date >= since);
      else if ((await g.full(++full)) === 'fail') {
        return route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"unavailable"}' }).catch(() => {});
      }
      return json({ rows: rows.map(r => ({ ...r })), hasMore: false });
    }
    if (p === '/api/deadlines') return json(m === 'GET' ? { deadlines: book.deadlines } : { ok: true });
    if (p === '/api/data/_batch') {
      const keys = (u.searchParams.get('keys') || '').split(',');
      const values = {};
      for (const pr of book.projects) if (keys.includes(cfg.project + pr.id)) values[cfg.project + pr.id] = JSON.parse(JSON.stringify(pr));
      if (keys.includes(cfg.lists)) values[cfg.lists] = { equipment: [], employees: [], suppliers: [] };
      return json({ values });
    }
    if (p === '/api/data/' + cfg.index) return json({ value: { ids: book.projects.map(pr => pr.id), _ts: 7000 } });
    if (m === 'PUT' && p.startsWith('/api/data/')) return json({ ok: true });
    if (p.startsWith('/api/data/')) return json({ value: null });
    return json({});
  });
  await page.goto((await BASE) + '/' + cfg.file);
  return { page, errors };
}

// Two frames drawn.
const frames = page => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
// The page's scroll at rest, the screen's within the window too: the same
// three times running, 80 ms apart (a wheel's scroll may still be under way
// when the wheel event is sent).
async function scrollRest(page) {
  const at = () => page.evaluate(() => `${scrollY} ${window.visualViewport ? visualViewport.offsetTop : 0}`);
  let last = await at(), same = 0;
  for (let i = 0; i < 60 && same < 2; i++) {
    await sleep(80);
    const now = await at();
    same = now === last ? same + 1 : 0;
    last = now;
  }
}
// Every read of the deadlines the page asked for answered and written in
// place, and the deadlines shown — or, for a book with none, that there are
// none. Whether that came about within `ms`.
const deadlinesIn = (page, ms = 10000) => page.waitForFunction(() => window.__dl.written >= window.__dl.asked
  && (Boolean(document.querySelector('#deadline-posts .dl-post'))
    || /No deadlines yet/.test((document.getElementById('deadline-posts') || {}).textContent || '')), null, { timeout: ms, polling: 50 })
  .then(() => true, () => false);
// The tab drawn, the boot settled, the deadlines shown and the older rows
// asked for (held). False when they were not asked for.
async function booted(page, g, book = BOOK) {
  await page.waitForFunction(n => typeof projectsList !== 'undefined' && projectsList.length === n
    && Boolean(document.querySelector('#home-content .stage-card')), book.projects.length, { timeout: 30000 });
  await page.evaluate(() => _bootReady).catch(() => {});
  const asked = await Promise.race([g.asked.p.then(() => true), sleep(20000).then(() => false)]);
  await deadlinesIn(page);
  await frames(page);
  await scrollRest(page);
  return asked;
}
// The draw after a read of the older rows answered: the line there or not
// (`line`), every row of the book in when `all`, no redraw waiting, the
// deadlines it read written, the page's own scroll done and at rest. Whether
// that came about within `ms`.
async function drawnAfter(page, line, all, { ms = 15000, book = BOOK } = {}) {
  const done = await page.waitForFunction(([want, n]) => Boolean(document.querySelector('#home-content .stage-load-note')) === want
    && (n === null || getAllDailyRows().length === n) && _jobFiguresTimer === null, [line, all ? book.rows.length : null],
  { timeout: ms, polling: 20 }).then(() => true, () => false);
  const read = await deadlinesIn(page);
  await frames(page);
  await scrollRest(page);
  return done && read;
}
// The page's try again, asked for within 12 s (it is due two seconds after
// the failure), then let answer.
async function tryLanded(page, g, book = BOOK) {
  const tried = await Promise.race([g.tryAsked.p.then(() => true), sleep(12000).then(() => false)]);
  g.go.open();
  return { tried, went: await drawnAfter(page, false, true, { book }) };
}

// Where things stand. Positions named `…At` are on the screen, from its top
// (the visual viewport's); a card's `top`, `bottom` and `headFoot`, the bars'
// foot and `lastFoot` are in the window, from its top (the layout viewport's),
// as the page reads them; `vo` is how far down the window the screen is.
const stateOf = (page, key) => page.evaluate(k => {
  const vv = window.visualViewport, off = vv ? vv.offsetTop : 0;
  const tx = e => (e ? e.textContent.replace(/\s+/g, ' ').trim() : '');
  const r1 = v => Math.round(v * 10) / 10;
  const box = el => el.getBoundingClientRect();
  const cards = [...document.querySelectorAll('#home-content .stage-stack > .stage-card')];
  const card = n => cards.find(c => tx(c.querySelector('.stage-name')) === n) || null;
  const done = card('Completed'), ip = card('In Progress');
  const head = done && done.querySelector('.stage-card-head');
  const row = done && done.querySelector('.stage-table tbody tr');
  const fig = k ? document.querySelector(`#home-content [data-sb="${k}"]`) : null;
  const log = [...document.querySelectorAll('#home-content .home-section-title')].find(x => /Activity Log/.test(x.textContent));
  const t = _stageTip;
  return {
    vo: r1(off), vh: r1(vv ? vv.height : innerHeight), y: r1(scrollY),
    max: document.documentElement.scrollHeight - innerHeight,
    // The foot of the sticky header and tab bar.
    bars: r1(Math.max(...[...document.querySelectorAll('header, .tab-bar')].map(b => box(b).bottom))),
    top: done ? r1(box(done).top) : null, bottom: done ? r1(box(done).bottom) : null,
    headFoot: head ? r1(box(head).bottom) : null,
    rows: done ? done.querySelectorAll('.stage-table tbody tr').length : null,
    // Completed's first year row: where it stands, and its year.
    rowAt: row ? r1(box(row).top - off) : null, rowFoot: row ? r1(box(row).bottom - off) : null,
    rowText: tx(row && row.firstElementChild),
    figAt: fig ? r1(box(fig).top - off) : null,
    // The figure's middle on the screen, to tap.
    fig: fig ? { x: r1(box(fig).left + box(fig).width / 2 - (vv ? vv.offsetLeft : 0)), y: r1(box(fig).top + box(fig).height / 2 - off) } : null,
    ipAt: ip ? r1(box(ip.querySelector('.stage-card-head')).top - off) : null,
    lastFoot: cards.length ? r1(box(cards[cards.length - 1]).bottom) : null,
    logAt: log ? r1(box(log).top - off) : null,
    line: Boolean(document.querySelector('#home-content .stage-load-note')),
    tip: t ? { pinned: t.pinned, key: t.key, at: r1(box(t.el).top - off), onFigure: Boolean(fig) && t.anchor === fig } : null,
  };
}, key || null);
const near = (a, b, px = 2) => typeof a === 'number' && typeof b === 'number' && Math.abs(a - b) <= px;
const moved = (a, b) => (typeof a === 'number' && typeof b === 'number' ? `${a} → ${b} (${Math.round((b - a) * 10) / 10} px)` : `${a} → ${b}`);
const tipText = t => (t ? `${t.pinned ? 'pinned' : 'previewed'} on ${t.key} at ${t.at}${t.onFigure ? '' : ', not on its figure as drawn now'}` : 'closed');
const pinnedOn = (t, key) => Boolean(t && t.pinned && t.key === key && t.onFigure);

// Scrolls with the mouse wheel, over the middle of the screen, until `off`
// (how far down the screen something stands from where it is wanted, read
// from stateOf) is within `tol` px of 0, or as near as the page lets it come;
// the mouse then moved to the screen's left edge, off every figure, and any
// hover preview gone.
async function wheelTo(page, off, tol) {
  await page.mouse.move(700, 480);
  for (let i = 0; i < 10; i++) {
    const v = off(await stateOf(page));
    if (typeof v !== 'number' || Math.abs(v) <= tol) break;
    await page.mouse.wheel(0, Math.round(v));
    await scrollRest(page);
  }
  await page.mouse.move(2, 480);
  await page.waitForFunction(() => !_stageTip, null, { timeout: 2000 }).catch(() => {});
}
// One touch drag on the screen, from y0 to y1 at x, held still before it
// lifts so that it does not fling; then the scroll at rest.
async function drag(page, cdp, x, y0, y1) {
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: y0 }] });
  for (let k = 1; k <= 10; k++) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: Math.round(y0 + (y1 - y0) * k / 10) }] });
    await sleep(16);
  }
  await sleep(150);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await scrollRest(page);
}

// A scenario's checks and headings, kept to be printed once it is done, so
// that scenarios run side by side print in order.
const reporter = () => {
  const lines = [];
  return { lines, head: s => lines.push(['head', s]), ok: (l, c, d) => lines.push(['ok', l, c, d]) };
};
const flush = r => r.lines.forEach(([k, ...a]) => (k === 'head' ? console.log(a[0]) : ok(...a)));
const DESK  = { viewport: { width: 1400, height: 950 } };
// Tall enough that, the smaller book scrolled to the very foot of the page,
// Invoiced vs Cost's rows are on the screen with everything the try again
// takes away above them.
const DESK_TALL = { viewport: { width: 1400, height: 1150 } };
const PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 };
// Every context's page clock stands at a fixed day, 2026-12-01, so the
// fixture's 2026 entries and deadlines sit where they were written to: the
// page reads the last 90 days first, and from 2026-12-08 on real time one
// entry fell outside that window and changed what the reader first sees.
const PAGE_NOW = new Date('2026-12-01T15:00:00Z');
async function newContext(browser, opts) {
  const ctx = await browser.newContext(opts);
  await ctx.clock.install({ time: PAGE_NOW });
  return ctx;
}

// ── A desktop screen: Completed's head under the bars ───────────────────────
// `above`: the control, the card's top above the top of the window instead.
async function underBars(browser, cfg, say, above) {
  say.head(`\n${cfg.file}: 1400 × 950, Completed's ${above ? 'top above the window (control)' : 'head under the header and tab bar'}`);
  const ctx = await newContext(browser, DESK);
  const g = gates(true);
  const { page, errors } = await openPage(ctx, cfg, g);
  try {
    const asked = await booted(page, g);
    // Under the bars: the card's top halfway down them. Above the window:
    // its first year row just under them.
    if (above) await wheelTo(page, s => s.rowAt - (s.bars + 12), 4);
    else await wheelTo(page, s => s.top - s.bars / 2, 6);
    const s1 = await stateOf(page);
    const there = s1.rowAt >= s1.bars && s1.rowFoot <= s1.vh && (above ? s1.top < 0 : s1.top >= 0 && s1.top < s1.bars);
    // The older rows' read fails: the line comes.
    g.come.open();
    const came = await drawnAfter(page, true, false);
    const s2 = await stateOf(page);
    // The try again lands: the line goes.
    const { tried, went } = await tryLanded(page, g);
    const s3 = await stateOf(page);
    const where = `the card's top at ${s1.top}, the bars' foot at ${s1.bars}; its first year row (${s1.rowText}) on the screen at ${s1.rowAt}`;
    if (above) {
      say.ok('(control) scrolled with the mouse wheel until Completed\'s top is above the top of the window, its first year row '
        + 'on the screen just under the bars: that row stays within 2 px as the line comes over the cards (the older rows\' '
        + 'read failing) and as it goes (the try again landing), as the page kept it before',
        asked && there && came && near(s2.rowAt, s1.rowAt) && tried && went && near(s3.rowAt, s2.rowAt) && s3.rowText === s1.rowText,
        `older rows asked for: ${asked}; in place: ${there} (${where}); the line came: ${came}, the row ${moved(s1.rowAt, s2.rowAt)}; `
        + `the try asked for: ${tried}, landed: ${went}, the row (${s3.rowText}) ${moved(s2.rowAt, s3.rowAt)}`);
    } else {
      say.ok('scrolled with the mouse wheel until Completed\'s head is under the sticky header and tab bar (the card\'s top '
        + 'between 0 and the bars\' foot), its first year row on the screen: that row stays within 2 px as the line comes over '
        + 'the cards (the older rows\' read failing)',
        asked && there && came && near(s2.rowAt, s1.rowAt) && s2.rowText === s1.rowText,
        `older rows asked for: ${asked}; in place: ${there} (${where}); the line came: ${came}; the row ${moved(s1.rowAt, s2.rowAt)}`);
      say.ok('  and as it goes, the page\'s try again landing with every row',
        there && came && tried && went && near(s3.rowAt, s2.rowAt) && s3.rowText === s1.rowText,
        `the try asked for: ${tried}, landed: ${went}; the row (${s3.rowText}) ${moved(s2.rowAt, s3.rowAt)}`);
    }
    say.ok('  with no page errors (control)', !errors.length, errors.join(' | '));
  } finally {
    g.free();
    await ctx.close();
  }
}

// ── A phone: Completed's head above the screen, its top not above the window ─
async function phoneAbove(browser, cfg, say) {
  say.head(`\n${cfg.file}: a 390 × 844 phone, Completed's head above the screen while its top is not above the window's`);
  const ctx = await newContext(browser, PHONE);
  const g = gates(true);
  const { page, errors } = await openPage(ctx, cfg, g);
  try {
    const asked = await booted(page, g);
    const cdp = await ctx.newCDPSession(page);
    // The Jobs figure of Completed's first year row.
    const key = await page.evaluate(() => {
      const c = [...document.querySelectorAll('#home-content .stage-card')]
        .find(x => ((x.querySelector('.stage-name') || {}).textContent || '').trim() === 'Completed');
      const td = c && c.querySelector('.stage-table tbody tr td[data-sb$="|jobs"]');
      return td ? td.dataset.sb : null;
    });
    const want = s => s.vo > 0 && s.top >= 0 && s.headFoot < s.vo && s.figAt !== null && s.figAt >= 0 && s.figAt <= s.vh - 40;
    // Touch drags up the screen, on its left edge, until the card's head is
    // 20 to 60 px above it: the screen goes as far down the window as it can,
    // then the window down the page. Gone past, with the card's top above
    // the window, a drag down brings it back first.
    for (let i = 0; i < 30; i++) {
      const s = await stateOf(page, key);
      const over = s.headFoot - s.vo;   // the head's foot on the screen
      if (want(s) && over <= -20) break;
      if (s.top < 0) await drag(page, cdp, 20, 150, 150 + Math.min(600, Math.round(s.vo - s.top + 60)));
      else await drag(page, cdp, 20, 650, 650 - Math.min(450, Math.max(30, Math.round(over + 40))));
    }
    const s0 = await stateOf(page, key);
    // A real tap on the figure, where it stands on the screen.
    if (s0.fig) await page.touchscreen.tap(s0.fig.x, s0.fig.y);
    await page.waitForFunction(k => Boolean(_stageTip && _stageTip.pinned && _stageTip.key === k), key, { timeout: 4000 }).catch(() => {});
    await scrollRest(page);
    const s1 = await stateOf(page, key);
    const there = want(s0) && want(s1);
    g.come.open();
    const came = await drawnAfter(page, true, false);
    const s2 = await stateOf(page, key);
    const { tried, went } = await tryLanded(page, g);
    const s3 = await stateOf(page, key);
    const where = `the screen ${s1.vo} px down the window; the card's top at ${s1.top} in the window, its head's foot at `
      + `${Math.round((s1.headFoot - s1.vo) * 10) / 10} on the screen; ${key} at ${s1.figAt} on it`;
    say.ok('scrolled with touch drags until Completed\'s head is above the screen while the card\'s top is not above the top of '
      + 'the window (the screen part way down the page laid out wider than it): the figure of its first year row on the '
      + 'screen stays within 2 px as the line comes over the cards',
      asked && there && came && near(s2.figAt, s1.figAt),
      `older rows asked for: ${asked}; in place: ${there} (${where}); the line came: ${came}; the figure ${moved(s1.figAt, s2.figAt)}`);
    say.ok('  and as it goes, the page\'s try again landing with every row',
      there && came && tried && went && near(s3.figAt, s2.figAt),
      `the try asked for: ${tried}, landed: ${went}; the figure ${moved(s2.figAt, s3.figAt)}`);
    say.ok('  a breakdown pinned open on that figure by a real tap stays open through both draws, on its figure, within 2 px '
      + 'of where it was on the screen with it: the page\'s own scroll does not close it',
      there && came && went && pinnedOn(s1.tip, key) && pinnedOn(s2.tip, key) && pinnedOn(s3.tip, key)
      && near(s2.tip.at, s1.tip.at) && near(s3.tip.at, s2.tip.at) && near(s2.figAt, s1.figAt) && near(s3.figAt, s2.figAt),
      `tapped at ${s0.fig ? `${s0.fig.x},${s0.fig.y}` : 'nothing: no figure'}: ${tipText(s1.tip)}; the line came: `
      + `${tipText(s2.tip)}; it went: ${tipText(s3.tip)}`);
    // The reader's own touch scroll, away from the breakdown (pinned again
    // first if it closed): up the screen, which is already as far down the
    // window as it goes, so the window itself scrolls.
    if (!pinnedOn(s3.tip, key) && s3.fig) {
      await page.touchscreen.tap(s3.fig.x, s3.fig.y);
      await page.waitForFunction(k => Boolean(_stageTip && _stageTip.pinned && _stageTip.key === k), key, { timeout: 4000 }).catch(() => {});
    }
    const s4 = await stateOf(page, key);
    const away = await page.evaluate(() => {
      const t = _stageTip && _stageTip.el.getBoundingClientRect(), vv = window.visualViewport, off = vv ? vv.offsetTop : 0;
      const h = vv ? vv.height : innerHeight;
      if (!t) return Math.round(h * 0.8);
      const top = t.top - off, bottom = t.bottom - off;
      return Math.round(top > h - bottom ? Math.max(100, top / 2 + 60) : bottom + (h - bottom) / 2);
    });
    const y0 = Math.min(away + 40, 800);
    await drag(page, cdp, 12, y0, Math.max(20, away - 80));
    const closed = await page.waitForFunction(() => !_stageTip && !document.querySelector('.stage-tip'), null, { timeout: 3000 })
      .then(() => true, () => false);
    const s5 = await stateOf(page, key);
    say.ok('  (control) the reader\'s own touch scroll afterwards closes it',
      pinnedOn(s4.tip, key) && s5.y !== s4.y && closed,
      `${tipText(s4.tip)}; dragged up the screen's left edge from ${y0}: the window scrolled ${s4.y} → ${s5.y}; `
      + `breakdown ${closed ? 'closed' : 'still open'}`);
    say.ok('  with no page errors (control)', !errors.length, errors.join(' | '));
  } finally {
    g.free();
    await ctx.close();
  }
}

// ── A card above the one being read grows ───────────────────────────────────
// `phone`: on the phone, scrolled with touch drags until Completed's foot is
// just above the screen.
async function cardAbove(browser, cfg, say, phone) {
  say.head(`\n${cfg.file}: ${phone ? 'a 390 × 844 phone' : '1400 × 950'}, In Progress being read as Completed, above it, grows`);
  const ctx = await newContext(browser, phone ? PHONE : DESK);
  const g = gates(false);
  const { page, errors } = await openPage(ctx, cfg, g);
  try {
    const asked = await booted(page, g);
    if (phone) {
      // Completed's foot 3 to 30 px above the screen, In Progress at its top.
      const cdp = await ctx.newCDPSession(page);
      for (let i = 0; i < 30; i++) {
        const s = await stateOf(page);
        const foot = s.bottom - s.vo;   // Completed's foot on the screen
        if (foot <= -3 && foot >= -30) break;
        if (foot > -3) await drag(page, cdp, 20, 650, 650 - Math.min(450, Math.max(30, Math.round(foot + 15))));
        else await drag(page, cdp, 20, 300, 300 + Math.min(450, Math.max(30, Math.round(-foot - 15))));
      }
    } else {
      // In Progress's head just under the bars, Completed's foot under them.
      await wheelTo(page, s => s.ipAt - (s.bars + 5), 3);
    }
    const s1 = await stateOf(page);
    // Past what the reader can see: under the bars, or above the screen.
    const seen = phone ? Math.max(s1.vo, s1.bars) : s1.bars;
    const there = s1.bottom < seen && s1.ipAt >= (phone ? -20 : s1.bars) && s1.ipAt < s1.vh / 2 && (!phone || s1.vo > 0);
    let lineSeen = false;
    const watch = setInterval(() => {
      page.evaluate(() => Boolean(document.querySelector('#home-content .stage-load-note'))).then(v => { lineSeen = lineSeen || v; }, () => {});
    }, 50);
    // The older rows' read answers with every row, at the first try.
    g.come.open();
    const landed = await drawnAfter(page, false, true);
    clearInterval(watch);
    const s2 = await stateOf(page);
    say.ok(phone
      ? 'scrolled with touch drags until Completed\'s foot is just above the screen, In Progress at its top: as the older rows '
        + 'land and Completed grows, In Progress stays within 2 px'
      : 'scrolled with the mouse wheel past Completed (its foot under the bars), In Progress\'s head just under them: as the '
        + 'older rows land and Completed grows, In Progress stays within 2 px',
      asked && there && landed && near(s2.ipAt, s1.ipAt),
      `older rows asked for: ${asked}; in place: ${there} (Completed's foot at ${Math.round((s1.bottom - s1.vo) * 10) / 10} on the `
      + `screen${phone ? `, ${s1.vo} px down the window` : `, the bars' foot at ${s1.bars}`}; In Progress's head at ${s1.ipAt}); `
      + `landed: ${landed}; In Progress's head ${moved(s1.ipAt, s2.ipAt)}`);
    say.ok('  (control) they landed at the first try, with no line, and gave Completed a year row: its job with no dates whose '
      + 'only entry is from 2021',
      asked && landed && !lineSeen && s2.rows === s1.rows + 1 && s2.bottom - s2.top > s1.bottom - s1.top,
      `the line seen: ${lineSeen}; Completed's rows ${s1.rows} → ${s2.rows}, its height ${Math.round(s1.bottom - s1.top)} → `
      + `${Math.round(s2.bottom - s2.top)}`);
    say.ok('  with no page errors (control)', !errors.length, errors.join(' | '));
  } finally {
    g.free();
    await ctx.close();
  }
}

// ── The very foot of the page ───────────────────────────────────────────────
async function pageFoot(browser, cfg, say) {
  say.head(`\n${cfg.file}: 1400 × 950, scrolled to the very foot of the page`);
  const ctx = await newContext(browser, DESK);
  const g = gates(true);
  const { page, errors } = await openPage(ctx, cfg, g);
  try {
    const asked = await booted(page, g);
    await page.mouse.move(700, 480);
    for (let i = 0; i < 6; i++) {
      const s = await stateOf(page);
      if (s.y >= s.max) break;
      await page.mouse.wheel(0, Math.round(s.max - s.y + 200));
      await scrollRest(page);
    }
    await page.mouse.move(2, 480);
    const s1 = await stateOf(page);
    const shown = await page.evaluate(() => window.__dl.shown);
    const there = s1.y >= s1.max && s1.lastFoot < s1.bars && s1.logAt !== null && s1.logAt >= s1.bars && s1.logAt < s1.vh;
    g.come.open();
    const came = await drawnAfter(page, true, false);
    const s2 = await stateOf(page);
    const { tried, went } = await tryLanded(page, g);
    const s3 = await stateOf(page);
    const dl = await page.evaluate(() => ({ ...window.__dl }));
    say.ok('(control) scrolled with the mouse wheel to the very foot of the page: every stage card above the screen, the '
      + 'Activity Log on it, the deadlines shown',
      asked && there && shown,
      `older rows asked for: ${asked}; scrolled ${s1.y} of ${s1.max}; the last card's foot at ${s1.lastFoot}, the bars' at `
      + `${s1.bars}; the Activity Log at ${s1.logAt}; deadlines shown: ${shown}`);
    say.ok('  the Activity Log stays within 2 px as the line comes over the cards (the older rows\' read failing)',
      there && came && near(s2.logAt, s1.logAt),
      `the line came: ${came}; the Activity Log ${moved(s1.logAt, s2.logAt)}; scrolled ${s1.y} of ${s1.max} → ${s2.y} of ${s2.max}`);
    say.ok('  and as it goes, the page\'s try again landing with every row',
      there && came && tried && went && near(s3.logAt, s2.logAt),
      `the try asked for: ${tried}, landed: ${went}; the Activity Log ${moved(s2.logAt, s3.logAt)}; scrolled ${s2.y} of ${s2.max} → `
      + `${s3.y} of ${s3.max}`);
    say.ok('  the Upcoming Deadlines, once shown, never show "Loading…" again through the draws: each keeps them as last drawn '
      + 'until they are read again',
      shown && came && went && dl.asked >= 3 && dl.loadingAfter === 0,
      `deadlines asked for ${dl.asked} times, ${dl.written} answers written; "Loading…" seen after they were shown: `
      + `${dl.loadingAfter} times`);
    say.ok('  with no page errors (control)', !errors.length, errors.join(' | '));
  } finally {
    g.free();
    await ctx.close();
  }
}

// ── A phone near the foot of the page, the page drawn shorter ───────────────
// Invoiced vs Cost's November row, by its first figure (the month's own), and
// the row's Invoiced figure, which the reader pins open.
const NOV = 'inv|2026-11|year', NOV_FIG = 'inv|2026-11|amount';
// Where things stand on the phone: `y`, the window's scroll, and `max`, how
// far it goes; `vo`, how far down the window the screen is, and `room`, how
// far it can be (the window's height less the screen's). Positions named
// `…At` are on the screen, from its top. `held`, the part of a card the page
// reads as the one to keep where it stands across a draw (_homeKeepRead), by
// its key.
const footOf = page => page.evaluate(([rk, fk]) => {
  const vv = window.visualViewport, off = vv ? vv.offsetTop : 0;
  const r1 = v => Math.round(v * 10) / 10;
  const box = el => el.getBoundingClientRect();
  const lab = document.querySelector(`#home-content [data-sb="${rk}"]`);
  const row = lab && lab.closest('tr');
  const fig = document.querySelector(`#home-content [data-sb="${fk}"]`);
  const k = typeof _homeKeepRead === 'function' ? _homeKeepRead() : null;
  const t = _stageTip;
  return {
    y: r1(scrollY), max: document.documentElement.scrollHeight - innerHeight, vo: r1(off),
    room: r1(vv ? innerHeight - vv.height : 0), vh: r1(vv ? vv.height : innerHeight),
    // The foot of the sticky header and tab bar, in the window.
    bars: r1(Math.max(...[...document.querySelectorAll('header, .tab-bar')].map(b => box(b).bottom))),
    rowAt: row ? r1(box(row).top - off) : null,
    figAt: fig ? r1(box(fig).top - off) : null,
    // The figure's middle on the screen, to tap.
    fig: fig ? { x: r1(box(fig).left + box(fig).width / 2 - (vv ? vv.offsetLeft : 0)), y: r1(box(fig).top + box(fig).height / 2 - off) } : null,
    held: k ? (k.part ? k.part.key : `card ${k.held} by its ${k.edge}`) : null,
    line: Boolean(document.querySelector('#home-content .stage-load-note')),
    tip: t ? { pinned: t.pinned, key: t.key, at: r1(box(t.el).top - off), bottomAt: r1(box(t.el).bottom - off),
               onFigure: Boolean(fig) && t.anchor === fig } : null,
  };
}, [NOV, NOV_FIG]);

async function footPhone(browser, cfg, say) {
  say.head(`\n${cfg.file}: a 390 × 844 phone near the foot of the page, Q4 2026, as the page is drawn shorter under the reader`);
  const ctx = await newContext(browser, PHONE);
  const g = gates(true);
  const { page, errors } = await openPage(ctx, cfg, g, SMALL);
  try {
    const asked = await booted(page, g, SMALL);
    const cdp = await ctx.newCDPSession(page);
    // The older rows' read fails: the line comes over the cards.
    g.come.open();
    const came = await drawnAfter(page, true, false, { book: SMALL });
    // Touch drags up the screen, on its left edge, to the very foot of the
    // page: the screen goes as far down the window as it can, then the window
    // to its foot.
    for (let i = 0; i < 30; i++) {
      const s = await footOf(page);
      if (s.y >= s.max - 0.5 && s.vo >= s.room - 0.5) break;
      await drag(page, cdp, 20, 700, 150);
    }
    const s0 = await footOf(page);
    // Then back down the screen until the November row's top is 6 to 26 px
    // under the screen's: the screen goes up the window, which stays at its
    // foot.
    for (let i = 0; i < 20; i++) {
      const s = await footOf(page);
      if (s.rowAt === null || Math.abs(s.rowAt - 16) <= 10) break;
      if (s.rowAt < 16) await drag(page, cdp, 20, 300, 300 + Math.min(450, Math.round(16 - s.rowAt + 15)));
      else await drag(page, cdp, 20, 650, 650 - Math.min(450, Math.round(s.rowAt - 16 + 15)));
    }
    const s1 = await footOf(page);
    // A real tap on the row's Invoiced figure, where it stands on the screen.
    if (s1.fig) await page.touchscreen.tap(s1.fig.x, s1.fig.y);
    await page.waitForFunction(k => Boolean(_stageTip && _stageTip.pinned && _stageTip.key === k), NOV_FIG, { timeout: 4000 }).catch(() => {});
    await scrollRest(page);
    const s2 = await footOf(page);
    // In place: the window at its foot, the screen up it with room to go
    // down, and at its top the November row, the part the page holds.
    const inPlace = s => s.y >= s.max - 0.5 && s.room - s.vo >= 20 && s.rowAt !== null && s.rowAt >= 0 && s.rowAt <= 40
      && s.held === 'row ' + NOV;
    const there = inPlace(s1) && inPlace(s2) && s2.line;
    // The try again lands with every row: the line goes, and the cards'
    // notes on the entries that could not load.
    const { tried, went } = await tryLanded(page, g, SMALL);
    const s3 = await footOf(page);
    const shorter = s3.max < s2.y;
    say.ok('(control) scrolled with touch drags to the very foot of the page, then back down the screen until Invoiced vs Cost\'s '
      + 'November row is at its top: the window at its foot, the screen part way up it, the row the part of the card the page '
      + 'holds; the try again landing draws the page shorter by more than the window was from its foot',
      asked && came && there && tried && went && shorter,
      `older rows asked for: ${asked}; the line came: ${came}; at the foot: the window at ${s0.y} of ${s0.max}, the screen `
      + `${s0.vo} px down it of ${s0.room}; in place: ${there} (the window at ${s2.y} of ${s2.max}, the screen ${s2.vo} px down it, `
      + `the row at ${s2.rowAt} on it, held: ${s2.held}); the try asked for: ${tried}, landed: ${went}; the window's foot `
      + `${s2.max} → ${s3.max}`);
    say.ok('  the November row stays within 1 px on the screen as the try again lands, the browser pulling the window up to the '
      + 'new foot and moving the screen down within it',
      there && went && shorter && near(s3.rowAt, s2.rowAt, 1),
      `the row ${moved(s2.rowAt, s3.rowAt)}; the window ${s2.y} → ${s3.y} (its foot ${s2.max} → ${s3.max}), the screen `
      + `${s2.vo} → ${s3.vo} px down it`);
    say.ok('  a breakdown pinned open on the row\'s Invoiced figure by a real tap stays open through the draw, on its figure, '
      + 'within 2 px of where it was on the screen: neither the browser\'s scroll to the new foot nor the page\'s own closes it',
      there && went && shorter && pinnedOn(s2.tip, NOV_FIG) && pinnedOn(s3.tip, NOV_FIG) && near(s3.tip.at, s2.tip.at),
      `tapped at ${s1.fig ? `${s1.fig.x},${s1.fig.y}` : 'nothing: no figure'}: ${tipText(s2.tip)}; the try landed: ${tipText(s3.tip)}`);
    // The reader's own scroll, with the mouse wheel — no touch, which closes
    // a pinned breakdown by itself — away from the breakdown (pinned again
    // first if it closed): up, past the top of the window, so that the
    // window scrolls.
    if (!pinnedOn(s3.tip, NOV_FIG) && s3.fig) {
      await page.touchscreen.tap(s3.fig.x, s3.fig.y);
      await page.waitForFunction(k => Boolean(_stageTip && _stageTip.pinned && _stageTip.key === k), NOV_FIG, { timeout: 4000 }).catch(() => {});
      await scrollRest(page);
    }
    const s4 = await footOf(page);
    const awayY = Math.round(s4.tip && s4.tip.bottomAt < s4.vh - 60 ? (s4.tip.bottomAt + s4.vh) / 2 : s4.vh / 2);
    await page.mouse.move(20, awayY);
    await page.mouse.wheel(0, -Math.round(s4.vo + 80));
    const closed = await page.waitForFunction(() => !_stageTip && !document.querySelector('.stage-tip'), null, { timeout: 3000 })
      .then(() => true, () => false);
    await scrollRest(page);
    const s5 = await footOf(page);
    say.ok('  (control) the reader\'s own scroll afterwards closes it',
      pinnedOn(s4.tip, NOV_FIG) && s5.y < s4.y && closed,
      `${tipText(s4.tip)}; the wheel up at 20,${awayY}: the window ${s4.y} → ${s5.y}, the screen ${s4.vo} → ${s5.vo} px down it; `
      + `breakdown ${closed ? 'closed' : 'still open'}`);
    say.ok('  with no page errors (control)', !errors.length, errors.join(' | '));
  } finally {
    g.free();
    await ctx.close();
  }
}

// ── The very foot of the page, the page drawn shorter under a breakdown ────
// The smaller book, shown as Q4 2026. On a desktop screen 1150 px tall, at
// the very foot of the page, Invoiced vs Cost's November row is on the
// screen. The try again takes away the line over the cards and the cards'
// notes on the entries that could not load; below the row, Invoiced vs
// Cost's own note goes and the Activity Log gains the older entry, about as
// tall (29 px each). So the page is drawn shorter above the row by about all
// it is drawn shorter, more than the window was from its foot: the browser
// pulls the window up to the new foot as the write is laid out, that alone
// keeps the row where it stood on the screen, and the page's keep scrolls by
// nothing.
// `phone`: a 390 × 844 phone at the very foot, the screen at the bottom of
// the window, so that it cannot move down the window as the window is pulled
// up. What comes under the cards (Upcoming Deadlines, Top Cost Codes) is
// hidden here, so that the screen there shows Invoiced vs Cost's rows. Here
// Invoiced vs Cost's note (41 px) is taller than the Activity Log's new row
// (29 px), so the page lost less above the card's head than the window is
// pulled up: the head goes down the screen by the difference (11 px), and
// the keep's scroll after it, down, is more than the window at its new foot
// can go.
const HIDE_WIDGETS = '#home-content .home-widgets-row { display: none !important; }';
async function footPinned(browser, cfg, say, phone) {
  say.head(`\n${cfg.file}: ${phone ? 'a 390 × 844 phone, the screen at the bottom of the window,' : '1400 × 1150,'} at the very foot of `
    + 'the page, Q4 2026, a breakdown pinned open as the page is drawn shorter');
  const ctx = await newContext(browser, phone ? PHONE : DESK_TALL);
  const g = gates(true);
  const { page, errors } = await openPage(ctx, cfg, g, SMALL);
  try {
    const asked = await booted(page, g, SMALL);
    if (phone) await page.addStyleTag({ content: HIDE_WIDGETS });
    const cdp = phone ? await ctx.newCDPSession(page) : null;
    // The older rows' read fails: the line comes over the cards.
    g.come.open();
    const came = await drawnAfter(page, true, false, { book: SMALL });
    // To the very foot of the page: with the mouse wheel over the middle of
    // the screen, or on the phone with touch drags up the screen's left
    // edge, the screen going as far down the window as it can, then the
    // window to its foot.
    if (phone) {
      for (let i = 0; i < 30; i++) {
        const s = await footOf(page);
        if (s.y >= s.max - 0.5 && s.vo >= s.room - 0.5) break;
        await drag(page, cdp, 20, 700, 150);
      }
    } else {
      await page.mouse.move(700, 575);
      for (let i = 0; i < 6; i++) {
        const s = await footOf(page);
        if (s.y >= s.max) break;
        await page.mouse.wheel(0, Math.round(s.max - s.y + 200));
        await scrollRest(page);
      }
    }
    const s0 = await footOf(page);
    // A real click, or tap, on the row's Invoiced figure, where it stands;
    // the mouse then moved to the screen's left edge, off every figure.
    const pin = async s => {
      if (!s.fig) return;
      if (phone) await page.touchscreen.tap(s.fig.x, s.fig.y);
      else await page.mouse.click(s.fig.x, s.fig.y);
      await page.waitForFunction(k => Boolean(_stageTip && _stageTip.pinned && _stageTip.key === k), NOV_FIG, { timeout: 4000 }).catch(() => {});
      if (!phone) await page.mouse.move(2, Math.round(s.vh / 2));
      await scrollRest(page);
    };
    await pin(s0);
    const s1 = await footOf(page);
    // In place: the window at its foot, on the phone the screen at the
    // bottom of the window, the figure on the screen and below the bars, the
    // line over the cards.
    const atFoot = s => s.y >= s.max - 0.5 && (!phone || s.vo >= s.room - 0.5);
    const there = atFoot(s1) && s1.figAt !== null && s1.figAt >= Math.max(0, s1.bars - s1.vo) && s1.figAt <= s1.vh - 40 && s1.line;
    // Each scroll event at the document from here on: where the window
    // stood, and the page's mark of its own scroll (_homeScrolledTo) as the
    // event came — read on the window, which the event reaches first.
    await page.evaluate(() => {
      window.__scrolls = [];
      window.addEventListener('scroll', e => {
        if (e.target === document) window.__scrolls.push(`${Math.round(scrollY * 10) / 10} (marked ${_homeScrolledTo})`);
      }, true);
    });
    // The try again lands with every row: the line goes, and the cards'
    // notes on the entries that could not load.
    const { tried, went } = await tryLanded(page, g, SMALL);
    const s2 = await footOf(page);
    const scrolls = await page.evaluate(() => window.__scrolls.splice(0));
    // Drawn shorter by more than the window was from its foot: the browser
    // pulls the window up to the new foot, on the phone the screen at the
    // bottom of it still.
    const pulled = s2.max < s1.y && s2.y < s1.y && atFoot(s2);
    const where = `the window at ${s1.y} of ${s1.max}${phone ? `, the screen ${s1.vo} px down it of ${s1.room}` : ''}, the bars' foot at `
      + `${s1.bars}; ${NOV_FIG} at ${s1.figAt} on the screen; held: ${s1.held}`;
    say.ok(`(control) scrolled ${phone ? 'with touch drags' : 'with the mouse wheel'} to the very foot of the page${phone ? ', the screen at the bottom of the window' : ''}, `
      + `a breakdown pinned open by a real ${phone ? 'tap' : 'click'} on Invoiced vs Cost's November Invoiced figure, on the screen; `
      + 'the try again landing draws the page shorter by more than the window was from its foot, so the browser pulls the window '
      + `up to the new foot${phone ? ', the screen at the bottom of the window still' : ''}`,
      asked && came && there && pinnedOn(s1.tip, NOV_FIG) && tried && went && pulled,
      `older rows asked for: ${asked}; the line came: ${came}; in place: ${there} (${where}); ${phone ? 'tapped' : 'clicked'} at `
      + `${s0.fig ? `${s0.fig.x},${s0.fig.y}` : 'nothing: no figure'}: ${tipText(s1.tip)}; the try asked for: ${tried}, landed: ${went}; `
      + `the window ${s1.y} → ${s2.y}, its foot ${s1.max} → ${s2.max}${phone ? `, the screen ${s1.vo} → ${s2.vo} px down it` : ''}; `
      + `${NOV_FIG} ${moved(s1.figAt, s2.figAt)}`);
    if (phone) {
      say.ok('  the breakdown stays open through the draw, on its figure, moved with it — within 2 px of where it stood from the '
        + 'figure — though the keep could not scroll the window down after the card: the browser\'s pull of the window, made as '
        + 'the page draws, is the page\'s own scroll, not the reader\'s',
        there && went && pulled && pinnedOn(s1.tip, NOV_FIG) && pinnedOn(s2.tip, NOV_FIG)
        && near(s2.tip.at - s2.figAt, s1.tip.at - s1.figAt),
        `${tipText(s1.tip)}; the try landed: ${tipText(s2.tip)}; ${NOV_FIG} ${moved(s1.figAt, s2.figAt)}; `
        + `scroll events at the document: ${scrolls.join(', ') || 'none'}`);
    } else {
      say.ok('  (control) the figure stays within 2 px on the screen: the browser\'s pull of the window keeps it, and the page\'s '
        + 'keep scrolls by nothing more',
        there && went && pulled && near(s2.figAt, s1.figAt),
        `${NOV_FIG} ${moved(s1.figAt, s2.figAt)}; the window ${s1.y} → ${s2.y}`);
      say.ok('  the breakdown stays open through the draw, on its figure, within 2 px of where it was on the screen: the browser\'s '
        + 'pull of the window to the new foot, made as the page draws, is the page\'s own scroll, not the reader\'s',
        there && went && pulled && pinnedOn(s1.tip, NOV_FIG) && pinnedOn(s2.tip, NOV_FIG) && near(s2.tip.at, s1.tip.at),
        `${tipText(s1.tip)}; the try landed: ${tipText(s2.tip)}; scroll events at the document: ${scrolls.join(', ') || 'none'}`);
    }
    // The reader's own scroll, with the mouse wheel — on the phone no touch,
    // which closes a pinned breakdown by itself — at the screen's left edge,
    // below the breakdown (pinned again first if it closed): up, past the
    // top of the window on the phone, so that the window scrolls.
    if (!pinnedOn(s2.tip, NOV_FIG)) await pin(s2);
    const s3 = await footOf(page);
    const awayY = Math.round(s3.tip && s3.tip.bottomAt < s3.vh - 60 ? (s3.tip.bottomAt + s3.vh) / 2 : s3.vh / 2);
    await page.mouse.move(4, awayY);
    await page.mouse.wheel(0, -Math.round(s3.vo + 300));
    const closed = await page.waitForFunction(() => !_stageTip && !document.querySelector('.stage-tip'), null, { timeout: 3000 })
      .then(() => true, () => false);
    await scrollRest(page);
    const s4 = await footOf(page);
    const after = await page.evaluate(() => window.__scrolls.splice(0));
    say.ok('  (control) the reader\'s own scroll afterwards, with the mouse wheel, closes it',
      pinnedOn(s3.tip, NOV_FIG) && s4.y < s3.y && closed,
      `${tipText(s3.tip)}; the wheel up at 4,${awayY}: the window ${s3.y} → ${s4.y}${phone ? `, the screen ${s3.vo} → ${s4.vo} px down it` : ''}; `
      + `breakdown ${closed ? 'closed' : 'still open'}; scroll events at the document: ${after.join(', ') || 'none'}`);
    say.ok('  with no page errors (control)', !errors.length, errors.join(' | '));
  } finally {
    g.free();
    await ctx.close();
  }
}

(async () => {
  const browser = await chromium.launch(fs.existsSync(CHROME) ? { executablePath: CHROME } : {});
  try {
    const only  = (process.env.KEEP_ONLY || '').split(',').filter(Boolean);
    const divs  = only.filter(x => PAGES.some(c => c.division === x));
    const names = only.filter(x => !divs.includes(x));
    const jobs = [];
    for (const cfg of PAGES) {
      if (divs.length && !divs.includes(cfg.division)) continue;
      const add = (name, fn) => { if (!names.length || names.includes(name)) jobs.push(fn); };
      add('band',    say => underBars(browser, cfg, say, false));
      add('control', say => underBars(browser, cfg, say, true));
      add('phone',   say => phoneAbove(browser, cfg, say));
      add('grow',    say => cardAbove(browser, cfg, say, false));
      add('grow-phone', say => cardAbove(browser, cfg, say, true));
      add('foot',    say => pageFoot(browser, cfg, say));
      add('foot-phone', say => footPhone(browser, cfg, say));
      add('foot-pin', say => footPinned(browser, cfg, say, false));
      add('foot-pin-phone', say => footPinned(browser, cfg, say, true));
    }
    // Three side by side: each waits on the page's own two-second timers.
    const says = jobs.map(() => reporter());
    let next = 0;
    const lane = async () => {
      while (next < jobs.length) {
        const i = next++;
        try { await jobs[i](says[i]); }
        catch (e) { says[i].ok('the scenario ran to the end', false, e.message); }
      }
    };
    await Promise.all([lane(), lane(), lane()]);
    says.forEach(flush);
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
