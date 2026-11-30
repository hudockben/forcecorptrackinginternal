#!/usr/bin/env node
'use strict';
/**
 * The Home tab's Cost Booked card, in a real browser.
 *
 * Run: node scripts/test-home-cost-booked-browser.js
 *      (skips cleanly when playwright is not installed: npm i --no-save playwright)
 *
 * Jobs by Stage & Year counts each job whole, in the period of the one date
 * its stage reads: the day it finished, started or is set to start. Under the
 * three stage cards, Cost Booked counts money where it was spent: every daily
 * entry, on any job, in the period its own date falls in, costed as on Cost
 * Tracking (the entry's imported total where it has one, else its labor,
 * equipment and material) and split by the stage the job is in now, Other for
 * a job in none (bidding, on hold). scripts/test-home-metrics.js checks the
 * sums (_homeCostView) in Node; this checks what reaches the screen. Turf
 * (tracker.html) and Paving (paving.html) run the same code, so both are
 * checked, on a book of jobs in every stage, one bidding and one on hold, with
 * daily entries over months of 2025 and 2026: some carrying an imported total,
 * some costed from hours × rate, equipment and material, one with a date that
 * cannot be read and one written day first (14/05/2025, which reads month
 * first as month 14):
 *
 *   - All years: a fourth card after Completed, In Progress and Awarded, a row
 *     a year, newest first, and a No date row last; on each row the jobs with
 *     entries and their cost by stage — Completed, In Progress, Awarded, Other
 *     and Total, the Other column there only while a job outside the stages
 *     has entries in the period; tiles Cost Booked, On Completed Jobs, On Jobs
 *     In Progress, On Awarded Jobs, On Other Jobs (only then) and Jobs With
 *     Entries, which counts the jobs with an entry in the period — not the
 *     award or the job on hold that have none — over how many entries;
 *   - a year, a quarter and a month chosen on the heading's pickers, as a
 *     person would: the rows go by month, the tiles narrow to the period, a
 *     year's months add up to its row under All years, the Other column comes
 *     and goes with the bidding job's entries, a period with no entries says
 *     so, and back on All years the card is as it was;
 *   - every figure's breakdown, pinned by a click: exactly the jobs behind it,
 *     each with its stage now, its entries in the figure and what they cost,
 *     high to low, adding up to the figure (a Jobs figure, or a row's own
 *     cell, lists as many jobs as it counts); a job's name is shown as text,
 *     never markup; a tap opens one on a touch screen;
 *   - the entry with no date that can be read: in All years' No date row, in
 *     no year, quarter or month, and a note says how many entries are in no
 *     period and what they cost; the day-first entry: in 2025's row, in the
 *     "2025, month not set" row of the whole of 2025, and in that note for a
 *     quarter or a month of 2025;
 *   - under All years each stage's Actual Cost in its own card is Cost
 *     Booked's On <stage> Jobs: both count every entry of those jobs (the
 *     Awarded card shows no spend, so its jobs' entries are summed here);
 *   - a job in progress since 2025, with entries in both years, counts whole —
 *     every entry — in In Progress, in 2025 and in September 2025, the month it
 *     started, while Cost Booked splits it: 2025's entries under 2025, 2026's
 *     under 2026.
 *
 * Checks marked (control) pass on the code before the card too: they show
 * the book reads there as the rest of the checks expect.
 *
 * Harness (see test-home-stage-breakdown-browser.js): served over HTTP, every
 * API stubbed, and fct_division must match the page or it bounces to
 * divisions.html. Mathis's greeting is marked seen, so no bubble sits over the
 * page.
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
const job = (id, name, status, contract, bid, o = {}) => ({
  id, 'project-name': name, status, 'contract-value': String(contract),
  'start-date': o.start || '', 'end-date': o.end || '',
  bidItems: [{ id: 'b1', cost_code: '100', sub_code: 'Turf', quantity: 1, unit_cost: bid, unit: 'LS', change_orders: [] }],
});
// The name is markup on purpose: it must come out as text.
const TRICKY = 'Hempfield <b>Softball</b> & Sons';
const PROJECTS = [
  job('c1',    'Peters Twp Field',  'Complete',               1100000,  850000, { start: '2025-03-03', end: '2025-08-29' }),
  job('c2',    TRICKY,              'Complete',                640000,  500000, { start: '2025-10-06', end: '2026-03-20' }),
  job('c3',    'Seneca Valley',     'Substantially Complete',  700000,  520000, { start: '2026-04-06', end: '2026-06-12' }),
  job('c4',    'Day-First Import',  'Complete',                280000,  230000, { end: '2025-07-31' }),
  // In progress since September 2025, with entries in both years.
  job('ip1',   'Franklin Regional', 'In Progress',            2150000, 1500000, { start: '2025-09-15', end: '2026-12-15' }),
  job('ip2',   'Latrobe Multi',     'In Progress',             900000,  700000, { start: '2026-03-02', end: '2027-05-28' }),
  job('aw1',   'Moon Township',     'Awarded',                1200000,  900000, { start: '2027-04-01', end: '2027-08-15' }),
  job('aw2',   'Plum Borough',      'Awarded',                 450000,  350000, { start: '2026-12-01' }),   // no entries
  job('bid1',  'Norwin Bid',        'Bidding',                 500000,  400000),
  job('hold1', 'Greensburg Track',  'On Hold',                 800000,  600000, { start: '2026-03-02' }),   // no entries
];
// An imported entry: its total stands, whatever hours ride on it (8 h at $30
// would cost $240).
const imported = total => ({ total_cost: String(total), labor_hours: '8', rate: '30' });
// An entry keyed in: labor hours × rate, equipment hours × its rate, material.
const keyed = (hrs, rate, eqRate, eqHrs, material) => ({ total_cost: '', labor_hours: String(hrs), rate: String(rate),
  equip_unit_cost: String(eqRate), equip_hours: String(eqHrs), material_cost: String(material) });
// [job, the date as stored, the month it reads as ('YYYY-MM'; 'YYYY-' for a
// year with no month; null for no date), how it is costed, what it costs]
const ENTRIES = [
  ['c1',   '2025-03-10', '2025-03', imported(42000),                 42000],
  ['c1',   '2025-06-03', '2025-06', keyed(40, 35, 95, 12, 6460),      9000],   // 1,400 + 1,140 + 6,460
  ['c1',   '2025-08-20', '2025-08', imported(31500),                 31500],
  ['c2',   '2025-11-12', '2025-11', imported(58000),                 58000],
  ['c2',   '2026-02-10', '2026-02', keyed(64, 38, 180, 16, 12688),   18000],   // 2,432 + 2,880 + 12,688
  ['c2',   '2026-03-18', '2026-03', imported(26750),                 26750],
  ['c3',   '2026-05-04', '2026-05', imported(73200),                 73200],
  ['c3',   '2026-06-09', '2026-06', keyed(24, 40, 120, 18, 3880),     7000],   // 960 + 2,160 + 3,880
  ['c4',   '14/05/2025', '2025-',   imported(21600),                 21600],   // 14 May, day first: "month 14"
  ['c4',   '2025-07-28', '2025-07', imported(15400),                 15400],
  ['ip1',  '2025-09-22', '2025-09', keyed(80, 36, 150, 24, 18520),   25000],   // 2,880 + 3,600 + 18,520
  ['ip1',  '2025-12-05', '2025-12', imported(64000),                 64000],
  ['ip1',  '2026-01-20', '2026-01', imported(47300),                 47300],
  ['ip1',  '2026-05-07', '2026-05', keyed(120, 42, 210, 30, 22660),  34000],   // 5,040 + 6,300 + 22,660
  ['ip1',  '2026-10-02', '2026-10', imported(52900),                 52900],
  ['ip2',  '3/9/2026',   '2026-03', imported(38400),                 38400],   // imported month first: 9 March
  ['ip2',  '2026-04-15', '2026-04', keyed(56, 34, 0, 0, 9096),       11000],   // 1,904 + 9,096
  ['ip2',  'TBD',        null,      imported(6300),                   6300],   // no date that can be read
  ['aw1',  '2026-10-20', '2026-10', keyed(0, 0, 0, 0, 14800),        14800],   // turf bought ahead of a 2027 start
  ['bid1', '2026-03-05', '2026-03', keyed(16, 45, 140, 6, 0),         1560],   // a survey for the bid: 720 + 840
];
const ROWS = ENTRIES.map(([pid, date, , fields], i) => ({ id: 'r' + i, _projectId: pid, date,
  cost_code: '100', sub_code: 'Turf', quantity: '1', ...fields }));
// The costs written above are what the fields make.
for (const [pid, date, , f, cost] of ENTRIES) {
  const t = Number(f.total_cost) || 0;
  const built = Number(f.rate) * Number(f.labor_hours) + (Number(f.equip_unit_cost) || 0) * (Number(f.equip_hours) || 0)
              + (Number(f.material_cost) || 0);
  if ((t > 0 ? t : built) !== cost) throw new Error(`the book: ${pid} ${date} costs ${t > 0 ? t : built}, not ${cost}`);
}

// ── What Cost Booked should show ────────────────────────────────────────────
const PERIODS = [
  { year: '',     part: '',   name: 'all years' },
  { year: '2026', part: '',   name: '2026' },
  { year: '2026', part: 'Q1', name: 'Q1 2026' },
  { year: '2026', part: '05', name: 'May 2026' },
  { year: '2025', part: '05', name: 'May 2025' },   // a new year keeps the month chosen
  { year: '2025', part: 'Q2', name: 'Q2 2025' },
  { year: '2025', part: '',   name: '2025' },
  { year: '2027', part: '',   name: '2027' },
];
const P = Object.fromEntries(PERIODS.map(p => [p.name, p]));
// Worked out by hand from the entries: per period, its rows top to bottom as
// [row, jobs, Completed, In Progress, Awarded, Other, Total], and the entries
// in no period, which its note counts, as [entries, cost].
const HAND = {
  'all years': { out: null, rows: [
    ['2026',    6, 124950, 183600, 14800, 1560, 324910],
    ['2025',    4, 177500,  89000,     0,    0, 266500],
    ['',        1,      0,   6300,     0,    0,   6300]] },
  '2026': { out: [1, 6300], rows: [
    ['2026-10', 2,      0,  52900, 14800,    0,  67700],
    ['2026-06', 1,   7000,      0,     0,    0,   7000],
    ['2026-05', 2,  73200,  34000,     0,    0, 107200],
    ['2026-04', 1,      0,  11000,     0,    0,  11000],
    ['2026-03', 3,  26750,  38400,     0, 1560,  66710],
    ['2026-02', 1,  18000,      0,     0,    0,  18000],
    ['2026-01', 1,      0,  47300,     0,    0,  47300]] },
  'Q1 2026': { out: [1, 6300], rows: [
    ['2026-03', 3,  26750,  38400,     0, 1560,  66710],
    ['2026-02', 1,  18000,      0,     0,    0,  18000],
    ['2026-01', 1,      0,  47300,     0,    0,  47300]] },
  'May 2026': { out: [1, 6300], rows: [
    ['2026-05', 2,  73200,  34000,     0,    0, 107200]] },
  'May 2025': { out: [2, 27900], rows: [] },
  'Q2 2025': { out: [2, 27900], rows: [
    ['2025-06', 1,   9000,      0,     0,    0,   9000]] },
  '2025': { out: [1, 6300], rows: [
    ['2025-12', 1,      0,  64000,     0,    0,  64000],
    ['2025-11', 1,  58000,      0,     0,    0,  58000],
    ['2025-09', 1,      0,  25000,     0,    0,  25000],
    ['2025-08', 1,  31500,      0,     0,    0,  31500],
    ['2025-07', 1,  15400,      0,     0,    0,  15400],
    ['2025-06', 1,   9000,      0,     0,    0,   9000],
    ['2025-03', 1,  42000,      0,     0,    0,  42000],
    ['2025-?',  1,  21600,      0,     0,    0,  21600]] },
  '2027': { out: [1, 6300], rows: [] },
};

const STAGE_OF  = { Complete: 'done', 'Substantially Complete': 'done', 'In Progress': 'ip', Awarded: 'aw' };
const STAGE_NOW = { done: 'Completed', ip: 'In Progress', aw: 'Awarded', other: 'Other' };
const MM = Array.from({ length: 12 }, (_, i) => String(i + 1).padStart(2, '0'));
const MONTHS = { '': MM, Q1: MM.slice(0, 3), Q2: MM.slice(3, 6), Q3: MM.slice(6, 9), Q4: MM.slice(9) };
MM.forEach(m => { MONTHS[m] = [m]; });
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const OUT = 'in no period';
// The row an entry goes in under the period: its year ('' for no date) every
// year; with a year chosen, its month 'YYYY-MM', 'YYYY-?' for an entry of the
// year with no month (a whole year only), null when outside the period, OUT
// when it is in no period at all.
function rowOf(reads, period) {
  const [y, m] = reads ? reads.split('-') : [];
  if (!period.year) return y || '';
  if (!y) return OUT;
  if (y !== period.year) return null;
  if (!m) return period.part ? OUT : y + '-?';
  return MONTHS[period.part].includes(m) ? y + '-' + m : null;
}
// Cost Booked for the period, from the entries: its rows, its totals and the
// entries in no period. Each row and the totals keep the jobs they hold.
// `now` gives a job a status other than the book's (a bid won since).
function costBooked(period, now = {}) {
  const bucket = () => ({ jobs: 0, entries: 0, done: 0, ip: 0, aw: 0, other: 0, total: 0, list: [] });
  const rows = {}, totals = bucket(), out = { entries: 0, cost: 0 };
  for (const p of PROJECTS) {
    const stage = STAGE_OF[now[p.id] || p.status] || 'other';
    const name  = p['project-name'];
    const mine  = {};
    ENTRIES.filter(e => e[0] === p.id).forEach(([, , reads, , cost]) => {
      const key = rowOf(reads, period);
      if (key === OUT) { out.entries++; out.cost += cost; return; }
      if (key === null) return;
      const x = mine[key] || (mine[key] = { entries: 0, cost: 0 });
      x.entries++; x.cost += cost;
    });
    const keys = Object.keys(mine);
    if (!keys.length) continue;
    const whole = { name, stage, entries: 0, cost: 0 };
    for (const k of keys) {
      const r = rows[k] || (rows[k] = bucket());
      r.jobs++; r.entries += mine[k].entries; r[stage] += mine[k].cost; r.total += mine[k].cost;
      r.list.push({ name, stage, entries: mine[k].entries, cost: mine[k].cost });
      whole.entries += mine[k].entries; whole.cost += mine[k].cost;
    }
    totals.jobs++; totals.entries += whole.entries; totals[stage] += whole.cost; totals.total += whole.cost;
    totals.list.push(whole);
  }
  return { rows, totals, out };
}
// Newest first; the No date and "month not set" rows last.
const byRow = (a, b) => {
  const loose = k => k === '' || /\?$/.test(k);
  return loose(a) !== loose(b) ? (loose(a) ? 1 : -1) : a < b ? 1 : a > b ? -1 : 0;
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
// The model must say what the hand-worked figures say, or the book is wrong.
for (const p of PERIODS) {
  const v = costBooked(p), h = HAND[p.name];
  const got = Object.keys(v.rows).sort(byRow).map(k => [k, ...['jobs', 'done', 'ip', 'aw', 'other', 'total'].map(f => v.rows[k][f])]);
  if (!same(got, h.rows) || !same(v.out.entries ? [v.out.entries, v.out.cost] : null, h.out)) {
    throw new Error(`the book: ${p.name} works out as ${JSON.stringify([got, v.out])}`);
  }
}
const ALL = costBooked(P['all years']);
// Every entry of the jobs in each stage, whatever its date.
const stageSpend = st => ENTRIES.filter(e => (STAGE_OF[PROJECTS.find(p => p.id === e[0]).status] || 'other') === st)
  .reduce((s, e) => s + e[4], 0);

const money = v => (v < 0 ? '-$' : '$') + Math.abs(v).toLocaleString('en-US', { maximumFractionDigits: 0 });
const num = s => {
  const t = String(s == null ? '' : s).replace(/[^0-9.\-]/g, '');
  return t === '' || t === '-' ? null : parseFloat(t);
};
const pct = v => v.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 }) + '%';
const entriesOf = n => `${n} ${n === 1 ? 'entry' : 'entries'}`;
const labelOf = k => (k === '' ? 'No date' : /^\d{4}$/.test(k) ? k : /\?$/.test(k) ? k.slice(0, 4) + ', month not set'
                    : MON[Number(k.slice(5)) - 1] + ' ' + k.slice(0, 4));
const COL_HEAD = { jobs: 'Jobs', done: 'Completed', ip: 'In Progress', aw: 'Awarded', other: 'Other', total: 'Total' };
const TILE = { total: 'Cost Booked', done: 'On Completed Jobs', ip: 'On Jobs In Progress', aw: 'On Awarded Jobs',
               other: 'On Other Jobs', jobs: 'Jobs With Entries' };

// The card as it should be drawn for the period: its columns, its rows (each
// cell's data-sb and text), its tiles, its note (the entries in no period and
// their cost) and the line it shows with nothing to list.
function expectedCard(period, now) {
  const v = costBooked(period, now), t = v.totals;
  const byMonth = Boolean(period.year);
  const other = t.list.some(j => j.stage === 'other');
  const cols = ['jobs', 'done', 'ip', 'aw', ...(other ? ['other'] : []), 'total'];
  const cell = (c, f) => (f === 'jobs' ? String(c.jobs) : money(c[f]));
  const keys = Object.keys(v.rows).sort(byRow);
  const years = keys.filter(k => /^\d{4}$/.test(k)).sort();
  const span = byMonth ? period.name : !years.length ? 'no dates set'
             : years.length === 1 ? years[0] : `${years[0]} – ${years[years.length - 1]}`;
  const share = x => (t.total ? `${pct(x / t.total * 100)} of the cost` : '');
  const tiles = !t.jobs ? [] : [
    { key: 'cost|*|total', label: TILE.total, value: money(t.total), sub: span },
    { key: 'cost|*|done',  label: TILE.done,  value: money(t.done),  sub: share(t.done) },
    { key: 'cost|*|ip',    label: TILE.ip,    value: money(t.ip),    sub: share(t.ip) },
    { key: 'cost|*|aw',    label: TILE.aw,    value: money(t.aw),    sub: share(t.aw) },
    ...(other ? [{ key: 'cost|*|other', label: TILE.other, value: money(t.other), sub: 'bidding, on hold' }] : []),
    { key: 'cost|*|jobs',  label: TILE.jobs,  value: String(t.jobs), sub: entriesOf(t.entries) },
  ];
  return {
    period, v, other, keys,
    basis: byMonth ? 'by month of entry' : 'by year of entry',
    heads: !t.jobs ? [] : [byMonth ? 'Month' : 'Year', ...cols.map(f => COL_HEAD[f])],
    rows: keys.map(k => [{ key: `cost|${k}|year`, text: labelOf(k) },
                         ...cols.map(f => ({ key: `cost|${k}|${f}`, text: cell(v.rows[k], f) }))]),
    tiles,
    out: v.out.entries ? v.out : null,
    empty: t.jobs ? null : byMonth ? `No daily entries dated in ${period.name}.` : 'No daily entries yet.',
  };
}
// The breakdown a figure should open: its heading, its figure, a word of its
// name, and a row a job — name, stage now, entries, cost, high to low — with a
// total row once there are two jobs or more.
function expectedTip(exp, key) {
  const [, row, field] = key.split('|');
  const c = row === '*' ? exp.v.totals : exp.v.rows[row];
  const f = field === 'year' ? 'jobs' : field;
  const only = STAGE_NOW[f] ? f : null;
  const list = c.list.filter(j => !only || j.stage === only).slice()
    .sort((a, b) => b.cost - a.cost || a.name.localeCompare(b.name));
  return {
    head: `Cost booked · ${row === '*' ? exp.period.name : labelOf(row)}`,
    fig: f === 'jobs' ? String(c.jobs) : money(c[f]),
    word: { jobs: 'Jobs With Entries', total: 'Cost Booked', ...STAGE_NOW }[f],
    rows: list.map(j => [j.name, STAGE_NOW[j.stage], String(j.entries), money(j.cost)]),
    foot: list.length > 1 ? [`Total · ${list.length} jobs`, '', String(list.reduce((s, j) => s + j.entries, 0)),
                             money(list.reduce((s, j) => s + j.cost, 0))] : null,
  };
}

// ── The page ────────────────────────────────────────────────────────────────
async function openPage(browser, cfg, ctxOpts) {
  const ctx  = await browser.newContext(ctxOpts || { viewport: { width: 1500, height: 1000 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.dismiss().catch(() => {}));
  await page.addInitScript(({ t, division }) => {
    localStorage.setItem('fct_token', t);
    localStorage.setItem('fct_user', JSON.stringify({ id: 7, username: 'hudockben', role: 'admin',
      companyCode: 'FCT', isPlatformAdmin: true, allowedDivisions: ['turf', 'paving', 'kiewit'] }));
    localStorage.setItem('fct_division', division);
    // Mathis's greeting, seen: no bubble over the page.
    ['turf', 'paving', 'kiewit', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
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
  await page.waitForFunction(({ n, r }) => typeof projectsList !== 'undefined' && projectsList.length === n
    && getAllDailyRows().length === r, { n: PROJECTS.length, r: ROWS.length }, { timeout: 20000 });
  // Draw once more with every row in, wherever the background backfill got to.
  await page.evaluate(() => { activeTab = 'home'; renderHomeTab(); });
  await page.waitForSelector('#home-content .stage-card');
  return { ctx, page, errors };
}

// The Cost Booked card as drawn, or null when there is none: the cards in
// order, its basis, columns, rows (each cell's data-sb and text), tiles,
// note and empty line.
const readCard = page => page.evaluate(() => {
  const tx = e => (e ? e.textContent.replace(/\s+/g, ' ').trim() : null);
  const cards = [...document.querySelectorAll('#home-content .stage-stack > .stage-card')];
  const card  = cards.find(c => tx(c.querySelector('.stage-name')) === 'Cost Booked');
  if (!card) return null;
  return {
    order: cards.map(c => tx(c.querySelector('.stage-name'))),
    basis: tx(card.querySelector('.stage-basis')),
    heads: [...card.querySelectorAll('.stage-table thead th')].map(tx),
    rows:  [...card.querySelectorAll('.stage-table tbody tr')].map(tr =>
      [...tr.children].map(td => ({ key: td.dataset.sb || null, text: tx(td) }))),
    loose: [...card.querySelectorAll('.stage-table tbody tr.stage-yr-none')].map(tr => tx(tr.children[0])),
    tiles: [...card.querySelectorAll('.stage-strip [data-sb]')].map(t => ({ key: t.dataset.sb,
      label: tx(t.querySelector('.home-metric-label')), value: tx(t.querySelector('.home-metric-value')),
      sub: tx(t.querySelector('.home-metric-sub')) })),
    note:  tx(card.querySelector('.stage-note')),
    empty: tx(card.querySelector('.stage-empty')),
  };
});
// The breakdown on screen: pinned or not, its heading, the figure's name and
// value, how it is counted, its table (a row a job, and the total row) and
// any markup a job's name was let in as.
const readTip = page => page.evaluate(() => {
  const t = document.querySelector('.stage-tip');
  if (!t) return null;
  const tx = e => (e ? e.textContent.replace(/\s+/g, ' ').trim() : '');
  const foot = t.querySelector('tfoot tr');
  return { pinned: t.classList.contains('pinned'), head: tx(t.querySelector('.stage-tip-head span')),
           name: tx(t.querySelector('.stage-tip-fig span')), fig: tx(t.querySelector('.stage-tip-fig strong')),
           how: tx(t.querySelector('.stage-tip-how')), heads: [...t.querySelectorAll('thead th')].map(tx),
           rows: [...t.querySelectorAll('tbody tr')].map(tr => [...tr.children].map(tx)),
           foot: foot ? [...foot.children].map(tx) : null, text: tx(t),
           markup: t.querySelectorAll('.stage-tip-table b').length };
});
// A figure as shown: a tile's value, or a cell's text; null when not drawn.
const shownOf = (page, key) => page.evaluate(k => {
  const a = document.querySelector(`#home-content [data-sb="${k}"]`);
  return a ? (a.querySelector('.home-metric-value') || a).textContent.replace(/\s+/g, ' ').trim() : null;
}, key);

// A scroll closes the breakdown, and Playwright scrolls a figure into view
// before pointing at it, so a figure is centred first and that scroll's event
// let land (see test-home-stage-breakdown-browser.js). False, at once, when
// the figure is not drawn.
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
const clickFig = async (page, key) => {
  if (!(await centre(page, key))) return false;
  try { await fig(page, key).click({ timeout: 5000 }); return true; } catch { return false; }
};
const closeTip = async page => { await page.keyboard.press('Escape'); await page.mouse.move(5, 5); };
// Clicks a figure, reads the breakdown it pins open and closes it again.
async function tipOf(page, key) {
  if (!(await clickFig(page, key))) return null;
  const t = await readTip(page);
  await closeTip(page);
  return t;
}

const SEL = {
  year: '#home-content .stage-period select[aria-label="Period: year"]',
  part: '#home-content .stage-period select[aria-label="Period: part of the year"]',
};
const pickers = page => page.evaluate(sel => {
  const y = document.querySelector(sel.year), p = document.querySelector(sel.part);
  return { year: y ? y.value : null, part: p ? p.value : null };
}, SEL);
// Chooses from a period picker as a person would, on the visible select.
// False, at once, when the picker is not there to choose from.
async function pick(page, which, value) {
  await closeTip(page);   // nothing pinned open over the heading
  const sel = page.locator(SEL[which]);
  if ((await sel.count()) !== 1 || !(await sel.isVisible())) return false;
  try { await sel.selectOption({ value }, { timeout: 5000 }); } catch { return false; }
  return (await page.locator(SEL[which]).inputValue({ timeout: 2000 }).catch(() => null)) === value;
}
// Brings the pickers to the period, the year first: a new year keeps the part
// of the year chosen before, so the part picker is set only when it differs.
// True when both pickers then read the period.
async function choose(page, period) {
  const now = await pickers(page);
  if (now.year !== period.year && !(await pick(page, 'year', period.year))) return false;
  if (period.year && (await pickers(page)).part !== period.part && !(await pick(page, 'part', period.part))) return false;
  return same(await pickers(page), { year: period.year, part: period.year ? period.part : null });
}

// ── Comparing ───────────────────────────────────────────────────────────────
const first = (a, b) => {   // the first place two lists part, for the detail
  const n = Math.max((a || []).length, (b || []).length);
  for (let i = 0; i < n; i++) {
    if (!same((a || [])[i], (b || [])[i])) return `#${i}: ${JSON.stringify((a || [])[i])} ≠ ${JSON.stringify((b || [])[i])}`;
  }
  return '';
};
const rowsDiff = (card, exp) => (!card ? 'no Cost Booked card'
  : !same(card.heads, exp.heads) ? `columns ${JSON.stringify(card.heads)}`
  : first(card.rows, exp.rows));
const tilesDiff = (card, exp) => (!card ? 'no Cost Booked card' : first(card.tiles, exp.tiles));
// The note names how many entries are in no period and what they cost.
const noteDiff = (card, exp) => {
  if (!card) return 'no Cost Booked card';
  if (!exp.out) return card.note === null ? '' : `a note: ${card.note}`;
  const want = `${entriesOf(exp.out.entries)} (${money(exp.out.cost)})`;
  return card.note && card.note.startsWith(want) && /no period/.test(card.note) ? '' : `"${card.note}", not "${want} … no period"`;
};
const labels = card => (card ? card.rows.map(r => r[0].text) : null);
const tileOf = (card, f) => ((card && card.tiles.find(t => t.key === 'cost|*|' + f)) || {});
// Every figure of the card: pins its breakdown and checks it shows the figure
// as drawn and lists exactly the jobs the figure is made of — each with its
// stage now, its entries and their cost — adding up to it. Returns the
// breakdowns read, by key.
async function checkTips(page, card, exp) {
  const tips = new Map(), bad = [];
  if (!card) return { tips, bad: ['no Cost Booked card'], n: 0 };
  // Each figure as drawn, by its data-sb, and the figures the card should draw.
  const drawn = new Map([...card.tiles.map(t => [t.key, t.value]),
                         ...card.rows.flatMap(row => row.map(c => [c.key, c.text]))].filter(([k]) => k));
  const want  = [...exp.tiles.map(t => t.key), ...exp.rows.flatMap(row => row.map(c => c.key))];
  const keys  = [...new Set([...want, ...drawn.keys()])];
  for (const key of keys) {
    if (!want.includes(key)) { bad.push(`${key}: drawn, but the card has no such figure`); continue; }
    if (!drawn.has(key)) { bad.push(`${key}: not drawn`); continue; }
    const t = await tipOf(page, key);
    tips.set(key, t);
    if (!t) { bad.push(`${key}: no breakdown`); continue; }
    const [, row, field] = key.split('|');
    const w = expectedTip(exp, key);
    // A row's own cell lists the row's jobs, so its figure is the row's Jobs.
    const shown = drawn.get(field === 'year' ? `cost|${row}|jobs` : key);
    const why = [];
    if (!t.pinned) why.push('not pinned');
    if (t.head !== w.head) why.push(`heading "${t.head}"`);
    if (t.fig !== shown) why.push(`figure ${t.fig}, drawn ${shown}`);
    if (t.fig !== w.fig) why.push(`figure ${t.fig}, want ${w.fig}`);
    if (!t.name.includes(w.word)) why.push(`named "${t.name}"`);
    if (!same(t.heads, ['Job', 'Stage now', 'Entries', 'Cost Booked'])) why.push(`columns ${JSON.stringify(t.heads)}`);
    if (!same(t.rows, w.rows)) why.push(`jobs ${first(t.rows, w.rows)}`);
    if (!same(t.foot, w.foot)) why.push(`total row ${JSON.stringify(t.foot)}`);
    // As drawn: the jobs' costs add up to the figure, their entries to the
    // total row's, and a Jobs figure lists as many jobs as it counts.
    const costs = t.rows.map(r => num(r[3])), sum = costs.reduce((s, v) => s + (v || 0), 0);
    if (field === 'jobs' || field === 'year' ? t.rows.length !== num(t.fig) : sum !== num(t.fig)) why.push(`rows make ${field === 'jobs' || field === 'year' ? t.rows.length : sum}`);
    if (t.foot && (num(t.foot[3]) !== sum || num(t.foot[2]) !== t.rows.reduce((s, r) => s + num(r[2]), 0))) why.push('total row does not add up');
    if (t.markup) why.push('a name let in as markup');
    if (why.length) bad.push(`${key}: ${why.join('; ')}`);
  }
  return { tips, bad, n: keys.length };
}
const jobRow = (t, name) => (t ? t.rows.find(r => r[0] === name) || null : null);

// ── The checks ──────────────────────────────────────────────────────────────
async function run(browser, cfg) {
  console.log(`\n${cfg.file}`);
  const { ctx, page, errors } = await openPage(browser, cfg);
  const tipsOk = (label, r) => ok(`${label} (${r.n} figures)`, r.n > 0 && !r.bad.length, r.bad.slice(0, 4).join(' | '));

  // ── All years ──
  let exp  = expectedCard(P['all years']);
  let card = await readCard(page);
  const allYears = card;
  ok('a fourth card, Cost Booked, follows Completed, In Progress and Awarded, counting by year of entry',
    card && same(card.order, ['Completed', 'In Progress', 'Awarded', 'Cost Booked']) && card.basis === exp.basis
    && card.heads[0] === 'Year', card ? JSON.stringify([card.order, card.basis, card.heads[0]]) : 'no Cost Booked card');
  ok('  a row a year, newest first, and the entry with no date that can be read in a No date row last',
    same(labels(card), ['2026', '2025', 'No date']) && same(card.loose, ['No date']), JSON.stringify(labels(card)));
  ok('  each row: its jobs with entries and their cost by the stage each job is in now — Completed, In Progress, '
     + 'Awarded, Other for the bidding job, Total', !rowsDiff(card, exp), rowsDiff(card, exp));
  ok('  the tiles: Cost Booked over 2025 – 2026, the part on each stage with its share, On Other Jobs, Jobs With Entries',
    !tilesDiff(card, exp), tilesDiff(card, exp));
  ok('  Jobs With Entries is the 8 jobs with an entry, over 20 entries — not the award or the job on hold with none',
    tileOf(card, 'jobs').value === '8' && tileOf(card, 'jobs').sub === '20 entries', JSON.stringify(tileOf(card, 'jobs')));
  ok('  no note: every entry is in a row, the one with no date in No date', !noteDiff(card, exp), noteDiff(card, exp));
  let r = await checkTips(page, card, exp);
  tipsOk('  every figure\'s breakdown lists exactly the jobs behind it, with their entries and cost, and adds up to it', r);
  const jobsTip = r.tips.get('cost|*|jobs');
  ok('  Jobs With Entries lists those 8 jobs, high to low, Plum Borough (awarded) and Greensburg Track (on hold) not among them',
    jobsTip && same(jobsTip.rows.map(x => x[0]), ALL.totals.list.slice().sort((a, b) => b.cost - a.cost).map(j => j.name))
    && !/Plum Borough|Greensburg Track/.test(jobsTip.text), jobsTip ? JSON.stringify(jobsTip.rows.map(x => x[0])) : 'none');
  ok('  the No date row is the entry that cannot be read: Latrobe Multi, In Progress, 1 entry, $6,300',
    same((r.tips.get('cost||year') || {}).rows, [['Latrobe Multi', 'In Progress', '1', '$6,300']])
    && same((r.tips.get('cost||ip') || {}).rows, [['Latrobe Multi', 'In Progress', '1', '$6,300']])
    && /whose date cannot be read/.test((r.tips.get('cost||ip') || {}).how || ''), JSON.stringify(r.tips.get('cost||ip')));
  ok('  the entry written day first (14/05/2025) is in 2025: Day-First Import\'s 2 entries, $37,000, on Completed',
    same(jobRow(r.tips.get('cost|2025|done'), 'Day-First Import'), ['Day-First Import', 'Completed', '2', '$37,000']),
    JSON.stringify(jobRow(r.tips.get('cost|2025|done'), 'Day-First Import')));
  ok('  a job\'s name is shown as text, never markup',
    Boolean(jobRow(r.tips.get('cost|*|done'), TRICKY)) && r.tips.get('cost|*|done').markup === 0,
    JSON.stringify((r.tips.get('cost|*|done') || {}).rows));

  // Each stage counts every entry of its jobs, in its own card and here.
  const doneSpend = await shownOf(page, 'done|*|actual'), ipSpend = await shownOf(page, 'ip|*|actual');
  ok(`(control) Completed's Actual Cost and In Progress's Actual Spend are every entry of their jobs, the undated `
     + `and day-first ones too (${money(stageSpend('done'))}, ${money(stageSpend('ip'))})`,
    doneSpend === money(stageSpend('done')) && ipSpend === money(stageSpend('ip')), `${doneSpend}, ${ipSpend}`);
  ok('under All years, each stage\'s Actual Cost in its card is Cost Booked\'s On <stage> Jobs: Completed\'s is On '
     + 'Completed Jobs, In Progress\'s On Jobs In Progress',
    card && doneSpend === tileOf(card, 'done').value && ipSpend === tileOf(card, 'ip').value
    && doneSpend === money(stageSpend('done')) && ipSpend === money(stageSpend('ip')),
    `${doneSpend} / ${tileOf(card, 'done').value}, ${ipSpend} / ${tileOf(card, 'ip').value}`);
  ok(`  and On Awarded Jobs is every entry of the awarded jobs (${money(stageSpend('aw'))}), which their own card shows no spend for`,
    tileOf(card, 'aw').value === money(stageSpend('aw')) && !(await shownOf(page, 'aw|*|actual')), tileOf(card, 'aw').value);

  // A job in progress since 2025: whole in In Progress, split in Cost Booked.
  const ip25 = await shownOf(page, 'ip|2025|actual');
  ok('(control) In Progress counts Franklin Regional, in progress since September 2025, whole in 2025: Actual Spend '
     + '$223,200, every entry of both years', ip25 === '$223,200', ip25);
  const ipTip = await tipOf(page, 'ip|2025|actual');
  ok('(control)   its breakdown splits that spend by the years its entries are dated in: 2025 $89,000 · 2026 $134,200',
    ipTip && ipTip.text.includes('entries: 2025 $89,000 · 2026 $134,200'), ipTip ? ipTip.text.slice(0, 240) : 'none');
  ok('  Cost Booked splits it so: 2 entries, $89,000 under 2025, and 3 entries, $134,200 under 2026',
    same(jobRow(r.tips.get('cost|2025|ip'), 'Franklin Regional'), ['Franklin Regional', 'In Progress', '2', '$89,000'])
    && same(jobRow(r.tips.get('cost|2026|ip'), 'Franklin Regional'), ['Franklin Regional', 'In Progress', '3', '$134,200'])
    && same(jobRow(r.tips.get('cost|*|ip'), 'Franklin Regional'), ['Franklin Regional', 'In Progress', '5', '$223,200']),
    JSON.stringify([jobRow(r.tips.get('cost|2025|ip'), 'Franklin Regional'), jobRow(r.tips.get('cost|2026|ip'), 'Franklin Regional')]));

  // ── 2026 ──
  let picked = await choose(page, P['2026']);
  exp  = expectedCard(P['2026']);
  card = await readCard(page);
  ok('choosing 2026 on the year picker: Cost Booked goes by month of entry, a row a month with entries, newest first',
    picked && card && card.basis === exp.basis && card.heads[0] === 'Month'
    && same(labels(card), ['Oct 2026', 'Jun 2026', 'May 2026', 'Apr 2026', 'Mar 2026', 'Feb 2026', 'Jan 2026']),
    JSON.stringify([picked, card && card.basis, labels(card)]));
  ok('  each month: its jobs and their cost by stage — the survey on the bidding job under Other in March',
    !rowsDiff(card, exp), rowsDiff(card, exp));
  const sums = c => (c ? ['jobs', 'done', 'ip', 'aw', 'other', 'total'].map(f => {
    const i = c.heads.indexOf(COL_HEAD[f]);
    return i < 0 ? 0 : c.rows.reduce((s, row) => s + num(row[i].text), 0);
  }) : null);
  // A year's row under All years: worked out by hand, and as the card drew it.
  const yearRow = y => HAND['all years'].rows.find(x => x[0] === y).slice(2);
  const drawnRow = y => {
    const row = allYears && allYears.rows.find(x => x[0].text === y);
    return row ? ['done', 'ip', 'aw', 'other', 'total'].map(f => {
      const i = allYears.heads.indexOf(COL_HEAD[f]);
      return i < 0 ? 0 : num(row[i].text);
    }) : null;
  };
  ok('  the months add up to 2026\'s row under All years, stage by stage',
    card && same(sums(card).slice(1), yearRow('2026')) && same(drawnRow('2026'), yearRow('2026')),
    JSON.stringify([sums(card), drawnRow('2026')]));
  ok('  the tiles narrow to 2026: the cost booked in it, the part on each stage, the 6 jobs with entries over 11 entries',
    !tilesDiff(card, exp), tilesDiff(card, exp));
  ok('  a note: the 1 entry with no date that can be read ($6,300) is in no period', !noteDiff(card, exp), noteDiff(card, exp));
  r = await checkTips(page, card, exp);
  tipsOk('  every figure\'s breakdown lists exactly its jobs and adds up to it', r);
  ok('  a month\'s breakdown says what it counts: the entries dated in it, on jobs now in its stage',
    /dated in Mar 2026/.test((r.tips.get('cost|2026-03|other') || {}).how || '')
    && /in no stage/.test((r.tips.get('cost|2026-03|other') || {}).how || ''), (r.tips.get('cost|2026-03|other') || {}).how);
  const ip26 = await shownOf(page, 'ip|*|actual');
  ok('  In Progress counts only Latrobe Multi, started in March 2026, whole ($55,700, its undated entry too); Cost '
     + 'Booked\'s On Jobs In Progress is 2026\'s entries of both, Franklin Regional\'s 3 for $134,200 among them ($183,600)',
    picked && ip26 === '$55,700' && tileOf(card, 'ip').value === '$183,600'
    && same(jobRow(r.tips.get('cost|*|ip'), 'Franklin Regional'), ['Franklin Regional', 'In Progress', '3', '$134,200']),
    `${ip26}, ${tileOf(card, 'ip').value}`);

  // ── Q1 2026 ──
  picked = await choose(page, P['Q1 2026']);
  exp  = expectedCard(P['Q1 2026']);
  card = await readCard(page);
  ok('Q1 on the part picker: January to March 2026 only, newest first, Other still there for March\'s survey',
    picked && same(labels(card), ['Mar 2026', 'Feb 2026', 'Jan 2026']) && !rowsDiff(card, exp), rowsDiff(card, exp) || JSON.stringify(labels(card)));
  ok('  the tiles narrow to Q1 2026', !tilesDiff(card, exp), tilesDiff(card, exp));
  ok('  the note still counts the entry with no date', !noteDiff(card, exp), noteDiff(card, exp));
  r = await checkTips(page, card, exp);
  tipsOk('  every figure\'s breakdown lists exactly its jobs and adds up to it', r);

  // ── May 2026 ──
  picked = await choose(page, P['May 2026']);
  exp  = expectedCard(P['May 2026']);
  card = await readCard(page);
  ok('May: May 2026 alone, and no Other column or tile — the bidding job has no entry in May',
    picked && same(labels(card), ['May 2026']) && !rowsDiff(card, exp) && !card.heads.includes('Other'),
    rowsDiff(card, exp) || JSON.stringify(card && card.heads));
  ok('  the tiles narrow to May 2026, with no On Other Jobs', !tilesDiff(card, exp), tilesDiff(card, exp));
  ok('  the note counts the entry with no date', !noteDiff(card, exp), noteDiff(card, exp));
  r = await checkTips(page, card, exp);
  tipsOk('  every figure\'s breakdown lists exactly its jobs and adds up to it', r);

  // ── May 2025: the year changes, May stays ──
  picked = await choose(page, P['May 2025']);
  exp  = expectedCard(P['May 2025']);
  card = await readCard(page);
  ok('2025 on the year picker keeps May: no entry has a month to read in May 2025, and the card says so',
    picked && card && card.empty === exp.empty && !card.tiles.length && !card.rows.length,
    JSON.stringify([picked, card && card.empty]));
  ok('  the note counts both entries in no period: the one with no date and the day-first one, whose "month 14" is no '
     + 'month (2 entries, $27,900)', !noteDiff(card, exp), noteDiff(card, exp));

  // ── Q2 2025 ──
  picked = await choose(page, P['Q2 2025']);
  exp  = expectedCard(P['Q2 2025']);
  card = await readCard(page);
  ok('Q2 2025: June\'s entry alone; the day-first entry, of 14 May, is in no quarter',
    picked && same(labels(card), ['Jun 2025']) && !rowsDiff(card, exp) && !tilesDiff(card, exp),
    rowsDiff(card, exp) || tilesDiff(card, exp));
  ok('  the note counts it with the entry with no date (2 entries, $27,900)', !noteDiff(card, exp), noteDiff(card, exp));
  r = await checkTips(page, card, exp);
  tipsOk('  every figure\'s breakdown lists exactly its jobs and adds up to it', r);

  // ── The whole of 2025 ──
  picked = await choose(page, P['2025']);
  exp  = expectedCard(P['2025']);
  card = await readCard(page);
  ok('Whole year 2025: a row a month, and the day-first entry in a "2025, month not set" row last',
    picked && same(labels(card), ['Dec 2025', 'Nov 2025', 'Sep 2025', 'Aug 2025', 'Jul 2025', 'Jun 2025', 'Mar 2025',
      '2025, month not set']) && same(card.loose, ['2025, month not set']), JSON.stringify(labels(card)));
  ok('  each month: its jobs and their cost by stage, and no Other column — the bidding job has no entry in 2025',
    !rowsDiff(card, exp) && !card.heads.includes('Other'), rowsDiff(card, exp));
  ok('  the months and the month-not-set row add up to 2025\'s row under All years, stage by stage',
    card && same(sums(card).slice(1), yearRow('2025')) && same(drawnRow('2025'), yearRow('2025')),
    JSON.stringify([sums(card), drawnRow('2025')]));
  ok('  the tiles narrow to 2025: the 4 jobs with entries over 8 entries, the day-first one among them',
    !tilesDiff(card, exp), tilesDiff(card, exp));
  ok('  the note counts only the entry with no date ($6,300)', !noteDiff(card, exp), noteDiff(card, exp));
  r = await checkTips(page, card, exp);
  tipsOk('  every figure\'s breakdown lists exactly its jobs and adds up to it', r);
  ok('  the month-not-set row\'s breakdown is the day-first entry: Day-First Import, 1 entry, $21,600',
    same((r.tips.get('cost|2025-?|done') || {}).rows, [['Day-First Import', 'Completed', '1', '$21,600']]),
    JSON.stringify((r.tips.get('cost|2025-?|done') || {}).rows));
  const ipSep = await shownOf(page, 'ip|2025-09|actual'), ipAll25 = await shownOf(page, 'ip|*|actual');
  ok('  In Progress counts Franklin Regional whole in September 2025, the month it started ($223,200); Cost Booked\'s '
     + 'On Jobs In Progress is its 2025 entries alone — September $25,000, December $64,000 ($89,000)',
    picked && ipSep === '$223,200' && ipAll25 === '$223,200' && tileOf(card, 'ip').value === '$89,000'
    && same(jobRow(r.tips.get('cost|2025-09|ip'), 'Franklin Regional'), ['Franklin Regional', 'In Progress', '1', '$25,000'])
    && same(jobRow(r.tips.get('cost|2025-12|ip'), 'Franklin Regional'), ['Franklin Regional', 'In Progress', '1', '$64,000']),
    `${ipSep}, ${ipAll25}, ${tileOf(card, 'ip').value}`);

  // ── 2027: awarded work set to start, nothing spent in it ──
  picked = await choose(page, P['2027']);
  exp  = expectedCard(P['2027']);
  card = await readCard(page);
  ok('2027, the year an award is set to start: no daily entries dated in it, said so, and the note for the undated entry',
    picked && card && card.empty === exp.empty && !card.rows.length && !noteDiff(card, exp),
    JSON.stringify([picked, card && card.empty, card && card.note]));

  // ── Back to every year ──
  picked = await choose(page, P['all years']);
  card = await readCard(page);
  ok('back on All years the card is as it was, the part picker gone',
    picked && Boolean(card) && same(card, allYears), first(card && card.rows, allYears && allYears.rows));

  // ── The bid is won ──
  // A poll brings the bidding job back as Awarded. The stage is the one each
  // job is in now, so its survey moves from Other to Awarded, and with no job
  // outside the stages left with entries the Other column goes. A breakdown
  // pinned open follows its figure through the redraw, with the new figure.
  const won = { bid1: 'Awarded' };
  exp = expectedCard(P['all years'], won);
  const pinnedAw = await clickFig(page, 'cost|*|aw');
  await page.evaluate(() => { getProj('bid1').status = 'Awarded'; renderHomeTab(); });
  const followed = await readTip(page);
  await closeTip(page);
  card = await readCard(page);
  ok('the bid won (a poll brings it back Awarded): its survey moves from Other to Awarded, and with no job outside '
     + 'the stages left with entries the Other column and tile go',
    !rowsDiff(card, exp) && !tilesDiff(card, exp) && !card.heads.includes('Other')
    && tileOf(card, 'aw').value === money(stageSpend('aw') + stageSpend('other')), rowsDiff(card, exp) || tilesDiff(card, exp));
  ok('  a breakdown pinned open on On Awarded Jobs follows the redraw, with the new figure and the won job in it',
    pinnedAw && followed && followed.pinned && followed.fig === tileOf(card, 'aw').value
    && same(followed.rows, expectedTip(exp, 'cost|*|aw').rows), JSON.stringify(followed && [followed.fig, followed.rows]));

  ok('(control) no page errors', !errors.length, errors.join(' | '));
  await ctx.close();

  // ── A touch screen ──
  const touch = await openPage(browser, cfg, { viewport: { width: 1024, height: 768 }, hasTouch: true, isMobile: true });
  let tapped = await centre(touch.page, 'cost|*|total');
  if (tapped) tapped = await touch.page.locator('#home-content [data-sb="cost|*|total"]').tap({ timeout: 5000 }).then(() => true, () => false);
  const tt = tapped ? await readTip(touch.page) : null;
  ok('a tap opens a Cost Booked breakdown where there is no hover, pinned, with every job',
    tt && tt.pinned && tt.fig === money(ALL.totals.total) && tt.rows.length === ALL.totals.jobs, JSON.stringify(tt && [tt.fig, tt.rows.length]));
  ok('(control)   and no page errors there', !touch.errors.length, touch.errors.join(' | '));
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
