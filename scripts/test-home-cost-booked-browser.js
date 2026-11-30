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
 * keyed in late, and only where the office says so: a completed job filed
 * under a year with Set years, whose every dated entry falls after that year
 * (keyed in once the job was done, so dated the day each was saved), counts
 * its entries — those with no date that can be read too — in that year, with
 * no month, as the Completed card counts the job. A Projected Completion moves
 * no money: a completed job whose every entry falls after it may be history
 * keyed in late, or a job pushed to a later season whose Projected Completion
 * was never moved, whose money was spent when its entries say. Its entries
 * keep their dates, and Cost Booked names the job where they count and in the
 * period it finished in. Neither applies before the job's daily rows older
 * than 90 days are in hand. scripts/test-home-metrics.js checks the sums
 * (_homeCostView) in Node; this checks what reaches the screen. Turf
 * (tracker.html) and Paving (paving.html) run the same code, so both are
 * checked, on seven books.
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
 *     tooltip says it narrows Cost Booked too, save the entries of a job
 *     filed under another year with Set years, and Cost Booked's heading
 *     says how it counts, the Set years exception among it;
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
 * dated 11/02/2026. Old Mill Courts' entries count in 2022: in its row under
 * All years, and in "2022, month not set" in the whole of 2022, a note saying
 * what that row holds. They are in no quarter or month of 2022, a note in Q2
 * 2022 saying why, and not in November 2026, where they are dated: a note
 * there, and under All years, in Q4 2026 and in 2026, says where they count
 * and why ("the year their job is filed under with Set years"), and the
 * breakdowns of those figures say what they leave out ("Left out: …"), while
 * 2022's says it counts the entries "dated in 2022 or counted in it by Set
 * years". Archive Oval's count where they are dated, in November 2026: a note
 * there, under All years, in 2026 and in Q4 2026 names the job and its
 * Projected Completion ("Includes 3 entries ($32,250) on Archive Oval, a
 * completed job whose every entry is dated after its Projected Completion
 * 05/19/2023. If that is history keyed in late, Set years can file the job
 * under the year it finished; …"), and one in 2023 and Q2 2023, where it
 * finished, says its entries are dated after that, outside the period. Each
 * one's breakdown says under its name why its entries count where they do.
 * Controls: Ridge Fields, finished with an entry before its Projected
 * Completion and one after, and Valley Turf, in progress with every entry
 * after its start, keep every entry on its date; under All years every entry
 * counts once, and Completed's Actual Cost is still On Completed Jobs.
 *
 * The slipped book is a job pushed to the next season whose Projected
 * Completion was never moved: Seneca Ridge Fields, Complete, started
 * 08/04/2025, due 10/31/2025, worked April to June 2026. Its entries count in
 * their own months — May 2026 holds its May entries — and a note names it
 * there; 2025 and Q4 2025, where it finished, say its entries are dated after
 * that and count where they are dated. Beside it Burrell Rec Fields, due
 * 06/30/2025 and worked in September and October 2025: the two named together
 * under All years, plural, and in one note in 2025 and Q4 2025 ("… If that is
 * history keyed in late, Set years can file a job …"), and Q2 2025, where
 * Burrell Rec Fields finished, says the same of its entries.
 *
 * The filed book has two jobs filed under different years with Set years —
 * Brush Creek Park under 2022, Kiski Valley Fields under 2021 — their entries
 * dated in 2025 and 2026, and an entry of Brush Creek Park's with no date that
 * can be read. The notes list both years and agree with the jobs and entries
 * ("their 2 jobs are filed under", "their job is", "its job is"); a breakdown
 * of a period or a row whose entries count in another year says "Left out:
 * …", the tile's and a month row's alike, and one that holds them, that it
 * counts the entries "dated in 2022 or counted in it by Set years". The entry
 * with no date goes with its job: in 2022's row under All years, in "2022,
 * month not set", among the entries with no month in Q2 2022, and no note
 * says it carries no date.
 *
 * The gate book is the late book with Old Mill Courts filed under 2022 already,
 * served as the page reads it: the last 90 days of rows first — every entry
 * keyed in on 11/02/2026 — and the older ones (Ridge Fields' 2022 entry,
 * Valley Turf's 2025 one) about two seconds later. While that read is held,
 * Old Mill Courts' entries are on their dates and no note names a job: Ridge
 * Fields, with its 2022 entry still on its way, would read as a job whose every
 * entry is after its Projected Completion. Once the rows land the page draws
 * again by itself, the entries move and the notes show. With that read
 * answering 500 the history never comes, and the entries stay on their dates.
 *
 * The returns book puts returns on the stage cards: an In Progress job whose
 * two -$2,000 returns read -$4,000 on Actual Spend — tile, row cell and
 * breakdown — as Cost Booked writes it, not $-4,000; a completed job netting
 * -$0.30 reads $0 on Actual Cost, not $-0.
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
 * the phone layout (731f7a8), and the slipped, filed, gate and returns books'
 * on the code before only Set years moved money (3ecdeba). They show the book
 * reads there as the rest of the checks expect.
 *
 * Harness (see test-home-stage-breakdown-browser.js): served over HTTP, every
 * API stubbed, and fct_division must match the page or it bounces to
 * divisions.html. Mathis's greeting is marked seen, so no bubble sits over the
 * page. A page is read once its older rows' read has answered (the second
 * read of every row; loadProjects' orphan check makes the first), save on the
 * gate book, which holds or fails it. The page's own today is read for the
 * entries dated after it; nothing else here depends on the machine's date
 * (the gate book's 90-day read answers with the rows keyed in on 11/02/2026,
 * whatever the day).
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
// `year`: the year Set years has filed the job under (p['home-year']).
const job = (id, name, status, contract, bid, o = {}) => ({
  id, 'project-name': name, status, 'contract-value': String(contract),
  'start-date': o.start || '', 'end-date': o.end || '', ...(o.year ? { 'home-year': o.year } : {}),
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
// dates. Every entry here is a whole dollar amount. Only Old Mill Courts, once
// Set years files it under 2022, moves: Archive Oval's Projected Completion
// moves nothing, and a note names the job.
const KEYED_IN = '2026-11-02';
const LATE = book('late', [
  job('l1', 'Archive Oval',    'Complete',    760000, 590000, { start: '2023-03-06', end: '2023-05-19' }),
  job('l2', 'Old Mill Courts', 'Complete',    410000, 330000),   // no dates: filed under 2022 with Set years
  job('l3', 'Ridge Fields',    'Complete',    520000, 400000, { start: '2022-04-04', end: '2022-09-30' }),
  job('l4', 'Valley Turf',     'In Progress', 980000, 760000, { start: '2024-04-01', end: '2027-06-30' }),
], [
  // Finished 05/19/2023 by its Projected Completion; every entry keyed in on 11/02/2026.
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
// The gate book: the late book with Old Mill Courts filed under 2022 already.
// The 90-day read answers with the entries keyed in on 11/02/2026 (`recent`),
// the older rows' read with the rest.
const GATE = book('gate', LATE.projects.map(p => (p.id === 'l2' ? { ...p, 'home-year': '2022' } : p)), LATE.entries);
const GATE_RECENT = { ...GATE, entries: GATE.entries.filter(e => e[1] === KEYED_IN) };
const gateRecent = r => r.date === KEYED_IN;

// The slipped book: a job pushed to the next season whose Projected Completion
// was never moved, and one worked the season it was due, months after its
// Projected Completion. Their money was spent when their entries say.
const SLIPPED = book('slipped', [
  job('s1', 'Seneca Ridge Fields', 'Complete',    300000, 240000, { start: '2025-08-04', end: '2025-10-31' }),
  job('s2', 'Burrell Rec Fields',  'Complete',    180000, 140000, { start: '2025-04-07', end: '2025-06-30' }),
  job('s3', 'Mars Area Multi',     'In Progress', 500000, 400000, { start: '2026-03-02', end: '2027-06-30' }),
], [
  // Due 10/31/2025, worked on work days from April to June 2026.
  ['s1', '2026-04-13', '2026-04', imported(8200),               8200],
  ['s1', '2026-04-29', '2026-04', imported(12600),             12600],
  ['s1', '2026-05-06', '2026-05', keyed(40, 35, 95, 12, 12860), 15400],   // 1,400 + 1,140 + 12,860
  ['s1', '2026-05-21', '2026-05', imported(9800),               9800],
  ['s1', '2026-06-03', '2026-06', imported(11300),             11300],
  ['s1', '2026-06-19', '2026-06', imported(6700),               6700],
  // Due 06/30/2025, worked in September and October 2025.
  ['s2', '2025-09-16', '2025-09', imported(5600),               5600],
  ['s2', '2025-10-08', '2025-10', imported(7400),               7400],
  ['s3', '2026-05-12', '2026-05', imported(4500),               4500],
]);

// The filed book: two jobs filed under different years with Set years, with no
// dates of their own, their history keyed in from 2025 on, and a job in
// progress whose entries stay on their dates.
const FILED = book('filed', [
  job('f1', 'Brush Creek Park',    'Complete',    200000, 160000, { year: '2022' }),
  job('f2', 'Kiski Valley Fields', 'Complete',    150000, 120000, { year: '2021' }),
  job('f3', 'Penn Trafford Rec',   'In Progress', 400000, 320000, { start: '2026-08-03', end: '2027-05-28' }),
], [
  ['f1', '2025-06-10', '2025-06', imported(5000),             5000],
  ['f1', '2025-06-24', '2025-06', imported(6000),             6000],
  ['f1', '2026-09-08', '2026-09', imported(7000),             7000],
  ['f1', 'TBD',        null,      imported(1500),             1500],   // no date that can be read
  ['f2', '2026-10-13', '2026-10', imported(4000),             4000],
  ['f3', '2026-10-20', '2026-10', keyed(20, 40, 85, 10, 850), 2500],   // 800 + 850 + 850
]);

// The returns book: returns on the stage cards.
const RETURNS = book('returns', [
  job('r1', 'Return Yard',  'In Progress', 300000, 240000, { start: '2025-01-06', end: '2026-12-18' }),
  job('r2', 'Credit Field', 'Complete',     90000,  70000, { start: '2025-03-03', end: '2025-04-30' }),
], [
  ['r1', '2025-06-17', '2025-06', keyed(0, 0, 0, 0, -2000),  -2000],   // a return
  ['r1', '2025-08-12', '2025-08', keyed(0, 0, 0, 0, -2000),  -2000],   // a return
  ['r2', '2025-04-08', '2025-04', keyed(4, 30, 0, 0, 0),       120],
  ['r2', '2025-04-22', '2025-04', keyed(0, 0, 0, 0, -120.3), -120.3],   // a return: the job nets -$0.30
]);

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
// The year Set years files a job under: on the job, or through the dialog
// (`hand`); '' for none.
const setYearOf = (p, hand) => {
  const y = String((hand && hand[p.id]) || p['home-year'] || '');
  return /^\d{4}$/.test(y) ? y : '';
};
// Whether a job has an entry with a date that can be read, and every such
// entry is dated after `end`, YYYY-MM-DD.
const allAfter = (mine, end) => {
  const dated = mine.map(e => sortDate(e[1])).filter(Boolean);
  return dated.length > 0 && dated.every(d => d > end);
};
// The year a completed job's entries count in: the year Set years files it
// under, when every dated entry falls after that year; else '', and its
// entries keep their dates. Only a year set by hand moves money.
const lateYear = (stage, mine, set) => (stage === 'done' && set && allAfter(mine, set + '-12-31') ? set : '');
// A completed job counted in its year by its Projected Completion (no year set
// by hand) whose every dated entry falls after that day: the day, else ''. Its
// entries keep their dates, and Cost Booked names the job.
function afterDate(p, stage, mine, set) {
  const pc = /^\d{4}-\d{2}-\d{2}/.test(p['end-date'] || '') ? p['end-date'].slice(0, 10) : '';
  return stage === 'done' && !set && pc && allAfter(mine, pc) ? pc : '';
}
const tally = () => ({ entries: 0, cost: 0 });
const add   = (t, v) => { t.entries++; t.cost += v; };
const sumUp = xs => xs.reduce((o, x) => ({ entries: o.entries + x.entries, cost: o.cost + x.cost }), tally());
// Cost Booked for the period, from a book: its rows and totals, each keeping
// a record per job, and what it leaves out — entries with no date that can be
// read (undated), the chosen year's with no month to read (unread) and those
// of jobs filed under it by hand (lateOut, with its jobs), out of a quarter or
// a month — entries of jobs filed by hand dated in the period that count in
// another year (away, with the jobs, the years they are filed under and the
// years the entries are dated in; awayBy, the same by the row each entry's
// date puts it in), and those dated after `today` (ahead). Named besides:
// the entries counted on completed jobs whose every entry is dated after
// their Projected Completion (afterIn), and the dated entries of such jobs
// that finished in the period, left out of it (afterOut), each with its jobs,
// { name, date, cost }, most cost first. `now` gives a job a status other
// than the book's, `hand` the year Set years files it under; `held`, the
// job's older rows not yet in hand: then no entry moves and no job is named.
// Each job's sums are added entry by entry in the book's order, as the page
// adds them.
function costBooked(bk, period, o = {}) {
  const now = o.now || {}, hand = o.hand || {}, today = o.today || '';
  const bucket = () => ({ jobs: 0, entries: 0, done: 0, ip: 0, aw: 0, other: 0, total: 0, list: [] });
  const away   = () => ({ entries: 0, cost: 0, jobs: 0, years: [], dated: [] });
  const named  = () => ({ entries: 0, cost: 0, jobs: [] });
  const v = { rows: {}, totals: bucket(), undated: tally(), unread: tally(), lateOut: { entries: 0, cost: 0, jobs: 0 },
              away: away(), awayBy: {}, afterIn: named(), afterOut: named(), ahead: tally() };
  for (const p of bk.projects) {
    const status = now[p.id] || p.status || '';
    const stage  = STAGE_OF[status] || 'other';
    const mine   = bk.entries.filter(e => e[0] === p.id);
    const set    = setYearOf(p, hand);
    const late   = o.held ? '' : lateYear(stage, mine, set);
    const after  = o.held || late ? '' : afterDate(p, stage, mine, set);
    // Whether the job finished in the period, by its Projected Completion.
    const finHere = Boolean(after) && ownRow(after.slice(0, 7), period) !== null;
    const keys = {}, whole = tally(), here = tally(), gone = tally(), awayRows = new Set();
    let out = false;
    for (const [, date, reads, , cost] of mine) {
      const d   = sortDate(date);
      const own = ownRow(reads, period);
      const key = late ? lateRow(late, period) : own;
      if (late && d && own !== null && (period.year ? key === null : own !== key)) {
        for (const t of [v.away, v.awayBy[own] || (v.awayBy[own] = away())]) {
          add(t, cost);
          if (!t.years.includes(late)) t.years.push(late);
          if (!t.dated.includes(d.slice(0, 4))) t.dated.push(d.slice(0, 4));
        }
        awayRows.add(own);
      }
      if (key === null) {
        if (late) { if (late === period.year && own === null) { add(v.lateOut, cost); out = true; } }
        else if (!d) add(v.undated, cost);
        else if (d.slice(0, 4) === period.year && !reads.slice(5)) add(v.unread, cost);
        else if (finHere) add(gone, cost);
        continue;
      }
      const x = keys[key] || (keys[key] = { entries: 0, cost: 0, unread: tally() });
      add(x, cost);
      if (!late && /\?$/.test(key)) add(x.unread, cost);
      add(whole, cost);
      if (after) add(here, cost);
      if (today && !late && d > today && reads.slice(5)) add(v.ahead, cost);
    }
    if (awayRows.size) { v.away.jobs++; awayRows.forEach(k => v.awayBy[k].jobs++); }
    if (out) v.lateOut.jobs++;
    for (const [t, x] of [[v.afterIn, here], [v.afterOut, gone]]) {
      if (!x.entries) continue;
      t.entries += x.entries; t.cost += x.cost;
      t.jobs.push({ name: p['project-name'], date: after, cost: x.cost });
    }
    const ks = Object.keys(keys);
    if (!ks.length) continue;
    const rec = x => ({ name: p['project-name'], stage, status, entries: x.entries, cost: x.cost, late, after, unread: x.unread });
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
  [v.afterIn, v.afterOut].forEach(t => t.jobs.sort((a, b) => b.cost - a.cost || a.name.localeCompare(b.name)));
  [v.away, ...Object.values(v.awayBy)].forEach(t => { t.years.sort(); t.dated.sort(); });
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
// What a period leaves out, and the jobs it names for entries dated after
// their Projected Completion, as the hand-worked tables write them: away
// [entries, cost, jobs, the years they are filed under, the years the entries
// are dated in], lateOut [entries, cost, jobs], unread and undated [entries,
// cost], pcIn and pcOut [entries, cost, the jobs, most cost first].
const leftOf = v => Object.fromEntries([
  ['away',    v.away.entries    ? [v.away.entries, v.away.cost, v.away.jobs, v.away.years.join(' '), v.away.dated.join(' ')] : null],
  ['lateOut', v.lateOut.entries ? [v.lateOut.entries, v.lateOut.cost, v.lateOut.jobs] : null],
  ['unread',  v.unread.entries  ? pair(v.unread)  : null],
  ['undated', v.undated.entries ? pair(v.undated) : null],
  ['pcIn',    v.afterIn.entries  ? [v.afterIn.entries, v.afterIn.cost, v.afterIn.jobs.map(j => j.name).join(' + ')] : null],
  ['pcOut',   v.afterOut.entries ? [v.afterOut.entries, v.afterOut.cost, v.afterOut.jobs.map(j => j.name).join(' + ')] : null]]
  .filter(([, x]) => x));
// What a whole year's "month not set" row holds: the entries of jobs filed
// under it by hand [entries, cost, jobs], and entries whose month cannot be
// read [entries, cost].
const notSetOf = (v, period) => {
  const row = period.year && !period.part ? v.rows[period.year + '-?'] : null;
  if (!row) return null;
  const lateJobs = row.list.filter(j => j.late);
  const late = sumUp(lateJobs), unread = sumUp(row.list.map(j => j.unread));
  return Object.fromEntries([['late', late.entries ? [...pair(late), lateJobs.length] : null],
    ['unread', unread.entries ? pair(unread) : null]].filter(([, x]) => x));
};
// The model must say what the hand-worked figures say, or the book is wrong.
// Each hand-worked period: its rows top to bottom as [row, jobs, Completed,
// In Progress, Awarded, Other, Total], what it leaves out and names and, for
// a whole year, what its "month not set" row holds.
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
// Mill Courts, and after. Archive Oval's entries keep their dates throughout.
const LP = {
  all:  { year: '',     part: '' },
  y23:  { year: '2023', part: '' },
  q223: { year: '2023', part: 'Q2' },
  y22:  { year: '2022', part: '' },
  q222: { year: '2022', part: 'Q2' },
  nov:  { year: '2026', part: '11' },
  q426: { year: '2026', part: 'Q4' },
  y26:  { year: '2026', part: '' },
};
const AO = 'Archive Oval';
handWorked(LATE, LP.all, {}, { left: { pcIn: [3, 32250, AO] }, rows: [
  ['2026', 4, 52650,  6500, 0, 0, 59150],
  ['2025', 1,     0, 11000, 0, 0, 11000],
  ['2022', 1,  7800,     0, 0, 0,  7800]] });
// After: Old Mill Courts' 2 entries ($18,000), dated in 2026, count in 2022.
const OM_AWAY = [2, 18000, 1, '2022', '2026'];
const NOV_ROWS = [['2026-11', 3, 34650, 6500, 0, 0, 41150]];
const LATE_HAND = [
  [LP.all,  { left: { away: OM_AWAY, pcIn: [3, 32250, AO] }, rows: [
    ['2026',    3, 34650,  6500, 0, 0, 41150],
    ['2025',    1,     0, 11000, 0, 0, 11000],
    ['2022',    2, 25800,     0, 0, 0, 25800]] }],
  [LP.y23,  { left: { pcOut: [3, 32250, AO] }, rows: [] }],
  [LP.q223, { left: { pcOut: [3, 32250, AO] }, rows: [] }],
  [LP.y22,  { notSet: { late: [2, 18000, 1] }, rows: [
    ['2022-05', 1,  7800,     0, 0, 0,  7800],
    ['2022-?',  1, 18000,     0, 0, 0, 18000]] }],
  [LP.q222, { left: { lateOut: [2, 18000, 1] }, rows: [
    ['2022-05', 1,  7800,     0, 0, 0,  7800]] }],
  [LP.nov,  { left: { away: OM_AWAY, pcIn: [3, 32250, AO] }, rows: NOV_ROWS }],
  [LP.q426, { left: { away: OM_AWAY, pcIn: [3, 32250, AO] }, rows: NOV_ROWS }],
  [LP.y26,  { left: { away: OM_AWAY, pcIn: [3, 32250, AO] }, rows: NOV_ROWS }],
];
for (const [p, h] of LATE_HAND) handWorked(LATE, p, { hand: HAND_SET }, h);
// The gate book: before its older rows are in, only the entries keyed in on
// 11/02/2026, on their dates, and nothing named; after, as the late book's.
handWorked(GATE_RECENT, LP.all, { held: true }, { rows: [['2026', 4, 52650, 6500, 0, 0, 59150]] });
handWorked(GATE, LP.all, {}, LATE_HAND[0][1]);

// The slipped book's periods, worked out by hand.
const SP = {
  all:  { year: '',     part: '' },
  y26:  { year: '2026', part: '' },
  may:  { year: '2026', part: '05' },
  y25:  { year: '2025', part: '' },
  q425: { year: '2025', part: 'Q4' },
  q225: { year: '2025', part: 'Q2' },
};
const SR = 'Seneca Ridge Fields', BR = 'Burrell Rec Fields';
const SLIPPED_HAND = [
  [SP.all,  { left: { pcIn: [8, 77000, `${SR} + ${BR}`] }, rows: [
    ['2026',    2, 64000, 4500, 0, 0, 68500],
    ['2025',    1, 13000,    0, 0, 0, 13000]] }],
  [SP.y26,  { left: { pcIn: [6, 64000, SR] }, rows: [
    ['2026-06', 1, 18000,    0, 0, 0, 18000],
    ['2026-05', 2, 25200, 4500, 0, 0, 29700],
    ['2026-04', 1, 20800,    0, 0, 0, 20800]] }],
  [SP.may,  { left: { pcIn: [2, 25200, SR] }, rows: [
    ['2026-05', 2, 25200, 4500, 0, 0, 29700]] }],
  [SP.y25,  { left: { pcIn: [2, 13000, BR], pcOut: [6, 64000, SR] }, rows: [
    ['2025-10', 1,  7400,    0, 0, 0,  7400],
    ['2025-09', 1,  5600,    0, 0, 0,  5600]] }],
  [SP.q425, { left: { pcIn: [1, 7400, BR], pcOut: [6, 64000, SR] }, rows: [
    ['2025-10', 1,  7400,    0, 0, 0,  7400]] }],
  [SP.q225, { left: { pcOut: [2, 13000, BR] }, rows: [] }],
];
for (const [p, h] of SLIPPED_HAND) handWorked(SLIPPED, p, {}, h);

// The filed book's periods, worked out by hand. Brush Creek Park's entry with
// no date counts with its others: in 2022, with no month.
const FP = {
  all:  { year: '',     part: '' },
  y26:  { year: '2026', part: '' },
  oct:  { year: '2026', part: '10' },
  y25:  { year: '2025', part: '' },
  y22:  { year: '2022', part: '' },
  q222: { year: '2022', part: 'Q2' },
};
const FILED_HAND = [
  [FP.all,  { left: { away: [4, 22000, 2, '2021 2022', '2025 2026'] }, rows: [
    ['2026',    1,     0, 2500, 0, 0,  2500],
    ['2022',    1, 19500,    0, 0, 0, 19500],
    ['2021',    1,  4000,    0, 0, 0,  4000]] }],
  [FP.y26,  { left: { away: [2, 11000, 2, '2021 2022', '2026'] }, rows: [
    ['2026-10', 1,     0, 2500, 0, 0,  2500]] }],
  [FP.oct,  { left: { away: [1, 4000, 1, '2021', '2026'] }, rows: [
    ['2026-10', 1,     0, 2500, 0, 0,  2500]] }],
  [FP.y25,  { left: { away: [2, 11000, 1, '2022', '2025'] }, rows: [] }],
  [FP.y22,  { notSet: { late: [4, 19500, 1] }, rows: [
    ['2022-?',  1, 19500,    0, 0, 0, 19500]] }],
  [FP.q222, { left: { lateOut: [4, 19500, 1] }, rows: [] }],
];
for (const [p, h] of FILED_HAND) handWorked(FILED, p, {}, h);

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
// The year picker's tooltip, and Cost Booked's: how the card counts.
const YEAR_TITLE = 'Narrow the stages to the jobs whose date falls in this period, and Cost Booked to the entries dated '
  + 'in it, save a job\'s filed under another year with Set years, which count in that year';
const CB_TIP = 'Each daily entry counts in the period its own date falls in, on any job and whatever its status or dates: '
  + 'the money spent in it. A completed job filed under a year with Set years, every entry dated after that year — '
  + 'history keyed in late — counts them in that year, with no month. Costed as each job\'s Actual Cost is — the '
  + 'entry\'s imported total where it has one, else its labor, equipment and material — and split by the stage each '
  + 'job is in now.';

// Entries dated in `where` that count in the year their job is filed under
// with Set years, in words that agree with the entries, the jobs and the
// years: the card's note and a breakdown's "Left out:" alike.
const awayWords = (o, where) => `${some(o)} dated in ${where} ${o.entries === 1 ? 'counts' : 'count'} in ${andList(o.years)}, `
  + `the ${o.years.length === 1 ? 'year' : 'years'} ${o.jobs === 1 ? (o.entries === 1 ? 'its job is' : 'their job is') : `their ${o.jobs} jobs are`} filed under with Set years`;
const aJob = k => (k === 1 ? 'a job' : plural(k, 'job'));
const pcOf = d => `Projected Completion ${usDate(d)}`;
// Jobs named with their Projected Completions, three at most.
const pcNamed = js => andList([...js.slice(0, 3).map(j => `${j.name} (${pcOf(j.date)})`),
                               ...(js.length > 3 ? [`${js.length - 3} more`] : [])]);
// What the card says after naming such jobs.
const pcTail = job => ` If that is history keyed in late, Set years can file ${job} under the year it finished; if ${job} ran late, its Projected Completion needs moving.`;

// The card's notes: what the period leaves out, or holds besides the entries
// dated in it, sentence by sentence.
function notesOf(v, period) {
  const name = periodName(period), y = period.year;
  const isAre = (o, a, b) => (o.entries === 1 ? a : b);
  const notes = [], away = v.away;
  if (away.entries) notes.push(`${awayWords(away, y ? name : andList(away.dated))}${y ? ', with no month' : ''}.`);
  const row = y && !period.part ? v.rows[y + '-?'] : null;
  if (row) {
    const lateJobs = row.list.filter(j => j.late);
    const late = sumUp(lateJobs), unread = sumUp(row.list.map(j => j.unread));
    notes.push(`The "${y}, month not set" row holds ${andList([
      late.entries ? `${some(late)} on ${aJob(lateJobs.length)} filed under ${y} with Set years` : '',
      unread.entries ? `${some(unread)} whose month cannot be read` : ''].filter(Boolean))}.`);
  }
  const noMonth = sumUp([v.lateOut, v.unread]);
  if (noMonth.entries) {
    notes.push(`${some(noMonth)} counted in ${y} ${isAre(noMonth, 'has', 'have')} no month (${andList([
      v.lateOut.entries ? `${entriesOf(v.lateOut.entries)} on ${aJob(v.lateOut.jobs)} filed under ${y} with Set years` : '',
      v.unread.entries ? `${entriesOf(v.unread.entries)} whose month cannot be read` : ''].filter(Boolean))}), so ${isAre(noMonth, 'it is', 'they are')} not in ${name}.`);
  }
  // Completed jobs whose every entry is dated after their Projected
  // Completion: where their entries count, and where the jobs finished.
  const aft = v.afterIn, gone = v.afterOut, pc = [];
  if (aft.entries) pc.push(aft.jobs.length === 1
    ? `Includes ${some(aft)} on ${aft.jobs[0].name}, a completed job whose every entry is dated after its ${pcOf(aft.jobs[0].date)}.`
    : `Includes ${some(aft)} on ${aft.jobs.length} completed jobs whose every entry is dated after their Projected Completion: ${pcNamed(aft.jobs)}.`);
  if (gone.entries) pc.push(gone.jobs.length === 1
    ? `${gone.jobs[0].name} finished in ${name} by its ${pcOf(gone.jobs[0].date)}, but its ${some(gone)} ${isAre(gone, 'is', 'are')} dated after that, outside ${name}, and ${isAre(gone, 'counts', 'count')} where ${isAre(gone, 'it is', 'they are')} dated.`
    : `${gone.jobs.length} jobs finished in ${name} by their Projected Completion, but their ${some(gone)} are dated after it, outside ${name}, and count where they are dated: ${pcNamed(gone.jobs)}.`);
  if (pc.length) notes.push(pc.join(' ') + pcTail(new Set([...aft.jobs, ...gone.jobs].map(j => j.name)).size === 1 ? 'the job' : 'a job'));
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
  const lateHere = list.some(j => j.late);
  // The entries dated in the figure's period that count in another year: with
  // a year chosen, all of them; on a row, those its own date puts there.
  const gone = all ? (exp.period.year ? exp.v.away : null) : (/^\d{4}(-\d{2})?$/.test(row) ? exp.v.awayBy[row] : null);
  const which = row === '' ? 'each daily entry whose date cannot be read'
              : all && !exp.period.year ? 'every daily entry'
              : /\?$/.test(row) ? `each daily entry counted in ${row.slice(0, 4)} with no month`
              : `each daily entry dated in ${where}${lateHere ? ' or counted in it by Set years' : ''}`;
  const how = (f === 'jobs'
    ? `The jobs with ${which.replace(/^(every|each) /, 'a ')}, whatever their status or dates.`
    : `${which.charAt(0).toUpperCase() + which.slice(1)}${only ? ` on a job now ${CB_NOW[only]}` : ''}, costed as the job's Actual Cost is — its imported total where it has one, else its labor, equipment and material — added up by job.`)
    + (lateHere ? ' A completed job filed under a year with Set years, every entry dated after that year, counts them in that year, with no month.' : '')
    // Those entries are on completed jobs: a figure of another stage has none to leave out.
    + (gone && gone.entries && (!only || only === 'done') ? ` Left out: ${awayWords(gone, where)}.` : '');
  return {
    head: `Cost booked · ${where}`,
    fig: f === 'jobs' ? String(c.jobs) : money(c[f]),
    label: TILE[f],
    how,
    rows: list.map(j => [j.name, money(j.cost), String(j.entries)]),
    subs: list.map(j => [`now ${j.status || 'with no status'}`,
      j.late ? `filed under ${j.late} with Set years, every entry dated after it: counted in ${j.late}, with no month` : '',
      j.after ? `every entry dated after its ${pcOf(j.after)}` : '',
      j.unread.entries ? `${entriesOf(j.unread.entries)} whose month cannot be read` : ''].filter(Boolean)),
    foot: list.length > 1 ? [`Total · ${list.length} jobs`, money(list.reduce((s, j) => s + j.cost, 0)),
                             String(list.reduce((s, j) => s + j.entries, 0))] : null,
  };
}

// ── The page ────────────────────────────────────────────────────────────────
const deferred = () => { let open; const p = new Promise(r => { open = r; }); return { p, open }; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
// Opens a page on a book. A job the page saves is served back as saved, as
// the server would. The page is handed back drawn with every row in and its
// older rows' read answered — the second read of every row, about two
// seconds after the last 90 days' (loadProjects' orphan check is the first) —
// save with `backfill`: 'hold' holds that read until `fill.release` is
// opened, a number answers it with that status; either way the page is
// handed back once the read is out (`fill.asked`), as the page drew itself.
// `recent` picks the rows the 90-day read answers with (by default, those
// dated on or after the day it asks from).
async function openPage(browser, cfg, o = {}) {
  const bk   = o.book || MAIN;
  const ctx  = await browser.newContext(o.ctx || { viewport: { width: 1500, height: 1000 } });
  const page = await ctx.newPage();
  const errors = [], saved = {};
  const fill = { asked: deferred(), release: deferred(), answered: deferred() };
  let fullReads = 0;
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
  await page.route('**/api/**', async route => {
    const req = route.request();
    const u   = new URL(req.url());
    const p   = u.pathname;
    const m   = req.method();
    const json = (b, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    if (p === '/api/daily-rows') {
      if (m !== 'GET') return json({ ok: true });
      const since = u.searchParams.get('since') || '';
      if (since) fullReads = 0;
      else if (++fullReads === 2 && o.backfill) {
        fill.asked.open();
        if (o.backfill === 'hold') await fill.release.p;
        else { fill.answered.open(); return json({ error: 'down' }, o.backfill); }
      }
      const recent = o.recent || (r => r.date >= since);
      return json({ rows: bk.rows.filter(r => !since || recent(r)).map(r => ({ ...r })), hasMore: false });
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
  if (o.backfill) {
    // As the page drew itself once the boot was done, with the older rows'
    // read out: held, or answered with an error.
    const out = await Promise.race([fill.asked.p.then(() => true), sleep(30000).then(() => false)]);
    await page.evaluate(() => (typeof _bootReady !== 'undefined' ? _bootReady.catch(() => {}) : null)).catch(() => {});
    await page.waitForSelector('#home-content .stage-card', { timeout: 20000 }).catch(() => {});
    return { ctx, page, errors, saved, fill, out };
  }
  await page.waitForFunction(({ n, r }) => typeof projectsList !== 'undefined' && projectsList.length === n
    && getAllDailyRows().length === r, { n: bk.projects.length, r: bk.rows.length }, { timeout: 30000 });
  // The older rows' read answered — with older rows or none — whatever the
  // count says, then drawn once more with every row in.
  await page.evaluate(() => (typeof _drBackfillDone !== 'undefined' ? _drBackfillDone : null));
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
  ok('  the year picker\'s tooltip says it narrows Cost Booked too, to the entries dated in the period, save those of a '
     + 'job filed under another year with Set years: "' + YEAR_TITLE + '"', yearTitle === YEAR_TITLE, yearTitle);
  const cbTitles = await page.evaluate(() => {
    const card = [...document.querySelectorAll('#home-content .stage-stack > .stage-card')]
      .find(c => (c.querySelector('.stage-name') || {}).textContent === 'Cost Booked');
    const th = card && card.querySelector('.stage-table thead th');
    return card ? [card.querySelector('.stage-basis').title, th ? th.title : null] : null;
  });
  ok('  Cost Booked\'s heading and its Year column say how it counts, history keyed in late too: "A completed job filed '
     + 'under a year with Set years, every entry dated after that year — history keyed in late — counts them in that '
     + 'year, with no month."', same(cbTitles, [CB_TIP, CB_TIP]), JSON.stringify(cbTitles));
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
// What the card says after naming jobs whose every entry is dated after their
// Projected Completion: one job, or more.
const TAIL_THE = ' If that is history keyed in late, Set years can file the job under the year it finished; if the job ran late, its Projected Completion needs moving.';
const TAIL_A   = ' If that is history keyed in late, Set years can file a job under the year it finished; if a job ran late, its Projected Completion needs moving.';
const AO_NOTE  = 'Includes 3 entries ($32,250) on Archive Oval, a completed job whose every entry is dated after its Projected Completion 05/19/2023.' + TAIL_THE;
const AO_GONE  = w => `Archive Oval finished in ${w} by its Projected Completion 05/19/2023, but its 3 entries ($32,250) are dated after that, outside ${w}, and count where they are dated.` + TAIL_THE;
const OM_AWAY_NOTE = w => `2 entries ($18,000) dated in ${w} count in 2022, the year their job is filed under with Set years`;
async function runLate(browser, cfg, acc) {
  console.log(`\n${cfg.file} · history keyed in late`);
  const { ctx, page, errors } = await openPage(browser, cfg, { book: LATE });
  const today = await todayOf(page);
  const tipsOk = tipsOkFor(acc);
  const AO_LINE = 'every entry dated after its Projected Completion 05/19/2023';
  const OM_LINE = 'filed under 2022 with Set years, every entry dated after it: counted in 2022, with no month';

  // ── All years, before Set years ──
  let exp  = expectedCard(LATE, LP.all, { today });
  let card = await readCard(page);
  const tip26 = await tipOf(page, 'cost|2026|done');
  const aoBefore = jobRow(tip26, 'Archive Oval'), before = jobRow(tip26, 'Old Mill Courts');
  ok('Archive Oval, finished 05/19/2023 by its Projected Completion, every entry keyed in on 11/02/2026: under All '
     + 'years its 3 entries ($32,250) count in 2026, the year they are dated in — a Projected Completion moves no money '
     + '— and the rows are as worked out by hand, with no 2023',
    same(labels(card), ['2026', '2025', '2022']) && cellOf(card, '2026', 'done') === '$52,650' && !rowsDiff(card, exp)
    && same(aoBefore, { cost: '$32,250', entries: '3', subs: ['now Complete', AO_LINE] }),
    rowsDiff(card, exp) || JSON.stringify([labels(card), aoBefore]));
  ok('  a note names it: "' + AO_NOTE + '"', card && card.note === AO_NOTE && !noteDiff(card, exp), noteDiff(card, exp) || (card && card.note));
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
  ok('filed under 2022 with Set years, every entry dated after that year: Old Mill Courts\' 2 entries ($18,000) count '
     + 'in 2022, with Ridge Fields\' May 2022 entry — All years has a row a year, 2026, 2025 and 2022, as worked out by hand',
    same(labels(card), ['2026', '2025', '2022']) && cellOf(card, '2022', 'done') === '$25,800' && !rowsDiff(card, exp),
    rowsDiff(card, exp) || JSON.stringify(labels(card)));
  ok('  the notes: "' + OM_AWAY_NOTE('2026') + '.", and Archive Oval named as before',
    card && card.note === `${OM_AWAY_NOTE('2026')}. ${AO_NOTE}` && !noteDiff(card, exp), noteDiff(card, exp) || (card && card.note));
  let r = await checkTips(page, card, exp);
  tipsOk('  every figure\'s breakdown lists exactly the jobs behind it and adds up to it', r);
  const ao  = jobRow(r.tips.get('cost|2026|done'), 'Archive Oval');
  const om  = jobRow(r.tips.get('cost|2022|done'), 'Old Mill Courts');
  const rf  = jobRow(r.tips.get('cost|2022|done'), 'Ridge Fields');
  const aoT = jobRow(r.tips.get('cost|*|done'), 'Archive Oval'), omT = jobRow(r.tips.get('cost|*|done'), 'Old Mill Courts');
  ok('  under each job\'s name its breakdown says why its entries count where they do: Archive Oval "' + AO_LINE + '" on '
     + '2026\'s row, Old Mill Courts "' + OM_LINE + '" on 2022\'s — and both on the totals',
    same(ao, { cost: '$32,250', entries: '3', subs: ['now Complete', AO_LINE] })
    && same(om, { cost: '$18,000', entries: '2', subs: ['now Complete', OM_LINE] })
    && same(aoT && aoT.subs, ['now Complete', AO_LINE]) && same(omT && omT.subs, ['now Complete', OM_LINE]),
    JSON.stringify([ao, om, aoT && aoT.subs, omT && omT.subs]));
  const how26 = (r.tips.get('cost|2026|total') || {}).how || '', how22 = (r.tips.get('cost|2022|done') || {}).how || '';
  ok('  2026\'s row says what it leaves out — "Left out: ' + OM_AWAY_NOTE('2026') + '." — and 2022\'s, which holds them, '
     + 'that it counts "each daily entry dated in 2022 or counted in it by Set years"',
    how26.endsWith(` Left out: ${OM_AWAY_NOTE('2026')}.`)
    && how22.startsWith('Each daily entry dated in 2022 or counted in it by Set years on a job now completed, ') && !/Left out/.test(how22),
    JSON.stringify([how26, how22]));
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

  // ── The whole of 2023, the year Archive Oval finished in ──
  let picked = await choose(page, LP.y23);
  exp  = expectedCard(LATE, LP.y23, o);
  card = await readCard(page);
  ok('the whole of 2023, the year Archive Oval finished in: none of its entries, which count where they are dated — '
     + '"No daily entries dated in 2023." — and a note: "' + AO_GONE('2023') + '"',
    picked && card && card.empty === 'No daily entries dated in 2023.' && card.empty === exp.empty && !card.rows.length
    && card.note === AO_GONE('2023') && !noteDiff(card, exp),
    JSON.stringify([picked, card && card.empty]) + ' ' + (noteDiff(card, exp) || (card && card.note)));

  // ── Q2 2023 ──
  picked = await choose(page, LP.q223);
  exp  = expectedCard(LATE, LP.q223, o);
  card = await readCard(page);
  ok('Q2 2023, the quarter it finished in: none of its entries, and the note says so of Q2 2023: "' + AO_GONE('Q2 2023') + '"',
    picked && card && card.empty === exp.empty && !card.rows.length && card.note === AO_GONE('Q2 2023') && !noteDiff(card, exp),
    JSON.stringify([picked, card && card.empty]) + ' ' + (noteDiff(card, exp) || (card && card.note)));

  // ── The whole of 2022 ──
  picked = await choose(page, LP.y22);
  exp  = expectedCard(LATE, LP.y22, o);
  card = await readCard(page);
  const NOT_SET_22 = 'The "2022, month not set" row holds 2 entries ($18,000) on a job filed under 2022 with Set years.';
  ok('the whole of 2022: Ridge Fields\' entry in May, Old Mill Courts\' 2 entries ($18,000) in "2022, month not set", '
     + 'and a note on what that row holds: "' + NOT_SET_22 + '"',
    picked && same(labels(card), ['May 2022', '2022, month not set']) && !rowsDiff(card, exp) && !tilesDiff(card, exp)
    && card.note === NOT_SET_22 && !noteDiff(card, exp), rowsDiff(card, exp) || tilesDiff(card, exp) || noteDiff(card, exp));
  r = await checkTips(page, card, exp);
  tipsOk('  every figure\'s breakdown lists exactly its jobs and adds up to it', r);

  // ── Q2 2022: a quarter of the year Old Mill Courts is filed under ──
  picked = await choose(page, LP.q222);
  exp  = expectedCard(LATE, LP.q222, o);
  card = await readCard(page);
  const OUT_Q2 = '2 entries ($18,000) counted in 2022 have no month (2 entries on a job filed under 2022 with Set years), '
    + 'so they are not in Q2 2022.';
  ok('Q2 2022: Ridge Fields\' May entry alone; Old Mill Courts\' entries, counted in 2022 with no month, are left out, '
     + 'the note saying why: "' + OUT_Q2 + '"',
    picked && same(labels(card), ['May 2022']) && !rowsDiff(card, exp) && !tilesDiff(card, exp)
    && card.note === OUT_Q2 && !noteDiff(card, exp), rowsDiff(card, exp) || tilesDiff(card, exp) || noteDiff(card, exp) || (card && card.note));

  // ── November 2026, the month every entry here was keyed in ──
  picked = await choose(page, LP.nov);
  exp  = expectedCard(LATE, LP.nov, o);
  card = await readCard(page);
  ok('November 2026, the month the entries are dated in: Archive Oval\'s 3 ($32,250) count in it with Ridge Fields\' '
     + '$2,400 and Valley Turf\'s $6,500 ($41,150, 3 jobs); Old Mill Courts\', filed under 2022, are left out',
    picked && same(labels(card), ['Nov 2026']) && !rowsDiff(card, exp) && !tilesDiff(card, exp)
    && tileOf(card, 'total').value === '$41,150' && tileOf(card, 'jobs').value === '3',
    rowsDiff(card, exp) || tilesDiff(card, exp) || JSON.stringify(labels(card)));
  ok('  the notes: "' + OM_AWAY_NOTE('November 2026') + ', with no month.", and Archive Oval named',
    card && card.note === `${OM_AWAY_NOTE('November 2026')}, with no month. ${AO_NOTE}` && !noteDiff(card, exp),
    noteDiff(card, exp) || (card && card.note));
  r = await checkTips(page, card, exp);
  tipsOk('  every figure\'s breakdown lists exactly its jobs and adds up to it', r);
  const howNov = (r.tips.get('cost|*|total') || {}).how || '', howRow = (r.tips.get('cost|2026-11|total') || {}).how || '';
  const howIp = (r.tips.get('cost|*|ip') || {}).how || '';
  ok('  its Cost Booked breakdown and November\'s row say what they leave out: "Left out: ' + OM_AWAY_NOTE('November 2026')
     + '." and "… dated in Nov 2026 …" — On Jobs In Progress, with no such entry, says nothing of them',
    howNov.endsWith(` Left out: ${OM_AWAY_NOTE('November 2026')}.`) && howRow.endsWith(` Left out: ${OM_AWAY_NOTE('Nov 2026')}.`)
    && Boolean(howIp) && !/Left out/.test(howIp), JSON.stringify([howNov, howRow, howIp]));

  // ── Q4 2026, and the whole of 2026: the same entries, the same notes ──
  for (const [p, w] of [[LP.q426, 'Q4 2026'], [LP.y26, '2026']]) {
    picked = await choose(page, p);
    exp  = expectedCard(LATE, p, o);
    card = await readCard(page);
    ok(`${w}: November's row alone, and the same notes, of ${w}: "${OM_AWAY_NOTE(w)}, with no month." and Archive Oval named`,
      picked && same(labels(card), ['Nov 2026']) && !rowsDiff(card, exp)
      && card.note === `${OM_AWAY_NOTE(w)}, with no month. ${AO_NOTE}` && !noteDiff(card, exp),
      rowsDiff(card, exp) || noteDiff(card, exp) || (card && card.note));
  }

  ok('(control) no page errors', !errors.length, errors.join(' | '));
  await ctx.close();
}

// ── The slipped book: Projected Completions never moved ────────────────────
async function runSlipped(browser, cfg, acc) {
  console.log(`\n${cfg.file} · a job pushed to the next season, its Projected Completion never moved`);
  const { ctx, page, errors } = await openPage(browser, cfg, { book: SLIPPED });
  const o = { today: await todayOf(page) };
  const tipsOk = tipsOkFor(acc);
  const SR_LINE = 'every entry dated after its Projected Completion 10/31/2025';
  const SR_IN = (n, c) => `Includes ${n} (${c}) on Seneca Ridge Fields, a completed job whose every entry is dated after its Projected Completion 10/31/2025.`;
  const SR_GONE = w => `Seneca Ridge Fields finished in ${w} by its Projected Completion 10/31/2025, but its 6 entries ($64,000) are dated after that, outside ${w}, and count where they are dated.`;
  const BR_IN = (n, c) => `Includes ${n} (${c}) on Burrell Rec Fields, a completed job whose every entry is dated after its Projected Completion 06/30/2025.`;

  // ── All years ──
  let exp  = expectedCard(SLIPPED, SP.all, o);
  let card = await readCard(page);
  ok('a job pushed to the next season, its Projected Completion never moved — Seneca Ridge Fields, Complete, started '
     + '08/04/2025, due 10/31/2025, worked April to June 2026: under All years its 6 entries ($64,000) count in 2026, '
     + 'where they are dated, as worked out by hand',
    same(labels(card), ['2026', '2025']) && cellOf(card, '2026', 'done') === '$64,000' && !rowsDiff(card, exp) && !tilesDiff(card, exp),
    rowsDiff(card, exp) || tilesDiff(card, exp) || JSON.stringify(labels(card)));
  const ALL_NOTE = 'Includes 8 entries ($77,000) on 2 completed jobs whose every entry is dated after their Projected '
    + 'Completion: Seneca Ridge Fields (Projected Completion 10/31/2025) and Burrell Rec Fields (Projected Completion '
    + '06/30/2025).' + TAIL_A;
  ok('  a note names both such jobs, most cost first, with their Projected Completions: "' + ALL_NOTE + '"',
    card && card.note === ALL_NOTE && !noteDiff(card, exp), noteDiff(card, exp) || (card && card.note));
  let r = await checkTips(page, card, exp);
  tipsOk('  every figure\'s breakdown lists exactly the jobs behind it and adds up to it', r);
  const sr = jobRow(r.tips.get('cost|2026|done'), 'Seneca Ridge Fields'), srT = jobRow(r.tips.get('cost|*|done'), 'Seneca Ridge Fields');
  ok('  under its name in the breakdowns, on 2026\'s row and the totals: "' + SR_LINE + '"',
    same(sr, { cost: '$64,000', entries: '6', subs: ['now Complete', SR_LINE] }) && same(srT && srT.subs, ['now Complete', SR_LINE]),
    JSON.stringify([sr, srT]));
  const done25 = await shownOf(page, 'done|2025|jobs');
  ok('(control) Completed counts it, and Burrell Rec Fields, in 2025, the year of their Projected Completions',
    done25 === '2' && (await shownOf(page, 'done|2026|jobs')) === null, done25);

  // ── 2026 ──
  let picked = await choose(page, SP.y26);
  exp  = expectedCard(SLIPPED, SP.y26, o);
  card = await readCard(page);
  ok('2026: its entries in the months they are dated in — April, May and June — and the note of its 6 entries: "'
     + SR_IN('6 entries', '$64,000') + TAIL_THE + '"',
    picked && same(labels(card), ['Jun 2026', 'May 2026', 'Apr 2026']) && !rowsDiff(card, exp)
    && card.note === SR_IN('6 entries', '$64,000') + TAIL_THE && !noteDiff(card, exp),
    rowsDiff(card, exp) || noteDiff(card, exp) || (card && card.note));

  // ── May 2026 ──
  picked = await choose(page, SP.may);
  exp  = expectedCard(SLIPPED, SP.may, o);
  card = await readCard(page);
  ok('May 2026 holds its May entries: Seneca Ridge Fields\' 2 ($25,200) beside Mars Area Multi\'s $4,500 ($29,700), '
     + 'and the note counts them: "' + SR_IN('2 entries', '$25,200') + '…"',
    picked && same(labels(card), ['May 2026']) && cellOf(card, '2026-05', 'done') === '$25,200' && !rowsDiff(card, exp)
    && !tilesDiff(card, exp) && card.note === SR_IN('2 entries', '$25,200') + TAIL_THE && !noteDiff(card, exp),
    rowsDiff(card, exp) || tilesDiff(card, exp) || noteDiff(card, exp) || (card && card.note));
  r = await checkTips(page, card, exp);
  tipsOk('  every figure\'s breakdown lists exactly its jobs and adds up to it', r);

  // ── The whole of 2025, the year it finished in ──
  picked = await choose(page, SP.y25);
  exp  = expectedCard(SLIPPED, SP.y25, o);
  card = await readCard(page);
  const Y25_NOTE = BR_IN('2 entries', '$13,000') + ' ' + SR_GONE('2025') + TAIL_A;
  ok('the whole of 2025, the year it finished in: none of its entries, which are dated in 2026 — only Burrell Rec '
     + 'Fields\', in September and October — and the note: "' + Y25_NOTE + '"',
    picked && same(labels(card), ['Oct 2025', 'Sep 2025']) && !rowsDiff(card, exp) && card.note === Y25_NOTE && !noteDiff(card, exp),
    rowsDiff(card, exp) || noteDiff(card, exp) || (card && card.note));

  // ── Q4 2025 ──
  picked = await choose(page, SP.q425);
  exp  = expectedCard(SLIPPED, SP.q425, o);
  card = await readCard(page);
  const Q4_NOTE = BR_IN('1 entry', '$7,400') + ' ' + SR_GONE('Q4 2025') + TAIL_A;
  ok('Q4 2025, the quarter it finished in, alike: "' + Q4_NOTE + '"',
    picked && same(labels(card), ['Oct 2025']) && !rowsDiff(card, exp) && card.note === Q4_NOTE && !noteDiff(card, exp),
    rowsDiff(card, exp) || noteDiff(card, exp) || (card && card.note));
  r = await checkTips(page, card, exp);
  tipsOk('  every figure\'s breakdown lists exactly its jobs and adds up to it', r);

  // ── Q2 2025, the quarter Burrell Rec Fields finished in ──
  picked = await choose(page, SP.q225);
  exp  = expectedCard(SLIPPED, SP.q225, o);
  card = await readCard(page);
  const Q2_NOTE = 'Burrell Rec Fields finished in Q2 2025 by its Projected Completion 06/30/2025, but its 2 entries '
    + '($13,000) are dated after that, outside Q2 2025, and count where they are dated.' + TAIL_THE;
  ok('Q2 2025, the quarter Burrell Rec Fields finished in: "No daily entries dated in Q2 2025." and "' + Q2_NOTE + '"',
    picked && card && card.empty === 'No daily entries dated in Q2 2025.' && card.empty === exp.empty
    && card.note === Q2_NOTE && !noteDiff(card, exp),
    JSON.stringify([picked, card && card.empty]) + ' ' + (noteDiff(card, exp) || (card && card.note)));

  ok('(control) no page errors', !errors.length, errors.join(' | '));
  await ctx.close();
}

// ── The filed book: jobs filed under different years with Set years ───────
async function runFiled(browser, cfg, acc) {
  console.log(`\n${cfg.file} · jobs filed under different years with Set years`);
  const { ctx, page, errors } = await openPage(browser, cfg, { book: FILED });
  const o = { today: await todayOf(page) };
  const tipsOk = tipsOkFor(acc);
  const notes = [];   // every period's note, for the entry with no date
  const BC_LINE = 'filed under 2022 with Set years, every entry dated after it: counted in 2022, with no month';

  // ── All years ──
  let exp  = expectedCard(FILED, FP.all, o);
  let card = await readCard(page);
  notes.push(['All years', card && card.note]);
  ok('(control) two completed jobs filed under different years with Set years, their entries dated in 2025 and 2026: '
     + 'under All years Brush Creek Park\'s count in 2022 — its entry with no date that can be read with them, 4 entries, '
     + '$19,500, and no No date row — and Kiski Valley Fields\' in 2021',
    same(labels(card), ['2026', '2022', '2021']) && cellOf(card, '2022', 'done') === '$19,500' && !rowsDiff(card, exp)
    && !card.loose.length, rowsDiff(card, exp) || JSON.stringify(labels(card)));
  const ALL_NOTE = '4 entries ($22,000) dated in 2025 and 2026 count in 2021 and 2022, the years their 2 jobs are filed under with Set years.';
  ok('  the note lists both years they are dated in and both they count in, and says "their 2 jobs": "' + ALL_NOTE + '"',
    card && card.note === ALL_NOTE && !noteDiff(card, exp), noteDiff(card, exp) || (card && card.note));
  let r = await checkTips(page, card, exp);
  tipsOk('  every figure\'s breakdown lists exactly the jobs behind it and adds up to it', r);
  const bc = jobRow(r.tips.get('cost|2022|done'), 'Brush Creek Park');
  const how26 = (r.tips.get('cost|2026|total') || {}).how || '', how22 = (r.tips.get('cost|2022|done') || {}).how || '';
  const LEFT_26 = ' Left out: 2 entries ($11,000) dated in 2026 count in 2021 and 2022, the years their 2 jobs are filed under with Set years.';
  ok('  2026\'s row says what it leaves out — "' + LEFT_26.trim() + '" — and 2022\'s, which holds Brush Creek Park\'s 4 '
     + 'entries, that it counts "each daily entry dated in 2022 or counted in it by Set years", the job\'s line saying why',
    how26.endsWith(LEFT_26) && how22.startsWith('Each daily entry dated in 2022 or counted in it by Set years on a job now completed, ')
    && same(bc, { cost: '$19,500', entries: '4', subs: ['now Complete', BC_LINE] }), JSON.stringify([how26, how22, bc]));

  // ── 2026 ──
  let picked = await choose(page, FP.y26);
  exp  = expectedCard(FILED, FP.y26, o);
  card = await readCard(page);
  notes.push(['2026', card && card.note]);
  const Y26_NOTE = '2 entries ($11,000) dated in 2026 count in 2021 and 2022, the years their 2 jobs are filed under with Set years, with no month.';
  ok('2026: only Penn Trafford Rec\'s October entry counts, and the note: "' + Y26_NOTE + '"',
    picked && same(labels(card), ['Oct 2026']) && !rowsDiff(card, exp) && !tilesDiff(card, exp)
    && card.note === Y26_NOTE && !noteDiff(card, exp), rowsDiff(card, exp) || tilesDiff(card, exp) || noteDiff(card, exp) || (card && card.note));
  r = await checkTips(page, card, exp);
  // Penn Trafford Rec's entry alone: the same before only Set years moved money.
  tipsOk('(control)   every figure\'s breakdown lists exactly its jobs and adds up to it', r);
  const howTile = (r.tips.get('cost|*|total') || {}).how || '', howOct = (r.tips.get('cost|2026-10|total') || {}).how || '';
  const LEFT_OCT = ' Left out: 1 entry ($4,000) dated in Oct 2026 counts in 2021, the year its job is filed under with Set years.';
  ok('a breakdown of a period the filed jobs\' entries are dated in says what it leaves out: 2026\'s Cost Booked tile, "'
     + LEFT_26.trim() + '", and October\'s row alike, "' + LEFT_OCT.trim() + '"',
    howTile === 'Each daily entry dated in 2026, costed as the job\'s Actual Cost is — its imported total where it has '
      + 'one, else its labor, equipment and material — added up by job.' + LEFT_26
    && howOct.endsWith(LEFT_OCT), JSON.stringify([howTile, howOct]));

  // ── October 2026: one entry on one job ──
  picked = await choose(page, FP.oct);
  exp  = expectedCard(FILED, FP.oct, o);
  card = await readCard(page);
  notes.push(['October 2026', card && card.note]);
  const OCT_NOTE = '1 entry ($4,000) dated in October 2026 counts in 2021, the year its job is filed under with Set years, with no month.';
  ok('October 2026, one entry on one job: "' + OCT_NOTE + '"',
    picked && same(labels(card), ['Oct 2026']) && !rowsDiff(card, exp) && card.note === OCT_NOTE && !noteDiff(card, exp),
    rowsDiff(card, exp) || noteDiff(card, exp) || (card && card.note));

  // ── The whole of 2025: two entries on one job ──
  picked = await choose(page, FP.y25);
  exp  = expectedCard(FILED, FP.y25, o);
  card = await readCard(page);
  notes.push(['2025', card && card.note]);
  const Y25_NOTE = '2 entries ($11,000) dated in 2025 count in 2022, the year their job is filed under with Set years, with no month.';
  ok('the whole of 2025, two entries on one job: "No cost counts in 2025." and "' + Y25_NOTE + '"',
    picked && card && card.empty === 'No cost counts in 2025.' && card.empty === exp.empty && card.note === Y25_NOTE
    && !noteDiff(card, exp), JSON.stringify([picked, card && card.empty]) + ' ' + (noteDiff(card, exp) || (card && card.note)));

  // ── The whole of 2022, the year Brush Creek Park is filed under ──
  picked = await choose(page, FP.y22);
  exp  = expectedCard(FILED, FP.y22, o);
  card = await readCard(page);
  notes.push(['2022', card && card.note]);
  const Y22_NOTE = 'The "2022, month not set" row holds 4 entries ($19,500) on a job filed under 2022 with Set years.';
  ok('the whole of 2022: Brush Creek Park\'s 4 entries, the one with no date among them, in "2022, month not set", and '
     + 'the note: "' + Y22_NOTE + '"',
    picked && same(labels(card), ['2022, month not set']) && cellOf(card, '2022-?', 'done') === '$19,500'
    && !rowsDiff(card, exp) && card.note === Y22_NOTE && !noteDiff(card, exp),
    rowsDiff(card, exp) || noteDiff(card, exp) || (card && card.note));
  r = await checkTips(page, card, exp);
  tipsOk('  every figure\'s breakdown lists exactly its jobs and adds up to it', r);

  // ── Q2 2022 ──
  picked = await choose(page, FP.q222);
  exp  = expectedCard(FILED, FP.q222, o);
  card = await readCard(page);
  notes.push(['Q2 2022', card && card.note]);
  const Q2_NOTE = '4 entries ($19,500) counted in 2022 have no month (4 entries on a job filed under 2022 with Set years), so they are not in Q2 2022.';
  ok('Q2 2022: the entry with no date is among the job\'s entries counted in 2022 with no month — "' + Q2_NOTE + '"',
    picked && card && card.empty === 'No daily entries dated in Q2 2022.' && card.note === Q2_NOTE && !noteDiff(card, exp),
    JSON.stringify([picked, card && card.empty]) + ' ' + (noteDiff(card, exp) || (card && card.note)));
  const undated = notes.filter(([, n]) => /carr(y|ies) no date/.test(n || ''));
  ok('no period says an entry carries no date that can be read — All years, 2026, October 2026, 2025, 2022, Q2 2022: '
     + 'the one on Brush Creek Park goes with its job', notes.length === 6 && !undated.length,
    undated.map(([w, n]) => `${w}: ${n}`).join(' | '));

  ok('(control) no page errors', !errors.length, errors.join(' | '));
  await ctx.close();
}

// ── The gate book: no entry moves before the job's older rows are in ───────
async function runGate(browser, cfg) {
  console.log(`\n${cfg.file} · before the older rows are in`);
  // The page's own figures, as it drew them: every row it holds, and the
  // note, before and after the older rows' read answers.
  const held = await openPage(browser, cfg, { book: GATE, backfill: 'hold', recent: gateRecent });
  const today = await todayOf(held.page);
  let exp  = expectedCard(GATE_RECENT, LP.all, { today, held: true });
  let card = await readCard(held.page);
  const rowsIn = await held.page.evaluate(() => getAllDailyRows().length);
  ok('with the older rows still on their way, Old Mill Courts — filed under 2022 with Set years — keeps its 2 entries '
     + '($18,000) on their dates: 2026\'s row holds them with Archive Oval\'s, Ridge Fields\' and Valley Turf\'s '
     + '(4 jobs, $59,150), as worked out by hand',
    held.out && rowsIn === GATE_RECENT.entries.length && same(labels(card), ['2026']) && cellOf(card, '2026', 'total') === '$59,150'
    && !rowsDiff(card, exp), `${rowsIn} rows in; ` + (rowsDiff(card, exp) || JSON.stringify(labels(card))));
  ok('  and no note: none counts in another year, and no job is named for entries dated after its Projected Completion — '
     + 'not Archive Oval, nor Ridge Fields, whose entry from before it finished is among the rows still on their way',
    card && card.note === null && !noteDiff(card, exp), card && card.note);
  const t0 = await tipOf(held.page, 'cost|*|done');
  ok('  nor under their names in the breakdown: each job just "now Complete"',
    t0 && t0.rows.length === 3 && t0.subs.every(s => same(s, ['now Complete'])), JSON.stringify(t0 && t0.subs));
  held.fill.release.open();
  await held.page.evaluate(() => _drBackfillDone);
  await held.page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
  exp  = expectedCard(GATE, LP.all, { today });
  card = await readCard(held.page);
  ok('once the older rows land the page draws again by itself: Old Mill Courts\' entries count in 2022, the year it is '
     + 'filed under, beside Ridge Fields\' 2022 entry, as worked out by hand',
    same(labels(card), ['2026', '2025', '2022']) && cellOf(card, '2022', 'done') === '$25,800' && !rowsDiff(card, exp),
    rowsDiff(card, exp) || JSON.stringify(labels(card)));
  ok('  and the notes show: "' + OM_AWAY_NOTE('2026') + '.", and Archive Oval named — not Ridge Fields, its 2022 entry in hand',
    card && card.note === `${OM_AWAY_NOTE('2026')}. ${AO_NOTE}` && !noteDiff(card, exp), noteDiff(card, exp) || (card && card.note));
  const errs = held.errors.slice();
  await held.ctx.close();

  // The older rows' read answering 500: that history never comes.
  const failed = await openPage(browser, cfg, { book: GATE, backfill: 500, recent: gateRecent });
  await failed.fill.answered.p;
  await failed.page.evaluate(() => _drBackfillDone);
  await failed.page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
  exp = expectedCard(GATE_RECENT, LP.all, { today, held: true });
  const after500 = await readCard(failed.page);
  const nov = await choose(failed.page, LP.nov);
  const novCard = await readCard(failed.page);
  const novExp = expectedCard(GATE_RECENT, LP.nov, { today, held: true });
  const back = await choose(failed.page, LP.all);
  const again = await readCard(failed.page);
  ok('with the older rows\' read answering 500, the history never comes: Old Mill Courts\' entries stay on their dates, '
     + 'in 2026, and no note names a job — right after, and once November 2026 and All years are chosen on the pickers',
    failed.out && !rowsDiff(after500, exp) && after500.note === null
    && nov && !rowsDiff(novCard, novExp) && novCard.note === null
    && back && !rowsDiff(again, exp) && again.note === null,
    (rowsDiff(after500, exp) || '') + ` note: ${after500 && after500.note}` + (nov ? ` | Nov 2026: ${rowsDiff(novCard, novExp)} note: ${novCard && novCard.note}` : ' | Nov 2026 not chosen'));
  errs.push(...failed.errors);
  await failed.ctx.close();
  ok('(control) no page errors', !errs.length, errs.join(' | '));
}

// ── The returns book: the stage cards' money ───────────────────────────────
async function runReturns(browser, cfg) {
  console.log(`\n${cfg.file} · returns on the stage cards`);
  const { ctx, page, errors } = await openPage(browser, cfg, { book: RETURNS });
  const card = await readCard(page);
  // A stage breakdown's figure, and the job's line in the figure's column.
  const lineOf = (t, name, col) => {
    const row = t && t.cells.find(c => c[0].startsWith(name));
    return row ? row[t.heads.indexOf(col)] : null;
  };
  const ipTile = await shownOf(page, 'ip|*|actual'), ipCell = await shownOf(page, 'ip|2025|actual');
  const ipTip = await tipOf(page, 'ip|*|actual'), ipRowTip = await tipOf(page, 'ip|2025|actual');
  const ip = [ipTile, ipCell, ipTip && ipTip.fig, lineOf(ipTip, 'Return Yard', 'Actual Spend'),
              ipRowTip && ipRowTip.fig, lineOf(ipRowTip, 'Return Yard', 'Actual Spend')];
  ok('an In Progress job with two -$2,000 returns reads -$4,000 on Actual Spend — its tile, its row\'s cell, and the '
     + 'figure and its line in each one\'s breakdown — as Cost Booked\'s On Jobs In Progress does, not $-4,000',
    ip.every(x => x === '-$4,000') && tileOf(card, 'ip').value === '-$4,000', JSON.stringify([...ip, tileOf(card, 'ip').value]));
  const doneTile = await shownOf(page, 'done|*|actual'), doneCell = await shownOf(page, 'done|2025|actual');
  const doneTip = await tipOf(page, 'done|*|actual'), doneRowTip = await tipOf(page, 'done|2025|actual');
  const done = [doneTile, doneCell, doneTip && doneTip.fig, lineOf(doneTip, 'Credit Field', 'Actual Cost'),
                doneRowTip && doneRowTip.fig, lineOf(doneRowTip, 'Credit Field', 'Actual Cost')];
  ok('a completed job netting -$0.30 (a $120.00 entry, a $120.30 return) reads $0 on Actual Cost — tile, row cell and '
     + 'breakdowns — as On Completed Jobs does, never $-0',
    done.every(x => x === '$0') && tileOf(card, 'done').value === '$0', JSON.stringify([...done, tileOf(card, 'done').value]));
  const minus = await page.evaluate(() => {
    const stack = document.querySelector('#home-content .stage-stack');
    return stack ? (stack.textContent.match(/\$-[\d,]*/g) || []) : null;
  });
  ok('  no figure on the stage cards reads "$-…"', Array.isArray(minus) && !minus.length
    && ![ipTip, ipRowTip, doneTip, doneRowTip].some(t => t && /\$-/.test(t.text)), JSON.stringify(minus));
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
      await runSlipped(browser, cfg, acc);
      await runFiled(browser, cfg, acc);
      console.log(`\n${cfg.file} · every breakdown above`);
      ok(`every figure's breakdown is headed with its tile's label — Cost Booked, On Completed Jobs, On Jobs In `
         + `Progress, On Awarded Jobs, On Other Jobs, Jobs With Entries (${acc.n} breakdowns)`,
        acc.n > 0 && !acc.named.length, acc.named.slice(0, 4).join(' | '));
      ok(`every breakdown says what it counts — and a money figure's, that its entries are costed as the job's Actual `
         + `Cost is, not "as on Cost Tracking" (${acc.n} breakdowns)`,
        acc.n > 0 && !acc.worded.length, acc.worded.slice(0, 2).join(' | '));
      await runGate(browser, cfg);
      await runReturns(browser, cfg);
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
