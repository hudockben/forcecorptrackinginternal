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
 * entry, on any job, in the period its own date falls in, costed as the job's
 * Actual Cost is (the entry's imported total where it has one, else its labor,
 * equipment and material) and split by the stage the job is in now, Other for
 * a job in none (bidding, on hold or no status). The one exception is history
 * keyed in late: a completed job whose every entry is dated after it finished
 * (keyed in once the job was done, so dated the day each was saved) counts
 * them in the year it finished, with no month, as the Completed card counts
 * the job. scripts/test-home-metrics.js checks the sums (_homeCostView) in
 * Node; this checks what reaches the screen. Turf (tracker.html) and Paving
 * (paving.html) run the same code, so both are checked, on three books.
 *
 * The main book has jobs in every stage, one bidding and one on hold, with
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
 *     In Progress, On Awarded Jobs, On Other Jobs ("bidding, on hold or no
 *     status", only then) and Jobs With Entries, which counts the jobs with an
 *     entry in the period — not the award or the job on hold that have none —
 *     over how many entries;
 *   - a year, a quarter and a month chosen on the heading's pickers, as a
 *     person would: the rows go by month, the tiles narrow to the period, a
 *     year's months add up to its row under All years, the Other column comes
 *     and goes with the bidding job's entries, a period with no entries says
 *     so, and back on All years the card is as it was. The year picker's
 *     tooltip says it narrows Cost Booked too;
 *   - every figure's breakdown, pinned by a click: exactly the jobs behind it,
 *     each with what its entries in the figure cost, then how many there are,
 *     high to low, adding up to the figure (a Jobs figure, or a row's own
 *     cell, lists as many jobs as it counts), and under each job's name the
 *     status it has now. It is headed with its tile's label (On Completed
 *     Jobs, not "On Completed"), and says what it counts and that it costs
 *     the entries as the job's Actual Cost is, not "as on Cost Tracking". A
 *     job's name is shown as text, never markup; a tap opens one on a touch
 *     screen;
 *   - the entry with no date that can be read: in All years' No date row, in
 *     no year, quarter or month, and a note says so, with its cost. The
 *     day-first entry: in 2025's row; in the whole of 2025 in the "2025, month
 *     not set" row, which a note says holds an entry whose month cannot be
 *     read, as its breakdown says under the job's name; in a quarter or a
 *     month of 2025 a note of its own says it is counted in 2025 with no
 *     month, so not in the period;
 *   - under All years each stage's Actual Cost in its own card is Cost
 *     Booked's On <stage> Jobs: both count every entry of those jobs (the
 *     Awarded card shows no spend, so its jobs' entries are summed here);
 *   - a job in progress since 2025, with entries in both years, counts whole —
 *     every entry — in In Progress, in 2025 and in September 2025, the month it
 *     started, while Cost Booked splits it: 2025's entries under 2025, 2026's
 *     under 2026;
 *   - on a phone, 360, 390 and 414 px wide, a tap on Cost Booked's tile pins
 *     its breakdown with every cell of the Cost Booked column inside the
 *     panel. It was the last of four columns, past the panel's right edge.
 *
 * The late book is history keyed in late: Archive Oval, finished 05/19/2023 by
 * its Projected Completion, and Old Mill Courts, which has no dates and is
 * filed under 2022 with Set years through its dialog, every entry of both
 * dated 11/02/2026. They count in 2023 and 2022 under All years, in the "month
 * not set" row of the whole of their year, and in no quarter or month of it,
 * a note saying so; November 2026, the month they are dated in, leaves them
 * out, a note saying where they count. Each one's breakdown says under its
 * name when it finished. Controls: Ridge Fields, finished with an entry before
 * its Projected Completion and one after, and Valley Turf, in progress with
 * every entry after its start, keep every entry on its date; under All years
 * every entry counts once, and Completed's Actual Cost is still On Completed
 * Jobs.
 *
 * The odd book has figures that came out wrong: a completed job's entries of
 * $1,000.29, $28.11 and $0.10, which added one by one make $1,028.4999…, show
 * one dollar figure on Completed's Actual Cost and On Completed Jobs (added
 * year by year they made $1,028.50, a dollar more); a month whose entries net
 * to -$0.30 shows $0, never -$0; a month booked below nothing, or with a stage
 * below nothing, gives no tile a share of the cost; an entry dated in 2062,
 * after today whatever the machine's date, is counted and a note says so.
 *
 * Checks marked (control) pass on the code before the change they cover too:
 * the main book's on the code before Cost Booked (503ca30), the late book's,
 * the odd book's and the phones' on the code before late-keyed history and
 * the phone layout (731f7a8). They show the book reads there as the rest of
 * the checks expect.
 *
 * Harness (see test-home-stage-breakdown-browser.js): served over HTTP, every
 * API stubbed, and fct_division must match the page or it bounces to
 * divisions.html. Mathis's greeting is marked seen, so no bubble sits over the
 * page. The page's own today is read for the entries dated after it; nothing
 * else here depends on the machine's date.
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

// ── Reading dates as the page does ──────────────────────────────────────────
// An entry's date as the page sorts it: YYYY-MM-DD, an imported M/D/YYYY made
// so, or '' when it cannot be read. A day-first 14/05/2025 comes out
// 2025-14-05: a year, and a month that is no month.
const sortDate = s => {
  const t = String(s || '').trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(t);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(t);
  return m ? `${m[3].length === 2 ? '20' + m[3] : m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}` : '';
};
// The month an entry reads as: 'YYYY-MM', 'YYYY-' for a year with no month,
// null for no date.
const readsOf = s => {
  const d = sortDate(s);
  return !d ? null : /^(0[1-9]|1[0-2])$/.test(d.slice(5, 7)) ? d.slice(0, 7) : d.slice(0, 5);
};
const usDate = d => `${d.slice(5, 7)}/${d.slice(8, 10)}/${d.slice(0, 4)}`;

// ── The books ───────────────────────────────────────────────────────────────
const job = (id, name, status, contract, bid, o = {}) => ({
  id, 'project-name': name, status, 'contract-value': String(contract),
  'start-date': o.start || '', 'end-date': o.end || '',
  bidItems: [{ id: 'b1', cost_code: '100', sub_code: 'Turf', quantity: 1, unit_cost: bid, unit: 'LS', change_orders: [] }],
});
// An imported entry: its total stands, whatever hours ride on it (8 h at $30
// would cost $240).
const imported = total => ({ total_cost: String(total), labor_hours: '8', rate: '30' });
// An entry keyed in: labor hours × rate, equipment hours × its rate, material.
// A return is material below nothing.
const keyed = (hrs, rate, eqRate, eqHrs, material) => ({ total_cost: '', labor_hours: String(hrs), rate: String(rate),
  equip_unit_cost: String(eqRate), equip_hours: String(eqHrs), material_cost: String(material) });
// A book: its jobs, and their entries as [job, the date as stored, the month
// it reads as ('YYYY-MM'; 'YYYY-' for a year with no month; null for no
// date), how it is costed, what it costs]. The stubs serve it.
function book(name, projects, entries) {
  for (const [pid, date, reads, f, cost] of entries) {
    const t = Number(f.total_cost) || 0;
    const built = Number(f.rate) * Number(f.labor_hours) + (Number(f.equip_unit_cost) || 0) * (Number(f.equip_hours) || 0)
                + (Number(f.material_cost) || 0);
    if ((t > 0 ? t : built) !== cost) throw new Error(`the ${name} book: ${pid} ${date} costs ${t > 0 ? t : built}, not ${cost}`);
    if (readsOf(date) !== reads) throw new Error(`the ${name} book: ${pid} ${date} reads as ${readsOf(date)}, not ${reads}`);
    if (!projects.some(p => p.id === pid)) throw new Error(`the ${name} book: no job ${pid}`);
  }
  const rows = entries.map(([pid, date, , fields], i) => ({ id: 'r' + i, _projectId: pid, date,
    cost_code: '100', sub_code: 'Turf', quantity: '1', ...fields }));
  return { name, projects, entries, rows };
}

// The main book. The name is markup on purpose: it must come out as text.
const TRICKY = 'Hempfield <b>Softball</b> & Sons';
const MAIN = book('main', [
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
], [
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
]);

// The late book: history keyed in late, beside jobs whose entries keep their
// dates. Every entry here is a whole dollar amount.
const LATE = book('late', [
  job('l1', 'Archive Oval',    'Complete',    760000, 590000, { start: '2023-03-06', end: '2023-05-19' }),
  job('l2', 'Old Mill Courts', 'Complete',    410000, 330000),   // no dates: filed under 2022 with Set years
  job('l3', 'Ridge Fields',    'Complete',    520000, 400000, { start: '2022-04-04', end: '2022-09-30' }),
  job('l4', 'Valley Turf',     'In Progress', 980000, 760000, { start: '2024-04-01', end: '2027-06-30' }),
], [
  // Finished 05/19/2023; every entry keyed in on 11/02/2026.
  ['l1', '2026-11-02', '2026-11', imported(18400),             18400],
  ['l1', '2026-11-02', '2026-11', keyed(40, 35, 95, 10, 7300),  9650],   // 1,400 + 950 + 7,300
  ['l1', '2026-11-02', '2026-11', imported(4200),               4200],
  // No dates of its own: dated by its entries until it is filed by hand.
  ['l2', '2026-11-02', '2026-11', imported(12300),             12300],
  ['l2', '2026-11-02', '2026-11', keyed(24, 40, 0, 0, 4740),    5700],   // 960 + 4,740
  // Finished 09/30/2022: one entry after, one before.
  ['l3', '2026-11-02', '2026-11', imported(2400),               2400],
  ['l3', '2022-05-16', '2022-05', imported(7800),               7800],
  // In progress since 04/01/2024: every entry after its start.
  ['l4', '2026-11-02', '2026-11', imported(6500),               6500],
  ['l4', '2025-07-14', '2025-07', keyed(56, 34, 0, 0, 9096),   11000],   // 1,904 + 9,096
]);
// What Set years files, through its dialog.
const HAND_SET = { l2: '2022' };

// The odd book. Each job's entries are listed newest first, which is the
// order they reach the job whichever load brings them (the last 90 days
// first, the history after): the odd cents need it.
const ODD = book('odd', [
  job('o1', 'Odd Cents Field', 'Complete',     90000,  70000, { start: '2025-09-02', end: '2026-02-27' }),
  job('o2', 'Return Yard',     'In Progress', 300000, 240000, { start: '2025-01-06', end: '2026-12-18' }),
  job('o3', 'Work Yard',       'In Progress', 250000, 200000, { start: '2025-01-06', end: '2027-05-28' }),
  job('o4', 'Early Buy',       'Awarded',     180000, 140000, { start: '2027-03-01' }),
], [
  // One by one, $1,000.29 + $28.11 + $0.10 makes $1,028.4999…, which rounds
  // to $1,028; 2026's $1,000.29 and 2025's $28.21 added make $1,028.50.
  ['o1', '2026-02-09', '2026-02', imported(1000.29),          1000.29],
  ['o1', '2025-10-14', '2025-10', imported(28.11),              28.11],
  ['o1', '2025-09-03', '2025-09', imported(0.1),                  0.1],
  ['o2', '2025-08-12', '2025-08', keyed(0, 0, 0, 0, -2000),     -2000],   // a return
  ['o2', '2025-06-17', '2025-06', keyed(0, 0, 0, 0, -2000),     -2000],   // a return
  ['o2', '2025-04-22', '2025-04', keyed(0, 0, 0, 0, -120.3),   -120.3],   // a return: April nets to -$0.30
  ['o2', '2025-04-08', '2025-04', keyed(4, 30, 0, 0, 0),          120],
  ['o3', '2062-04-15', '2062-04', imported(4250),                4250],   // dated years ahead
  ['o3', '2025-06-10', '2025-06', keyed(25, 40, 0, 0, 0),        1000],   // work
  ['o4', '2025-08-19', '2025-08', keyed(0, 0, 0, 0, 3000),       3000],   // bought ahead of a 2027 start
]);

// ── What Cost Booked should show ────────────────────────────────────────────
const STAGE_OF  = { Complete: 'done', 'Substantially Complete': 'done', 'In Progress': 'ip', Awarded: 'aw' };
const STAGE_NOW = { done: 'Completed', ip: 'In Progress', aw: 'Awarded', other: 'Other' };
const MM = Array.from({ length: 12 }, (_, i) => String(i + 1).padStart(2, '0'));
const MONTHS = { '': MM, Q1: MM.slice(0, 3), Q2: MM.slice(3, 6), Q3: MM.slice(6, 9), Q4: MM.slice(9) };
MM.forEach(m => { MONTHS[m] = [m]; });
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September',
                     'October', 'November', 'December'];
// The period's name, as the card writes it.
const periodName = p => (!p.year ? 'all years' : !p.part ? p.year
  : /^Q/.test(p.part) ? `${p.part} ${p.year}` : `${MONTH_NAMES[Number(p.part) - 1]} ${p.year}`);
// The row an entry's own date puts it in under the period, or null: its year
// ('' for no date) every year; with a year chosen, 'YYYY-MM', or 'YYYY-?' for
// an entry of the year with no month (a whole year only).
function ownRow(reads, period) {
  if (!period.year) return reads ? reads.slice(0, 4) : '';
  if (!reads || reads.slice(0, 4) !== period.year) return null;
  const m = reads.slice(5);
  if (!m) return period.part ? null : period.year + '-?';
  return MONTHS[period.part].includes(m) ? period.year + '-' + m : null;
}
// The row a year with no month goes in: where a late job's entries count.
const lateRow = (year, period) => (!period.year ? year : year !== period.year || period.part ? null : year + '-?');
// The year a completed job's entries count in when every dated one is after
// it finished — after its Projected Completion, or after the year it is
// filed under by hand — else '': its entries keep their dates.
function lateYear(p, stage, mine, set) {
  if (stage !== 'done') return '';
  const pc  = /^\d{4}-\d{2}-\d{2}/.test(p['end-date'] || '') ? p['end-date'].slice(0, 10) : '';
  const end = set ? set + '-12-31' : pc;
  if (!end) return '';
  const dated = mine.map(e => sortDate(e[1])).filter(Boolean);
  return dated.length && dated.every(d => d > end) ? (set || pc.slice(0, 4)) : '';
}
const tally = () => ({ entries: 0, cost: 0 });
const add   = (t, v) => { t.entries++; t.cost += v; };
const sumUp = xs => xs.reduce((o, x) => ({ entries: o.entries + x.entries, cost: o.cost + x.cost }), tally());
// Cost Booked for the period, from a book: its rows and totals, each keeping
// a record per job, and what it leaves out — entries with no date that can be
// read (undated), the chosen year's with no month to read (unread) and late
// ones counted in it (lateOut), out of a quarter or a month — late entries
// dated in the period that count in another (away), and those dated after
// `today` (ahead). `now` gives a job a status other than the book's, `hand`
// the year Set years files it under. Each job's sums are added entry by entry
// in the book's order, as the page adds them.
function costBooked(bk, period, o = {}) {
  const now = o.now || {}, hand = o.hand || {}, today = o.today || '';
  const bucket = () => ({ jobs: 0, entries: 0, done: 0, ip: 0, aw: 0, other: 0, total: 0, list: [] });
  const v = { rows: {}, totals: bucket(), undated: tally(), unread: tally(), lateOut: tally(),
              away: { entries: 0, cost: 0, jobs: 0 }, ahead: tally() };
  for (const p of bk.projects) {
    const status = now[p.id] || p.status || '';
    const stage  = STAGE_OF[status] || 'other';
    const mine   = bk.entries.filter(e => e[0] === p.id);
    const late   = lateYear(p, stage, mine, hand[p.id] || '');
    const finished = !late ? '' : hand[p.id] ? `filed under ${late} by hand` : `Projected Completion ${usDate(p['end-date'])}`;
    const keys = {}, whole = tally();
    let away = false;
    for (const [, date, reads, , cost] of mine) {
      const d   = sortDate(date);
      const own = ownRow(reads, period);
      const key = late ? lateRow(late, period) : own;
      if (late && d && own !== null && (period.year ? key === null : own !== key)) { add(v.away, cost); away = true; }
      if (key === null) {
        if (!d) add(v.undated, cost);
        else if (late) { if (late === period.year && own === null) add(v.lateOut, cost); }
        else if (d.slice(0, 4) === period.year && !reads.slice(5)) add(v.unread, cost);
        continue;
      }
      const x = keys[key] || (keys[key] = { entries: 0, cost: 0, unread: tally() });
      add(x, cost);
      if (!late && /\?$/.test(key)) add(x.unread, cost);
      add(whole, cost);
      if (today && !late && d > today && reads.slice(5)) add(v.ahead, cost);
    }
    if (away) v.away.jobs++;
    const ks = Object.keys(keys);
    if (!ks.length) continue;
    const rec = x => ({ name: p['project-name'], stage, status, entries: x.entries, cost: x.cost, late, finished, unread: x.unread });
    const unread = tally();
    for (const k of ks) {
      const x = keys[k], r = v.rows[k] || (v.rows[k] = bucket());
      r.jobs++; r.entries += x.entries; r[stage] += x.cost; r.total += x.cost; r.list.push(rec(x));
      unread.entries += x.unread.entries; unread.cost += x.unread.cost;
    }
    const t = v.totals;
    t.jobs++; t.entries += whole.entries; t[stage] += whole.cost; t.total += whole.cost;
    t.list.push(rec({ ...whole, unread }));
  }
  return v;
}
// Newest first; the No date and "month not set" rows last.
const byRow = (a, b) => {
  const loose = k => k === '' || /\?$/.test(k);
  return loose(a) !== loose(b) ? (loose(a) ? 1 : -1) : a < b ? 1 : a > b ? -1 : 0;
};
const same  = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const canon = o => JSON.stringify(o ? Object.keys(o).sort().map(k => [k, o[k]]) : null);
const pair  = t => [t.entries, t.cost];
// What a period leaves out, as the hand-worked tables write it.
const leftOf = v => Object.fromEntries([
  ['away',    v.away.entries    ? [v.away.entries, v.away.cost, v.away.jobs] : null],
  ['lateOut', v.lateOut.entries ? pair(v.lateOut) : null],
  ['unread',  v.unread.entries  ? pair(v.unread)  : null],
  ['undated', v.undated.entries ? pair(v.undated) : null]].filter(([, x]) => x));
// What a whole year's "month not set" row holds: late entries, and entries
// whose month cannot be read.
const notSetOf = (v, period) => {
  const row = period.year && !period.part ? v.rows[period.year + '-?'] : null;
  if (!row) return null;
  const late = sumUp(row.list.filter(j => j.late)), unread = sumUp(row.list.map(j => j.unread));
  return Object.fromEntries([['late', late.entries ? pair(late) : null], ['unread', unread.entries ? pair(unread) : null]]
    .filter(([, x]) => x));
};
// The model must say what the hand-worked figures say, or the book is wrong.
// Each hand-worked period: its rows top to bottom as [row, jobs, Completed,
// In Progress, Awarded, Other, Total], what it leaves out and, for a whole
// year, what its "month not set" row holds.
function handWorked(bk, period, o, h) {
  const v = costBooked(bk, period, o);
  const rows = Object.keys(v.rows).sort(byRow).map(k => [k, ...['jobs', 'done', 'ip', 'aw', 'other', 'total'].map(f => v.rows[k][f])]);
  if (!same(rows, h.rows) || canon(leftOf(v)) !== canon(h.left || {}) || canon(notSetOf(v, period)) !== canon(h.notSet || null)) {
    throw new Error(`the ${bk.name} book: ${periodName(period)} works out as ${JSON.stringify([rows, leftOf(v), notSetOf(v, period)])}`);
  }
}

// The main book's periods, each chosen on the pickers in turn.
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
// Worked out by hand from the main book's entries.
const HAND = {
  'all years': { rows: [
    ['2026',    6, 124950, 183600, 14800, 1560, 324910],
    ['2025',    4, 177500,  89000,     0,    0, 266500],
    ['',        1,      0,   6300,     0,    0,   6300]] },
  '2026': { left: { undated: [1, 6300] }, rows: [
    ['2026-10', 2,      0,  52900, 14800,    0,  67700],
    ['2026-06', 1,   7000,      0,     0,    0,   7000],
    ['2026-05', 2,  73200,  34000,     0,    0, 107200],
    ['2026-04', 1,      0,  11000,     0,    0,  11000],
    ['2026-03', 3,  26750,  38400,     0, 1560,  66710],
    ['2026-02', 1,  18000,      0,     0,    0,  18000],
    ['2026-01', 1,      0,  47300,     0,    0,  47300]] },
  'Q1 2026': { left: { undated: [1, 6300] }, rows: [
    ['2026-03', 3,  26750,  38400,     0, 1560,  66710],
    ['2026-02', 1,  18000,      0,     0,    0,  18000],
    ['2026-01', 1,      0,  47300,     0,    0,  47300]] },
  'May 2026': { left: { undated: [1, 6300] }, rows: [
    ['2026-05', 2,  73200,  34000,     0,    0, 107200]] },
  // The day-first entry is counted in 2025 with no month: not in May.
  'May 2025': { left: { unread: [1, 21600], undated: [1, 6300] }, rows: [] },
  'Q2 2025':  { left: { unread: [1, 21600], undated: [1, 6300] }, rows: [
    ['2025-06', 1,   9000,      0,     0,    0,   9000]] },
  '2025': { left: { undated: [1, 6300] }, notSet: { unread: [1, 21600] }, rows: [
    ['2025-12', 1,      0,  64000,     0,    0,  64000],
    ['2025-11', 1,  58000,      0,     0,    0,  58000],
    ['2025-09', 1,      0,  25000,     0,    0,  25000],
    ['2025-08', 1,  31500,      0,     0,    0,  31500],
    ['2025-07', 1,  15400,      0,     0,    0,  15400],
    ['2025-06', 1,   9000,      0,     0,    0,   9000],
    ['2025-03', 1,  42000,      0,     0,    0,  42000],
    ['2025-?',  1,  21600,      0,     0,    0,  21600]] },
  '2027': { left: { undated: [1, 6300] }, rows: [] },
};
for (const p of PERIODS) {
  if (periodName(p) !== p.name) throw new Error(`the main book: ${p.name} is named ${periodName(p)}`);
  handWorked(MAIN, p, {}, HAND[p.name]);
}
// The late book's periods, worked out by hand: before Set years files Old
// Mill Courts, and after.
const LP = {
  all:  { year: '',     part: '' },
  y23:  { year: '2023', part: '' },
  q223: { year: '2023', part: 'Q2' },
  y22:  { year: '2022', part: '' },
  nov:  { year: '2026', part: '11' },
};
handWorked(LATE, LP.all, {}, { left: { away: [3, 32250, 1] }, rows: [
  ['2026', 3, 20400,  6500, 0, 0, 26900],
  ['2025', 1,     0, 11000, 0, 0, 11000],
  ['2023', 1, 32250,     0, 0, 0, 32250],
  ['2022', 1,  7800,     0, 0, 0,  7800]] });
const LATE_HAND = [
  [LP.all,  { left: { away: [5, 50250, 2] }, rows: [
    ['2026',    2,  2400,  6500, 0, 0,  8900],
    ['2025',    1,     0, 11000, 0, 0, 11000],
    ['2023',    1, 32250,     0, 0, 0, 32250],
    ['2022',    2, 25800,     0, 0, 0, 25800]] }],
  [LP.y23,  { notSet: { late: [3, 32250] }, rows: [
    ['2023-?',  1, 32250,     0, 0, 0, 32250]] }],
  [LP.q223, { left: { lateOut: [3, 32250] }, rows: [] }],
  [LP.y22,  { notSet: { late: [2, 18000] }, rows: [
    ['2022-05', 1,  7800,     0, 0, 0,  7800],
    ['2022-?',  1, 18000,     0, 0, 0, 18000]] }],
  [LP.nov,  { left: { away: [5, 50250, 2] }, rows: [
    ['2026-11', 2,  2400,  6500, 0, 0,  8900]] }],
];
for (const [p, h] of LATE_HAND) handWorked(LATE, p, { hand: HAND_SET }, h);

const ALL = costBooked(MAIN, P['all years']);
// Every entry of the main book's jobs in each stage, whatever its date.
const stageSpend = st => MAIN.entries.filter(e => (STAGE_OF[MAIN.projects.find(p => p.id === e[0]).status] || 'other') === st)
  .reduce((s, e) => s + e[4], 0);

// As the card writes money: rounded to the dollar before its sign is read, so
// -$0.30 is $0.
const money = v => {
  const r = Math.sign(v) * Math.round(Math.abs(v));
  return (r < 0 ? '-$' : '$') + Math.abs(r).toLocaleString('en-US', { maximumFractionDigits: 0 });
};
const num = s => {
  const t = String(s == null ? '' : s).replace(/[^0-9.\-]/g, '');
  return t === '' || t === '-' ? null : parseFloat(t);
};
const pct = v => v.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 }) + '%';
const entriesOf = n => `${n} ${n === 1 ? 'entry' : 'entries'}`;
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const some = o => `${entriesOf(o.entries)} (${money(o.cost)})`;
const andList = xs => (xs.length > 1 ? `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}` : xs[0] || '');
const labelOf = k => (k === '' ? 'No date' : /^\d{4}$/.test(k) ? k : /\?$/.test(k) ? k.slice(0, 4) + ', month not set'
                    : MON[Number(k.slice(5)) - 1] + ' ' + k.slice(0, 4));
const COL_HEAD = { jobs: 'Jobs', done: 'Completed', ip: 'In Progress', aw: 'Awarded', other: 'Other', total: 'Total' };
// Each figure's label, on its tile and at the head of its breakdown.
const TILE = { total: 'Cost Booked', done: 'On Completed Jobs', ip: 'On Jobs In Progress', aw: 'On Awarded Jobs',
               other: 'On Other Jobs', jobs: 'Jobs With Entries' };
const CB_NOW = { done: 'completed', ip: 'in progress', aw: 'awarded', other: 'bidding, on hold or with no status' };

// The card's notes: what the period leaves out, or holds besides the entries
// dated in it, sentence by sentence.
function notesOf(v, period) {
  const name = periodName(period), y = period.year;
  const isAre = (o, a, b) => (o.entries === 1 ? a : b);
  const notes = [], away = v.away;
  if (away.entries) {
    notes.push(y
      ? `${some(away)} dated in ${name} ${isAre(away, 'is', 'are')} on ${plural(away.jobs, 'completed job')} keyed in after ${away.jobs === 1 ? 'it' : 'they'} finished, so ${isAre(away, 'it counts', 'they count')} in the year the job finished, with no month.`
      : `${some(away)} on ${plural(away.jobs, 'completed job')} ${isAre(away, 'is', 'are')} dated after the job finished — history keyed in late — so ${isAre(away, 'it counts', 'they count')} in the year it finished, not the year ${isAre(away, 'it is', 'they are')} dated in.`);
  }
  const row = y && !period.part ? v.rows[y + '-?'] : null;
  if (row) {
    const late = sumUp(row.list.filter(j => j.late)), unread = sumUp(row.list.map(j => j.unread));
    notes.push(`The "${y}, month not set" row holds ${andList([
      late.entries ? `${some(late)} keyed in after ${late.entries === 1 ? 'its' : 'their'} job finished in ${y}` : '',
      unread.entries ? `${some(unread)} whose month cannot be read` : ''].filter(Boolean))}.`);
  }
  const noMonth = sumUp([v.lateOut, v.unread]);
  if (noMonth.entries) {
    notes.push(`${some(noMonth)} counted in ${y} ${isAre(noMonth, 'has', 'have')} no month (${andList([
      v.lateOut.entries ? `${entriesOf(v.lateOut.entries)} keyed in after ${v.lateOut.entries === 1 ? 'its' : 'their'} job finished` : '',
      v.unread.entries ? `${entriesOf(v.unread.entries)} whose month cannot be read` : ''].filter(Boolean))}), so ${isAre(noMonth, 'it is', 'they are')} not in ${name}.`);
  }
  const out = v.undated;
  if (out.entries) notes.push(`${some(out)} ${isAre(out, 'carries', 'carry')} no date that can be read, so ${isAre(out, 'it is', 'they are')} in no period.`);
  if (v.ahead.entries) notes.push(`Includes ${some(v.ahead)} dated after today.`);
  return notes;
}

// The card as it should be drawn for the period: its columns, its rows (each
// cell's data-sb and text), its tiles, its notes and the line it shows with
// nothing to list.
function expectedCard(bk, period, o) {
  const v = costBooked(bk, period, o), t = v.totals;
  const name = periodName(period);
  const byMonth = Boolean(period.year);
  const other = t.list.some(j => j.stage === 'other');
  const cols = ['jobs', 'done', 'ip', 'aw', ...(other ? ['other'] : []), 'total'];
  const cell = (c, f) => (f === 'jobs' ? String(c.jobs) : money(c[f]));
  const keys = Object.keys(v.rows).sort(byRow);
  const years = keys.filter(k => /^\d{4}$/.test(k)).sort();
  const span = byMonth ? name : !years.length ? 'no dates set'
             : years.length === 1 ? years[0] : `${years[0]} – ${years[years.length - 1]}`;
  // A share only of a total above nothing, with no part below nothing.
  const shares = t.total >= 0.5 && ['done', 'ip', 'aw', 'other'].every(k => t[k] > -0.005);
  const share = x => (shares ? `${pct(x / t.total * 100)} of the cost` : '');
  const tiles = !t.jobs ? [] : [
    { key: 'cost|*|total', label: TILE.total, value: money(t.total), sub: span },
    { key: 'cost|*|done',  label: TILE.done,  value: money(t.done),  sub: share(t.done) },
    { key: 'cost|*|ip',    label: TILE.ip,    value: money(t.ip),    sub: share(t.ip) },
    { key: 'cost|*|aw',    label: TILE.aw,    value: money(t.aw),    sub: share(t.aw) },
    ...(other ? [{ key: 'cost|*|other', label: TILE.other, value: money(t.other), sub: 'bidding, on hold or no status' }] : []),
    { key: 'cost|*|jobs',  label: TILE.jobs,  value: String(t.jobs), sub: entriesOf(t.entries) },
  ];
  return {
    period, name, v, other, keys,
    basis: byMonth ? 'by month of entry' : 'by year of entry',
    heads: !t.jobs ? [] : [byMonth ? 'Month' : 'Year', ...cols.map(f => COL_HEAD[f])],
    rows: keys.map(k => [{ key: `cost|${k}|year`, text: labelOf(k) },
                         ...cols.map(f => ({ key: `cost|${k}|${f}`, text: cell(v.rows[k], f) }))]),
    tiles,
    notes: notesOf(v, period),
    empty: t.jobs ? null : !byMonth ? 'No daily entries yet.'
         : v.away.entries ? `No cost counts in ${name}.` : `No daily entries dated in ${name}.`,
  };
}
// The breakdown a figure should open: its heading, its figure and label, what
// it says it counts, and a row a job — name, cost, entries, high to low — with
// the lines under the name, and a total row once there are two jobs or more.
function expectedTip(exp, key) {
  const [, row, field] = key.split('|');
  const all = row === '*';
  const c = all ? exp.v.totals : exp.v.rows[row];
  const f = field === 'year' ? 'jobs' : field;
  const only = STAGE_NOW[f] ? f : null;
  const list = c.list.filter(j => !only || j.stage === only).slice()
    .sort((a, b) => b.cost - a.cost || a.name.localeCompare(b.name));
  const where = all ? exp.name : labelOf(row);
  const which = row === '' ? 'each daily entry whose date cannot be read'
              : all && !exp.period.year ? 'every daily entry'
              : /\?$/.test(row) ? `each daily entry counted in ${row.slice(0, 4)} with no month`
              : `each daily entry dated in ${where}`;
  const how = (f === 'jobs'
    ? `The jobs with ${which.replace(/^(every|each) /, 'a ')}, whatever their status or dates.`
    : `${which.charAt(0).toUpperCase() + which.slice(1)}${only ? ` on a job now ${CB_NOW[only]}` : ''}, costed as the job's Actual Cost is — its imported total where it has one, else its labor, equipment and material — added up by job.`)
    + (list.some(j => j.late) ? ' A completed job whose every entry is dated after it finished counts them in the year it finished, with no month.' : '');
  return {
    head: `Cost booked · ${where}`,
    fig: f === 'jobs' ? String(c.jobs) : money(c[f]),
    label: TILE[f],
    how,
    rows: list.map(j => [j.name, money(j.cost), String(j.entries)]),
    subs: list.map(j => [`now ${j.status || 'with no status'}`,
      j.late ? `every entry dated after it finished (${j.finished}): counted in ${j.late}, with no month` : '',
      j.unread.entries ? `${entriesOf(j.unread.entries)} whose month cannot be read` : ''].filter(Boolean)),
    foot: list.length > 1 ? [`Total · ${list.length} jobs`, money(list.reduce((s, j) => s + j.cost, 0)),
                             String(list.reduce((s, j) => s + j.entries, 0))] : null,
  };
}

// ── The page ────────────────────────────────────────────────────────────────
// Opens a page on a book. A job the page saves is served back as saved, as
// the server would.
async function openPage(browser, cfg, o = {}) {
  const bk   = o.book || MAIN;
  const ctx  = await browser.newContext(o.ctx || { viewport: { width: 1500, height: 1000 } });
  const page = await ctx.newPage();
  const errors = [], saved = {};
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
      return json({ rows: bk.rows.filter(r => r.date >= since).map(r => ({ ...r })), hasMore: false });
    }
    if (p === '/api/data/_batch') {
      const keys = (u.searchParams.get('keys') || '').split(',');
      const values = {};
      for (const pr of bk.projects) {
        const k = cfg.project + pr.id;
        if (keys.includes(k)) values[k] = JSON.parse(JSON.stringify(saved[k] || pr));
      }
      if (keys.includes(cfg.lists)) values[cfg.lists] = { equipment: [], employees: [], suppliers: [] };
      return json({ values });
    }
    if (p === '/api/data/' + cfg.index) return json({ value: bk.projects.map(pr => pr.id) });
    if (m === 'PUT' && p.startsWith('/api/data/')) {
      const k = decodeURIComponent(p.slice('/api/data/'.length));
      if (k.startsWith(cfg.project)) { try { saved[k] = JSON.parse(req.postData() || '{}').value; } catch { /* kept as it was */ } }
      return json({ ok: true });
    }
    if (p.startsWith('/api/data/')) return json({ value: null });
    return json({});
  });
  await page.goto((await BASE) + '/' + cfg.file);
  await page.waitForFunction(({ n, r }) => typeof projectsList !== 'undefined' && projectsList.length === n
    && getAllDailyRows().length === r, { n: bk.projects.length, r: bk.rows.length }, { timeout: 20000 });
  // Draw once more with every row in, wherever the background backfill got to.
  await page.evaluate(() => { activeTab = 'home'; renderHomeTab(); });
  await page.waitForSelector('#home-content .stage-card');
  return { ctx, page, errors, saved };
}
// The page's own today, YYYY-MM-DD.
const todayOf = page => page.evaluate(() => (typeof _localDateStr === 'function' ? _localDateStr() : ''));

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
// The breakdown on screen: pinned or not, its heading, the figure's label and
// value, how it is counted, its columns, a row a job read by column — its
// name, its Cost Booked and its Entries — with the lines under the name, the
// total row read so, every cell as drawn, and any markup a name was let in as.
const readTip = page => page.evaluate(() => {
  const t = document.querySelector('.stage-tip');
  if (!t) return null;
  const tx = e => (e ? e.textContent.replace(/\s+/g, ' ').trim() : '');
  // A job's cell without the lines under its name.
  const own = td => {
    if (!td) return '';
    const c = td.cloneNode(true);
    c.querySelectorAll('.stage-tip-sub').forEach(s => s.remove());
    return tx(c);
  };
  const heads = [...t.querySelectorAll('thead th')].map(tx);
  const at = (tr, h) => { const i = heads.indexOf(h); return i >= 0 && tr.children[i] ? tx(tr.children[i]) : null; };
  const trs = [...t.querySelectorAll('tbody tr')];
  const foot = t.querySelector('tfoot tr');
  return { pinned: t.classList.contains('pinned'), head: tx(t.querySelector('.stage-tip-head span')),
           name: tx(t.querySelector('.stage-tip-fig span')), fig: tx(t.querySelector('.stage-tip-fig strong')),
           how: tx(t.querySelector('.stage-tip-how')), heads,
           rows: trs.map(tr => [own(tr.children[0]), at(tr, 'Cost Booked'), at(tr, 'Entries')]),
           subs: trs.map(tr => (tr.children[0] ? [...tr.children[0].querySelectorAll('.stage-tip-sub')].map(tx) : [])),
           cells: trs.map(tr => [...tr.children].map(tx)),
           foot: foot ? [tx(foot.children[0]), at(foot, 'Cost Booked'), at(foot, 'Entries')] : null,
           text: tx(t), markup: t.querySelectorAll('.stage-tip-table b').length };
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
// Files a job under a year through Set years, as the office does: the
// heading's Set years…, every year listed, the year chosen on the job's row,
// Done. '' when it went through, else what stood in the way.
async function setYearByHand(page, name, year) {
  await closeTip(page);
  const btn = page.locator('#home-content .stage-years-btn');
  if ((await btn.count()) !== 1) return 'no Set years… button';
  await btn.click();
  if (!(await page.locator('#home-years-overlay.open').count())) return 'Set years did not open';
  const counting = page.locator('#home-years-body .home-years-filters label', { hasText: 'Counting in' }).locator('select');
  if ((await counting.count()) !== 1) return 'no Counting in filter';
  await counting.selectOption('*');   // every year, so the job is listed whatever year it counts in now
  const row = page.locator('#home-years-body tbody tr', { hasText: name });
  if ((await row.count()) !== 1) return `${await row.count()} rows for ${name}`;
  try { await row.locator('select').selectOption(year, { timeout: 5000 }); } catch { return `no ${year} to choose`; }
  await page.click('#home-years-overlay .home-years-foot .btn');
  return (await page.locator('#home-years-overlay.open').count()) ? 'Set years stayed open' : '';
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
// The notes, sentence for sentence: what the period leaves out, and what its
// "month not set" row holds.
const noteDiff = (card, exp) => {
  if (!card) return 'no Cost Booked card';
  const want = exp.notes.join(' ');
  return (card.note || '') === want ? '' : `"${card.note}", not "${want}"`;
};
const labels = card => (card ? card.rows.map(r => r[0].text) : null);
const tileOf = (card, f) => ((card && card.tiles.find(t => t.key === 'cost|*|' + f)) || {});
const cellOf = (card, row, f) => {
  const c = card && card.rows.flat().find(x => x.key === `cost|${row}|${f}`);
  return c ? c.text : null;
};
// A job's line in a breakdown, by column: its cost and entries, and the lines
// under its name.
const jobRow = (t, name) => {
  const i = t ? t.rows.findIndex(r => r[0] === name) : -1;
  return i < 0 ? null : { cost: t.rows[i][1], entries: t.rows[i][2], subs: t.subs[i] };
};
// Every figure of the card: pins its breakdown and checks it shows the figure
// as drawn and lists exactly the jobs the figure is made of — each with its
// cost, its entries and, under its name, the status it has now — adding up to
// it. Its label and what it says it counts are kept apart (`named`,
// `worded`). Returns the breakdowns read, by key.
async function checkTips(page, card, exp) {
  const tips = new Map(), bad = [], named = [], worded = [];
  if (!card) return { tips, bad: ['no Cost Booked card'], named, worded, n: 0 };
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
    if (!same(t.heads, ['Job', 'Cost Booked', 'Entries'])) why.push(`columns ${JSON.stringify(t.heads)}`);
    if (!same(t.rows, w.rows)) why.push(`jobs ${first(t.rows, w.rows)}`);
    if (!same(t.subs, w.subs)) why.push(`under the names ${first(t.subs, w.subs)}`);
    if (!same(t.foot, w.foot)) why.push(`total row ${JSON.stringify(t.foot)}`);
    // As drawn: the jobs' costs add up to the figure, their entries to the
    // total row's, and a Jobs figure lists as many jobs as it counts.
    const jobs = field === 'jobs' || field === 'year';
    const sum  = t.rows.reduce((s, r) => s + (num(r[1]) || 0), 0);
    const ents = t.rows.reduce((s, r) => s + (num(r[2]) || 0), 0);
    if (jobs ? t.rows.length !== num(t.fig) : sum !== num(t.fig)) why.push(`rows make ${jobs ? t.rows.length : sum}`);
    if (t.foot && (num(t.foot[1]) !== sum || num(t.foot[2]) !== ents)) why.push('total row does not add up');
    if (t.markup) why.push('a name let in as markup');
    if (why.length) bad.push(`${key}: ${why.join('; ')}`);
    if (t.name !== w.label) named.push(`${key}: "${t.name}", not "${w.label}"`);
    if (t.how !== w.how) worded.push(`${key}: "${t.how}"`);
  }
  return { tips, bad, named, worded, n: keys.length };
}
// Gathers every breakdown's label and wording, for the checks on them all.
const tipsOkFor = acc => (label, r) => {
  acc.n += r.n; acc.named.push(...r.named); acc.worded.push(...r.worded);
  ok(`${label} (${r.n} figures)`, r.n > 0 && !r.bad.length, r.bad.slice(0, 4).join(' | '));
};

// ── The main book ───────────────────────────────────────────────────────────
async function runMain(browser, cfg, acc) {
  console.log(`\n${cfg.file}`);
  const { ctx, page, errors } = await openPage(browser, cfg);
  const o = { today: await todayOf(page) };
  const tipsOk = tipsOkFor(acc);

  // ── All years ──
  let exp  = expectedCard(MAIN, P['all years'], o);
  let card = await readCard(page);
  const allYears = card;
  ok('a fourth card, Cost Booked, follows Completed, In Progress and Awarded, counting by year of entry',
    card && same(card.order, ['Completed', 'In Progress', 'Awarded', 'Cost Booked']) && card.basis === exp.basis
    && card.heads[0] === 'Year', card ? JSON.stringify([card.order, card.basis, card.heads[0]]) : 'no Cost Booked card');
  const yearTitle = await page.evaluate(sel => { const y = document.querySelector(sel); return y ? y.title : null; }, SEL.year);
  ok('  the year picker\'s tooltip says it narrows Cost Booked too, to the entries dated in the period',
    /Cost Booked to the entries dated in it/.test(yearTitle || ''), yearTitle);
  ok('  a row a year, newest first, and the entry with no date that can be read in a No date row last',
    same(labels(card), ['2026', '2025', 'No date']) && same(card.loose, ['No date']), JSON.stringify(labels(card)));
  ok('  each row: its jobs with entries and their cost by the stage each job is in now — Completed, In Progress, '
     + 'Awarded, Other for the bidding job, Total', !rowsDiff(card, exp), rowsDiff(card, exp));
  ok('  the tiles: Cost Booked over 2025 – 2026, the part on each stage with its share, On Other Jobs ("bidding, on '
     + 'hold or no status"), Jobs With Entries', !tilesDiff(card, exp), tilesDiff(card, exp));
  ok('  Jobs With Entries is the 8 jobs with an entry, over 20 entries — not the award or the job on hold with none',
    tileOf(card, 'jobs').value === '8' && tileOf(card, 'jobs').sub === '20 entries', JSON.stringify(tileOf(card, 'jobs')));
  ok('  no note: every entry is in a row, the one with no date in No date', !noteDiff(card, exp), noteDiff(card, exp));
  let r = await checkTips(page, card, exp);
  tipsOk('  every figure\'s breakdown lists exactly the jobs behind it — each with its cost and entries, and under its '
         + 'name the status it has now — high to low, and adds up to it', r);
  const jobsTip = r.tips.get('cost|*|jobs');
  ok('  Jobs With Entries lists those 8 jobs, high to low, Plum Borough (awarded) and Greensburg Track (on hold) not among them',
    jobsTip && same(jobsTip.rows.map(x => x[0]), ALL.totals.list.slice().sort((a, b) => b.cost - a.cost).map(j => j.name))
    && !/Plum Borough|Greensburg Track/.test(jobsTip.text), jobsTip ? JSON.stringify(jobsTip.rows.map(x => x[0])) : 'none');
  const noDate = r.tips.get('cost||ip') || {};
  ok('  the No date row is the entry that cannot be read: Latrobe Multi, now In Progress, $6,300, 1 entry',
    same((r.tips.get('cost||year') || {}).rows, [['Latrobe Multi', '$6,300', '1']])
    && same(noDate.rows, [['Latrobe Multi', '$6,300', '1']]) && same(noDate.subs, [['now In Progress']])
    && /whose date cannot be read/.test(noDate.how || ''), JSON.stringify([noDate.rows, noDate.subs, noDate.how]));
  ok('  the entry written day first (14/05/2025) is in 2025: Day-First Import\'s 2 entries, $37,000, now Complete',
    same(jobRow(r.tips.get('cost|2025|done'), 'Day-First Import'), { cost: '$37,000', entries: '2', subs: ['now Complete'] }),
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
  const fr = key => jobRow(r.tips.get(key), 'Franklin Regional');
  ok('  Cost Booked splits it so: 2 entries, $89,000 under 2025, and 3 entries, $134,200 under 2026',
    same(fr('cost|2025|ip'), { cost: '$89,000', entries: '2', subs: ['now In Progress'] })
    && same(fr('cost|2026|ip'), { cost: '$134,200', entries: '3', subs: ['now In Progress'] })
    && same(fr('cost|*|ip'), { cost: '$223,200', entries: '5', subs: ['now In Progress'] }),
    JSON.stringify([fr('cost|2025|ip'), fr('cost|2026|ip')]));

  // ── 2026 ──
  let picked = await choose(page, P['2026']);
  exp  = expectedCard(MAIN, P['2026'], o);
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
  const howMar = (r.tips.get('cost|2026-03|other') || {}).how || '';
  ok('  a month\'s breakdown says what it counts: the entries dated in it, on jobs now bidding, on hold or with no '
     + 'status, costed as the job\'s Actual Cost is',
    /^Each daily entry dated in Mar 2026 on a job now bidding, on hold or with no status, costed as the job's Actual Cost is /.test(howMar)
    && !/Cost Tracking/.test(howMar), howMar);
  const ip26 = await shownOf(page, 'ip|*|actual');
  ok('  In Progress counts only Latrobe Multi, started in March 2026, whole ($55,700, its undated entry too); Cost '
     + 'Booked\'s On Jobs In Progress is 2026\'s entries of both, Franklin Regional\'s 3 for $134,200 among them ($183,600)',
    picked && ip26 === '$55,700' && tileOf(card, 'ip').value === '$183,600'
    && same(jobRow(r.tips.get('cost|*|ip'), 'Franklin Regional'), { cost: '$134,200', entries: '3', subs: ['now In Progress'] }),
    `${ip26}, ${tileOf(card, 'ip').value}`);

  // ── Q1 2026 ──
  picked = await choose(page, P['Q1 2026']);
  exp  = expectedCard(MAIN, P['Q1 2026'], o);
  card = await readCard(page);
  ok('Q1 on the part picker: January to March 2026 only, newest first, Other still there for March\'s survey',
    picked && same(labels(card), ['Mar 2026', 'Feb 2026', 'Jan 2026']) && !rowsDiff(card, exp), rowsDiff(card, exp) || JSON.stringify(labels(card)));
  ok('  the tiles narrow to Q1 2026', !tilesDiff(card, exp), tilesDiff(card, exp));
  ok('  the note still counts the entry with no date', !noteDiff(card, exp), noteDiff(card, exp));
  r = await checkTips(page, card, exp);
  tipsOk('  every figure\'s breakdown lists exactly its jobs and adds up to it', r);

  // ── May 2026 ──
  picked = await choose(page, P['May 2026']);
  exp  = expectedCard(MAIN, P['May 2026'], o);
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
  exp  = expectedCard(MAIN, P['May 2025'], o);
  card = await readCard(page);
  ok('2025 on the year picker keeps May: no entry has a month to read in May 2025, and the card says so',
    picked && card && card.empty === exp.empty && !card.tiles.length && !card.rows.length,
    JSON.stringify([picked, card && card.empty]));
  ok('  the notes count the two apart: the day-first entry, whose "month 14" is no month, is counted in 2025 with no '
     + 'month, so not in May (1 entry, $21,600); the one with no date that can be read is in no period (1 entry, $6,300)',
    !noteDiff(card, exp), noteDiff(card, exp));

  // ── Q2 2025 ──
  picked = await choose(page, P['Q2 2025']);
  exp  = expectedCard(MAIN, P['Q2 2025'], o);
  card = await readCard(page);
  ok('Q2 2025: June\'s entry alone; the day-first entry, of 14 May, is in no quarter',
    picked && same(labels(card), ['Jun 2025']) && !rowsDiff(card, exp) && !tilesDiff(card, exp),
    rowsDiff(card, exp) || tilesDiff(card, exp));
  ok('  the notes: the day-first entry counted in 2025 has no month, so it is not in Q2 2025 ($21,600), and the entry '
     + 'with no date is in no period ($6,300)', !noteDiff(card, exp), noteDiff(card, exp));
  r = await checkTips(page, card, exp);
  tipsOk('  every figure\'s breakdown lists exactly its jobs and adds up to it', r);

  // ── The whole of 2025 ──
  picked = await choose(page, P['2025']);
  exp  = expectedCard(MAIN, P['2025'], o);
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
  ok('  the notes: the "2025, month not set" row holds 1 entry ($21,600) whose month cannot be read, and the entry '
     + 'with no date is in no period ($6,300)', !noteDiff(card, exp), noteDiff(card, exp));
  r = await checkTips(page, card, exp);
  tipsOk('  every figure\'s breakdown lists exactly its jobs and adds up to it', r);
  const notSet = r.tips.get('cost|2025-?|done') || {};
  ok('  the month-not-set row\'s breakdown is the day-first entry: Day-First Import, $21,600, 1 entry, and under its '
     + 'name "1 entry whose month cannot be read"',
    same(notSet.rows, [['Day-First Import', '$21,600', '1']])
    && same(notSet.subs, [['now Complete', '1 entry whose month cannot be read']]), JSON.stringify([notSet.rows, notSet.subs]));
  const ipSep = await shownOf(page, 'ip|2025-09|actual'), ipAll25 = await shownOf(page, 'ip|*|actual');
  ok('  In Progress counts Franklin Regional whole in September 2025, the month it started ($223,200); Cost Booked\'s '
     + 'On Jobs In Progress is its 2025 entries alone — September $25,000, December $64,000 ($89,000)',
    picked && ipSep === '$223,200' && ipAll25 === '$223,200' && tileOf(card, 'ip').value === '$89,000'
    && same(fr('cost|2025-09|ip'), { cost: '$25,000', entries: '1', subs: ['now In Progress'] })
    && same(fr('cost|2025-12|ip'), { cost: '$64,000', entries: '1', subs: ['now In Progress'] }),
    `${ipSep}, ${ipAll25}, ${tileOf(card, 'ip').value}`);

  // ── 2027: awarded work set to start, nothing spent in it ──
  picked = await choose(page, P['2027']);
  exp  = expectedCard(MAIN, P['2027'], o);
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
  exp = expectedCard(MAIN, P['all years'], { ...o, now: { bid1: 'Awarded' } });
  const pinnedAw = await clickFig(page, 'cost|*|aw');
  await page.evaluate(() => { getProj('bid1').status = 'Awarded'; renderHomeTab(); });
  const followed = await readTip(page);
  await closeTip(page);
  card = await readCard(page);
  ok('the bid won (a poll brings it back Awarded): its survey moves from Other to Awarded, and with no job outside '
     + 'the stages left with entries the Other column and tile go',
    !rowsDiff(card, exp) && !tilesDiff(card, exp) && !card.heads.includes('Other')
    && tileOf(card, 'aw').value === money(stageSpend('aw') + stageSpend('other')), rowsDiff(card, exp) || tilesDiff(card, exp));
  const wonTip = expectedTip(exp, 'cost|*|aw');
  ok('  a breakdown pinned open on On Awarded Jobs follows the redraw, with the new figure and the won job in it, now Awarded',
    pinnedAw && followed && followed.pinned && followed.fig === tileOf(card, 'aw').value
    && same(followed.rows, wonTip.rows) && same(followed.subs, wonTip.subs),
    JSON.stringify(followed && [followed.fig, followed.rows, followed.subs]));

  ok('(control) no page errors', !errors.length, errors.join(' | '));
  await ctx.close();
}

// ── The late book: history keyed in late ────────────────────────────────────
async function runLate(browser, cfg, acc) {
  console.log(`\n${cfg.file} · history keyed in late`);
  const { ctx, page, errors } = await openPage(browser, cfg, { book: LATE });
  const today = await todayOf(page);
  const tipsOk = tipsOkFor(acc);

  // ── All years, before Set years ──
  let exp  = expectedCard(LATE, LP.all, { today });
  let card = await readCard(page);
  ok('Archive Oval, finished 05/19/2023 by its Projected Completion, every entry keyed in on 11/02/2026: under All '
     + 'years its 3 entries ($32,250) count in 2023, the year it finished, not 2026, the year they are dated in',
    cellOf(card, '2023', 'done') === '$32,250' && cellOf(card, '2023', 'jobs') === '1' && !rowsDiff(card, exp),
    rowsDiff(card, exp) || JSON.stringify(labels(card)));
  const before = jobRow(await tipOf(page, 'cost|2026|done'), 'Old Mill Courts');
  ok('(control)   Old Mill Courts, completed and dated by its entries alone, keeps them on their date while no year '
     + 'is set for it: 2 entries, $18,000, in 2026', before && before.cost === '$18,000' && before.entries === '2',
    JSON.stringify(before));

  // ── Set years files Old Mill Courts under 2022 ──
  const filed = await setYearByHand(page, 'Old Mill Courts', HAND_SET.l2);
  const done22 = await shownOf(page, 'done|2022|jobs'), done26 = await shownOf(page, 'done|2026|jobs');
  ok('(control) Set years… files Old Mill Courts under 2022 through its dialog: Completed counts it in 2022 with '
     + 'Ridge Fields, and no completed job in 2026', !filed && done22 === '2' && done26 === null,
    filed || `2022: ${done22}, 2026: ${done26}`);

  // ── All years, after ──
  const o = { today, hand: HAND_SET };
  exp  = expectedCard(LATE, LP.all, o);
  card = await readCard(page);
  ok('filed under 2022 by hand, every entry after that year: its 2 entries ($18,000) count in 2022, with Ridge '
     + 'Fields\' May 2022 entry — All years has a row a year, 2026, 2025, 2023 and 2022, as worked out by hand',
    same(labels(card), ['2026', '2025', '2023', '2022']) && cellOf(card, '2022', 'done') === '$25,800' && !rowsDiff(card, exp),
    rowsDiff(card, exp) || JSON.stringify(labels(card)));
  ok('  a note: 5 entries ($50,250) on 2 completed jobs are dated after the job finished, so they count in the year '
     + 'it finished, not the year they are dated in', !noteDiff(card, exp), noteDiff(card, exp));
  let r = await checkTips(page, card, exp);
  tipsOk('  every figure\'s breakdown lists exactly the jobs behind it and adds up to it', r);
  const ao  = jobRow(r.tips.get('cost|2023|done'), 'Archive Oval');
  const om  = jobRow(r.tips.get('cost|2022|done'), 'Old Mill Courts');
  const rf  = jobRow(r.tips.get('cost|2022|done'), 'Ridge Fields');
  const aoT = jobRow(r.tips.get('cost|*|done'), 'Archive Oval'), omT = jobRow(r.tips.get('cost|*|done'), 'Old Mill Courts');
  const AO_LINE = 'every entry dated after it finished (Projected Completion 05/19/2023): counted in 2023, with no month';
  const OM_LINE = 'every entry dated after it finished (filed under 2022 by hand): counted in 2022, with no month';
  ok('  under each late job\'s name its breakdown says when it finished: "(Projected Completion 05/19/2023): counted '
     + 'in 2023" and "(filed under 2022 by hand): counted in 2022" — on its year\'s row and on the totals',
    same(ao, { cost: '$32,250', entries: '3', subs: ['now Complete', AO_LINE] })
    && same(om, { cost: '$18,000', entries: '2', subs: ['now Complete', OM_LINE] })
    && same(aoT && aoT.subs, ['now Complete', AO_LINE]) && same(omT && omT.subs, ['now Complete', OM_LINE]),
    JSON.stringify([ao, om]));
  const rf26 = jobRow(r.tips.get('cost|2026|done'), 'Ridge Fields');
  ok('(control)   Ridge Fields, finished 09/30/2022 with an entry before and one after, keeps both on their dates: '
     + '$7,800 in 2022, $2,400 in 2026', rf && rf.cost === '$7,800' && rf.entries === '1'
    && rf26 && rf26.cost === '$2,400' && rf26.entries === '1', JSON.stringify([rf, rf26]));
  const vt25 = jobRow(r.tips.get('cost|2025|ip'), 'Valley Turf'), vt26 = jobRow(r.tips.get('cost|2026|ip'), 'Valley Turf');
  ok('(control)   Valley Turf, in progress since 04/01/2024 with every entry after its start, keeps them on their '
     + 'dates: $11,000 in 2025, $6,500 in 2026', vt25 && vt25.cost === '$11,000' && vt26 && vt26.cost === '$6,500',
    JSON.stringify([vt25, vt26]));
  const doneActual = await shownOf(page, 'done|*|actual');
  ok('(control)   under All years every entry counts once — $77,950 booked, 4 jobs over 9 entries — and Completed\'s '
     + 'Actual Cost is still On Completed Jobs ($60,450)',
    tileOf(card, 'total').value === '$77,950' && tileOf(card, 'jobs').value === '4' && tileOf(card, 'jobs').sub === '9 entries'
    && doneActual === '$60,450' && tileOf(card, 'done').value === doneActual,
    `${tileOf(card, 'total').value}, ${tileOf(card, 'jobs').value} · ${tileOf(card, 'jobs').sub}; ${doneActual} / ${tileOf(card, 'done').value}`);

  // ── The whole of 2023 ──
  let picked = await choose(page, LP.y23);
  exp  = expectedCard(LATE, LP.y23, o);
  card = await readCard(page);
  ok('the whole of 2023: Archive Oval\'s 3 entries ($32,250) in a "2023, month not set" row, with no month to show',
    picked && same(labels(card), ['2023, month not set']) && same(card.loose, ['2023, month not set'])
    && !rowsDiff(card, exp) && !tilesDiff(card, exp), rowsDiff(card, exp) || tilesDiff(card, exp) || JSON.stringify(labels(card)));
  ok('  a note on what the row holds: 3 entries ($32,250) keyed in after their job finished in 2023',
    !noteDiff(card, exp), noteDiff(card, exp));
  r = await checkTips(page, card, exp);
  tipsOk('  every figure\'s breakdown lists exactly its jobs and adds up to it', r);

  // ── Q2 2023 ──
  picked = await choose(page, LP.q223);
  exp  = expectedCard(LATE, LP.q223, o);
  card = await readCard(page);
  ok('Q2 2023, the quarter Archive Oval finished in: none of its entries, and a note says its 3 entries ($32,250) '
     + 'counted in 2023 have no month, so they are not in Q2 2023',
    picked && card && card.empty === exp.empty && !card.rows.length && !noteDiff(card, exp),
    JSON.stringify([picked, card && card.empty]) + ' ' + noteDiff(card, exp));

  // ── The whole of 2022 ──
  picked = await choose(page, LP.y22);
  exp  = expectedCard(LATE, LP.y22, o);
  card = await readCard(page);
  ok('the whole of 2022: Ridge Fields\' entry in May, Old Mill Courts\' 2 entries ($18,000) in "2022, month not set", '
     + 'and a note on what that row holds',
    picked && same(labels(card), ['May 2022', '2022, month not set']) && !rowsDiff(card, exp) && !tilesDiff(card, exp)
    && !noteDiff(card, exp), rowsDiff(card, exp) || tilesDiff(card, exp) || noteDiff(card, exp));
  r = await checkTips(page, card, exp);
  tipsOk('  every figure\'s breakdown lists exactly its jobs and adds up to it', r);

  // ── November 2026, the month every late entry is dated in ──
  picked = await choose(page, LP.nov);
  exp  = expectedCard(LATE, LP.nov, o);
  card = await readCard(page);
  ok('November 2026, the month the late entries are dated in, leaves them out: only Ridge Fields\' $2,400 and '
     + 'Valley Turf\'s $6,500 count ($8,900, 2 jobs)',
    picked && same(labels(card), ['Nov 2026']) && !rowsDiff(card, exp) && !tilesDiff(card, exp),
    rowsDiff(card, exp) || tilesDiff(card, exp) || JSON.stringify(labels(card)));
  ok('  a note: 5 entries ($50,250) dated in November 2026 are on 2 completed jobs keyed in after they finished, so '
     + 'they count in the year the job finished', !noteDiff(card, exp), noteDiff(card, exp));
  r = await checkTips(page, card, exp);
  tipsOk('  every figure\'s breakdown lists exactly its jobs and adds up to it', r);

  ok('(control) no page errors', !errors.length, errors.join(' | '));
  await ctx.close();
}

// ── The odd book: odd cents, returns and a date years ahead ────────────────
async function runOdd(browser, cfg) {
  console.log(`\n${cfg.file} · odd cents, returns and a date years ahead`);
  const { ctx, page, errors } = await openPage(browser, cfg, { book: ODD });
  const o = { today: await todayOf(page) };

  // ── All years ──
  let exp  = expectedCard(ODD, LP.all, o);
  let card = await readCard(page);
  const actual = await shownOf(page, 'done|*|actual');
  const aTip = await tipOf(page, 'done|*|actual'), bTip = await tipOf(page, 'cost|*|done');
  const aRow = aTip && aTip.cells.find(c => c[0].startsWith('Odd Cents Field'));
  const aJob = aRow ? aRow[aTip.heads.indexOf('Actual Cost')] : null;
  const bJob = jobRow(bTip, 'Odd Cents Field');
  ok('a completed job whose entries are $1,000.29, $28.11 and $0.10 ($1,028.4999… added one by one) shows one '
     + 'dollar figure on Completed\'s Actual Cost and Cost Booked\'s On Completed Jobs, and on its line in each breakdown',
    /^\$1,02[89]$/.test(actual || '') && tileOf(card, 'done').value === actual && aJob === actual && bJob && bJob.cost === actual,
    `Actual Cost ${actual} (its line ${aJob}), On Completed Jobs ${tileOf(card, 'done').value} (its line ${bJob && bJob.cost})`);
  ok('an entry dated 04/15/2062, after today whatever the machine\'s date, is counted, in a 2062 row, and a note says '
     + 'so: "Includes 1 entry ($4,250) dated after today."',
    (labels(card) || [])[0] === '2062' && cellOf(card, '2062', 'ip') === '$4,250'
    && card.note === 'Includes 1 entry ($4,250) dated after today.' && !noteDiff(card, exp),
    `${JSON.stringify(labels(card))}: ${card && card.note}`);

  // ── 2025, then April ──
  let picked = await choose(page, { year: '2025', part: '' });
  const year25 = await readCard(page);
  picked = picked && await choose(page, { year: '2025', part: '04' });
  exp  = expectedCard(ODD, { year: '2025', part: '04' }, o);
  card = await readCard(page);
  const aprTip = await tipOf(page, 'cost|2025-04|ip');
  const aprRy  = jobRow(aprTip, 'Return Yard');
  const shown  = c => (c ? [...c.rows.flat().map(x => x.text), ...c.tiles.map(t => t.value)] : []);
  const minus0 = [...shown(year25), ...shown(card), ...(aprTip ? [aprTip.fig, ...aprTip.rows.map(x => x[1])] : [])]
    .filter(s => s === '-$0');
  ok('April 2025, whose entries net to -$0.30 (a $120.00 entry and a $120.30 return), shows $0, never -$0: on its row '
     + 'in the whole of 2025, its own row and tiles, and its breakdown',
    picked && cellOf(year25, '2025-04', 'ip') === '$0' && cellOf(year25, '2025-04', 'total') === '$0'
    && cellOf(card, '2025-04', 'ip') === '$0' && cellOf(card, '2025-04', 'total') === '$0'
    && tileOf(card, 'total').value === '$0' && tileOf(card, 'ip').value === '$0'
    && aprTip && aprTip.fig === '$0' && aprRy && aprRy.cost === '$0' && !minus0.length,
    `row ${cellOf(year25, '2025-04', 'total')}; tiles ${tileOf(card, 'total').value} / ${tileOf(card, 'ip').value}; `
    + `breakdown ${aprTip && aprTip.fig}, ${aprRy && aprRy.cost}`);

  // ── June 2025 ──
  picked = await choose(page, { year: '2025', part: '06' });
  exp  = expectedCard(ODD, { year: '2025', part: '06' }, o);
  card = await readCard(page);
  ok('June 2025, a $2,000 return beside $1,000 of work (-$1,000 booked): no tile gives a share of the cost',
    picked && tileOf(card, 'total').value === '-$1,000' && ['done', 'ip', 'aw'].every(f => tileOf(card, f).sub === '')
    && !tilesDiff(card, exp), tilesDiff(card, exp) || JSON.stringify(card && card.tiles.map(t => t.sub)));

  // ── August 2025 ──
  picked = await choose(page, { year: '2025', part: '08' });
  exp  = expectedCard(ODD, { year: '2025', part: '08' }, o);
  card = await readCard(page);
  ok('August 2025, a $2,000 return on a job in progress beside $3,000 bought for an award: $1,000 booked, but with '
     + 'In Progress below nothing no tile gives a share either',
    picked && tileOf(card, 'total').value === '$1,000' && tileOf(card, 'ip').value === '-$2,000'
    && ['done', 'ip', 'aw'].every(f => tileOf(card, f).sub === '') && !tilesDiff(card, exp),
    tilesDiff(card, exp) || JSON.stringify(card && card.tiles.map(t => t.sub)));

  // ── 2062 ──
  picked = await choose(page, { year: '2062', part: '' });
  card = await readCard(page);
  ok('  2062 on the year picker: April 2062\'s entry, and the same note',
    picked && same(labels(card), ['Apr 2062']) && card.note === 'Includes 1 entry ($4,250) dated after today.',
    `${picked}: ${JSON.stringify(labels(card))}, ${card && card.note}`);

  ok('(control) no page errors', !errors.length, errors.join(' | '));
  await ctx.close();
}

// ── A touch screen, and phones ──────────────────────────────────────────────
async function runTouch(browser, cfg) {
  console.log(`\n${cfg.file} · a touch screen and phones`);
  const touch = await openPage(browser, cfg, { ctx: { viewport: { width: 1024, height: 768 }, hasTouch: true, isMobile: true } });
  let tapped = await centre(touch.page, 'cost|*|total');
  if (tapped) tapped = await touch.page.locator('#home-content [data-sb="cost|*|total"]').tap({ timeout: 5000 }).then(() => true, () => false);
  const tt = tapped ? await readTip(touch.page) : null;
  ok('a tap opens a Cost Booked breakdown where there is no hover, pinned, with every job',
    tt && tt.pinned && tt.fig === money(ALL.totals.total) && tt.rows.length === ALL.totals.jobs, JSON.stringify(tt && [tt.fig, tt.rows.length]));
  ok('(control)   and no page errors there', !touch.errors.length, touch.errors.join(' | '));
  await touch.ctx.close();

  // A phone held upright: the cost must stay in view beside each job.
  const phoneErrors = [];
  for (const width of [360, 390, 414]) {
    const ph = await openPage(browser, cfg, { ctx: { viewport: { width, height: 800 }, hasTouch: true, isMobile: true } });
    let on = await centre(ph.page, 'cost|*|total');
    if (on) on = await ph.page.locator('#home-content [data-sb="cost|*|total"]').tap({ timeout: 5000 }).then(() => true, () => false);
    const g = on ? await ph.page.evaluate(() => {
      const t = document.querySelector('.stage-tip');
      if (!t) return null;
      const box = t.getBoundingClientRect();
      // The panel's inside, within its border: what shows without scrolling it sideways.
      const inner = { left: box.left + t.clientLeft, right: box.left + t.clientLeft + t.clientWidth };
      const heads = [...t.querySelectorAll('.stage-tip-table thead th')].map(th => th.textContent.trim());
      const i = heads.indexOf('Cost Booked');
      const cells = i < 0 ? [] : [...t.querySelectorAll('.stage-tip-table tr')].map(tr => tr.children[i]).filter(Boolean)
        .map(c => { const r = c.getBoundingClientRect(); return { text: c.textContent.trim(), left: r.left, right: r.right }; });
      return { pinned: t.classList.contains('pinned'), vw: document.documentElement.clientWidth,
               left: box.left, right: box.right, inner, heads, cells,
               jobs: t.querySelectorAll('.stage-tip-table tbody tr').length };
    }) : null;
    const out = g ? g.cells.filter(c => c.left < g.inner.left - 0.5 || c.right > g.inner.right + 0.5) : [];
    const px = v => Math.round(v);
    ok(`on a ${width}px phone a tap on Cost Booked's tile pins its breakdown, every cell of its Cost Booked column — `
       + `heading, ${ALL.totals.jobs} jobs and total — inside the panel`,
      g && g.pinned && g.jobs === ALL.totals.jobs && g.cells.length === ALL.totals.jobs + 2 && !out.length
      && g.left >= 0 && g.right <= g.vw,
      !g ? 'no breakdown' : `panel ${px(g.inner.left)}–${px(g.inner.right)} of ${g.vw}px, columns ${JSON.stringify(g.heads)}`
        + (out.length ? `; outside: ${out.slice(0, 3).map(c => `${c.text} ${px(c.left)}–${px(c.right)}`).join(', ')}` : ''));
    phoneErrors.push(...ph.errors);
    await ph.ctx.close();
  }
  ok('(control)   and no page errors on the phones', !phoneErrors.length, phoneErrors.join(' | '));
}

(async () => {
  const browser = await chromium.launch(fs.existsSync(CHROME) ? { executablePath: CHROME } : {});
  try {
    for (const cfg of PAGES) {
      const acc = { n: 0, named: [], worded: [] };
      await runMain(browser, cfg, acc);
      await runLate(browser, cfg, acc);
      console.log(`\n${cfg.file} · every breakdown above`);
      ok(`every figure's breakdown is headed with its tile's label — Cost Booked, On Completed Jobs, On Jobs In `
         + `Progress, On Awarded Jobs, On Other Jobs, Jobs With Entries (${acc.n} breakdowns)`,
        acc.n > 0 && !acc.named.length, acc.named.slice(0, 4).join(' | '));
      ok(`every breakdown says what it counts — and a money figure's, that its entries are costed as the job's Actual `
         + `Cost is, not "as on Cost Tracking" (${acc.n} breakdowns)`,
        acc.n > 0 && !acc.worded.length, acc.worded.slice(0, 2).join(' | '));
      await runOdd(browser, cfg);
      await runTouch(browser, cfg);
    }
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
