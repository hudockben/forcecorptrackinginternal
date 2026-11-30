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
 * section heading. A job is in the period when its stage happened in it: the
 * year its stage reads, and the month of the stage's own kind of date — a
 * finish (Projected Completion, last daily entry) for Completed, a start
 * (Start Date, first daily entry) for In Progress and Awarded. It counts whole
 * there, as it does in its year; with a year chosen the rows go month by
 * month. A daily entry gives a month only to a job with no date of either
 * kind, and to a job in progress counted by its Projected Completion, from its
 * first entry that year: a completed job's last entry may be a warranty visit,
 * a punch list or the day history was keyed in, and an awarded job's entries
 * are logged ahead of a start still to come. A job with a year but no month —
 * filed under it by hand with Set years, with no date of its own kind that
 * says when its stage happened, or with a month that cannot be read (a daily
 * entry whose month is not 01-12) — is in its year's "month not set" row, in
 * no quarter or month, and a note says how many and which of those three. A
 * job with no date at all is only in the every-year view. Turf (tracker.html)
 * and Paving (paving.html) run the same code, so both are checked, on a book
 * of jobs finishing and starting in several months of 2024 to 2027, either
 * side of a New Year, with one older entry from 2023:
 *
 *   - the pickers sit on the heading, on "All years"; the second appears only
 *     once a year is chosen; the years listed are every year a job counts in
 *     or an entry is dated in, and this one; the year picker's tooltip says
 *     that a job filed under another year with Set years counts its cost
 *     there;
 *   - a year: rows by month, newest first ("Mar 2026"), a Month column, each
 *     card counting "by month finished / started / set to start", the Jobs
 *     tiles saying what they count ("finished in 2026", "started in 2026",
 *     "set to start in 2026") and the tooltips speaking of months; the month
 *     rows add up to the year's totals, and those are the year's row under All
 *     years;
 *   - the own-date rule: a completed job with only a Start Date, a job in
 *     progress or an award with only a Projected Completion, and a job whose
 *     only date is a daily entry written day-first (14/05/2025, read as month
 *     14) each sit in their year's "month not set" row with the hand-filed
 *     job, and in no quarter or month; the notes say how many and why ("with
 *     a year set by hand", "with no finish date in 2026", "whose finish date
 *     has a month that cannot be read");
 *   - so does a completed job counted by its June Start Date and last worked
 *     in October, and an award due to finish Dec 31 with turf bought ahead on
 *     Nov 5, neither breakdown saying a month comes from an entry; the one
 *     fallback left: a job in progress with only a December Projected
 *     Completion and an entry in October is October's, "month from its first
 *     daily entry 10/05/2026"; a completed job counted by its 2025 Start Date
 *     and last worked in January 2026 has no month, "no finish date in 2025";
 *   - a quarter, a month: only the jobs whose stage date falls in it, the jobs
 *     with no month left out with a note, an empty stage saying so; changing
 *     the year keeps the quarter or month, so it can be compared year on year;
 *     Completed and In Progress say each job counts whole and point to Cost
 *     Booked for the money spent in the period;
 *   - each stage reads its own date (a job started in November and finished
 *     in March is March's in Completed), and a job counts whole in its month;
 *   - a month figure's breakdown, on hover or tap, lists exactly that month's
 *     jobs and adds up, headed with the month; Set years is offered on a year
 *     row, on a "month not set" row (for its year's jobs), and on the totals
 *     of every year or of one whole year, not on a month; the heading's Set
 *     years opens on the chosen year;
 *   - the keyboard: Tab reaches the year picker, ArrowDown steps through the
 *     years and typing one ("2025") finds it, Tab goes on to the part picker
 *     and typing "July" finds July, the picker keeping the focus throughout —
 *     a change sets the pickers where they stand instead of drawing them anew;
 *   - a change of period draws only the stage cards: a deadline note being
 *     written, the deadlines listed and the job ticker stay as they are, and
 *     the deadlines are not fetched again;
 *   - the daily rows older than 90 days, read in the background a moment
 *     after the tab is drawn, landing while the year picker has the focus,
 *     are drawn at once where the figures stand: the very picker in use keeps
 *     the focus (it is not drawn anew), and the cards and Cost Booked take the
 *     rows; a change of period by keyboard then draws the stage cards and
 *     Cost Booked as a full redraw does, and the year list takes 2023, a year
 *     only those rows bring; with the period chosen before they land, its
 *     cards take them within seconds, with no click elsewhere;
 *   - a year being typed: "20", the rows land, "23" within the type-ahead
 *     second chooses 2023, which only those rows bring;
 *   - a year list opened by a click stays open while the rows land and a
 *     poll reloads the jobs, and an option highlighted in it with ArrowDown is
 *     not chosen by them: the period kept (and stored) is the one shown, and
 *     each figure's breakdown is that period's; nor is one highlighted in the
 *     part list chosen by a draw of the whole tab;
 *   - a poll that finds a job added to the job index reloads while the part
 *     picker has the focus: the job is on the cards and on a breakdown pinned
 *     open, the same picker keeps the focus, and the next ArrowDown moves it;
 *     the rest of the tab (the Projects table) takes the job about a second
 *     after the focus leaves the pickers, not while one has it;
 *   - a deadline note being written, with its date and job, survives the
 *     older rows' redraw held by its caret and run once the focus is on the
 *     year picker, and the whole tab's draw after a click on the page;
 *   - on 360, 390 and 414 px phones, a tapped Jobs breakdown of a stage's
 *     totals, with its Month and Counted by columns, fits inside its panel;
 *   - the choice survives a reload and a poll's redraw, and is kept per page:
 *     Turf's does not move Paving's, nor Paving's Turf's;
 *   - back on All years, the section is exactly as it was.
 *
 * The first version of the pickers got several of these wrong, and those
 * checks fail on it: it took a month from whatever date gave the year (a job
 * in progress due to finish in August sat in August, a day-first entry's job
 * dropped out of its year); it drew the whole tab again on each change, which
 * replaced the picker in use (an arrow key moved one step and lost the focus,
 * "2025" typed gave 2027) and wiped a deadline note being written; the
 * heading's Set years opened on this year whatever was chosen, a "month not
 * set" row offered none, and the tiles, notes and tooltips spoke of years.
 * The next version (731f7a8) still got these wrong, and those checks fail on
 * it: it took no month from a job's own kind of date when its year came from
 * the other kind (the job last worked in October, and the one in progress
 * first worked in October, sat in "month not set"); its notes said "no finish
 * date of its own" of a job whose finish falls in another year and of one
 * whose month cannot be read; a period picker with the focus held back the
 * older rows' redraw and a poll's reload until a click elsewhere, and a change
 * of period drew the stage cards from the jobs as the last full draw had them,
 * without the rows landed since, and kept the year list it was drawn with.
 * The version after that (3ecdeba) still got these wrong, and those checks
 * fail on it: it took a completed job's month from its last daily entry and an
 * award's from an entry logged ahead of its start; it drew the whole tab again
 * for the older rows and a poll's reload while a picker was in use, so the
 * picker was a new one, an open list closed, the letters being typed to find
 * a year started over, a highlighted option was chosen as the list went (the
 * period kept and the breakdowns then that option's, the cards and pickers
 * still showing the old one), and an unsent deadline note was wiped; and a
 * Jobs breakdown's Counted by ran past its panel on a phone.
 *
 * Checks marked (control) pass on the code before the pickers too (those
 * added with d41c239's checks, on 3ecdeba too): they show the book reads
 * there as the rest of the checks expect, and that the older rows are held
 * back as the checks on them need. In this Chromium a list closed by Escape or
 * by a click elsewhere takes the option highlighted in it, so an open list's
 * figures are read with the list still open, by hovering them.
 *
 * Harness (see test-home-stage-breakdown-browser.js): served over HTTP, every
 * API stubbed, and fct_division must match the page or it bounces to
 * divisions.html. The deadlines are asked for on every draw of the tab and
 * every 30 seconds by a poll, so a request for them is counted on the page's
 * own fetch while a change event is being handled: a period picker's change
 * runs inside it, the poll never does. The keyboard checks press keys on a
 * closed <select> as Chromium on Linux and Windows takes them, an arrow key
 * or a typed letter choosing at once; on a Mac an arrow key opens the list.
 * The daily rows are read with a 'since' 90 days back (by the page's own
 * clock), then with none, twice: at once by a recovery pass looking for rows
 * of jobs the index lacks, and two seconds later for the older rows. The
 * second read with no 'since' is the one held. A poll is fired as coming
 * back to the tab fires it, through the page's own visibilitychange handler.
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
const sleep = ms => new Promise(r => setTimeout(r, ms));
// A promise and the function that settles it.
const deferred = () => { let open; const p = new Promise(r => { open = r; }); return { p, open }; };

const TOKEN = 'x.y.z';
const PAGES = [
  { file: 'tracker.html', division: 'turf',   lists: 'fct_lists',
    index: 'fct_projects_index',        project: 'fct_project_',        periodKey: 'fct_home_period_turf' },
  { file: 'paving.html',  division: 'paving', lists: 'fct_paving_lists',
    index: 'fct_paving_projects_index', project: 'fct_paving_project_', periodKey: 'fct_home_period_paving' },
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
  // Completed: the year it finished — Projected Completion, else Start Date,
  // else its last daily entry. Its month only from a finish: Projected
  // Completion or last daily entry.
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
  // Only a Start Date: 2026 is its year, but a start says nothing of the
  // month it finished — not February.
  job('c13', 'Start-Only Field',   'Complete',  330000, 260000, { start: '2026-02-16' }),
  // Its one date is a daily entry imported day-first, 14/05/2025, which reads
  // as month 14: 2025 is its year, no month is.
  job('c14', 'Day-First Import',   'Complete',  280000, 230000),
  // 2026 by its Start Date, June 8, and last worked Oct 19: a last entry may
  // be a warranty visit, a punch list or the day history was keyed in, so it
  // says nothing of when the job finished — no month, neither June nor October.
  job('c15', 'Start-Dated Field',  'Complete',  420000, 330000, { start: '2026-06-08' }),
  // 2025 by its Start Date, Sep 15; its last daily entry is in 2026, so it has
  // no finish in 2025 to take a month from — neither September nor January.
  job('c16', 'Carryover Field',    'Complete',  390000, 300000, { start: '2025-09-15' }),
  // In Progress: the year it started — Start Date, else Projected Completion,
  // else its first daily entry. Its month only from a start: Start Date or
  // first daily entry.
  job('ip1', 'Franklin Regional',  'In Progress', 2150000, 1500000, { start: '2026-02-09', end: '2026-12-15' }),
  job('ip2', 'Latrobe Multi',      'In Progress',  900000,  700000, { start: '2025-12-29', end: '2026-06-30' }),
  job('ip3', 'Greensburg Track',   'In Progress',  600000,  450000),                      // first entry Jan 5 2026
  job('ip4', 'Undated Rebuild',    'In Progress',  300000,  250000),
  // Only a Projected Completion: 2026, but not the month it is due to finish.
  job('ip5', 'Due-Date Rebuild',   'In Progress',  380000,  300000, { end: '2026-08-28' }),
  // 2026 by its Projected Completion, Dec 18; its month from its first daily
  // entry that year, Oct 5 — not December.
  job('ip6', 'Due-Date Resurface', 'In Progress',  340000,  260000, { end: '2026-12-18' }),
  // Awarded: the year it is set to start — Start Date, else Projected
  // Completion. Its month only from a start.
  job('aw1', 'Moon Township',      'Awarded', 1200000, 900000, { start: '2026-04-20' }),
  job('aw2', 'Plum Borough',       'Awarded',  450000, 350000, { end: '2026-10-01' }),    // only a Projected Completion
  job('aw3', 'Mt Lebanon',         'Awarded',  596600, 450000, { start: '2027-03-15', end: '2027-07-01' }),
  job('aw4', 'Undated Award',      'Awarded',  250000, 200000),
  // Only a Projected Completion, Dec 31, and turf bought ahead on Nov 5: an
  // entry logged ahead of the start says nothing of when it starts — no month.
  job('aw5', 'Ahead-Bought Award', 'Awarded',  380000, 290000, { end: '2026-12-31' }),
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
  ['c12', '2023-11-06', 45000],    // work a year before it finished: 2023 has no other entry, and no job
  ['c12', '2024-09-20', 150000],
  ['c14', '14/05/2025', 210000],   // 14 May 2025, day first
  ['c15', '2026-06-10', 120000], ['c15', '2026-10-19', 80000],
  ['c16', '2025-09-22', 150000], ['c16', '2026-01-12', 60000],
  ['ip1', '2026-02-10', 200000], ['ip1', '2026-06-02', 150000],
  ['ip2', '2025-12-30', 100000], ['ip2', '2026-01-15', 50000],
  ['ip3', '2026-01-05', 40000],  ['ip3', '2026-04-10', 60000],
  ['ip6', '2026-10-05', 70000],
  ['aw5', '2026-11-05', 30000],
  ['hold1', '2026-03-03', 20000],
].map(([pid, date, cost], i) => ({ id: 'r' + i, _projectId: pid, date, cost_code: '100', sub_code: 'Turf',
  total_cost: String(cost), labor_hours: '8', rate: '30', quantity: '1' }));
// A job a colleague adds while the page is open; a poll finds it in the index.
const ADDED = job('c20', 'Added Field', 'Complete', 270000, 210000, { end: '2026-02-11' });
// Upcoming Deadlines, as the server lists them.
const DEADLINES = [
  { id: 41, message: 'Pay application for Franklin Regional', deadline_date: '2026-12-10',
    project_name: 'Franklin Regional', author_user: 'hudockben', created_at: '2026-11-20T15:00:00Z' },
  { id: 42, message: 'Order turf for Moon Township', deadline_date: '2027-03-01',
    project_name: 'Moon Township', author_user: 'hudockben', created_at: '2026-11-21T15:00:00Z' },
];

const JOB  = Object.fromEntries(PROJECTS.concat(ADDED).map(p => [p.id, p]));
const NAME = id => JOB[id]['project-name'];
const contractOf = id => Number(JOB[id]['contract-value'] || 0);
const bidOf      = id => JOB[id].bidItems[0].unit_cost;
const actualOf   = id => ROWS.filter(r => r._projectId === id).reduce((s, r) => s + Number(r.total_cost), 0);
const sumOf = (ids, f) => ids.reduce((s, id) => s + f(id), 0);
// Cost Booked's total: every entry, or a year's by the entries' own dates (no
// job in this book is filed by hand under a year its entries all follow).
const costIn = y => ROWS.filter(r => !y || r.date.slice(0, 4) === y).reduce((s, r) => s + Number(r.total_cost), 0);
// The date each job counts by, as its breakdown's "Counted by" column says it.
const BASIS = {
  c1: 'Projected Completion 03/20/2026', c2: 'Projected Completion 03/05/2026', c3: 'Projected Completion 03/25/2026',
  c4: 'Projected Completion 01/02/2026', c6: 'Projected Completion 05/14/2026', c7: 'Projected Completion 07/15/2026',
  c8: 'last daily entry 08/03/2026',     c9: 'year set by hand',                c13: 'Start Date 02/16/2026',
  c14: 'last daily entry 14/05/2025',    c15: 'Start Date 06/08/2026',          c16: 'Start Date 09/15/2025',
  ip1: 'Start Date 02/09/2026', ip3: 'first daily entry 01/05/2026', ip5: 'Projected Completion 08/28/2026',
  ip6: 'Projected Completion 12/18/2026',
  aw1: 'Start Date 04/20/2026', aw2: 'Projected Completion 10/01/2026', aw5: 'Projected Completion 12/31/2026',
};
// Under it, by month, where the month came from when the year came from the
// other kind of date: only a job in progress counted by its Projected
// Completion takes one, from its first daily entry that year.
const MONTH_FROM = { ip6: 'month from its first daily entry 10/05/2026' };

// ── What each period should show ────────────────────────────────────────────
// Per stage, its rows top to bottom as [row key, label, the jobs in it];
// [] is a stage with nothing in the period.
const V_ALL = {
  done: [['2026', '2026', ['c1', 'c2', 'c3', 'c4', 'c6', 'c7', 'c8', 'c9', 'c13', 'c15']],
         ['2025', '2025', ['c5', 'c11', 'c14', 'c16']], ['2024', '2024', ['c12']], ['', 'No date', ['c10']]],
  ip:   [['2026', '2026', ['ip1', 'ip3', 'ip5', 'ip6']], ['2025', '2025', ['ip2']], ['', 'No date', ['ip4']]],
  aw:   [['2027', '2027', ['aw3']], ['2026', '2026', ['aw1', 'aw2', 'aw5']], ['', 'No date', ['aw4']]],
};
const V_2026 = {
  done: [['2026-08', 'Aug 2026', ['c8']], ['2026-07', 'Jul 2026', ['c7']],
         ['2026-05', 'May 2026', ['c6']], ['2026-03', 'Mar 2026', ['c1', 'c2', 'c3']], ['2026-01', 'Jan 2026', ['c4']],
         ['2026-?', '2026, month not set', ['c9', 'c13', 'c15']]],
  ip:   [['2026-10', 'Oct 2026', ['ip6']], ['2026-02', 'Feb 2026', ['ip1']], ['2026-01', 'Jan 2026', ['ip3']],
         ['2026-?', '2026, month not set', ['ip5']]],
  aw:   [['2026-04', 'Apr 2026', ['aw1']], ['2026-?', '2026, month not set', ['aw2', 'aw5']]],
};
// 2026 once a poll has brought the job added to the index (finished Feb 11).
const V_2026_ADDED = { ...V_2026,
  done: V_2026.done.slice(0, 4).concat([['2026-02', 'Feb 2026', ['c20']]], V_2026.done.slice(4)) };
const V_OCT_2026 = { done: [], ip: [['2026-10', 'Oct 2026', ['ip6']]], aw: [] };
const V_Q1_2026 = {
  done: [['2026-03', 'Mar 2026', ['c1', 'c2', 'c3']], ['2026-01', 'Jan 2026', ['c4']]],
  ip:   [['2026-02', 'Feb 2026', ['ip1']], ['2026-01', 'Jan 2026', ['ip3']]],
  aw:   [],
};
const V_MAR_2026 = { done: [['2026-03', 'Mar 2026', ['c1', 'c2', 'c3']]], ip: [], aw: [] };
const V_Q2_2026  = { done: [['2026-05', 'May 2026', ['c6']]], ip: [], aw: [['2026-04', 'Apr 2026', ['aw1']]] };
const V_Q3_2026  = { done: [['2026-08', 'Aug 2026', ['c8']], ['2026-07', 'Jul 2026', ['c7']]], ip: [], aw: [] };
const V_AUG_2026 = { done: [['2026-08', 'Aug 2026', ['c8']]], ip: [], aw: [] };
const V_Q2_2025  = { done: [], ip: [], aw: [] };
const V_DEC_2025 = { done: [['2025-12', 'Dec 2025', ['c5']]], ip: [['2025-12', 'Dec 2025', ['ip2']]], aw: [] };
const V_DEC_2026 = { done: [], ip: [], aw: [] };
const V_JAN_2026 = { done: [['2026-01', 'Jan 2026', ['c4']]], ip: [['2026-01', 'Jan 2026', ['ip3']]], aw: [] };
const V_2025 = { done: [['2025-12', 'Dec 2025', ['c5']], ['2025-02', 'Feb 2025', ['c11']],
                        ['2025-?', '2025, month not set', ['c14', 'c16']]],
                 ip: [['2025-12', 'Dec 2025', ['ip2']]], aw: [] };
const V_JUL_2025 = { done: [], ip: [], aw: [] };
const V_2024 = { done: [['2024-10', 'Oct 2024', ['c12']]], ip: [], aw: [] };
// 2023: no job counts in it, one older entry is dated in it.
const V_2023 = { done: [], ip: [], aw: [] };
// Q1 2026 once a poll has brought the job added to the index.
const V_Q1_ADDED = { ...V_Q1_2026,
  done: [['2026-03', 'Mar 2026', ['c1', 'c2', 'c3']], ['2026-02', 'Feb 2026', ['c20']], ['2026-01', 'Jan 2026', ['c4']]] };

const STAGES     = ['done', 'ip', 'aw'];
const STAGE_NAME = { done: 'Completed', ip: 'In Progress', aw: 'Awarded' };
const BY_YEAR    = { done: 'by year finished', ip: 'by year started', aw: 'by scheduled start' };
const BY_MONTH   = { done: 'by month finished', ip: 'by month started', aw: 'by month set to start' };
// What a narrowed Jobs tile says it counts: "finished in Q1 2026".
const COUNTS_IN  = { done: n => `finished in ${n}`, ip: n => `started in ${n}`, aw: n => `set to start in ${n}` };
const NONE_IN    = { done: n => `No job finished in ${n}.`, ip: n => `No job in progress started in ${n}.`,
                     aw: n => `No awarded job is set to start in ${n}.` };
// The tooltips on a card's basis and on its first column: the year a job
// counts in, every year; the month, once a year is chosen.
const YEAR_TIP = {
  done: 'The year the job finished: its Projected Completion, else its Start Date, else its last daily entry — unless a year is set for it with Set years.',
  ip:   'The year the job started: its Start Date, else its Projected Completion, else its first daily entry — unless a year is set for it with Set years.',
  aw:   'The year the job is set to start: its Start Date, else its Projected Completion, else a daily entry logged ahead of the start — unless a year is set for it with Set years.',
};
const MONTH_TIP = {
  done: 'The month the job finished: its Projected Completion, or for a job with no dates, its last daily entry. A job filed under a year by hand, dated by its Start Date alone — its last entry may be a warranty visit, a punch list or the day history was keyed in — or with a month that cannot be read has no month here: it is in its year\'s "month not set" row, and in no quarter or month.',
  ip:   'The month the job started: its Start Date, else its first daily entry. A job with neither in the year it counts in — filed under a year by hand, or dated by its Projected Completion alone — or with a month that cannot be read has no month here: it is in its year\'s "month not set" row, and in no quarter or month.',
  aw:   'The month the job is set to start: its Start Date, or for a job with no dates, a daily entry logged ahead of the start. A job filed under a year by hand, dated by its Projected Completion alone — an entry logged ahead of the start says nothing of when it starts — or with a month that cannot be read has no month here: it is in its year\'s "month not set" row, and in no quarter or month.',
};
// The year picker's tooltip: Cost Booked counts a job filed under another
// year with Set years in that year.
const YEAR_TITLE = 'Narrow the stages to the jobs whose date falls in this period, and Cost Booked to the entries dated in it, '
                 + 'save a job\'s filed under another year with Set years, which count in that year';
// The notes on a year's jobs with no month, which say why: filed by hand, no
// date of the stage's own kind that says when it happened, or a month that
// cannot be read. A whole year's are in its "month not set" row; a quarter or
// a month leaves them out.
const ROW_NOTE_2026 = {
  done: 'The "2026, month not set" row holds 3 jobs with no month: 1 with a year set by hand and 2 with no finish date in 2026.',
  ip:   'The "2026, month not set" row holds 1 job with no month: 1 with no start date in 2026.',
  aw:   'The "2026, month not set" row holds 2 jobs with no month: 2 with no start date in 2026.',
};
const OUT_NOTE_2026 = {
  done: n => `3 jobs in 2026 have no month (1 with a year set by hand and 2 with no finish date in 2026), so they are not in ${n}.`,
  ip:   n => `1 job in 2026 has no month (1 with no start date in 2026), so it is not in ${n}.`,
  aw:   n => `2 jobs in 2026 have no month (2 with no start date in 2026), so they are not in ${n}.`,
};
const ROW_NOTE_2025 = 'The "2025, month not set" row holds 2 jobs with no month: 1 with no finish date in 2025 '
                    + 'and 1 whose finish date has a month that cannot be read.';
const OUT_NOTE_2025 = n => '2 jobs in 2025 have no month (1 with no finish date in 2025 and 1 whose finish date has a month '
                         + `that cannot be read), so they are not in ${n}.`;
// Narrowed, the cards with spend say they count each job whole, and where
// the money spent in the period is.
const WHOLE = {
  done: n => `Each job counts whole: its full bid budget and cost, whatever month its entries are dated in. Cost Booked, below, has the money spent in ${n}.`,
  ip:   n => `Each job counts whole: its full bid budget and its spend to date, whatever month its entries are dated in. Cost Booked, below, has the money spent in ${n}.`,
};
// The figures a row and the totals carry, by stage (Awarded has no spend).
const SUMMED     = { done: ['jobs', 'contract', 'bid', 'actual', 'profit'],
                     ip:   ['jobs', 'contract', 'bid', 'actual', 'profit'],
                     aw:   ['jobs', 'contract', 'bid', 'profit'] };
const PART_VALUES = ['', 'Q1', 'Q2', 'Q3', 'Q4', '01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11', '12'];

const money = s => {
  const t = String(s == null ? '' : s).replace(/[^0-9.\-]/g, '');
  return t === '' || t === '-' ? null : parseFloat(t);
};
const money0 = v => '$' + Math.round(v).toLocaleString('en-US');
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const labelsOf = (v, st) => (v[st] ? v[st].rows.map(r => r.label) : null);
const noteOf = (v, st) => (v[st] && v[st].note) || '';
// Every job of a stage (or of every stage) counting in a year, by name.
const yearJobs = (year, stages = STAGES) =>
  stages.flatMap(st => (V_ALL[st].find(r => r[0] === year) || [null, null, []])[2]).map(NAME).sort();
// How many completed jobs count in 2026, and in all.
const DONE_2026 = yearJobs('2026', ['done']).length;
const DONE_ALL  = V_ALL.done.reduce((n, r) => n + r[2].length, 0);

// ── The page ────────────────────────────────────────────────────────────────
// `holdBackfill`: the background read of the older daily rows is held until
// `backfill.release` is opened, and the page is handed back as soon as it is
// open; otherwise once every job and row is in, drawn again. `book.projects`
// and `idx` are what this page's server holds: a job pushed onto the one and
// listed in the other, under a new stamp, is a colleague's new job.
async function openPage(ctx, cfg, opts = {}) {
  const page = await ctx.newPage();
  const errors = [];
  const served = { deadlines: 0 };   // GET /api/deadlines that reached the stub
  const book = { projects: PROJECTS.slice() };
  const idx  = { ids: PROJECTS.map(pr => pr.id), ts: 0 };
  const backfill = opts.holdBackfill ? { asked: deferred(), release: deferred() } : null;
  const got = { since: '' };          // the 'since' the page read its recent rows from
  let fullReads = 0;                  // reads with no 'since' after the last one with it
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.dismiss().catch(() => {}));
  await page.addInitScript(({ t, division }) => {
    localStorage.setItem('fct_token', t);
    localStorage.setItem('fct_user', JSON.stringify({ id: 7, username: 'hudockben', role: 'admin',
      companyCode: 'FCT', isPlatformAdmin: true, allowedDivisions: ['turf', 'paving', 'kiewit'] }));
    localStorage.setItem('fct_division', division);
    // Mathis's greeting, seen: no bubble over the page.
    ['turf', 'paving', 'kiewit', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    // The deadlines the page asks for: every GET, and those asked for while a
    // change event is being handled (from the capture listener, before the
    // picker's own handler, to the bubbling one after it). A depth, not a
    // flag: a box that loses its caret to a redraw fires a change of its own
    // inside the picker's. Whatever a handler stops is cleared after the task.
    const dl = window.__dlGets = { all: 0, inChange: 0 };
    let changing = 0;
    addEventListener('change', () => { changing++; setTimeout(() => { changing = 0; }); }, true);
    addEventListener('change', () => { changing = Math.max(0, changing - 1); });
    const fetch0 = window.fetch;
    window.fetch = function (input, init) {
      const url = String(typeof input === 'string' ? input : (input && input.url) || '');
      const method = String((init && init.method) || (input && typeof input === 'object' && input.method) || 'GET');
      if (/\/api\/deadlines(\?|$)/.test(url) && method.toUpperCase() === 'GET') {
        dl.all++;
        if (changing) dl.inChange++;
      }
      return fetch0.apply(this, arguments);
    };
  }, { t: TOKEN, division: cfg.division });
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
      if (since) { got.since = since; fullReads = 0; }
      // The first read with no 'since' is the recovery pass's, the second the older rows'.
      else if (backfill && ++fullReads === 2) { backfill.asked.open(); await backfill.release.p; }
      return json({ rows: ROWS.filter(r => r.date >= since).map(r => ({ ...r })), hasMore: false });
    }
    if (p === '/api/deadlines') {
      if (m !== 'GET') return json({ ok: true });
      served.deadlines++;
      return json({ deadlines: DEADLINES });
    }
    if (p === '/api/data/_batch') {
      const keys = (u.searchParams.get('keys') || '').split(',');
      const values = {};
      for (const pr of book.projects) if (keys.includes(cfg.project + pr.id)) values[cfg.project + pr.id] = JSON.parse(JSON.stringify(pr));
      if (keys.includes(cfg.lists)) values[cfg.lists] = { equipment: [], employees: [], suppliers: [] };
      return json({ values });
    }
    if (p === '/api/data/' + cfg.index) return json({ value: idx.ts ? { ids: idx.ids.slice(), _ts: idx.ts } : idx.ids.slice() });
    if (m === 'PUT' && p.startsWith('/api/data/')) return json({ ok: true });
    if (p.startsWith('/api/data/')) return json({ value: null });
    return json({});
  });
  await page.goto((await BASE) + '/' + cfg.file);
  if (!backfill) await ready(page, true);
  return { page, errors, served, book, idx, backfill, got };
}

// Every job and every daily row in. `redraw`: draw once more, wherever the
// background backfill got to; without it, the page's own draw is what shows.
async function ready(page, redraw) {
  await page.waitForFunction(({ n, r }) => typeof projectsList !== 'undefined' && projectsList.length === n
    && getAllDailyRows().length === r, { n: PROJECTS.length, r: ROWS.length }, { timeout: 20000 });
  if (redraw) await page.evaluate(() => { activeTab = 'home'; renderHomeTab(); });
  await page.waitForSelector('#home-content .stage-card');
}

// A page whose older rows are held: the tab drawn from the recent ones, the
// boot settled (its own last draw of the tab done) and the older rows asked
// for. False when they were not asked for.
async function heldDraw(page, o) {
  await page.waitForFunction(n => typeof projectsList !== 'undefined' && projectsList.length === n
    && Boolean(document.querySelector('#home-content .stage-card')), PROJECTS.length, { timeout: 20000 });
  await page.evaluate(() => _bootReady).catch(() => {});
  return Promise.race([o.backfill.asked.p.then(() => true), sleep(8000).then(() => false)]);
}
// Whether all `n` daily rows are in within `ms`, a frame drawn after.
async function waitRows(page, n, ms = 10000) {
  const inn = await page.waitForFunction(r => getAllDailyRows().length === r, n, { timeout: ms }).then(() => true, () => false);
  await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
  return inn;
}
// The cards as drawn, once `good` holds of them or `ms` has passed.
async function waitView(page, good, ms) {
  const end = Date.now() + ms;
  let v = await readView(page);
  while (!good(v) && Date.now() < end) { await sleep(100); v = await readView(page); }
  return v;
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

// Each stage card as drawn: its basis and the basis's tooltip, its first
// column and that column's tooltip, empty line, note, tiles and rows (each
// row's key from its figures' data-sb, its cells by figure).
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
    const basis = card.querySelector('.stage-basis'), th = card.querySelector('.stage-table thead th');
    out[k] = { basis: tx(basis), basisTip: basis ? basis.title : null, head: tx(th), headTip: th ? th.title : null,
               empty: tx(card.querySelector('.stage-empty')), note: tx(card.querySelector('.stage-note')), tiles, rows };
  }
  const y = document.querySelector(sel.year), p = document.querySelector(sel.part);
  out.pickers = { year: y ? y.value : null, part: p ? p.value : null };
  return out;
}, SEL);

// The section as it stands: its heading (pickers and all) and its cards. A
// picker set in place keeps the markup it was drawn with, so each <select> is
// written out with the option it shows now; and the white space between tags,
// which cards drawn in place do not repeat, is left out.
const sectionHTML = page => page.evaluate(() => {
  const asShown = el => {
    if (!el) return '';
    const copy = el.cloneNode(true);
    const live = el.querySelectorAll('select');
    copy.querySelectorAll('select').forEach((s, i) => [...s.options].forEach((o, j) => {
      if (j === live[i].selectedIndex) o.setAttribute('selected', ''); else o.removeAttribute('selected');
    }));
    const walk = document.createTreeWalker(copy, NodeFilter.SHOW_TEXT);
    const blank = [];
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      if (/^\s*$/.test(n.nodeValue)) blank.push(n); else n.nodeValue = n.nodeValue.replace(/\s+/g, ' ');
    }
    blank.forEach(n => n.remove());
    return copy.outerHTML;
  };
  const stack = document.querySelector('#home-content .stage-stack');
  const head  = stack && stack.previousElementSibling;
  return { head: asShown(head), stack: asShown(stack) };
});

// The breakdown on screen: its head, figure, how-to line, Set years button,
// and each job row (its name, the notes under it, its cells by column head,
// each without the lines under it, and those lines by column head).
const readTip = page => page.evaluate(() => {
  const t = document.querySelector('.stage-tip');
  if (!t) return null;
  const tx = e => (e ? e.textContent.replace(/\s+/g, ' ').trim() : '');
  const isSub = n => n.nodeType === 1 && n.classList.contains('stage-tip-sub');
  const own = e => [...e.childNodes].filter(n => !isSub(n)).map(n => n.textContent).join('').replace(/\s+/g, ' ').trim();
  const heads = [...t.querySelectorAll('thead th')].map(tx);
  const rows = [...t.querySelectorAll('tbody tr')].map(tr => {
    const tds = [...tr.children];
    const cells = {}, subsBy = {};
    heads.forEach((h, i) => {
      if (!i) return;
      cells[h]  = tds[i] ? own(tds[i]) : '';
      subsBy[h] = tds[i] ? [...tds[i].querySelectorAll('.stage-tip-sub')].map(tx) : [];
    });
    return { name: [...tds[0].childNodes].filter(n => n.nodeType === 3).map(n => n.nodeValue).join('').trim(),
             subs: [...tds[0].querySelectorAll('.stage-tip-sub')].map(tx), cells, subsBy,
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

// Clicks a Set years button and reads the panel it opens: its Stage and
// Counting in filters and the jobs it lists; then Esc closes it. Null when
// there is no such button.
async function setYearsVia(page, button) {
  if (!(await button.count())) return null;
  await button.first().click({ timeout: 5000 });
  const got = await page.evaluate(() => {
    const f = document.querySelector('#home-years-overlay.open #home-years-body .home-years-filters');
    return f && { filters: [...f.querySelectorAll('select')].map(s => s.value),
                  names: [...document.querySelectorAll('#home-years-body tbody tr')]
                    .map(tr => (tr.children[1] ? tr.children[1].textContent.trim() : '')).filter(Boolean).sort() };
  });
  await page.keyboard.press('Escape');
  const closed = !(await page.locator('#home-years-overlay.open').count());
  return got ? { ...got, closed } : { filters: null, names: [], closed };
}

// Where the keyboard focus is: on the year or part picker, and whether that
// is the very element marked before (markPickers) — a picker drawn anew is
// not — and what the pickers read.
const focusState = page => page.evaluate(sel => {
  const a = document.activeElement;
  const y = document.querySelector(sel.year), p = document.querySelector(sel.part);
  const on = !a ? null : a === y ? 'year' : a === p ? 'part'
           : a.id ? '#' + a.id : a.tagName.toLowerCase() + (a.getAttribute('aria-label') ? `[${a.getAttribute('aria-label')}]` : '');
  return { on, kept: Boolean(a && (a === y || a === p) && a.__picker === on), year: y ? y.value : null, part: p ? p.value : null };
}, SEL);
const markPickers = page => page.evaluate(sel => {
  const y = document.querySelector(sel.year), p = document.querySelector(sel.part);
  if (y) y.__picker = 'year';
  if (p) p.__picker = 'part';
}, SEL);
// The years the year picker lists, as option values ('' for All years).
const yearList = page => page.evaluate(sel => {
  const s = document.querySelector(sel.year);
  return s ? [...s.options].map(o => o.value) : [];
}, SEL);
const focusText = f => `focus on ${f.on}${f.on === 'year' || f.on === 'part' ? (f.kept ? ' (the picker as drawn before)' : ' (drawn anew)') : ''}`;
const frames = page => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
// A click on the heading's words "Jobs by Stage & Year", brought to the
// middle of the screen, which nothing answers: the focus goes to the page,
// and Tab starts from there. False when the heading is not drawn.
async function clickWords(page) {
  const at = await page.evaluate(() => {
    const box  = document.querySelector('#home-content .stage-period');
    const head = box && box.closest('.home-section-title');
    const words = head && [...head.childNodes].find(n => n.nodeType === 3 && /Jobs by Stage/.test(n.nodeValue));
    if (!words) return null;
    head.scrollIntoView({ block: 'center' });
    const r = document.createRange();
    r.selectNodeContents(words);
    const b = r.getBoundingClientRect();
    return { x: b.left + 6, y: b.top + b.height / 2 };
  });
  if (!at) return false;
  await frames(page);
  await page.mouse.click(at.x, at.y);
  return true;
}
// Brings the keyboard to a period picker as a person would: a click on the
// heading's words, then Tab until the picker has the focus. The presses it
// took, or 0.
async function tabTo(page, which) {
  if (!(await clickWords(page))) return 0;
  for (let i = 1; i <= 8; i++) {
    await page.keyboard.press('Tab');
    if ((await focusState(page)).on === which) return i;
  }
  return 0;
}
// Back to a period picker by keyboard from a click elsewhere on the page:
// Shift+Tab until the picker has the focus. The presses it took, or 0.
async function shiftTabTo(page, which) {
  for (let i = 1; i <= 8; i++) {
    await page.keyboard.press('Shift+Tab');
    if ((await focusState(page)).on === which) return i;
  }
  return 0;
}
// A period picker as it stands: whether it is the very element markPickers
// marked, has the focus and has its list open, what it shows, and the period
// the page keeps (_homePeriod, "year/part") and stores for the next visit.
const pickerState = (page, cfg, which = 'year') => page.evaluate(([sel, key, which]) => {
  const s = document.querySelector(sel[which]);
  let open = null;
  try { open = Boolean(s && s.matches(':open')); } catch { /* no :open in this browser */ }
  return { same: Boolean(s && s.__picker === which), focused: Boolean(s && document.activeElement === s), open,
           value: s ? s.value : null, period: `${_homePeriod.year}/${_homePeriod.part}`, stored: localStorage.getItem(key) };
}, [SEL, cfg.periodKey, which]);
const stored = (year, part = '') => JSON.stringify({ year, part });
const pickerText = s => `${s.same ? 'the same picker' : 'a picker drawn anew'}${s.focused ? ', focused' : ', not focused'}`
  + `${s.open ? ', list open' : ', list closed'}, showing "${s.value}"; period kept ${s.period}, stored ${s.stored}`;
// Hovers a figure where it stands, with no scroll (a scroll would close an
// open list), and reads the breakdown it previews. Null when the figure is
// not on the screen.
async function peek(page, key) {
  const at = await page.evaluate(k => {
    const el = document.querySelector(`#home-content [data-sb="${k}"]`);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return r.width && r.top >= 0 && r.bottom <= innerHeight ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
  }, key);
  if (!at) return null;
  await page.mouse.move(at.x, at.y);
  await page.waitForFunction(() => Boolean(document.querySelector('.stage-tip')), null, { timeout: 3000 }).catch(() => {});
  const t = await readTip(page);
  const shown = await shownOf(page, key);
  await page.mouse.move(5, 5);
  return { t, shown };
}
// What is wrong with the breakdowns that Completed's Jobs total and Cost
// Booked's total preview, against the figures and the period `name` shown: []
// when each is that period's and adds up to its figure.
async function agreeProblems(page, name) {
  const bad = [];
  const j = await peek(page, 'done|*|jobs');
  if (!j || !j.t) bad.push('Completed Jobs: not on screen, or no breakdown');
  else if (j.t.head !== `Completed · ${name}` || money(j.t.fig) !== money(j.shown) || j.t.rows.length !== money(j.shown)) {
    bad.push(`Completed Jobs shows ${j.shown}; its breakdown "${j.t.head}" says ${j.t.fig} and lists ${j.t.rows.length}`);
  }
  const c = await peek(page, 'cost|*|total');
  if (!c || !c.t) bad.push('Cost Booked: not on screen, or no breakdown');
  else if (c.t.head !== `Cost booked · ${name}` || c.t.fig !== c.shown) {
    bad.push(`Cost Booked shows ${c.shown}; its breakdown "${c.t.head}" says ${c.t.fig}`);
  }
  return bad;
}
// The jobs the Projects table lists, by the words in their first cell.
const projectsListed = page => page.$$eval('#home-content .proj-table tbody tr',
  trs => trs.map(tr => (tr.children[0] || tr).textContent.replace(/\s+/g, ' ').trim()));
// The deadline note being written: its words, date and job.
const draftOf = page => page.evaluate(() => {
  const v = id => { const el = document.getElementById(id); return el ? el.value : null; };
  return { note: v('dl-input'), date: v('dl-date'), proj: v('dl-proj') };
});

// What is wrong with a period's view, or [] when it shows what it should:
// each card's rows (labels, in order), each row's job count and its
// contract, bid budget and actual cost against its jobs', what the Jobs tile
// says it counts, and for a stage with nothing in the period the line saying
// so. `name` is the period's name ("Q1 2026"); null for every year, where rows
// are years.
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
    if (monthly && (card.tiles.jobs || {}).sub !== COUNTS_IN[st](name)) {
      bad.push(`${st}: Jobs tile says "${(card.tiles.jobs || {}).sub}", want "${COUNTS_IN[st](name)}"`);
    }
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

// The month rows of a year against that year's totals and its row under
// every year: each figure the rows carry, added up.
function yearSumProblems(vYear, vAll, year) {
  const sumBad = [], rowBad = [];
  const mine = new RegExp(`^${year}-(\\d\\d|\\?)$`);
  for (const st of STAGES) {
    const c = vYear[st], y = vAll[st] && vAll[st].rows.find(r => r.key === year);
    if (!c || !c.rows.length) {
      if (y) { sumBad.push(`${st}: no rows, where ${year} has ${y.cells.jobs} jobs`); rowBad.push(`${st}: no rows`); }
      continue;
    }
    if (!c.rows.every(r => mine.test(r.key))) {
      sumBad.push(`${st}: rows are not ${year}'s months`);
      rowBad.push(`${st}: rows are not ${year}'s months`);
      continue;
    }
    for (const f of SUMMED[st]) {
      const tile = money((c.tiles[f] || {}).value);
      const rows = c.rows.reduce((s, r) => s + (money(r.cells[f]) || 0), 0);
      if (tile === null || Math.abs(rows - tile) > c.rows.length) sumBad.push(`${st} ${f}: rows ${rows}, total ${tile}`);
      if (!y || tile !== money(y.cells[f])) rowBad.push(`${st} ${f}: ${tile} ≠ ${y && y.cells[f]}`);
    }
  }
  return { sumBad, rowBad };
}

// ── One page, start to finish ──────────────────────────────────────────────
async function run(browser, cfg) {
  console.log(`\n${cfg.file}`);
  const ctx = await browser.newContext({ viewport: { width: 1500, height: 1000 } });
  const { page, errors, served } = await openPage(ctx, cfg);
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
  const wantYears = [''].concat([...new Set(['2027', '2026', '2025', '2024', '2023', thisYear])].sort().reverse());
  ok('  the year list is every year a job counts in or an entry is dated in (2023, from one older entry), and this one, newest first',
    pk && same(pk.years, wantYears), pk && pk.years.join(','));
  const yearTitle = await page.evaluate(sel => { const s = document.querySelector(sel); return s ? s.title : null; }, SEL.year);
  ok('  the year picker\'s tooltip says what it narrows, and that the entries of a job filed under another year with Set years '
    + 'count in that year', yearTitle === YEAR_TITLE, JSON.stringify(yearTitle));

  // Set years under every year, as before the pickers.
  await clickFig(page, 'done|2026|year');
  const yrTip = await readTip(page);
  await closeTip(page);
  await clickFig(page, 'done|*|jobs');
  const allTip = await readTip(page);
  await closeTip(page);
  ok('(control) under All years, Set years is offered on a year row and on the totals',
    yrTip && yrTip.head === 'Completed · 2026' && yrTip.act.includes(`Set years for these ${DONE_2026} jobs`)
    && allTip && allTip.head === 'Completed · all years' && allTip.act.includes(`Set years for these ${DONE_ALL} jobs`),
    `${yrTip && yrTip.head}: "${yrTip && yrTip.act}" / ${allTip && allTip.head}: "${allTip && allTip.act}"`);
  const headBtn = page.locator('#home-content .home-section-title .stage-years-btn');
  const headAll = await setYearsVia(page, headBtn);
  ok('(control) under All years, the heading\'s Set years… opens on this year, every stage',
    headAll && same(headAll.filters, ['', thisYear]) && same(headAll.names, yearJobs(thisYear)) && headAll.closed,
    headAll && `${JSON.stringify(headAll.filters)}: ${headAll.names.length} listed`);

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
  ok('  each Jobs tile says what it counts: "finished in 2026", "started in 2026", "set to start in 2026"',
    STAGES.every(st => v26[st] && v26[st].tiles.jobs && v26[st].tiles.jobs.sub === COUNTS_IN[st]('2026')),
    STAGES.map(st => v26[st] && v26[st].tiles.jobs && v26[st].tiles.jobs.sub).join(', '));
  const tipBad = [];
  for (const st of STAGES) {
    if (all0[st].basisTip !== YEAR_TIP[st] || all0[st].headTip !== YEAR_TIP[st]) tipBad.push(`${st} every year: "${all0[st].basisTip}"`);
    if (!v26[st] || v26[st].basisTip !== MONTH_TIP[st] || v26[st].headTip !== MONTH_TIP[st]) {
      tipBad.push(`${st} 2026: "${v26[st] && v26[st].basisTip}" / "${v26[st] && v26[st].headTip}"`);
    }
  }
  ok('  the tooltips on each card\'s basis and Month column explain the month, and which jobs have none; every year, the year',
    !tipBad.length, tipBad.join(' | '));
  const lastOf = st => (v26[st] && v26[st].rows.length ? v26[st].rows[v26[st].rows.length - 1] : null);
  ok('  the jobs with a year but no month sit last, in a "2026, month not set" row',
    STAGES.every(st => {
      const last = lastOf(st);
      return last && last.key === '2026-?' && last.label === '2026, month not set' && /stage-yr-none/.test(last.cls);
    }), STAGES.map(st => `${st}: ${lastOf(st) ? `${lastOf(st).label} (${lastOf(st).key}, "${lastOf(st).cls}")` : 'no rows'}`).join(' | '));
  const v26Bad = viewProblems(v26, V_2026, '2026');
  ok('  each month row holds exactly its jobs, with their contract, bid budget and actual cost',
    !v26Bad.length, v26Bad.slice(0, 6).join(' | '));
  const { sumBad, rowBad } = yearSumProblems(v26, all0, '2026');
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
  ok('  each card\'s note says who is in its "month not set" row and why: filed by hand, or no date of the stage\'s own kind '
    + 'that says when it happened ("2 with no finish date in 2026", "2 with no start date in 2026")',
    STAGES.every(st => noteOf(v26, st).includes(ROW_NOTE_2026[st])), STAGES.map(st => `${st}: ${noteOf(v26, st)}`).join(' | '));
  ok('  Completed and In Progress say each job counts whole, and point to Cost Booked for the money spent in 2026; '
    + 'Awarded, with nothing spent, does not; nor does any card every year',
    noteOf(v26, 'done').endsWith(WHOLE.done('2026')) && noteOf(v26, 'ip').endsWith(WHOLE.ip('2026'))
    && !/counts whole/.test(noteOf(v26, 'aw')) && STAGES.every(st => !/counts whole/.test(noteOf(all0, st))),
    STAGES.map(st => `${st}: ${noteOf(v26, st)}`).join(' | '));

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
        const under = r.subsBy['Counted by'] || [];
        if (!id || r.cells['Counted by'] !== BASIS[id.id] || !same(under, MONTH_FROM[id.id] ? [MONTH_FROM[id.id]] : [])) {
          listBad.push(`${r.name}: "${r.cells['Counted by']}"${under.length ? ` / "${under.join('" / "')}"` : ''}`);
        }
      }
      if (t.head !== `${STAGE_NAME[st]} · ${label}`) headBad.push(t.head);
    }
  }
  ok('each month row\'s breakdown lists exactly its jobs, each with the date its stage reads',
    !listBad.length, listBad.slice(0, 6).join(' | '));
  ok('  headed with its month: "Completed · Mar 2026", "Completed · 2026, month not set"',
    !listBad.length && !headBad.length, headBad.join(' | '));
  const row  = (k, name) => (tips[k] && tips[k].rows.find(r => r.name === name)) || { cells: {}, subsBy: {} };
  ok('each stage reads its own date: started Nov 2025, finished Mar 2026 is March\'s in Completed; '
    + 'started May, finished July is July\'s; started Feb, due in Dec is February\'s in In Progress',
    row('done|2026-03', 'Peters Twp Field').cells['Counted by'] === BASIS.c1
    && same(tipNames(tips['done|2026-05']), ['Seneca Valley']) && same(tipNames(tips['done|2026-07']), ['Norwin Soccer'])
    && row('ip|2026-02', 'Franklin Regional').cells['Counted by'] === BASIS.ip1
    && Boolean(v26.ip) && !v26.ip.rows.some(r => r.key === '2026-12'),
    JSON.stringify([row('done|2026-03', 'Peters Twp Field').cells, tipNames(tips['done|2026-05']), tipNames(tips['done|2026-07'])]));
  const rowKeys = st => (v26[st] ? v26[st].rows.map(r => r.key) : []);
  ok('a job with no date of its stage\'s own kind has no month: the completed job with only a Start Date (Feb 16) and the job '
    + 'in progress with only a Projected Completion (Aug 28) are in 2026\'s "month not set" rows, not February\'s or August\'s',
    row('done|2026-?', 'Start-Only Field').cells['Counted by'] === BASIS.c13
    && row('ip|2026-?', 'Due-Date Rebuild').cells['Counted by'] === BASIS.ip5
    && !rowKeys('done').includes('2026-02') && !rowKeys('ip').includes('2026-08'),
    `Completed: ${rowKeys('done').join(', ')}; In Progress: ${rowKeys('ip').join(', ')}`);
  ok('  nor is the award with only a Projected Completion (Oct 1) October\'s: Awarded\'s "month not set" row',
    row('aw|2026-?', 'Plum Borough').cells['Counted by'] === BASIS.aw2 && !rowKeys('aw').includes('2026-10'),
    `Awarded: ${rowKeys('aw').join(', ')}`);
  // A daily entry gives a month only to a job in progress counted by its
  // Projected Completion (or to a job with no dates): a completed job's last
  // entry, or an awarded job's entry logged ahead, says nothing of when.
  const c15 = row('done|2026-?', NAME('c15')), aw5 = row('aw|2026-?', NAME('aw5')), ip6 = row('ip|2026-10', NAME('ip6'));
  const countedBy = r => `"${r.cells['Counted by']}"${(r.subsBy['Counted by'] || []).map(s => ` / "${s}"`).join('')}`;
  const mnsNames = k => tipNames(tips[k]) || [];
  ok('a completed job counted by its Start Date (Jun 8) and last worked Oct 19 has no month — a last entry may be a warranty '
    + 'visit, a punch list or history keyed in: it is in 2026\'s "month not set" row, not October\'s or June\'s, its Counted by '
    + 'reading "Start Date 06/08/2026" with no "month from" line under it, and the note counts it "with no finish date in 2026"',
    mnsNames('done|2026-?').includes(NAME('c15')) && c15.cells['Counted by'] === BASIS.c15 && same(c15.subsBy['Counted by'], [])
    && !rowKeys('done').includes('2026-10') && !rowKeys('done').includes('2026-06')
    && noteOf(v26, 'done').includes('2 with no finish date in 2026'),
    `Completed: ${rowKeys('done').join(', ')}; month not set: ${mnsNames('done|2026-?').join(', ')}, counted by ${countedBy(c15)}; `
    + `note: ${noteOf(v26, 'done')}`);
  ok('an award with only a Projected Completion (Dec 31) and turf bought ahead (Nov 5) has no month either — an entry logged '
    + 'ahead of the start says nothing of when it starts: it is in Awarded\'s "month not set" row, not November\'s, its Counted by '
    + 'reading "Projected Completion 12/31/2026" with no "month from" line under it',
    mnsNames('aw|2026-?').includes(NAME('aw5')) && aw5.cells['Counted by'] === BASIS.aw5 && same(aw5.subsBy['Counted by'], [])
    && !rowKeys('aw').includes('2026-11') && !rowKeys('aw').includes('2026-12')
    && noteOf(v26, 'aw').includes('2 with no start date in 2026'),
    `Awarded: ${rowKeys('aw').join(', ')}; month not set: ${mnsNames('aw|2026-?').join(', ')}, counted by ${countedBy(aw5)}; `
    + `note: ${noteOf(v26, 'aw')}`);
  ok('the one fallback left: a job in progress with only a Projected Completion (Dec 18) and a daily entry earlier that year '
    + '(Oct 5) is the entry\'s month\'s, October\'s, not December\'s: "Projected Completion 12/18/2026", then "month from its '
    + 'first daily entry 10/05/2026"',
    same(tipNames(tips['ip|2026-10']), [NAME('ip6')]) && ip6.cells['Counted by'] === BASIS.ip6
    && same(ip6.subsBy['Counted by'], [MONTH_FROM.ip6]) && !rowKeys('ip').includes('2026-12')
    && !(tipNames(tips['ip|2026-?']) || []).includes(NAME('ip6')),
    `In Progress: ${rowKeys('ip').join(', ')}; Oct: ${(tipNames(tips['ip|2026-10']) || []).join(', ')}, counted by ${countedBy(ip6)}`);
  const marTip = tips['done|2026-03'];
  ok('a month row\'s breakdown offers no Set years (it files whole years)',
    marTip && marTip.pinned && marTip.head === 'Completed · Mar 2026' && marTip.rows.length === 3 && marTip.act === '',
    marTip && `${marTip.head}: "${marTip.act}"`);
  ok('  and explains the month, as the card\'s tooltip does',
    marTip && marTip.how === `${MONTH_TIP.done} Every figure on this row is these jobs added up, each counted whole, whatever dates their daily entries carry.`,
    marTip && marTip.how);
  const mnsAct = { done: "Set years for 2026's completed jobs", ip: "Set years for 2026's jobs in progress",
                   aw: "Set years for 2026's awarded jobs" };
  ok('a "month not set" row\'s breakdown offers Set years for its year\'s jobs: "Set years for 2026\'s completed jobs", '
    + '"…jobs in progress", "…awarded jobs"',
    STAGES.every(st => tips[`${st}|2026-?`] && tips[`${st}|2026-?`].act === mnsAct[st]),
    STAGES.map(st => `${st}: "${tips[`${st}|2026-?`] ? tips[`${st}|2026-?`].act : 'no breakdown'}"`).join(' | '));
  let mnsSet = null;
  if (await clickFig(page, 'done|2026-?|year')) mnsSet = await setYearsVia(page, page.locator('.stage-tip.pinned .stage-tip-act button'));
  await closeTip(page);
  ok(`  which opens Set years on Completed, 2026, listing all ${DONE_2026} of 2026's completed jobs`,
    mnsSet && same(mnsSet.filters, ['done', '2026']) && same(mnsSet.names, yearJobs('2026', ['done'])) && mnsSet.closed,
    mnsSet ? `${JSON.stringify(mnsSet.filters)}, ${mnsSet.names.length} listed` : 'no Set years button');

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
  ok('the year\'s Jobs total is headed "Completed · 2026" and lists its jobs month by month, those with no month last',
    tot26 && tot26.head === 'Completed · 2026' && tot26.heads[1] === 'Month'
    && same(tot26.rows.map(r => [r.name, r.cells.Month]), order)
    && tot26.how === `${MONTH_TIP.done} Each job counts in its one month, whole. Only the jobs whose finish date falls in 2026 `
      + 'are here, with the rest of 2026\'s — filed under it by hand, or with no month — in the "month not set" row.',
    tot26 && `${tot26.head}: ${tot26.rows.map(r => `${r.name} (${r.cells.Month})`).join(', ')} / ${tot26.how}`);
  ok('  a whole year: it offers Set years for them',
    tot26 && tot26.act.includes(`Set years for these ${DONE_2026} jobs`), tot26 && tot26.act);
  const totSet = await setYearsVia(page, page.locator('.stage-tip.pinned .stage-tip-act button'));
  await closeTip(page);
  ok(`  which opens Set years on Completed, 2026, listing those ${DONE_2026} jobs`,
    totSet && same(totSet.filters, ['done', '2026']) && totSet.names.length === DONE_2026 && totSet.closed,
    totSet && `${JSON.stringify(totSet.filters)}, ${totSet.names.length} listed`);

  // ── A quarter ──
  const gotQ1 = await pick(page, 'part', 'Q1');
  const vQ1 = await readView(page);
  const q1Bad = viewProblems(vQ1, V_Q1_2026, 'Q1 2026');
  ok('Q1 keeps only the jobs whose own date falls in January to March, the Jobs tiles saying "finished in Q1 2026", "started in Q1 2026"',
    gotQ1 && !q1Bad.length, q1Bad.slice(0, 6).join(' | '));
  ok('  the jobs with no month leave, with a note saying why: the hand-filed one, and the two with only a Start Date, one of '
    + 'them February\'s',
    STAGES.every(st => vQ1[st] && !vQ1[st].rows.some(r => /\?$/.test(r.key)) && noteOf(vQ1, st).includes(OUT_NOTE_2026[st]('Q1 2026')))
    && vQ1.done && !vQ1.done.rows.some(r => r.key === '2026-02'),
    STAGES.map(st => `${st}: ${noteOf(vQ1, st)}`).join(' | '));
  ok('  a stage with no job in the quarter says so: "No awarded job is set to start in Q1 2026."',
    vQ1.aw && vQ1.aw.empty === 'No awarded job is set to start in Q1 2026.' && !vQ1.aw.rows.length
    && !Object.keys(vQ1.aw.tiles).length, vQ1.aw && vQ1.aw.empty);
  ok('  the notes follow the period: the no-contract job is noted, the substantially complete one (May) is not',
    vQ1.done && /1 job with no contract value is counted/.test(vQ1.done.note || '')
    && !/substantially complete/.test(vQ1.done.note || '') && /substantially complete/.test(v26.done ? v26.done.note || '' : ''),
    vQ1.done && vQ1.done.note);
  ok('  and Completed and In Progress point to Cost Booked for the money spent in Q1 2026',
    noteOf(vQ1, 'done').endsWith(WHOLE.done('Q1 2026')) && noteOf(vQ1, 'ip').endsWith(WHOLE.ip('Q1 2026')),
    `${noteOf(vQ1, 'done')} | ${noteOf(vQ1, 'ip')}`);
  await clickFig(page, 'done|*|jobs');
  const totQ1 = await readTip(page);
  await closeTip(page);
  ok('  the Jobs total is headed "Completed · Q1 2026", lists its 4 jobs, and offers no Set years',
    totQ1 && totQ1.head === 'Completed · Q1 2026' && totQ1.rows.length === 4 && totQ1.act === ''
    && totQ1.how === `${MONTH_TIP.done} Each job counts in its one month, whole. Only the jobs whose finish date falls in Q1 2026 are here.`,
    totQ1 && `${totQ1.head}: ${totQ1.rows.length} jobs, "${totQ1.act}" / ${totQ1.how}`);

  // ── A month ──
  const gotMar = await pick(page, 'part', '03');
  const vMar = await readView(page);
  const marBad = viewProblems(vMar, V_MAR_2026, 'March 2026');
  ok('March keeps only the jobs finished in March (not the bidding or on-hold jobs dated then); '
    + 'In Progress and Awarded say they have none', gotMar && !marBad.length, marBad.slice(0, 6).join(' | '));
  const mt = vMar.done ? vMar.done.tiles : {};
  ok('  its Completed totals are those three jobs\': $1,740,000 contract, $1,450,000 bid, $1,405,000 actual',
    money((mt.contract || {}).value) === 1740000 && money((mt.bid || {}).value) === 1450000
    && money((mt.actual || {}).value) === 1405000 && (mt.jobs || {}).sub === 'finished in March 2026',
    JSON.stringify(mt));
  ok('  and the jobs with no month are said not to be in March 2026',
    noteOf(vMar, 'done').includes(OUT_NOTE_2026.done('March 2026')), noteOf(vMar, 'done'));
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
  ok('  the job whose one date is a day-first daily entry (14/05/2025, month "14") is not May\'s, and the note says its month '
    + 'cannot be read',
    noteOf(vQ2b, 'done') === OUT_NOTE_2025('Q2 2025'), `${(vQ2b.done || {}).empty} / ${noteOf(vQ2b, 'done') || '(no note)'}`);

  // ── The third quarter: a job in progress due to finish in August ──
  const gotQ3 = await pick(page, 'year', '2026') && await pick(page, 'part', 'Q3');
  const vQ3 = await readView(page);
  const q3Bad = viewProblems(vQ3, V_Q3_2026, 'Q3 2026');
  ok('Q3 2026 leaves out the job in progress with only a Projected Completion (Aug 28): no job started then, the note says why',
    gotQ3 && !q3Bad.length && noteOf(vQ3, 'ip') === OUT_NOTE_2026.ip('Q3 2026'),
    `${q3Bad.slice(0, 4).join(' | ')} / ${noteOf(vQ3, 'ip')}`);
  const gotAug = await pick(page, 'part', '08');
  const vAug = await readView(page);
  const augBad = viewProblems(vAug, V_AUG_2026, 'August 2026');
  ok('  nor is it in August 2026, which keeps the job finished then',
    gotAug && !augBad.length && noteOf(vAug, 'ip') === OUT_NOTE_2026.ip('August 2026'),
    `${augBad.slice(0, 4).join(' | ')} / ${noteOf(vAug, 'ip')}`);

  // ── October: months from a job's own kind of date ──
  const gotOct = await pick(page, 'part', '10');
  const vOct = await readView(page);
  const octBad = viewProblems(vOct, V_OCT_2026, 'October 2026');
  ok('October 2026 holds the job in progress due in December and first worked Oct 5, and no completed job: the one counted by '
    + 'its June start and last worked Oct 19 has no month, and Completed\'s note says the jobs with none are not in October',
    gotOct && !octBad.length && noteOf(vOct, 'done') === OUT_NOTE_2026.done('October 2026')
    && noteOf(vOct, 'ip').includes(OUT_NOTE_2026.ip('October 2026')),
    `${octBad.slice(0, 4).join(' | ')} / ${noteOf(vOct, 'done')} / ${noteOf(vOct, 'ip')}`);

  // ── Either side of a New Year ──
  const gotDec = await pick(page, 'year', '2025') && await pick(page, 'part', '12');
  const vDec25 = await readView(page);
  const dec25Bad = viewProblems(vDec25, V_DEC_2025, 'December 2025');
  ok('December 2025 holds the job finished Dec 30 and the one started Dec 29',
    gotDec && !dec25Bad.length, dec25Bad.join(' | '));
  const got26b = await pick(page, 'year', '2026');
  const vDec26 = await readView(page);
  const dec26Bad = viewProblems(vDec26, V_DEC_2026, 'December 2026');
  ok('December 2026 holds none: the job in progress due to finish then counts by its February start',
    got26b && vDec26.pickers.part === '12' && !dec26Bad.length, dec26Bad.join(' | '));
  ok('  an empty card still carries its note: the jobs with no month are not in December 2026',
    vDec26.done && vDec26.done.empty === 'No job finished in December 2026.'
    && noteOf(vDec26, 'done') === OUT_NOTE_2026.done('December 2026'),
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
  ok('2025: Completed has December, February and a "month not set" row; the job started in Nov 2025 and finished in 2026 is not there',
    got25w && !y25Bad.length, y25Bad.join(' | '));
  const s25 = yearSumProblems(v25, all0, '2025');
  ok('  the job whose one date is a day-first entry (14/05/2025) stays in 2025, in its "month not set" row, with a note; '
    + 'the month rows add up to 2025 under All years',
    got25w && same(labelsOf(v25, 'done'), V_2025.done.map(r => r[1])) && noteOf(v25, 'done').includes(ROW_NOTE_2025)
    && !s25.sumBad.length && !s25.rowBad.length,
    `${(labelsOf(v25, 'done') || []).join(', ')} / ${noteOf(v25, 'done')} / ${s25.sumBad.concat(s25.rowBad).join(' | ')}`);
  // The fallback reads the job's own kind of date in the year it counts in.
  let mns25 = null;
  if (await clickFig(page, 'done|2025-?|year')) mns25 = await readTip(page);
  await closeTip(page);
  const c16 = (mns25 && mns25.rows.find(r => r.name === NAME('c16'))) || { cells: {}, subsBy: {} };
  ok('a completed job counted by its Start Date (Sep 15, 2025) and last worked in January 2026 has no finish in 2025 to take a '
    + 'month from: it is in 2025\'s "month not set" row, not September\'s, and the note says "1 with no finish date in 2025"',
    got25w && mns25 && same(tipNames(mns25), [NAME('c14'), NAME('c16')].sort()) && c16.cells['Counted by'] === BASIS.c16
    && same(c16.subsBy['Counted by'], []) && !(labelsOf(v25, 'done') || []).includes('Sep 2025')
    && noteOf(v25, 'done').includes('1 with no finish date in 2025'),
    `${mns25 ? `${mns25.head}: ${tipNames(mns25).join(', ')}` : 'no breakdown'}; counted by "${c16.cells['Counted by']}"; `
    + `${(labelsOf(v25, 'done') || []).join(', ')} / ${noteOf(v25, 'done')}`);
  // The heading's Set years, with a year chosen that is not this one.
  const otherYear = thisYear === '2025' ? '2024' : '2025';
  const gotOther = await pick(page, 'year', otherYear);
  const headSet = await setYearsVia(page, headBtn);
  ok(`with ${otherYear} chosen, the heading's Set years… opens on ${otherYear}, every stage, listing its ${yearJobs(otherYear).length} jobs`,
    gotOther && headSet && same(headSet.filters, ['', otherYear]) && same(headSet.names, yearJobs(otherYear)) && headSet.closed,
    headSet && `${JSON.stringify(headSet.filters)}: ${headSet.names.join(', ')}`);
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
  ok('a poll\'s redraw keeps the period: still Q1 2026, the section as the pickers left it',
    gotKeep && vPoll.pickers.year === '2026' && vPoll.pickers.part === 'Q1' && after.stack === before.stack
    && after.head === before.head && !viewProblems(vPoll, V_Q1_2026, 'Q1 2026').length,
    `${JSON.stringify(vPoll.pickers)}, cards same: ${after.stack === before.stack}, heading same: ${after.head === before.head}`);
  await page.reload();
  await ready(page, false);
  const vLoad = await readView(page);
  const loadBad = viewProblems(vLoad, V_Q1_2026, 'Q1 2026');
  ok('a reload opens on the same period, Q1 2026, from the page\'s own first draw',
    gotKeep && vLoad.pickers.year === '2026' && vLoad.pickers.part === 'Q1' && !loadBad.length,
    `${JSON.stringify(vLoad.pickers)} ${loadBad.slice(0, 4).join(' | ')}`);

  // ── Around the cards: a draft, the deadlines, the ticker ──
  // A deadline note half written, its job picked, then the period changed.
  await page.waitForSelector('#deadline-posts .dl-post', { timeout: 10000 }).catch(() => {});
  const DRAFT = 'Sod for Moon Township, call Monday';
  await page.locator('#dl-input').click();
  await page.keyboard.type(DRAFT);
  await page.locator('#dl-proj').selectOption({ label: 'Moon Township' }).catch(() => {});
  const marked = await page.evaluate(() => {
    const els = { input: '#dl-input', posts: '#deadline-posts', ticker: '#home-content .job-ticker' };
    for (const [k, s] of Object.entries(els)) { const e = document.querySelector(s); if (e) e.__kept = k; }
    return { listed: document.querySelectorAll('#deadline-posts .dl-post').length,
             ticker: Boolean(document.querySelector('#home-content .job-ticker')), gets: { ...window.__dlGets } };
  });
  const gotDl = await pick(page, 'year', '2025') && await pick(page, 'part', 'Q4');
  const vDl = await readView(page);
  const around = await page.evaluate(() => {
    const i = document.getElementById('dl-input'), pr = document.getElementById('dl-proj');
    const posts = document.getElementById('deadline-posts'), t = document.querySelector('#home-content .job-ticker');
    return { input: Boolean(i && i.__kept === 'input'), value: i ? i.value : null, proj: pr ? pr.value : null,
             posts: Boolean(posts && posts.__kept === 'posts'), listed: document.querySelectorAll('#deadline-posts .dl-post').length,
             ticker: Boolean(t && t.__kept === 'ticker'), gets: { ...window.__dlGets } };
  });
  const changedDl = gotDl && vDl.pickers.year === '2025' && vDl.pickers.part === 'Q4' && vDl.done && vDl.done.basis === BY_MONTH.done;
  ok('a change of period leaves a deadline note being written as it was: the same box, still reading it, its job still picked',
    changedDl && around.input && around.value === DRAFT && around.proj === 'Moon Township',
    `changed: ${changedDl}, same box: ${around.input}, reads "${around.value}", job "${around.proj}"`);
  ok('  and the deadlines listed and the Active Jobs ticker as they were: the same elements, not drawn again',
    changedDl && marked.listed === DEADLINES.length && marked.ticker && around.posts && around.listed === DEADLINES.length && around.ticker,
    `listed before: ${marked.listed}, after: ${around.listed}, same list: ${around.posts}; ticker before: ${marked.ticker}, same ticker: ${around.ticker}`);
  ok('  nor are the deadlines asked for again: no GET /api/deadlines while the change is handled',
    changedDl && marked.gets.all >= 1 && around.gets.inChange === marked.gets.inChange,
    `${around.gets.inChange - marked.gets.inChange} asked for by the change; the page asked ${around.gets.all} times in all, `
    + `the server answered ${served.deadlines}`);

  // ── The keyboard ──
  // A person starts on every year, Tabs to the year picker and steps down it:
  // 2027, then 2026 (the second year listed, whatever year it is now).
  const twoDown = pk ? pk.years[2] : '2026';
  const gotAllK = await pick(page, 'year', '');
  await markPickers(page);
  const tabs1 = await tabTo(page, 'year');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  const k1 = await focusState(page);
  const vK1 = await readView(page);
  const k1Bad = twoDown === '2026' ? viewProblems(vK1, V_2026, '2026')
              : STAGES.filter(st => !vK1[st] || vK1[st].basis !== BY_MONTH[st]).map(st => `${st}: not by month`);
  ok(`the keyboard: Tab reaches the year picker, and ArrowDown twice steps two years, to ${twoDown}, the focus staying on the picker`,
    gotAllK && tabs1 > 0 && k1.year === twoDown && k1.on === 'year' && k1.kept && !k1Bad.length,
    `${tabs1} Tab(s); year ${k1.year}, focus on ${k1.on}${k1.kept ? '' : ' (not the same picker)'}; ${k1Bad.slice(0, 2).join(' | ')}`);
  // Type-ahead: the letters typed within a second find the option they spell.
  await pick(page, 'year', '');
  await markPickers(page);
  const tabs2 = await tabTo(page, 'year');
  await page.keyboard.type('2025');
  const k2 = await focusState(page);
  const vK2 = await readView(page);
  const k2Bad = viewProblems(vK2, V_2025, '2025');
  ok(`  typing a year picks it: "2025" chooses 2025 (not ${pk ? pk.years[1] : '2027'}, from its first "2"), the focus staying on the picker`,
    tabs2 > 0 && k2.year === '2025' && k2.on === 'year' && k2.kept && !k2Bad.length,
    `${tabs2} Tab(s); year ${k2.year}, focus on ${k2.on}${k2.kept ? '' : ' (not the same picker)'}; ${k2Bad.slice(0, 2).join(' | ')}`);
  await page.keyboard.press('Tab');
  const k3 = await focusState(page);
  ok('  Tab goes on to the part picker', k3.on === 'part', `focus on ${k3.on}`);
  let tabs4 = 0;
  if (k3.on !== 'part') tabs4 = await tabTo(page, 'part');
  await markPickers(page);
  await page.keyboard.type('July');
  const k4 = await focusState(page);
  const vK4 = await readView(page);
  const k4Bad = viewProblems(vK4, V_JUL_2025, 'July 2025');
  ok('  typing a month name picks it: "July" chooses July 2025 (not January, from its "J"), the focus staying on the picker',
    (k3.on === 'part' || tabs4 > 0) && k4.part === '07' && k4.on === 'part' && k4.kept && !k4Bad.length,
    `part ${k4.part}, focus on ${k4.on}${k4.kept ? '' : ' (not the same picker)'}; ${k4Bad.slice(0, 2).join(' | ')}`);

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

// ── The older rows land while a period picker has the focus ────────────────
// The tab is drawn from the last 90 days' daily rows; the older ones are read
// in the background a moment later. Here they are held until the year picker
// has the focus, a person having Tabbed to it to choose a period.
async function olderRows(browser, cfg) {
  console.log(`\n${cfg.file}: the older daily rows land while a period picker has the focus`);
  {
    const ctx = await browser.newContext({ viewport: { width: 1500, height: 1000 } });
    const o = await openPage(ctx, cfg, { holdBackfill: true });
    const { page } = o;
    try {
      const asked = await heldDraw(page, o);
      const held = await page.evaluate(() => getAllDailyRows().length);
      const recent = ROWS.filter(r => o.got.since && r.date >= o.got.since).length;
      ok('(control) while the older rows are held, the page has only the rows dated from the day it asked from',
        asked && Boolean(o.got.since) && held === recent && held < ROWS.length,
        `asked for: ${asked}; from ${o.got.since}: ${held} of ${ROWS.length} rows in, ${recent} dated from then`);
      const heldYears = await yearList(page);
      const costHeld = money(await shownOf(page, 'cost|*|total'));
      const tabs = await tabTo(page, 'year');
      await markPickers(page);
      o.backfill.release.open();
      const landed = await waitRows(page, ROWS.length);
      const vLand = await waitView(page, v => !viewProblems(v, V_ALL, null).length, 3000);
      const landBad = viewProblems(vLand, V_ALL, null);
      const fLand = await focusState(page);
      const costLand = money(await shownOf(page, 'cost|*|total'));
      ok('the older rows, landing while the year picker has the focus, are drawn at once where the figures stand: the very same '
        + `picker keeps the focus (not one drawn anew), and every year's cards and Cost Booked (${money0(costIn(''))}) are as the `
        + 'whole book has them',
        tabs > 0 && landed && !landBad.length && fLand.on === 'year' && fLand.kept && costLand === costIn('') && costHeld < costLand,
        `${tabs} Tab(s); all rows in: ${landed}; ${landBad.slice(0, 3).join(' | ') || 'cards as the book has them'}; `
        + `Cost Booked ${costHeld} while held, ${costLand} after; ${focusText(fLand)}`);
      // Then the keyboard, with no click elsewhere: two years down.
      const landYears = await yearList(page);
      const twoDown = landYears[2] || '';
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('ArrowDown');
      const fKey = await focusState(page);
      const keyYears = await yearList(page);
      const inPlace = await sectionHTML(page);
      await page.evaluate(() => renderHomeTab());
      const full = await sectionHTML(page);
      ok(`  then ArrowDown twice changes the period to ${twoDown || 'the second year listed'}: the stage cards and Cost Booked are what `
        + 'a full redraw draws for it, and 2023, a year only the older rows bring, is in the year list',
        landed && fLand.on === 'year' && Boolean(twoDown) && fKey.on === 'year' && fKey.year === twoDown
        && inPlace.stack === full.stack && inPlace.head === full.head
        && keyYears.includes('2023') && !heldYears.includes('2023'),
        `year ${fKey.year}, ${focusText(fKey)}; cards as a full redraw: ${inPlace.stack === full.stack}, heading: `
        + `${inPlace.head === full.head}; years while held: ${heldYears.join(',')}; after the change: ${keyYears.join(',')}`);
      ok('  with no page errors (control)', !o.errors.length, o.errors.join(' | '));
    } finally {
      o.backfill.release.open();
      await ctx.close();
    }
  }
  {
    const ctx = await browser.newContext({ viewport: { width: 1500, height: 1000 } });
    const o = await openPage(ctx, cfg, { holdBackfill: true });
    const { page } = o;
    try {
      await heldDraw(page, o);
      await markPickers(page);
      const tabs = await tabTo(page, 'year');
      await page.keyboard.type('2026');
      const fPre = await focusState(page);
      const preBad = viewProblems(await readView(page), V_2026, '2026');
      o.backfill.release.open();
      const t0 = Date.now();
      const landed = await waitRows(page, ROWS.length);
      const vLand = await waitView(page, v => !viewProblems(v, V_2026, '2026').length, 5000);
      const took = Date.now() - t0;
      const landBad = viewProblems(vLand, V_2026, '2026');
      const fLand = await focusState(page);
      const inPlace = await sectionHTML(page);
      await page.evaluate(() => renderHomeTab());
      const full = await sectionHTML(page);
      ok('with 2026 chosen by keyboard before the older rows land, the cards take them within a few seconds, with no click elsewhere: '
        + '2026 as the whole book has it, the stage cards and Cost Booked as a full redraw draws them, the focus on the year picker',
        tabs > 0 && fPre.on === 'year' && fPre.year === '2026' && landed && !landBad.length
        && inPlace.stack === full.stack && fLand.on === 'year',
        `${tabs} Tab(s), "2026" typed: year ${fPre.year}, ${focusText(fPre)}; before they landed, ${preBad.length} way(s) short of `
        + `the whole book; ${took} ms after: ${landBad.slice(0, 3).join(' | ') || 'as the book has it'}, as a full redraw: `
        + `${inPlace.stack === full.stack}; ${focusText(fLand)}`);
      ok('  with no page errors (control)', !o.errors.length, o.errors.join(' | '));
    } finally {
      o.backfill.release.open();
      await ctx.close();
    }
  }
}

// ── A poll's reload while a period picker has the focus ────────────────────
// A colleague adds a job; the next poll finds the job index changed and loads
// the jobs again. It is fired as coming back to the tab fires it. Before it, a
// breakdown is pinned open by a click on Completed's Jobs total, and the
// keyboard taken back to the part picker with Shift+Tab.
async function pollReload(browser, cfg) {
  console.log(`\n${cfg.file}: a poll's reload while a period picker has the focus`);
  const ctx = await browser.newContext({ viewport: { width: 1500, height: 1000 } });
  const o = await openPage(ctx, cfg);
  const { page } = o;
  const Q1 = V_Q1_2026.done.flatMap(r => r[2]), Q1_ADDED = V_Q1_ADDED.done.flatMap(r => r[2]);
  try {
    const got = await pick(page, 'year', '2026') && await pick(page, 'part', 'Q1');
    const pinned = await clickFig(page, 'done|*|jobs');
    const tip0 = await readTip(page);
    const tabs = await shiftTabTo(page, 'part');
    await markPickers(page);
    const fBefore = await focusState(page);
    const tipBefore = await readTip(page);
    const listedBefore = await projectsListed(page);
    o.book.projects.push(ADDED);
    o.idx.ids.push(ADDED.id);
    o.idx.ts = Date.now();
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    // In once its older rows are back too: a reload reads the recent ones
    // first, and draws again when the rest land.
    const reloaded = await page.waitForFunction(([id, r]) => projectsList.some(p => p.id === id) && getAllDailyRows().length === r,
      [ADDED.id, ROWS.length], { timeout: 8000 }).then(() => true, () => false);
    const vC = await waitView(page, v => !viewProblems(v, V_Q1_ADDED, 'Q1 2026').length, 3000);
    const cBad = viewProblems(vC, V_Q1_ADDED, 'Q1 2026');
    const fC = await focusState(page);
    const tipC = await readTip(page);
    const tipShown = await shownOf(page, 'done|*|jobs');
    // The breakdown follows the figure drawn now, not the one it was opened on.
    const onFigure = await page.evaluate(k => Boolean(_stageTip && _stageTip.pinned && _stageTip.key === k
      && _stageTip.anchor === document.querySelector(`#home-content [data-sb="${k}"]`)), 'done|*|jobs');
    ok('a poll that finds a job added to the job index reloads while the part picker has the focus: the job, finished in '
      + 'February, is on Completed for Q1 2026, with no click elsewhere',
      got && tabs > 0 && fBefore.on === 'part' && reloaded && !cBad.length,
      `Q1 2026 chosen: ${got}, ${tabs} Shift+Tab(s), ${focusText(fBefore)}; reloaded: ${reloaded}; ${cBad.slice(0, 3).join(' | ') || 'as expected'}`);
    ok(`  a breakdown pinned open on Completed's Jobs total (${Q1.length}) stays pinned on its figure through the reload, which `
      + `draws the figures where they stand (the same part picker keeps the focus): it is re-pinned with the fresh figures, `
      + `${Q1_ADDED.length} jobs, the added one among them`,
      pinned && tip0 && tip0.pinned && tip0.rows.length === Q1.length && tipBefore && tipBefore.pinned && fBefore.on === 'part'
      && reloaded && fC.on === 'part' && fC.kept && tipC && tipC.pinned && onFigure && money(tipShown) === Q1_ADDED.length
      && money(tipC.fig) === Q1_ADDED.length && same(tipNames(tipC), Q1_ADDED.map(NAME).sort()),
      `pinned before: ${tip0 ? `${tip0.head}, ${tip0.rows.length} jobs` : 'none'}, still open on the picker: ${Boolean(tipBefore && tipBefore.pinned)}; `
      + `after the reload: ${focusText(fC)}; breakdown ${tipC ? `"${tipC.head}" ${tipC.fig}: ${tipNames(tipC).join(', ')}` : 'closed'}, `
      + `on the figure drawn now: ${onFigure}; the figure reads ${tipShown}`);
    // The rest of the tab waits for the focus to leave the pickers.
    const listedHeld = await projectsListed(page);
    await page.keyboard.press('ArrowDown');
    const fD = await focusState(page);
    const dBad = viewProblems(await readView(page), V_Q2_2026, 'Q2 2026');
    ok('  the part picker keeps the focus through the reload, the same element (not drawn anew), and the next ArrowDown moves it: '
      + 'Q2 2026, the focus kept',
      reloaded && fC.on === 'part' && fC.kept && fD.on === 'part' && fD.kept && fD.part === 'Q2' && !dBad.length,
      `after the reload: ${focusText(fC)}; after ArrowDown: ${fD.part}, ${focusText(fD)}; ${dBad.slice(0, 3).join(' | ')}`);
    const listedPicker = await projectsListed(page);
    const clicked = await clickWords(page);
    const t0 = Date.now();
    let listedAt = -1;
    while (Date.now() - t0 < 8000) {
      if ((await projectsListed(page)).includes(NAME('c20'))) { listedAt = Date.now() - t0; break; }
      await sleep(50);
    }
    const added = NAME('c20');
    ok('  the rest of the tab is drawn once the focus leaves the pickers: the Projects table lists the added job not while the '
      + `part picker has the focus, but about a second after a click on the page moves it (${listedAt} ms)`,
      reloaded && !listedBefore.includes(added) && !listedHeld.includes(added) && !listedPicker.includes(added) && clicked
      && listedAt >= 600 && listedAt <= 8000,
      `listed before the reload: ${listedBefore.includes(added)}; after it, the picker focused: ${listedHeld.includes(added)}, `
      + `after ArrowDown: ${listedPicker.includes(added)}; clicked the page: ${clicked}; listed ${listedAt} ms after the click`);
    ok('  with no page errors (control)', !o.errors.length, o.errors.join(' | '));
  } finally {
    await ctx.close();
  }
}

// ── A year typed as the older rows land ────────────────────────────────────
// Chromium finds an option from the letters typed within a second of each
// other. "20" is typed on the year picker, the older rows land, then "23":
// 2023, a year only those rows bring, is chosen if the picker typed into is
// still the one on screen. When the rows take most of that second to land on
// a slow machine, the page is opened again, up to three times.
async function typeAhead(browser, cfg) {
  console.log(`\n${cfg.file}: a year typed into the year picker as the older rows land`);
  let r = null;
  for (let attempt = 1; attempt <= 3 && !(r && r.inTime); attempt++) {
    const ctx = await browser.newContext({ viewport: { width: 1500, height: 1000 } });
    const o = await openPage(ctx, cfg, { holdBackfill: true });
    const { page } = o;
    try {
      const asked = await heldDraw(page, o);
      const held = await yearList(page);
      const tabs = await tabTo(page, 'year');
      await markPickers(page);
      await page.keyboard.type('20');
      const t0 = Date.now();
      const mid = await focusState(page);
      o.backfill.release.open();
      const landed = await page.waitForFunction(([n, sel]) => getAllDailyRows().length === n
        && [...((document.querySelector(sel) || {}).options || [])].some(x => x.value === '2023'),
        [ROWS.length, SEL.year], { timeout: 5000, polling: 20 }).then(() => true, () => false);
      const gap = Date.now() - t0;
      const inTime = landed && gap < 700;
      if (inTime) await page.keyboard.type('23');
      const end = await focusState(page);
      const v = await readView(page);
      const cost = money(await shownOf(page, 'cost|*|total'));
      r = { attempt, asked, held, tabs, mid, landed, gap, inTime, end, v, cost, errors: o.errors.slice() };
    } finally {
      o.backfill.release.open();
      await ctx.close();
    }
  }
  const vBad = viewProblems(r.v, V_2023, '2023');
  ok('typing "20" on the year picker, the older rows landing, then "23" within the type-ahead second chooses 2023 — a year '
    + `only those rows bring — on the same picker, its cards empty and Cost Booked ${money0(costIn('2023'))}`,
    r.asked && !r.held.includes('2023') && r.tabs > 0 && r.mid.on === 'year' && r.inTime
    && r.end.on === 'year' && r.end.kept && r.end.year === '2023' && !vBad.length && r.cost === costIn('2023'),
    `attempt ${r.attempt}; years while held: ${r.held.join(',')}; after "20": ${r.mid.year}, ${focusText(r.mid)}; rows landed `
    + `${r.landed ? `${r.gap} ms after` : 'not'}; after "23": ${r.end.year}, ${focusText(r.end)}; `
    + `${vBad.slice(0, 2).join(' | ') || 'cards as 2023 has them'}; Cost Booked ${r.cost}`);
  ok('  with no page errors (control)', !r.errors.length, r.errors.join(' | '));
}

// ── An open period list while the rows land and a poll reloads ─────────────
// A person clicks the year picker open on 2026 and steps down its list with
// ArrowDown — an option highlighted, nothing chosen — as the older rows land,
// then as a poll brings a job a colleague added. Then the part list is opened
// with Q2 highlighted when the whole tab is drawn again. In this Chromium a
// list closed by Escape or by a click elsewhere takes its highlighted option,
// so the figures are read with the list open, by hovering them; the viewport
// is tall enough to show Cost Booked without a scroll, which would close it.
async function openList(browser, cfg) {
  console.log(`\n${cfg.file}: an open period list while the rows land and a poll reloads`);
  const ctx = await browser.newContext({ viewport: { width: 1500, height: 2600 } });
  const o = await openPage(ctx, cfg, { holdBackfill: true });
  const { page } = o;
  try {
    const asked = await heldDraw(page, o);
    const chose = await pick(page, 'year', '2026');
    await page.evaluate(() => window.scrollTo(0, 0));
    await frames(page);
    await markPickers(page);
    await page.locator(SEL.year).click({ timeout: 5000 });
    const opened = await pickerState(page, cfg);
    await page.keyboard.press('ArrowDown');
    const lit = await pickerState(page, cfg);
    o.backfill.release.open();
    const landed = await waitRows(page, ROWS.length);
    const v1 = await waitView(page, v => !viewProblems(v, V_2026, '2026').length, 3000);
    const v1Bad = viewProblems(v1, V_2026, '2026');
    const s1 = await pickerState(page, cfg);
    const cost1 = money(await shownOf(page, 'cost|*|total'));
    const agree1 = await agreeProblems(page, '2026');
    const s1b = await pickerState(page, cfg);
    ok('a year list opened by a click stays open while the older rows land: the same list, still open and focused, and the '
      + `cards and Cost Booked (${money0(costIn('2026'))}) are 2026's as the whole book has them`,
      asked && chose && opened.open && opened.same && landed && s1.same && s1.focused && s1.open && !v1Bad.length
      && cost1 === costIn('2026'),
      `chose 2026: ${chose}; clicked: ${pickerText(opened)}; rows landed: ${landed}: ${pickerText(s1)}; `
      + `${v1Bad.slice(0, 2).join(' | ') || 'cards as the book has them'}; Cost Booked ${cost1}`);
    ok('  an option highlighted in it with ArrowDown is not chosen by the redraw: the period kept and the one stored are 2026, '
      + 'the one the picker and the cards show, and the figures hovered open 2026\'s breakdowns, adding up to them',
      lit.open && lit.period === '2026/' && s1.open && s1.value === '2026' && s1.period === '2026/' && s1.stored === stored('2026')
      && v1.pickers.year === '2026' && !v1Bad.length && !agree1.length && s1b.open,
      `ArrowDown: ${pickerText(lit)}; rows landed: ${pickerText(s1)}; ${agree1.join(' | ') || 'breakdowns agree'}; `
      + `after hovering: list ${s1b.open ? 'open' : 'closed'}`);
    // A poll finds a job a colleague added, and reloads the jobs.
    o.book.projects.push(ADDED);
    o.idx.ids.push(ADDED.id);
    o.idx.ts = Date.now();
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    const reloaded = await page.waitForFunction(([id, n]) => projectsList.some(p => p.id === id) && getAllDailyRows().length === n,
      [ADDED.id, ROWS.length], { timeout: 10000 }).then(() => true, () => false);
    const v2 = await waitView(page, v => !viewProblems(v, V_2026_ADDED, '2026').length, 3000);
    const v2Bad = viewProblems(v2, V_2026_ADDED, '2026');
    const s2 = await pickerState(page, cfg);
    const agree2 = await agreeProblems(page, '2026');
    ok('  and through a poll\'s reload: the same list, still open, the period still 2026, the job the poll brought on '
      + 'Completed\'s February, and the figures hovered open 2026\'s breakdowns',
      s1.open && reloaded && s2.same && s2.focused && s2.open && s2.period === '2026/' && s2.stored === stored('2026')
      && !v2Bad.length && !agree2.length,
      `reloaded: ${reloaded}: ${pickerText(s2)}; ${v2Bad.slice(0, 2).join(' | ') || 'cards as expected'}; `
      + `${agree2.join(' | ') || 'breakdowns agree'}`);
    // The part list open, Q2 highlighted, as the whole tab is drawn.
    const whole = await pick(page, 'year', '2026') && await pick(page, 'part', '');
    await page.evaluate(() => window.scrollTo(0, 0));
    await frames(page);
    await markPickers(page);
    await page.locator(SEL.part).click({ timeout: 5000 });
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    const pLit = await pickerState(page, cfg, 'part');
    await page.evaluate(() => renderHomeTab());
    await frames(page);
    const s3 = await pickerState(page, cfg, 'part');
    const v3 = await readView(page);
    const v3Bad = viewProblems(v3, V_2026_ADDED, '2026');
    const agree3 = await agreeProblems(page, '2026');
    ok('  nor does a draw of the whole tab choose the part highlighted in an open part list (Q2): the period kept and stored '
      + 'stay 2026, the whole year, which the pickers and cards show, and the figures hovered open 2026\'s breakdowns',
      whole && pLit.open && pLit.value === '' && s3.period === '2026/' && s3.stored === stored('2026') && s3.value === ''
      && v3.pickers.year === '2026' && !v3Bad.length && !agree3.length,
      `before the draw: ${pickerText(pLit)}; after: ${pickerText(s3)}, year picker ${v3.pickers.year}; `
      + `${v3Bad.slice(0, 2).join(' | ') || 'cards as 2026 has them'}; ${agree3.join(' | ') || 'breakdowns agree'}`);
    ok('  with no page errors (control)', !o.errors.length, o.errors.join(' | '));
  } finally {
    o.backfill.release.open();
    await ctx.close();
  }
}

// ── A deadline note being written while a redraw waits ─────────────────────
// The older rows land while the note's box has the caret, so their redraw
// waits on it. Then the person goes to the year picker — a click opens its
// list, Esc closes it, ArrowDown chooses a year — and the waiting redraw runs.
// Then a click on the page, and a second later the whole tab is drawn.
async function draftNote(browser, cfg) {
  console.log(`\n${cfg.file}: a deadline note being written while a redraw waits`);
  // A US locale, so the date box takes month, day, year in that order.
  const ctx = await browser.newContext({ viewport: { width: 1500, height: 1000 }, locale: 'en-US' });
  const o = await openPage(ctx, cfg, { holdBackfill: true });
  const { page } = o;
  const NOTE = 'Pay app for Moon Township, due Friday';
  const want = { note: NOTE, date: '2026-12-31', proj: 'Moon Township' };
  try {
    await heldDraw(page, o);
    await page.waitForSelector('#dl-proj option[value="Moon Township"]', { state: 'attached', timeout: 10000 }).catch(() => {});
    // Written as a person would: the note, Tab to the date and type it
    // (month, day, year), the job chosen from its list, then back to the note.
    await page.locator('#dl-input').click({ timeout: 5000 });
    await page.keyboard.type(NOTE);
    await page.keyboard.press('Tab');
    await page.keyboard.type('12312026');
    await page.locator('#dl-proj').selectOption({ label: 'Moon Township' }, { timeout: 5000 }).catch(() => {});
    await page.locator('#dl-input').click({ timeout: 5000 });
    await page.keyboard.press('End');
    const typed = await draftOf(page);
    o.backfill.release.open();
    const landed = await waitRows(page, ROWS.length);
    const waiting = await page.evaluate(() => _jobFiguresTimer !== null);
    await page.locator(SEL.year).click({ timeout: 5000 });
    await page.keyboard.press('Escape');
    await page.keyboard.press('ArrowDown');
    const f = await focusState(page);
    // The waiting redraw tries again each second; it runs now.
    const ran = await page.waitForFunction(() => _jobFiguresTimer === null, null, { timeout: 6000 }).then(() => true, () => false);
    await frames(page);
    const d1 = await draftOf(page);
    ok('a deadline note being written — its words, date and job — survives the older rows\' redraw, held by its caret and '
      + 'run once the focus is on the year picker',
      same(typed, want) && landed && waiting && f.on === 'year' && ran && same(d1, want),
      `written: ${JSON.stringify(typed)}; rows landed: ${landed}, redraw waiting: ${waiting}; then ${focusText(f)}, year ${f.year}; `
      + `redraw ran: ${ran}; after: ${JSON.stringify(d1)}`);
    // A click on the page: the whole tab is drawn a second after the focus
    // leaves the pickers.
    await page.evaluate(() => { const i = document.getElementById('dl-input'); if (i) i.__before = true; });
    const clicked = await clickWords(page);
    const drawn = await page.waitForFunction(() => { const i = document.getElementById('dl-input'); return Boolean(i && !i.__before); },
      null, { timeout: 6000 }).then(() => true, () => false);
    const d2 = await draftOf(page);
    ok('  and the draw of the whole tab a second after a click on the page carries it across',
      same(d1, want) && clicked && drawn && same(d2, want),
      `clicked the page: ${clicked}; the tab drawn whole: ${drawn}; after: ${JSON.stringify(d2)}`);
    ok('  with no page errors (control)', !o.errors.length, o.errors.join(' | '));
  } finally {
    o.backfill.release.open();
    await ctx.close();
  }
}

// ── Phones ─────────────────────────────────────────────────────────────────
// A tapped Jobs breakdown of a stage's 2026 totals, with its Month and
// Counted by columns, on 360, 390 and 414 px phones: every cell inside the
// panel's own box — a table wider than the panel scrolls inside it, out of
// sight — and the panel on the screen. The page itself lays out wider than a
// 360 px phone (its header, tab bar and ticker), so the page's width says
// nothing of what the panel shows.
const panelFit = page => page.evaluate(() => {
  const t = document.querySelector('.stage-tip');
  if (!t) return null;
  const r = t.getBoundingClientRect(), vv = window.visualViewport;
  const left = r.left + t.clientLeft, right = left + t.clientWidth;
  const cut = [...t.querySelectorAll('thead th, tbody td, tfoot td')].filter(c => {
    const b = c.getBoundingClientRect();
    return b.left < left - 0.5 || b.right > right + 0.5;
  }).map(c => `"${c.textContent.replace(/\s+/g, ' ').trim().slice(0, 32)}" ${Math.round(c.getBoundingClientRect().left)}-`
    + `${Math.round(c.getBoundingClientRect().right)}`);
  const sl = vv ? vv.offsetLeft : 0, sw = vv ? vv.width : innerWidth;
  return { pinned: t.classList.contains('pinned'), heads: [...t.querySelectorAll('thead th')].map(th => th.textContent.trim()),
           box: [Math.round(left), Math.round(right)], screen: [Math.round(sl), Math.round(sl + sw)],
           onScreen: r.left >= sl - 0.5 && r.right <= sl + sw + 0.5, cut };
});
async function phone(browser, cfg) {
  console.log(`\n${cfg.file}: Jobs breakdowns on a phone`);
  const errors = [];
  for (const width of [360, 390, 414]) {
    const ctx = await browser.newContext({ viewport: { width, height: 800 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 });
    const o = await openPage(ctx, cfg);
    try {
      const chose = await pick(o.page, 'year', '2026');
      const got = {};
      for (const key of ['done|*|jobs', 'ip|*|jobs']) {
        got[key] = null;
        if (await centre(o.page, key)) {
          await fig(o.page, key).tap({ timeout: 5000 });
          got[key] = await panelFit(o.page);
        }
        await closeTip(o.page);
      }
      const good = m => m && m.pinned && m.heads.includes('Month') && m.heads.includes('Counted by') && m.onScreen && !m.cut.length;
      ok(`${width} px phone: a tap on Completed's and In Progress's 2026 Jobs totals opens breakdowns, with Month and Counted by `
        + 'columns, whose every cell is inside the panel, the panel on the screen',
        chose && Object.values(got).every(good),
        Object.entries(got).map(([k, m]) => `${k}: ${!m ? 'no breakdown' : `${m.heads.join('/')}, panel ${m.box.join('-')} on screen `
          + `${m.screen.join('-')}${m.onScreen ? '' : ' (off it)'}${m.cut.length ? `, outside it: ${m.cut.slice(0, 3).join(', ')}` : ''}`}`)
          .join(' | '));
      errors.push(...o.errors);
    } finally {
      await ctx.close();
    }
  }
  ok('  with no page errors (control)', !errors.length, errors.join(' | '));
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
  const tvBad = viewProblems(tv, V_Q1_2026, 'Q1 2026');
  ok('  nor Paving\'s Turf\'s: with Paving on December 2025, Turf opens on Q1 2026 still',
    setPaving && tv.pickers.year === '2026' && tv.pickers.part === 'Q1' && !tvBad.length,
    `Paving set: ${setPaving}, Turf: ${JSON.stringify(tv.pickers)}; ${await kept(turf.page)} ${tvBad.slice(0, 2).join(' | ')}`);
  errors.push(...turf.errors);
  await turf.page.close();

  paving = await openPage(ctx, pavingCfg);
  const pv2 = await readView(paving.page);
  const pv2Bad = viewProblems(pv2, V_DEC_2025, 'December 2025');
  ok('  and Paving opens on its own December 2025',
    setPaving && pv2.pickers.year === '2025' && pv2.pickers.part === '12' && !pv2Bad.length,
    `${JSON.stringify(pv2.pickers)} ${pv2Bad.slice(0, 2).join(' | ')}`);
  errors.push(...paving.errors);
  ok('  with no page errors (control)', !errors.length, errors.join(' | '));
  await ctx.close();
}

(async () => {
  const browser = await chromium.launch(fs.existsSync(CHROME) ? { executablePath: CHROME } : {});
  try {
    for (const cfg of PAGES) {
      await run(browser, cfg);
      await olderRows(browser, cfg);
      await typeAhead(browser, cfg);
      await openList(browser, cfg);
      await pollReload(browser, cfg);
      await draftNote(browser, cfg);
      await phone(browser, cfg);
    }
    await perPage(browser);
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
