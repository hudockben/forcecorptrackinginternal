#!/usr/bin/env node
'use strict';
/**
 * The Home tab's period pickers on Jobs by Stage & Year, in a real browser.
 *
 * Run: node scripts/test-home-stage-period-browser.js
 *      (skips cleanly when playwright is not installed: npm i --no-save playwright)
 *
 * The three stage cards (Completed by the day a job finished, In Progress by
 * the day it started, Awarded by the day it is set to start) can be narrowed
 * to one year, then to a quarter or a month of it, with two pickers on the
 * section heading. A job is in the period when the date its own stage reads
 * falls in it, and it counts whole there, as it does in its year; with a year
 * chosen the rows go month by month. A job filed under a year by hand with
 * Set years has no month: a whole year shows it in a "month not set" row, a
 * quarter or a month leaves it out and says so. A job with no date at all is
 * only in the every-year view. Turf (tracker.html) and Paving (paving.html)
 * run the same code, so both are checked, on a book of jobs finishing and
 * starting in several months of 2024 to 2027, either side of a New Year:
 *
 *   - the pickers sit on the heading, on "All years"; the second appears only
 *     once a year is chosen;
 *   - a year: rows by month, newest first ("Mar 2026"), a Month column, each
 *     card counting "by month finished / started / set to start", the Jobs
 *     tile naming the period; the month rows add up to the year's totals, and
 *     those are the year's row under All years;
 *   - a quarter, a month: only the jobs whose stage date falls in it, the
 *     hand-filed job left out with a note, an empty stage saying so; changing
 *     the year keeps the quarter or month, so it can be compared year on year;
 *   - each stage reads its own date (a job started in November and finished
 *     in March is March's in Completed), and a job counts whole in its month;
 *   - a month figure's breakdown, on hover or tap, lists exactly that month's
 *     jobs and adds up, headed with the month; Set years is offered on a year
 *     row and on the totals of every year or of one whole year, not on a month;
 *   - the choice survives a reload and a poll's redraw, and is kept per page:
 *     Turf's does not move Paving's, nor Paving's Turf's;
 *   - back on All years, the section is exactly as it was.
 *
 * Checks marked (control) pass on the code before the pickers too: they show
 * the book reads there as the rest of the checks expect.
 *
 * Harness (see test-home-stage-breakdown-browser.js): served over HTTP, every
 * API stubbed, and fct_division must match the page or it bounces to
 * divisions.html.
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
// One bid line a job, quantity 1, so a figure is the plain sum of its jobs'.
const line = bid => [{ id: 'b1', cost_code: '100', sub_code: 'Turf', quantity: 1, unit_cost: bid, unit: 'LS',
  change_orders: [] }];
const job = (id, name, status, contract, bid, o = {}) => ({
  id, 'project-name': name, status, 'contract-value': contract ? String(contract) : '',
  'start-date': o.start || '', 'end-date': o.end || '', 'home-year': o.homeYear || '', bidItems: line(bid),
});
const PROJECTS = [
  // Completed: the day it finished — Projected Completion, else Start Date,
  // else its last daily entry.
  job('c1',  'Peters Twp Field',   'Complete', 1100000, 850000, { start: '2025-11-10', end: '2026-03-20' }),
  job('c2',  'Hempfield Baseball', 'Complete',  640000, 500000, { end: '2026-03-05' }),
  job('c3',  'No Contract Job',    'Complete',       0, 100000, { end: '2026-03-25' }),
  job('c4',  'New Year Field',     'Complete',  300000, 240000, { end: '2026-01-02' }),   // an entry in Dec 2025
  job('c5',  'Year-End Field',     'Complete',  410000, 330000, { end: '2025-12-30' }),
  job('c6',  'Seneca Valley',      'Substantially Complete', 700000, 500000, { end: '2026-05-14' }),
  job('c7',  'Norwin Soccer',      'Complete',  520000, 400000, { start: '2026-05-01', end: '2026-07-15' }),
  job('c8',  'Entry-Dated Field',  'Complete',  250000, 200000),                          // last entry Aug 3 2026
  // Its own dates say June 2024; the office filed it under 2026 with Set years.
  job('c9',  'Hand-Filed Field',   'Complete',  360000, 300000, { end: '2024-06-10', homeYear: '2026' }),
  job('c10', 'Dateless Field',     'Complete',  150000, 120000),                          // no dates, no entries
  job('c11', 'Spring 2025 Field',  'Complete',  480000, 380000, { end: '2025-02-14' }),
  job('c12', 'Archive Field',      'Complete',  200000, 160000, { end: '2024-10-01' }),
  // In Progress: the day it started — Start Date, else Projected Completion,
  // else its first daily entry.
  job('ip1', 'Franklin Regional',  'In Progress', 2150000, 1500000, { start: '2026-02-09', end: '2026-12-15' }),
  job('ip2', 'Latrobe Multi',      'In Progress',  900000,  700000, { start: '2025-12-29', end: '2026-06-30' }),
  job('ip3', 'Greensburg Track',   'In Progress',  600000,  450000),                      // first entry Jan 5 2026
  job('ip4', 'Undated Rebuild',    'In Progress',  300000,  250000),
  // Awarded: the day it is set to start — Start Date, else Projected Completion.
  job('aw1', 'Moon Township',      'Awarded', 1200000, 900000, { start: '2026-04-20' }),
  job('aw2', 'Plum Borough',       'Awarded',  450000, 350000, { end: '2026-10-01' }),
  job('aw3', 'Mt Lebanon',         'Awarded',  596600, 450000, { start: '2027-03-15', end: '2027-07-01' }),
  job('aw4', 'Undated Award',      'Awarded',  250000, 200000),
  // In no stage: their March dates must not reach March.
  job('bid1',  'Bidding Job', 'Bidding', 500000, 400000, { start: '2026-03-10' }),
  job('hold1', 'On Hold Job', 'On Hold', 800000, 600000, { start: '2026-03-02', end: '2026-03-30' }),
];
const ROWS = [
  ['c1', '2025-11-12', 400000], ['c1', '2026-03-18', 420000],
  ['c2', '2026-02-20', 260000], ['c2', '2026-03-04', 230000],
  ['c3', '2026-03-24', 95000],
  ['c4', '2025-12-15', 120000], ['c4', '2026-01-02', 110000],
  ['c5', '2025-12-29', 300000],
  ['c6', '2026-04-02', 300000], ['c6', '2026-05-12', 150000],
  ['c7', '2026-06-10', 380000],
  ['c8', '2026-06-01', 90000],  ['c8', '2026-08-03', 95000],
  ['c9', '2024-06-01', 280000],
  ['c11', '2025-02-10', 360000],
  ['c12', '2024-09-20', 150000],
  ['ip1', '2026-02-10', 200000], ['ip1', '2026-06-02', 150000],
  ['ip2', '2025-12-30', 100000], ['ip2', '2026-01-15', 50000],
  ['ip3', '2026-01-05', 40000],  ['ip3', '2026-04-10', 60000],
  ['hold1', '2026-03-03', 20000],
].map(([pid, date, cost], i) => ({ id: 'r' + i, _projectId: pid, date, cost_code: '100', sub_code: 'Turf',
  total_cost: String(cost), labor_hours: '8', rate: '30', quantity: '1' }));

const JOB  = Object.fromEntries(PROJECTS.map(p => [p.id, p]));
const NAME = id => JOB[id]['project-name'];
const contractOf = id => Number(JOB[id]['contract-value'] || 0);
const bidOf      = id => JOB[id].bidItems[0].unit_cost;
const actualOf   = id => ROWS.filter(r => r._projectId === id).reduce((s, r) => s + Number(r.total_cost), 0);
const sumOf = (ids, f) => ids.reduce((s, id) => s + f(id), 0);
// The date each job counts by, as its breakdown's "Counted by" column says it.
const BASIS = {
  c1: 'Projected Completion 03/20/2026', c2: 'Projected Completion 03/05/2026', c3: 'Projected Completion 03/25/2026',
  c4: 'Projected Completion 01/02/2026', c6: 'Projected Completion 05/14/2026', c7: 'Projected Completion 07/15/2026',
  c8: 'last daily entry 08/03/2026',     c9: 'year set by hand',
  ip1: 'Start Date 02/09/2026', ip3: 'first daily entry 01/05/2026',
  aw1: 'Start Date 04/20/2026', aw2: 'Projected Completion 10/01/2026',
};

// ── What each period should show ────────────────────────────────────────────
// Per stage, its rows top to bottom as [row key, label, the jobs in it];
// [] is a stage with nothing in the period.
const V_ALL = {
  done: [['2026', '2026', ['c1', 'c2', 'c3', 'c4', 'c6', 'c7', 'c8', 'c9']], ['2025', '2025', ['c5', 'c11']],
         ['2024', '2024', ['c12']], ['', 'No date', ['c10']]],
  ip:   [['2026', '2026', ['ip1', 'ip3']], ['2025', '2025', ['ip2']], ['', 'No date', ['ip4']]],
  aw:   [['2027', '2027', ['aw3']], ['2026', '2026', ['aw1', 'aw2']], ['', 'No date', ['aw4']]],
};
const V_2026 = {
  done: [['2026-08', 'Aug 2026', ['c8']], ['2026-07', 'Jul 2026', ['c7']], ['2026-05', 'May 2026', ['c6']],
         ['2026-03', 'Mar 2026', ['c1', 'c2', 'c3']], ['2026-01', 'Jan 2026', ['c4']],
         ['2026-?', '2026, month not set', ['c9']]],
  ip:   [['2026-02', 'Feb 2026', ['ip1']], ['2026-01', 'Jan 2026', ['ip3']]],
  aw:   [['2026-10', 'Oct 2026', ['aw2']], ['2026-04', 'Apr 2026', ['aw1']]],
};
const V_Q1_2026 = {
  done: [['2026-03', 'Mar 2026', ['c1', 'c2', 'c3']], ['2026-01', 'Jan 2026', ['c4']]],
  ip:   [['2026-02', 'Feb 2026', ['ip1']], ['2026-01', 'Jan 2026', ['ip3']]],
  aw:   [],
};
const V_MAR_2026 = { done: [['2026-03', 'Mar 2026', ['c1', 'c2', 'c3']]], ip: [], aw: [] };
const V_Q2_2026  = { done: [['2026-05', 'May 2026', ['c6']]], ip: [], aw: [['2026-04', 'Apr 2026', ['aw1']]] };
const V_Q2_2025  = { done: [], ip: [], aw: [] };
const V_DEC_2025 = { done: [['2025-12', 'Dec 2025', ['c5']]], ip: [['2025-12', 'Dec 2025', ['ip2']]], aw: [] };
const V_DEC_2026 = { done: [], ip: [], aw: [] };
const V_JAN_2026 = { done: [['2026-01', 'Jan 2026', ['c4']]], ip: [['2026-01', 'Jan 2026', ['ip3']]], aw: [] };
const V_2025 = { done: [['2025-12', 'Dec 2025', ['c5']], ['2025-02', 'Feb 2025', ['c11']]],
                 ip: [['2025-12', 'Dec 2025', ['ip2']]], aw: [] };
const V_2024 = { done: [['2024-10', 'Oct 2024', ['c12']]], ip: [], aw: [] };

const STAGES     = ['done', 'ip', 'aw'];
const STAGE_NAME = { done: 'Completed', ip: 'In Progress', aw: 'Awarded' };
const BY_YEAR    = { done: 'by year finished', ip: 'by year started', aw: 'by scheduled start' };
const BY_MONTH   = { done: 'by month finished', ip: 'by month started', aw: 'by month set to start' };
const NONE_IN    = { done: n => `No job finished in ${n}.`, ip: n => `No job in progress started in ${n}.`,
                     aw: n => `No awarded job is set to start in ${n}.` };
// The figures a row and the totals carry, by stage (Awarded has no spend).
const SUMMED     = { done: ['jobs', 'contract', 'bid', 'actual', 'profit'],
                     ip:   ['jobs', 'contract', 'bid', 'actual', 'profit'],
                     aw:   ['jobs', 'contract', 'bid', 'profit'] };
const PART_VALUES = ['', 'Q1', 'Q2', 'Q3', 'Q4', '01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11', '12'];

const money = s => {
  const t = String(s == null ? '' : s).replace(/[^0-9.\-]/g, '');
  return t === '' || t === '-' ? null : parseFloat(t);
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const labelsOf = (v, st) => (v[st] ? v[st].rows.map(r => r.label) : null);

// ── The page ────────────────────────────────────────────────────────────────
async function openPage(ctx, cfg) {
  const page = await ctx.newPage();
  const errors = [];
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
      for (const pr of PROJECTS) if (keys.includes(cfg.project + pr.id)) values[cfg.project + pr.id] = JSON.parse(JSON.stringify(pr));
      if (keys.includes(cfg.lists)) values[cfg.lists] = { equipment: [], employees: [], suppliers: [] };
      return json({ values });
    }
    if (p === '/api/data/' + cfg.index) return json({ value: PROJECTS.map(pr => pr.id) });
    if (m === 'PUT' && p.startsWith('/api/data/')) return json({ ok: true });
    if (p.startsWith('/api/data/')) return json({ value: null });
    return json({});
  });
  await page.goto((await BASE) + '/' + cfg.file);
  await ready(page, true);
  return { page, errors };
}

// Every job and every daily row in. `redraw`: draw once more, wherever the
// background backfill got to; without it, the page's own draw is what shows.
async function ready(page, redraw) {
  await page.waitForFunction(({ n, r }) => typeof projectsList !== 'undefined' && projectsList.length === n
    && getAllDailyRows().length === r, { n: PROJECTS.length, r: ROWS.length }, { timeout: 20000 });
  if (redraw) await page.evaluate(() => { activeTab = 'home'; renderHomeTab(); });
  await page.waitForSelector('#home-content .stage-card');
}

const SEL = {
  year: '#home-content .stage-period select[aria-label="Period: year"]',
  part: '#home-content .stage-period select[aria-label="Period: part of the year"]',
};
// Chooses from a period picker as a person would, on the visible select.
// False, at once, when the picker is not there to choose from.
async function pick(page, which, value) {
  await page.keyboard.press('Escape');   // nothing pinned open over the heading
  await page.mouse.move(5, 5);
  const sel = page.locator(SEL[which]);
  if ((await sel.count()) !== 1 || !(await sel.isVisible())) return false;
  try { await sel.selectOption({ value }, { timeout: 5000 }); } catch { return false; }
  return (await page.locator(SEL[which]).inputValue({ timeout: 2000 }).catch(() => null)) === value;
}

// Each stage card as drawn: its basis, first column, empty line, note, tiles
// and rows (each row's key from its figures' data-sb, its cells by figure).
const readView = page => page.evaluate(sel => {
  const tx = e => (e ? e.textContent.replace(/\s+/g, ' ').trim() : null);
  const KEY = { Completed: 'done', 'In Progress': 'ip', Awarded: 'aw' };
  const out = {};
  for (const card of document.querySelectorAll('#home-content .stage-card')) {
    const k = KEY[tx(card.querySelector('.stage-name'))];
    if (!k) continue;
    const tiles = {};
    for (const t of card.querySelectorAll('.stage-strip [data-sb]')) {
      tiles[t.dataset.sb.split('|')[2]] = { value: tx(t.querySelector('.home-metric-value')),
                                            sub: tx(t.querySelector('.home-metric-sub')) };
    }
    const rows = [...card.querySelectorAll('.stage-table tbody tr')].map(tr => {
      const cells = {};
      let key = null;
      for (const td of tr.querySelectorAll('td[data-sb]')) {
        const [, row, f] = td.dataset.sb.split('|');
        key = row;
        cells[f] = tx(td);
      }
      return { key, label: cells.year, cls: tr.className, cells };
    });
    out[k] = { basis: tx(card.querySelector('.stage-basis')), head: tx(card.querySelector('.stage-table thead th')),
               empty: tx(card.querySelector('.stage-empty')), note: tx(card.querySelector('.stage-note')), tiles, rows };
  }
  const y = document.querySelector(sel.year), p = document.querySelector(sel.part);
  out.pickers = { year: y ? y.value : null, part: p ? p.value : null };
  return out;
}, SEL);

// The section as markup: its heading (pickers and all) and its three cards.
const sectionHTML = page => page.evaluate(() => {
  const stack = document.querySelector('#home-content .stage-stack');
  const head  = stack && stack.previousElementSibling;
  return { head: head ? head.outerHTML : '', stack: stack ? stack.outerHTML : '' };
});

// The breakdown on screen: its head, figure, how-to line, Set years button,
// and each job row (its name, the notes under it, its cells by column head).
const readTip = page => page.evaluate(() => {
  const t = document.querySelector('.stage-tip');
  if (!t) return null;
  const tx = e => (e ? e.textContent.replace(/\s+/g, ' ').trim() : '');
  const heads = [...t.querySelectorAll('thead th')].map(tx);
  const rows = [...t.querySelectorAll('tbody tr')].map(tr => {
    const tds = [...tr.children];
    const cells = {};
    heads.forEach((h, i) => { if (i) cells[h] = tx(tds[i]); });
    return { name: [...tds[0].childNodes].filter(n => n.nodeType === 3).map(n => n.nodeValue).join('').trim(),
             subs: [...tds[0].querySelectorAll('.stage-tip-sub')].map(tx), cells,
             hl: tds.filter(td => td.classList.contains('hl')).map(tx) };
  });
  const total = t.querySelector('tfoot td.hl');
  return { pinned: t.classList.contains('pinned'), head: tx(t.querySelector('.stage-tip-head span')),
           fig: tx(t.querySelector('.stage-tip-fig strong')), how: tx(t.querySelector('.stage-tip-how')),
           act: tx(t.querySelector('.stage-tip-act')), heads, rows, total: total ? tx(total) : null,
           hl: [...t.querySelectorAll('tbody td.hl')].map(tx) };   // the figure's own column, a job a cell
});
const shownOf = (page, key) => page.evaluate(k => {
  const a = document.querySelector(`#home-content [data-sb="${k}"]`);
  return a ? (a.querySelector('.home-metric-value') || a).textContent.replace(/\s+/g, ' ').trim() : null;
}, key);
const tipNames = t => (t ? t.rows.map(r => r.name).sort() : null);

// A scroll closes the breakdown, and Playwright scrolls a figure into view
// before pointing at it, so a figure is centred first and that scroll's
// event let land (see test-home-stage-breakdown-browser.js). False, at once,
// when the figure is not drawn.
async function centre(page, key) {
  const found = await page.evaluate(k => {
    const el = document.querySelector(`#home-content [data-sb="${k}"]`);
    if (el) el.scrollIntoView({ block: 'center' });
    return Boolean(el);
  }, key);
  await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
  return found;
}
const fig = (page, key) => page.locator(`#home-content [data-sb="${key}"]`);
const hoverFig = async (page, key) => (await centre(page, key)) && (await fig(page, key).hover({ timeout: 5000 }), true);
const clickFig = async (page, key) => (await centre(page, key)) && (await fig(page, key).click({ timeout: 5000 }), true);
const closeTip = async page => { await page.keyboard.press('Escape'); await page.mouse.move(5, 5); };

// What is wrong with a period's view, or [] when it shows what it should:
// each card's rows (labels, in order), each row's job count and its
// contract, bid budget and actual cost against its jobs', and for a stage
// with nothing in the period the line saying so. `name` is the period's
// name ("Q1 2026"); null for every year, where rows are years.
function viewProblems(v, want, name) {
  const bad = [];
  const monthly = name !== null;
  for (const st of STAGES) {
    const card = v[st], rows = want[st];
    if (!card) { bad.push(`${st}: no card`); continue; }
    if (card.basis !== (monthly ? BY_MONTH : BY_YEAR)[st]) bad.push(`${st}: counted "${card.basis}"`);
    if (!rows.length) {
      if (card.empty !== NONE_IN[st](name)) {
        bad.push(`${st}: "${card.empty || card.rows.map(r => r.label).join(', ')}", want "${NONE_IN[st](name)}"`);
      }
      continue;
    }
    const got = card.rows.map(r => r.label);
    if (!same(got, rows.map(r => r[1]))) { bad.push(`${st}: rows [${got.join(', ')}]`); continue; }
    if (card.head !== (monthly ? 'Month' : 'Year')) bad.push(`${st}: first column "${card.head}"`);
    const ids = rows.flatMap(r => r[2]);
    if (money((card.tiles.jobs || {}).value) !== ids.length) bad.push(`${st}: Jobs tile ${(card.tiles.jobs || {}).value}`);
    if (monthly && (card.tiles.jobs || {}).sub !== name) bad.push(`${st}: Jobs tile says "${(card.tiles.jobs || {}).sub}"`);
    rows.forEach(([key, label, jobIds], i) => {
      const r = card.rows[i];
      if (r.key !== key) bad.push(`${st} ${label}: row key "${r.key}"`);
      const exp = { jobs: jobIds.length, contract: sumOf(jobIds, contractOf), bid: sumOf(jobIds, bidOf) };
      if (st !== 'aw') exp.actual = sumOf(jobIds, actualOf);
      for (const f in exp) if (money(r.cells[f]) !== exp[f]) bad.push(`${st} ${label} ${f}: ${r.cells[f]}, want ${exp[f]}`);
    });
  }
  return bad;
}

// Opens each figure's breakdown, pinned, and checks it shows the figure and
// that its job rows add up to it — to the dollar a row, each being rounded on
// its own. A Jobs figure, or a row's label cell, lists exactly that many jobs.
async function figureProblems(page, keys) {
  const bad = [];
  for (const key of keys) {
    if (!(await clickFig(page, key))) { bad.push(`${key}: not drawn`); continue; }
    const t = await readTip(page);
    const shown = await shownOf(page, key);
    await closeTip(page);
    if (!t || !t.pinned) { bad.push(`${key}: did not open`); continue; }
    const f = key.split('|')[2];
    if (f === 'year' || f === 'jobs') {
      if (money(t.fig) !== t.rows.length || (f === 'jobs' && money(shown) !== t.rows.length)) {
        bad.push(`${key}: ${t.rows.length} jobs listed for ${t.fig} / ${shown}`);
      }
    } else if (t.fig !== shown) {
      bad.push(`${key}: breakdown says ${t.fig}, figure says ${shown}`);
    } else if (['contract', 'bid', 'actual', 'variance', 'profit', 'gp'].includes(f)) {
      const vals = t.hl.map(money).filter(x => x !== null);
      const sum  = vals.reduce((s, x) => s + x, 0);
      const want = money(shown);
      if (want !== null && Math.abs(sum - want) > vals.length) bad.push(`${key}: rows sum to ${sum}, figure ${want}`);
      if (t.rows.length > 1 && t.total !== null && t.total !== shown) bad.push(`${key}: total row ${t.total} ≠ ${shown}`);
    }
  }
  return bad;
}
const keysIn = page => page.$$eval('#home-content [data-sb]', els => els.map(e => e.dataset.sb));
const rowOfKey = k => k.split('|')[1];

// ── One page, start to finish ──────────────────────────────────────────────
async function run(browser, cfg) {
  console.log(`\n${cfg.file}`);
  const ctx = await browser.newContext({ viewport: { width: 1500, height: 1000 } });
  const { page, errors } = await openPage(ctx, cfg);
  const thisYear = await page.evaluate(() => String(new Date().getFullYear()));

  // ── Every year: where the pickers start ──
  const all0  = await readView(page);
  const html0 = await sectionHTML(page);
  const allBad = viewProblems(all0, V_ALL, null);
  ok('(control) with every year, each card\'s rows are years, newest first, a job with no date last',
    !allBad.length, allBad.join(' | '));

  const pk = await page.evaluate(sel => {
    const s = document.querySelector(sel.year);
    if (!s) return null;
    const head = s.closest('.home-section-title');
    return { onHeading: Boolean(head) && /Jobs by Stage & Year/.test(head.textContent),
             visible: Boolean(s.offsetWidth && s.offsetHeight), value: s.value,
             label: s.selectedIndex >= 0 ? s.options[s.selectedIndex].textContent.trim() : '',
             years: [...s.options].map(o => o.value) };
  }, SEL);
  ok('the period pickers sit on the section heading, set to "All years"',
    pk && pk.onHeading && pk.visible && pk.value === '' && pk.label === 'All years', JSON.stringify(pk));
  const wantYears = [''].concat([...new Set(['2027', '2026', '2025', '2024', thisYear])].sort().reverse());
  ok('  the year list is every year a job counts in, and this one, newest first',
    pk && same(pk.years, wantYears), pk && pk.years.join(','));

  // Set years under every year, as before the pickers.
  await clickFig(page, 'done|2026|year');
  const yrTip = await readTip(page);
  await closeTip(page);
  await clickFig(page, 'done|*|jobs');
  const allTip = await readTip(page);
  await closeTip(page);
  ok('(control) under All years, Set years is offered on a year row and on the totals',
    yrTip && yrTip.head === 'Completed · 2026' && /Set years for these 8 jobs/.test(yrTip.act)
    && allTip && allTip.head === 'Completed · all years' && /Set years for these 12 jobs/.test(allTip.act),
    `${yrTip && yrTip.head}: "${yrTip && yrTip.act}" / ${allTip && allTip.head}: "${allTip && allTip.act}"`);

  // ── A year ──
  const partBefore = await page.locator(SEL.part).count();
  const got2026 = await pick(page, 'year', '2026');
  const v26 = await readView(page);
  const part = await page.evaluate(sel => {
    const s = document.querySelector(sel.part);
    return s && { visible: Boolean(s.offsetWidth && s.offsetHeight), value: s.value,
                  opts: [...s.options].map(o => [o.value, o.textContent.trim()]) };
  }, SEL);
  ok('the second picker, a part of the year, appears only once a year is chosen: on "Whole year", then the quarters and months',
    partBefore === 0 && got2026 && part && part.visible && part.value === ''
    && same(part.opts.map(o => o[0]), PART_VALUES) && part.opts[0][1] === 'Whole year'
    && part.opts[1][1].startsWith('Q1') && part.opts[5][1] === 'January' && part.opts[16][1] === 'December',
    `before: ${partBefore}, chose 2026: ${got2026}, ${JSON.stringify(part && part.opts.slice(0, 6))}`);
  ok('choosing 2026 turns each card\'s rows into months, newest first, labelled like "Mar 2026"',
    got2026 && STAGES.every(st => same(labelsOf(v26, st), V_2026[st].map(r => r[1]))),
    STAGES.map(st => `${st}: ${(labelsOf(v26, st) || []).join(', ')}`).join(' | '));
  ok('  the first column is headed Month, where it read Year',
    STAGES.every(st => all0[st].head === 'Year' && v26[st] && v26[st].head === 'Month'),
    STAGES.map(st => v26[st] && v26[st].head).join(', '));
  ok('  each card counts "by month finished", "by month started", "by month set to start"',
    STAGES.every(st => v26[st] && v26[st].basis === BY_MONTH[st]), STAGES.map(st => v26[st] && v26[st].basis).join(', '));
  ok('  each Jobs tile names the period: 2026',
    STAGES.every(st => v26[st] && v26[st].tiles.jobs && v26[st].tiles.jobs.sub === '2026'),
    STAGES.map(st => v26[st] && v26[st].tiles.jobs && v26[st].tiles.jobs.sub).join(', '));
  const lastDone = v26.done && v26.done.rows[v26.done.rows.length - 1];
  ok('  the job filed under 2026 by hand sits last, in a "2026, month not set" row',
    lastDone && lastDone.key === '2026-?' && lastDone.label === '2026, month not set' && /stage-yr-none/.test(lastDone.cls),
    JSON.stringify(lastDone));
  const v26Bad = viewProblems(v26, V_2026, '2026');
  ok('  each month row holds exactly its jobs, with their contract, bid budget and actual cost',
    !v26Bad.length, v26Bad.slice(0, 6).join(' | '));
  const sumBad = [], rowBad = [];
  for (const st of STAGES) {
    const c = v26[st], y = all0[st].rows.find(r => r.key === '2026');
    if (!c || !c.rows.length || !c.rows.every(r => /^2026-(\d\d|\?)$/.test(r.key))) {
      sumBad.push(`${st}: rows are not 2026's months`);
      rowBad.push(`${st}: rows are not 2026's months`);
      continue;
    }
    for (const f of SUMMED[st]) {
      const tile = money((c.tiles[f] || {}).value);
      const rows = c.rows.reduce((s, r) => s + (money(r.cells[f]) || 0), 0);
      if (tile === null || Math.abs(rows - tile) > c.rows.length) sumBad.push(`${st} ${f}: rows ${rows}, total ${tile}`);
      if (!y || tile !== money(y.cells[f])) rowBad.push(`${st} ${f}: ${tile} ≠ ${y && y.cells[f]}`);
    }
  }
  ok('  the month rows add up to the year\'s totals: jobs, contract, bid budget, actual cost, profit',
    !sumBad.length, sumBad.join(' | '));
  ok('  and those totals are 2026\'s row under All years', !rowBad.length, rowBad.join(' | '));
  ok('  a job with no date is in no month: only All years counts it',
    STAGES.every(st => all0[st].rows.some(r => r.key === '') && v26[st] && v26[st].rows.length
      && !v26[st].rows.some(r => r.key === '' || r.label === 'No date')),
    STAGES.map(st => `${st}: ${(labelsOf(v26, st) || []).join(', ')}`).join(' | '));
  const jan = v26.done && v26.done.rows.find(r => r.key === '2026-01');
  ok('  a job counts whole in its month: New Year Field\'s December entry is in January\'s actual cost',
    jan && money(jan.cells.actual) === 230000, jan && jan.cells.actual);

  // ── The breakdowns of a year's months ──
  const tips = {};
  for (const st of STAGES) {
    for (const [key] of V_2026[st]) {
      tips[`${st}|${key}`] = (await clickFig(page, `${st}|${key}|year`)) ? await readTip(page) : null;
      await closeTip(page);
    }
  }
  const listBad = [], headBad = [];
  for (const st of STAGES) {
    for (const [key, label, ids] of V_2026[st]) {
      const t = tips[`${st}|${key}`];
      if (!t || !t.pinned) { listBad.push(`${st}|${key}: no breakdown`); continue; }
      if (!same(tipNames(t), ids.map(NAME).sort())) listBad.push(`${st} ${label}: ${tipNames(t).join(', ')}`);
      for (const r of t.rows) {
        const id = PROJECTS.find(p => p['project-name'] === r.name);
        if (!id || r.cells['Counted by'] !== BASIS[id.id]) listBad.push(`${r.name}: "${r.cells['Counted by']}"`);
      }
      if (t.head !== `${STAGE_NAME[st]} · ${label}`) headBad.push(t.head);
    }
  }
  ok('each month row\'s breakdown lists exactly its jobs, each with the date its stage reads',
    !listBad.length, listBad.slice(0, 6).join(' | '));
  ok('  headed with its month: "Completed · Mar 2026"', !listBad.length && !headBad.length, headBad.join(' | '));
  const row  = (k, name) => (tips[k] && tips[k].rows.find(r => r.name === name)) || { cells: {} };
  ok('each stage reads its own date: started Nov 2025, finished Mar 2026 is March\'s in Completed; '
    + 'started May, finished July is July\'s; started Feb, due in Dec is February\'s in In Progress',
    row('done|2026-03', 'Peters Twp Field').cells['Counted by'] === BASIS.c1
    && same(tipNames(tips['done|2026-05']), ['Seneca Valley']) && same(tipNames(tips['done|2026-07']), ['Norwin Soccer'])
    && row('ip|2026-02', 'Franklin Regional').cells['Counted by'] === BASIS.ip1
    && Boolean(v26.ip) && !v26.ip.rows.some(r => r.key === '2026-12')
    && row('aw|2026-10', 'Plum Borough').cells['Counted by'] === BASIS.aw2,
    JSON.stringify([row('done|2026-03', 'Peters Twp Field').cells, tipNames(tips['done|2026-05']), tipNames(tips['done|2026-07'])]));
  const marTip = tips['done|2026-03'];
  ok('a month row\'s breakdown offers no Set years (it files whole years)',
    marTip && marTip.pinned && marTip.head === 'Completed · Mar 2026' && marTip.rows.length === 3 && marTip.act === '',
    marTip && `${marTip.head}: "${marTip.act}"`);

  await hoverFig(page, 'done|2026-03|actual');
  const prev = await readTip(page);
  const prevShown = await shownOf(page, 'done|2026-03|actual');
  await closeTip(page);
  const prevSum = prev ? prev.hl.map(money).filter(x => x !== null).reduce((s, x) => s + x, 0) : null;
  const peters  = prev && prev.rows.find(r => r.name === 'Peters Twp Field');
  ok('hovering a month\'s figure previews its jobs, adding up to it: March\'s actual cost, $1,405,000',
    prev && !prev.pinned && prev.head === 'Completed · Mar 2026'
    && same(tipNames(prev), ['Hempfield Baseball', 'No Contract Job', 'Peters Twp Field'])
    && money(prevShown) === 1405000 && prevSum === 1405000,
    prev && `${prev.head}: ${tipNames(prev).join(', ')} = ${prevSum} / ${prevShown}`);
  ok('  a job whose entries span years shows the split, and still counts whole in March',
    peters && peters.subs.includes('entries: 2025 $400,000 · 2026 $420,000') && peters.cells['Actual Cost'] === '$820,000',
    peters && JSON.stringify(peters));

  const keys26 = (await keysIn(page)).filter(k => /^2026-/.test(rowOfKey(k)) || rowOfKey(k) === '*');
  const figBad = await figureProblems(page, keys26);
  ok(`every figure of 2026's months and totals opens a breakdown that shows it and adds up (${keys26.length})`,
    keys26.some(k => /^2026-/.test(rowOfKey(k))) && !figBad.length, figBad.slice(0, 6).join(' | '));

  await clickFig(page, 'done|*|jobs');
  const tot26 = await readTip(page);
  const order = V_2026.done.flatMap(([, label, ids]) => ids.map(NAME).sort().map(n => [n, label]));
  ok('the year\'s Jobs total is headed "Completed · 2026" and lists its jobs month by month',
    tot26 && tot26.head === 'Completed · 2026' && tot26.heads[1] === 'Month'
    && same(tot26.rows.map(r => [r.name, r.cells.Month]), order)
    && /Only the jobs whose date falls in 2026 are here\./.test(tot26.how),
    tot26 && `${tot26.head}: ${tot26.rows.map(r => `${r.name} (${r.cells.Month})`).join(', ')}`);
  ok('  a whole year: it offers Set years for them', tot26 && /Set years for these 8 jobs/.test(tot26.act), tot26 && tot26.act);
  let filt = null, listed = -1, closed = false;
  const setBtn = page.locator('.stage-tip.pinned .stage-tip-act button');
  if (await setBtn.count()) {
    await setBtn.click();
    filt = await page.$eval('#home-years-body .home-years-filters',
      f => [...f.querySelectorAll('select')].map(s => s.value)).catch(() => null);
    listed = await page.locator('#home-years-body tbody tr').count();
    await page.keyboard.press('Escape');
    closed = !(await page.locator('#home-years-overlay.open').count());
  }
  await closeTip(page);
  ok('  which opens Set years on Completed, 2026, listing those 8 jobs',
    same(filt, ['done', '2026']) && listed === 8 && closed, `${JSON.stringify(filt)}, ${listed} listed`);

  // ── A quarter ──
  const gotQ1 = await pick(page, 'part', 'Q1');
  const vQ1 = await readView(page);
  const q1Bad = viewProblems(vQ1, V_Q1_2026, 'Q1 2026');
  ok('Q1 keeps only the jobs whose date falls in January to March, each tile naming Q1 2026',
    gotQ1 && !q1Bad.length, q1Bad.slice(0, 6).join(' | '));
  ok('  the job filed under 2026 by hand leaves, with a note saying why',
    vQ1.done && !vQ1.done.rows.some(r => /\?$/.test(r.key))
    && /1 job filed under 2026 with Set years has no month, so it is not in Q1 2026\./.test(vQ1.done.note || ''),
    vQ1.done && vQ1.done.note);
  ok('  a stage with no job in the quarter says so: "No awarded job is set to start in Q1 2026."',
    vQ1.aw && vQ1.aw.empty === 'No awarded job is set to start in Q1 2026.' && !vQ1.aw.rows.length
    && !Object.keys(vQ1.aw.tiles).length, vQ1.aw && vQ1.aw.empty);
  ok('  the notes follow the period: the no-contract job is noted, the substantially complete one (May) is not',
    vQ1.done && /1 job with no contract value is counted/.test(vQ1.done.note || '')
    && !/substantially complete/.test(vQ1.done.note || '') && /substantially complete/.test(v26.done ? v26.done.note || '' : ''),
    vQ1.done && vQ1.done.note);
  await clickFig(page, 'done|*|jobs');
  const totQ1 = await readTip(page);
  await closeTip(page);
  ok('  the Jobs total is headed "Completed · Q1 2026", lists its 4 jobs, and offers no Set years',
    totQ1 && totQ1.head === 'Completed · Q1 2026' && totQ1.rows.length === 4 && totQ1.act === ''
    && /Only the jobs whose date falls in Q1 2026 are here\./.test(totQ1.how),
    totQ1 && `${totQ1.head}: ${totQ1.rows.length} jobs, "${totQ1.act}"`);

  // ── A month ──
  const gotMar = await pick(page, 'part', '03');
  const vMar = await readView(page);
  const marBad = viewProblems(vMar, V_MAR_2026, 'March 2026');
  ok('March keeps only the jobs finished in March (not the bidding or on-hold jobs dated then); '
    + 'In Progress and Awarded say they have none', gotMar && !marBad.length, marBad.slice(0, 6).join(' | '));
  const mt = vMar.done ? vMar.done.tiles : {};
  ok('  its Completed totals are those three jobs\': $1,740,000 contract, $1,450,000 bid, $1,405,000 actual',
    money((mt.contract || {}).value) === 1740000 && money((mt.bid || {}).value) === 1450000
    && money((mt.actual || {}).value) === 1405000 && (mt.jobs || {}).sub === 'March 2026',
    JSON.stringify(mt));
  ok('  and the hand-filed job is said not to be in March 2026',
    vMar.done && /filed under 2026 with Set years has no month, so it is not in March 2026\./.test(vMar.done.note || ''),
    vMar.done && vMar.done.note);
  const keysMar = (await keysIn(page)).filter(k => /^2026-/.test(rowOfKey(k)) || rowOfKey(k) === '*');
  const marFigBad = await figureProblems(page, keysMar);
  ok(`  every figure of March opens a breakdown that shows it and adds up (${keysMar.length})`,
    keysMar.some(k => /^2026-03$/.test(rowOfKey(k))) && !marFigBad.length, marFigBad.slice(0, 6).join(' | '));
  await clickFig(page, 'done|*|jobs');
  const totMar = await readTip(page);
  await closeTip(page);
  ok('  its Jobs total is headed "Completed · March 2026" and offers no Set years',
    totMar && totMar.head === 'Completed · March 2026' && totMar.rows.length === 3 && totMar.act === '',
    totMar && `${totMar.head}: "${totMar.act}"`);

  // ── The second quarter, then the same quarter a year earlier ──
  const gotQ2 = await pick(page, 'part', 'Q2');
  const vQ2 = await readView(page);
  const q2Bad = viewProblems(vQ2, V_Q2_2026, 'Q2 2026');
  ok('Q2 2026: the substantially complete job finished in May, the award set to start in April',
    gotQ2 && !q2Bad.length && /Includes 1 substantially complete job\./.test((vQ2.done || {}).note || '')
    && !/no contract value/.test((vQ2.done || {}).note || ''), q2Bad.concat((vQ2.done || {}).note).join(' | '));
  const got25 = await pick(page, 'year', '2025');
  const vQ2b = await readView(page);
  const q2bBad = viewProblems(vQ2b, V_Q2_2025, 'Q2 2025');
  ok('changing the year keeps the quarter, to compare it year on year: Q2 2025, where no stage has a job',
    got25 && vQ2b.pickers.part === 'Q2' && !q2bBad.length, `${JSON.stringify(vQ2b.pickers)} ${q2bBad.join(' | ')}`);

  // ── Either side of a New Year ──
  const gotDec = await pick(page, 'part', '12');
  const vDec25 = await readView(page);
  const dec25Bad = viewProblems(vDec25, V_DEC_2025, 'December 2025');
  ok('December 2025 holds the job finished Dec 30 and the one started Dec 29',
    gotDec && !dec25Bad.length, dec25Bad.join(' | '));
  const got26b = await pick(page, 'year', '2026');
  const vDec26 = await readView(page);
  const dec26Bad = viewProblems(vDec26, V_DEC_2026, 'December 2026');
  ok('December 2026 holds none: the job in progress due to finish then counts by its February start',
    got26b && vDec26.pickers.part === '12' && !dec26Bad.length, dec26Bad.join(' | '));
  ok('  an empty card still carries its note: the hand-filed job is not in December 2026',
    vDec26.done && vDec26.done.empty === 'No job finished in December 2026.'
    && /filed under 2026 with Set years has no month, so it is not in December 2026\./.test(vDec26.done.note || ''),
    vDec26.done && `${vDec26.done.empty} / ${vDec26.done.note}`);
  const gotJan = await pick(page, 'part', '01');
  const vJan = await readView(page);
  const janBad = viewProblems(vJan, V_JAN_2026, 'January 2026');
  ok('January 2026 holds the job finished Jan 2 and the one first worked Jan 5, not the one started Dec 29',
    gotJan && !janBad.length, janBad.join(' | '));

  // ── Whole years before ──
  const got25w = await pick(page, 'year', '2025') && await pick(page, 'part', '');
  const v25 = await readView(page);
  const y25Bad = viewProblems(v25, V_2025, '2025');
  ok('2025: Completed has December and February; the job started in Nov 2025 and finished in 2026 is not there',
    got25w && !y25Bad.length, y25Bad.join(' | '));
  const got24 = await pick(page, 'year', '2024');
  const v24 = await readView(page);
  const y24Bad = viewProblems(v24, V_2024, '2024');
  ok('2024: the job whose own dates say June 2024 but is filed under 2026 is not in June 2024',
    got24 && !y24Bad.length, y24Bad.join(' | '));

  // ── Kept: through a poll's redraw, and a reload ──
  const gotKeep = await pick(page, 'year', '2026') && await pick(page, 'part', 'Q1');
  const before = await sectionHTML(page);
  await page.evaluate(() => renderHomeTab());
  const after = await sectionHTML(page);
  const vPoll = await readView(page);
  ok('a poll\'s redraw keeps the period: still Q1 2026, the section unchanged',
    gotKeep && vPoll.pickers.year === '2026' && vPoll.pickers.part === 'Q1' && after.stack === before.stack
    && after.head === before.head && !viewProblems(vPoll, V_Q1_2026, 'Q1 2026').length, JSON.stringify(vPoll.pickers));
  await page.reload();
  await ready(page, false);
  const vLoad = await readView(page);
  const loadBad = viewProblems(vLoad, V_Q1_2026, 'Q1 2026');
  ok('a reload opens on the same period, Q1 2026, from the page\'s own first draw',
    gotKeep && vLoad.pickers.year === '2026' && vLoad.pickers.part === 'Q1' && !loadBad.length,
    `${JSON.stringify(vLoad.pickers)} ${loadBad.slice(0, 4).join(' | ')}`);

  // ── Back to every year ──
  const gotAll = await pick(page, 'year', '');
  const html1 = await sectionHTML(page);
  const vAll1 = await readView(page);
  ok('going back to "All years" drops the second picker and restores the section exactly as it was',
    gotAll && vAll1.pickers.part === null && html1.stack === html0.stack && html1.head === html0.head,
    `chose: ${gotAll}, part picker: ${vAll1.pickers.part}, cards same: ${html1.stack === html0.stack}, heading same: ${html1.head === html0.head}`);

  ok('no page errors (control)', !errors.length, errors.join(' | '));
  await ctx.close();

  // ── A touch screen: a tap, where there is no hover ──
  const tctx = await browser.newContext({ viewport: { width: 1024, height: 768 }, hasTouch: true, isMobile: true });
  const touch = await openPage(tctx, cfg);
  const tPicked = await pick(touch.page, 'year', '2026');
  let tapped = null;
  if (await centre(touch.page, 'done|2026-03|jobs')) {
    await fig(touch.page, 'done|2026-03|jobs').tap({ timeout: 5000 });
    tapped = await readTip(touch.page);
  }
  ok('on a touch screen, a tap on a month\'s Jobs figure opens its breakdown: March\'s three jobs',
    tPicked && tapped && tapped.pinned && tapped.head === 'Completed · Mar 2026'
    && same(tipNames(tapped), ['Hempfield Baseball', 'No Contract Job', 'Peters Twp Field']),
    tapped ? `${tapped.head}: ${tipNames(tapped).join(', ')}` : `chose 2026: ${tPicked}, no breakdown`);
  ok('  with no page errors (control)', !touch.errors.length, touch.errors.join(' | '));
  await tctx.close();
}

// ── Each page keeps its own choice ─────────────────────────────────────────
// Both pages are served from one origin, so they share one localStorage.
async function perPage(browser) {
  console.log('\ntracker.html and paving.html, in one browser');
  const ctx = await browser.newContext({ viewport: { width: 1500, height: 1000 } });
  const [turfCfg, pavingCfg] = PAGES;
  const kept = page => page.evaluate(() => Object.keys(localStorage).filter(k => /period/.test(k))
    .map(k => `${k}=${localStorage.getItem(k)}`).join(' '));
  const errors = [];

  let turf = await openPage(ctx, turfCfg);
  const setTurf = await pick(turf.page, 'year', '2026') && await pick(turf.page, 'part', 'Q1');
  errors.push(...turf.errors);
  await turf.page.close();

  let paving = await openPage(ctx, pavingCfg);
  const pv = await readView(paving.page);
  ok('Turf\'s choice does not move Paving\'s: with Turf on Q1 2026, Paving opens on All years',
    setTurf && pv.pickers.year === '' && pv.pickers.part === null && !viewProblems(pv, V_ALL, null).length,
    `Turf set: ${setTurf}, Paving: ${JSON.stringify(pv.pickers)}; ${await kept(paving.page)}`);
  const setPaving = await pick(paving.page, 'year', '2025') && await pick(paving.page, 'part', '12');
  errors.push(...paving.errors);
  await paving.page.close();

  turf = await openPage(ctx, turfCfg);
  const tv = await readView(turf.page);
  ok('  nor Paving\'s Turf\'s: with Paving on December 2025, Turf opens on Q1 2026 still',
    setPaving && tv.pickers.year === '2026' && tv.pickers.part === 'Q1' && !viewProblems(tv, V_Q1_2026, 'Q1 2026').length,
    `Paving set: ${setPaving}, Turf: ${JSON.stringify(tv.pickers)}; ${await kept(turf.page)}`);
  errors.push(...turf.errors);
  await turf.page.close();

  paving = await openPage(ctx, pavingCfg);
  const pv2 = await readView(paving.page);
  ok('  and Paving opens on its own December 2025',
    setPaving && pv2.pickers.year === '2025' && pv2.pickers.part === '12'
    && !viewProblems(pv2, V_DEC_2025, 'December 2025').length, JSON.stringify(pv2.pickers));
  errors.push(...paving.errors);
  ok('  with no page errors (control)', !errors.length, errors.join(' | '));
  await ctx.close();
}

(async () => {
  const browser = await chromium.launch(fs.existsSync(CHROME) ? { executablePath: CHROME } : {});
  try {
    for (const cfg of PAGES) await run(browser, cfg);
    await perPage(browser);
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
