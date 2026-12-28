#!/usr/bin/env node
'use strict';
/**
 * Tests for the Home tab summary strip.
 *
 * Run: node scripts/test-home-metrics.js
 *
 * Eight figures, and which jobs each one describes is the whole point:
 *
 *   Active Projects, Total Contract Value, Awarded Backlog, Total Bid Budget
 *   and Total Projected Profit describe the live BOOK — jobs IN PROGRESS plus
 *   jobs AWARDED and not yet started. Bidding, On Hold and finished work are
 *   out. This is what the company is committed to: the work under way and the
 *   work in front of it.
 *
 *   Total Actual Spend and Total Variance describe jobs that are IN PROGRESS
 *   alone. An awarded job carries a budget it has spent nothing against, so
 *   folding it in would report the company further under budget every time it
 *   won a job — these two exist to watch live work burn its budget.
 *
 *   Total GP Earned to Date describes EVERY job with a contract and spend,
 *   whatever its status. Each job earns its contract in proportion to the
 *   work in place (cost to date over projected cost), so the figure means the
 *   same thing on a live job as on a finished one. It covered completed jobs
 *   only while it was contract minus cost-to-date — that set the whole
 *   contract against part of the cost, and over live work would have posted
 *   most of every contract as profit before the work was built.
 *
 * The last block checks the two figures that have left the strip: the weekly
 * daily-entry count, dropped, and the pending-PO count, which moved to the
 * Purchase Orders tab and is exercised there.
 *
 * The aggregation is lifted out of renderHomeTab() and run over fixtures, so
 * these check the arithmetic rather than the markup around it.
 *
 * Turf (tracker.html) and Paving (paving.html) no longer carry that strip.
 * Their Home tab splits every won job into three stages — Completed, In
 * Progress, Awarded — each with its own totals and the same figures year by
 * year. The rules above carry over stage by stage: spend and variance are
 * shown for live and finished work but never for awarded work, and the old
 * book figures are the In Progress and Awarded sections added together. The
 * second block checks those sections, and the year each job counts under,
 * and the money0 their whole dollars are drawn with: rounded before its sign
 * is read, so -$0.30 of returns is $0, not -$0.
 *
 * Those sections can be narrowed to one year, then to a quarter or a month of
 * it, from two pickers on their heading. The block at the end checks the
 * helpers that do it, lifted from both pages, which must carry them word for
 * word. A job is in a period when its stage happened in it, and it counts
 * whole, as it does in its year: the year _homeJobYear reads, and the month of
 * the stage's own kind of date — a finish (Projected Completion, last daily
 * entry) for Completed, a start (Start Date, first daily entry) for In
 * Progress and Awarded. Read by the other kind's month, a job in progress
 * went under the month it is due to finish. A daily entry stands for the
 * stage's date only where the job has no date of either kind, and for a job
 * in progress counted by its Projected Completion, whose first entry in that
 * year is when the work began (_homeJobYear's own). For In Progress that is
 * its first entry of work: a material delivery logged ahead of the crew
 * (_homeDeliveryRow: material, and no labor or equipment hours) is passed
 * over, unless the job has nothing else, and where one was, the date read is
 * named for what it is, the job's "first daily entry of work" — on the
 * breakdown's Counted by, its "month from its …" line and Set years' panel —
 * which HOME_OWN_DATES counts as In Progress's own. A daily entry stands for
 * nothing else: a completed job counted by its Start Date has no month, since its
 * last entry may be a warranty visit, a punch list or the day history was
 * keyed in, and neither has an awarded job counted by its Projected
 * Completion, whose entries are logged ahead of a start still to come. A job
 * filed under a year by hand with Set years keeps the month of its stage's
 * own date on the job — a completed job's Projected Completion, another's
 * Start Date, never a daily entry — where that falls in the year, and has
 * none otherwise; nor has one whose date has a month that is not 01-12 (a
 * day-first entry read month-first, where a month 25 once dropped the job
 * from its year). A job's first and last
 * entries are read among those whose month can be read; one whose month
 * cannot be read is taken only for a year no other entry reaches, so the
 * year a job counts under never moves for it. A whole year shows the jobs
 * with no month in a "month not set" row; a quarter or a month leaves them
 * out and counts them for the note, by why (_homeNoMonthWhy): filed by hand,
 * no date of their own kind in the year that gives a month, or a month that
 * cannot be read. The period's figures are the year aggregation's own job
 * records added up again, so over every year they must be the year figures
 * exactly, and a year's months, its quarters and its months must add up to
 * that year. A job with no date at all is only in the every-year view. A
 * change of period adds the stages up again from the jobs as they are then,
 * so rows that land after the tab is drawn reach the stage cards.
 *
 * Cost Booked, the card under the stages, follows the same pickers and counts
 * money where it was spent: every daily entry, on any job, in the period its
 * own date falls in, split by the stage the job is in now (Other for bidding,
 * on hold or no status). Its checks run its helper over entries costed by a
 * stub, so every figure must come through the entry's cost, and a job's whole
 * is added entry by entry, as its Actual Cost on the stage cards is, so the
 * two round to the same dollar. An entry whose date cannot be read is in a
 * "No date" row of the every-year view and in no period, and a period counts
 * it for its note. A quarter or a month counts apart the chosen year's entries
 * with no month (25/3/2026 read as month 25), which a whole year shows under
 * "month not set". History keyed in late is the exception to entry dates: a
 * completed job the office has filed under a year with Set years, whose every
 * dated entry falls after that year, counts its entries — those with no date
 * that can be read among them — in that year, with no month, as the Completed
 * card counts the job. Only a year set by hand moves money: a completed job
 * counted by its Projected Completion whose every entry is dated after it may
 * be a job pushed to a later season whose date was never moved, so its
 * entries keep their dates, and Cost Booked names it where they count in
 * another row than the one Completed has it finish in — a later year, every
 * year; another month, by month (afterIn) — and, for those dated after it,
 * in the period it finished in (afterOut). In the row it finished in they say
 * no more than Completed does: a job finished 04/24 and worked 04/27, after
 * rain. Neither is decided before the job's daily rows older than 90 days are
 * in hand (_drHistoryIn): a job waits (_drHistoryWaiting) from the read of its
 * last 90 days until a backfill has read every page of the rest (drGetEvery,
 * which throws on a page it cannot read, so a failed read is not taken for no
 * older rows). A recovery pass does not make a job whose history a backfill
 * brought (_drHistoryLanded) wait again, a reload's job whose replaced object
 * was in hand with every row within those 90 days is in hand at once — where
 * the reload's own 90-day read worked: one that failed is no job's history —
 * this browser's copy drawn at boot waits, and a job made on the page never
 * does.
 * A period counts the late entries it leaves out, those counted in its year
 * (lateOut) and those dated in it that count in another (lateAway, and row by
 * row awayBy, each with the years the jobs are filed under, the years the
 * entries are dated in and the jobs' names, one a job, which the note and the
 * breakdown's "Left out" name, a name two jobs share once, with how many:
 * cbAway), and the entries it holds dated after today, each for its note. The
 * jobs afterIn and afterOut name carry their id, most cost first; the note
 * names afterIn's in two kinds, each its own sentence, the kind with more
 * cost first — those whose every entry falls after the year they finished,
 * which Set years can file there, and the rest — and tells the office the
 * remedy that fits the jobs named, told apart by id, naming the job where it
 * is the one of its kind among several: the one Set years can file, the one
 * whose entries need their dates — but not a job whose name another job the
 * note names shares, which would tell neither apart ("a job …", "the
 * other"). For one who may edit jobs its "Set years" opens the panel on the
 * year those jobs finished in, "Move ticked jobs to" on it too
 * (openHomeYears' bulk), or, where they finished in several, on no year:
 * "Choose a year…", Move waiting until one (or From dates) is picked
 * (_homeYearsBulkPick, which sets Move where it stands), and _homeYearsBulk
 * moving nothing on it. Set years leaves a job already set so as it was —
 * not saved, not marked moved — and its status says so beside the jobs
 * moved, over the same span: hy.same is a Set, as hy.moved is, from the
 * panel's opening until a change of filter clears both; a job moved is never
 * in it, so a job moved and moved again to the same year reads "1 job moved
 * — saved".
 *
 * New data — the older rows landing, a poll's reload, a boot read tried
 * again, boot's last draw — reaches the tab through _homeRedrawData, which
 * draws it anew (renderHomeTab). With a period picker in use that shows the
 * period drawn, the tab is written around the pickers (_homeWriteAround):
 * they stay where they stand, so the focus, an open list and the letters
 * typed to find a year survive; the year options are brought up to date where
 * they stand (syncYearOptions) unless the list is open, and a pinned breakdown
 * follows its figure, scrolled where it was read to. Otherwise the tab is
 * written whole and the new picker takes the focus. A change of period fired
 * while the tab is written is nobody's choice (_homeWriting), and an unsent
 * deadline note is carried across the write. These run the pages' own code
 * over stand-ins for what it calls, in jsdom where it needs a document (those
 * checks are skipped, and say so, where jsdom is not installed). The year
 * options held back while the list is open are written once it closes
 * (_homeYearOptsLater, a 250 ms watch, run on a stand-in clock), keeping the
 * year the list shows where it is still an option. Scrolled past the top of
 * the stage cards — past the top of what the reader can see: the bottom of
 * the sticky header and tab bar, or, on a phone showing part of a wider
 * page, the screen's own top (visualViewport.offsetTop) — a draw keeps the
 * card the reader is on where it stands: the first card whose bottom is
 * below that line, by its top, or, every card being above it, the last
 * card's bottom, read before the write; the window is scrolled by its
 * change after it (_homeScrollKeep), before a pinned breakdown is found
 * again. Where it stands is read on the screen — less visualViewport.offsetTop,
 * read again after the write — since the browser's clamp of the scroll to a
 * page written shorter under a reader near its foot moves a phone's screen
 * down the window, a move the keep took for the card's own. However the draw
 * moved the window — the keep, or the browser pulling it up to the foot of a
 * page written shorter, which may keep the card in place by itself — where
 * it landed is marked once the keep has run (_homeScrollMark, against the
 * scroll read before the draw); the scroll listener lets that one scroll
 * pass, and a reader's still closes the breakdown. A draw that did not move
 * the window marks nothing. The deadlines are carried across the write as last
 * shown (#deadline-posts), "Loading…" only on the tab's first draw: put in
 * their place, it shortened the page under a reader at its foot, and the
 * browser's clamp of the scroll undid the keep.
 *
 * A backfill that fails is tried again (_loadAndMigrateDailyRows): 2 s after
 * the first try, then 5 s, 15 s, 30 s, 1, 2 and 5 minutes, and every 5
 * minutes after, while it is the newest read of the rows, the session goes on
 * and some job it marked still waits — never on the report robot's page, nor
 * for this browser's copy once the server's jobs have loaded. Meanwhile
 * _drBackfillFailed holds. A read whose own 90-day read failed sets
 * _drRecentFailed as it starts, where a job it marks waiting has had no read
 * of its last 90 days that worked (_drRecentIn: every job in projectsList
 * once such a read has): a recovery pass over the same jobs whose 90-day
 * read fails says nothing of their recent entries, which they keep. While
 * either flag holds (loadLeft), a line over the cards (loadNoteHTML, the
 * first thing in the stack, in the tab's draw and in a change of period's)
 * says the entries could not be loaded yet — at once where the 90-day read
 * failed, not after the backfill's first try failed too — for the jobs still
 * waiting: by name, sorted, a name two jobs share once with how many, where
 * they are three names or fewer and not the whole list, else by the count of
 * jobs; so the costs and margins leave them out, and a completed job filed
 * with Set years whose entries in hand are all dated after its year counts
 * them on their own dates "for now" (none for a job with no
 * dated entry in hand, or one in or before its year) — named where it is
 * the one, but "a job filed under 2023" where another job still waiting
 * shares its name; "Daily entries" where _drRecentFailed holds, "more than
 * 90 days old" otherwise. Cost Booked's note starts by pointing to that
 * line, and its every-year empty state reads "No daily entries loaded
 * yet."; the Activity Log's, with no entry to list, says they could not be
 * read — "they" where the 90-day read failed, "those more than 90 days old"
 * otherwise, not "No daily entries yet." in a quiet season. A job list read
 * from storage carries no mark of its rows read whole (_drFullLoaded, the PO
 * syncs'): _projBlob leaves it out of the job record saved, and every load
 * point and recovery push takes it off. The try that works
 * merges what it read, however many rows that is, lands the jobs, clears
 * both flags and redraws; a try again that finds every job it waited for
 * landed meanwhile clears them without a read, and so does a job's own
 * Reload that lands the last job waiting. _drBackfillDone still settles with
 * the first try, which the report robot waits on. A job's own Reload in Daily
 * Tracking that reads all its rows (no hasMore) lands that job. A read of the
 * rows that fails is told from one that found none (drGetAll's failed, for a
 * paginated caller), and a reload whose 90-day read failed carries no job in
 * hand. The loader runs over a stand-in clock.
 *
 * Every page's backfill is also run over more daily rows than one read of
 * them gives (10,000 a page, api/daily-rows' limit), paged as the server
 * pages them: every page must reach the jobs, and a page that cannot be read
 * must leave every job waiting, the backfill to be tried again — not be taken
 * for the whole history. Kiewit (kiewit-pinetree.html) keeps the eight-figure
 * strip, but its figures, job cards and reports are added up from the same
 * rows, and its backfill read one page (drGetAll): a job past the first
 * 10,000 rows showed too little actual cost, every job marked read whole
 * (_drFullLoaded) all the same, and a read that failed was taken for no older
 * rows. Its row loader, drGetEvery and what feeds them must now be Turf's and
 * Paving's word for word, but for the key its jobs are kept under, and the
 * checks above run on it as on theirs; its line over the strip and its
 * Activity Log say what theirs do while a read has failed.
 *
 * Each of these checks fails on a page without the helper it runs rather
 * than stopping the run, and each helper is lifted on its own, so a page that
 * lacks one fails only the checks that use it.
 */

const fs   = require('fs');
const path = require('path');
// The checks that need a document (the tab written around a period picker in
// use) run in jsdom; without it they are skipped, and say so.
let JSDOM = null;
try { ({ JSDOM } = require('jsdom')); } catch (e) { /* not installed: those checks are skipped */ }

const FILES = ['tracker.html', 'paving.html', 'kiewit-pinetree.html'];
// Kiewit still opens on the eight-figure strip; Turf and Paving break the
// same figures out by stage and year.
const STRIP_FILES = ['kiewit-pinetree.html'];
const STAGE_FILES = ['tracker.html', 'paving.html'];

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + detail : ''}`); }
}
const near = (a, b) => Math.abs(a - b) < 0.01;

function extractFunction(src, name) {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`${name} not found`);
  let depth = 0;
  for (let j = src.indexOf('{', start); j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}' && --depth === 0) return src.slice(start, j + 1);
  }
  throw new Error(`${name} is not closed`);
}
// A helper an older page lacks, lifted where the page has it: the delivery
// rule (_homeDeliveryRow) is read by _homeJobYear on a page that has it, and
// by nothing on one that does not.
const optionalFunction = (src, name) => (src.includes(`function ${name}(`) ? extractFunction(src, name) : '');
// A function as the page declares it, `async` included: extractFunction takes
// it from the word function on, which is all a comparison of two pages needs.
const declaredFunction = (src, name) => `${src.includes(`async function ${name}(`) ? 'async ' : ''}${extractFunction(src, name)}`;

// paving.html routes every contract read through projectContract(), which
// folds in contract change orders; the other division files still inline the
// fallback chain. Pull the real helpers in where they exist so this exercises
// production code either way.
const CONTRACT_HELPERS = ['contractCOs', 'contractCOTotal', 'originalContract', 'revisedContract', 'projectContract'];
function contractHelperCode(src) {
  // What a job billed (_invTotal, _invByYear), read by the stages' Invoiced:
  // the page's invoice helpers, where it has them.
  const a = src.indexOf('/* ── Invoices: what a job billed, and when'), b = src.indexOf('function _invTotalText(');
  const inv = a >= 0 && b > a ? src.slice(a, b) + '\n' : '';
  if (!src.includes('function projectContract(')) {
    return inv + `function projectContract(p) { return parseFloat(p['revised-amount']) || parseFloat(p['contract-amount']) || parseFloat(p['contract-value']) || 0; }`;
  }
  return inv + CONTRACT_HELPERS.map(n => extractFunction(src, n)).join('\n');
}

// The strip's aggregation lives inside renderHomeTab, between the totals
// declaration and the derived percentages. Lift that span and run it.
function aggregate(file, projects) {
  const src  = fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');
  const home = extractFunction(src, 'renderHomeTab');
  const from = home.indexOf('  let ipCount = 0');
  // Stops before getAllDailyRows() and the PO counts, which are unrelated to
  // the money figures and would need stubbing for nothing.
  const to   = home.indexOf('  const allDaily');
  if (from < 0 || to < 0) throw new Error(`aggregation block not found in ${file}`);
  const block = home.slice(from, to);

  // Counts projections per job: projecting is the expensive part of the loop.
  const projCalls = {};
  const out = new Function('projectsList', 'dailyRowCost', 'projIsDone', 'projectedCostForProject', 'fmt',
    `${contractHelperCode(src)}
     ${extractFunction(src, 'gpEarnedToDate')}
     ${block}
     return { ipCount, ipContract, ipBid, ipActual, ipProfit, ipProfitBase,
              awCount, awContract, awBid, awProfit, awProfitBase,
              bookCount, bookContract, bookBid, bookProfit, bookProfitBase,
              gpEarned, gpCount, gpDone, ipVariance, ipPct };`
  )(
    projects,
    r => r.cost || 0,
    p => ['complete', 'closed'].includes((p && p['status'] || '').toLowerCase()),
    p => { projCalls[p.id] = (projCalls[p.id] || 0) + 1; return p._projected; },
    (n, d = 2) => Number(n).toFixed(d),
  );
  return { ...out, projCalls };
}

// _projected is supplied directly so these tests check the strip's arithmetic,
// not the projection engine, which test-projected-cost.js already covers.
const job = (o) => ({
  id: o.id, 'project-name': o.name, status: o.status, 'contract-amount': o.contract,
  bidItems: [{ quantity: 1, unit_cost: o.bid }],
  dailyRows: [{ cost: o.actual }],
  _projected: o.projected === undefined ? o.bid : o.projected,
});

const JOBS = [
  // In progress — these drive the first six figures.
  job({ id: 'a', name: 'Live A', status: 'In Progress', contract: 500000, bid: 400000, actual: 150000, projected: 420000 }),
  job({ id: 'b', name: 'Live B', status: 'In Progress', contract: 300000, bid: 250000, actual: 100000, projected: 240000 }),
  // In progress with no contract: costs count, profit cannot.
  job({ id: 'c', name: 'Live Unpriced', status: 'In Progress', contract: 0, bid: 90000, actual: 20000, projected: 90000 }),
  // Completed — counted in GP Earned to Date, at contract minus final cost.
  job({ id: 'd', name: 'Done A', status: 'Complete', contract: 200000, bid: 180000, actual: 170000, projected: 170000 }),
  job({ id: 'e', name: 'Done B', status: 'Complete', contract: 100000, bid: 95000, actual: 110000, projected: 110000 }),
  // Awarded — the future half of the book. Its 5,555 of spend is deliberate:
  // a job that has started charging should have been moved to In Progress, and
  // the burn figures must not quietly absorb it while its status says otherwise.
  job({ id: 'g', name: 'Awarded',  status: 'Awarded',  contract: 777777, bid: 666666, actual: 5555, projected: 666666 }),
  // Awarded with no contract: its budget counts, its margin cannot.
  job({ id: 'i', name: 'Awarded Unpriced', status: 'Awarded', contract: 0, bid: 50000, actual: 0, projected: 50000 }),
  // Neither live, awarded nor complete — out of every figure but GP Earned to
  // Date, which is earned on the work in place whatever the status says.
  job({ id: 'f', name: 'Bidding',  status: 'Bidding',  contract: 999999, bid: 888888, actual: 7777, projected: 888888 }),
  job({ id: 'h', name: 'On Hold',  status: 'On Hold',  contract: 555555, bid: 444444, actual: 3333, projected: 444444 }),
];

// Named lookups — the fixtures above are re-ordered as the strip grows, and the
// "nothing to report" cases below must not silently start testing another job.
const byId = id => JOBS.find(j => j.id === id);

for (const file of STRIP_FILES) {
  console.log(`\n══════════ ${file} ══════════`);
  const m = aggregate(file, JOBS);

  console.log('\n[the in-progress half of the book]');
  assert('counts the in-progress jobs', m.ipCount === 3, `got ${m.ipCount}`);
  assert('  Bidding and On Hold are in neither half', m.ipCount + m.awCount === 5,
    `got ${m.ipCount} + ${m.awCount}`);
  assert('sums in-progress contracts', near(m.ipContract, 800000), `got ${m.ipContract}`);
  assert('sums in-progress bids', near(m.ipBid, 740000), `got ${m.ipBid}`);

  console.log('\n[the awarded half — work won and not started]');
  assert('counts the awarded jobs', m.awCount === 2, `got ${m.awCount}`);
  assert('sums awarded contracts — the backlog figure',
    near(m.awContract, 777777), `got ${m.awContract}`);
  assert('  an awarded job with no contract adds nothing to it',
    !near(m.awContract, 777777 + 50000));
  assert('sums awarded bids', near(m.awBid, 716666), `got ${m.awBid}`);
  assert('  including the one with no contract, which still has a budget',
    m.awBid > m.awContract - 111111);

  console.log('\n[Active Projects, Contract Value and Bid Budget cover both halves]');
  assert('Active Projects counts in progress plus awarded',
    m.bookCount === 5, `got ${m.bookCount}`);
  assert('  which is more than the in-progress count alone', m.bookCount > m.ipCount);
  assert('Total Contract Value sums both halves',
    near(m.bookContract, 1577777), `got ${m.bookContract}`);
  assert('Total Bid Budget sums both halves',
    near(m.bookBid, 1456666), `got ${m.bookBid}`);

  console.log('\n[Actual Spend and Variance stay on live work]');
  assert('Total Actual Spend sums in-progress spend only',
    near(m.ipActual, 270000), `got ${m.ipActual}`);
  assert('  spend booked against an awarded job is not swept in',
    !near(m.ipActual, 270000 + 5555));
  assert('Total Variance is in-progress bid budget minus in-progress spend',
    near(m.ipVariance, 470000), `got ${m.ipVariance}`);
  assert('  and reads positive while under budget', m.ipVariance > 0);
  // The whole reason the two halves are kept apart: 716,666 of untouched
  // awarded budget would land here as money saved on work nobody has started.
  assert('  winning work does not make the company look further under budget',
    !near(m.ipVariance, 470000 + 716666));
  assert('  and the spend percentage is measured against the live budget',
    near(m.ipPct, 270000 / 740000 * 100), `got ${m.ipPct}`);

  console.log('\n[Total Projected Profit]');
  // In progress: (500,000 − 420,000) + (300,000 − 240,000). Awarded: 777,777 −
  // 666,666, the margin the job was bid at. Neither unpriced job contributes:
  // no contract means no revenue to subtract its cost from.
  assert('sums contract minus projected across in-progress jobs',
    near(m.ipProfit, 140000), `got ${m.ipProfit}`);
  assert('  a job with no contract does not drag it down',
    m.ipProfit > 0 && !near(m.ipProfit, 140000 - 90000));
  assert('  and its percentage base is only the jobs that contributed',
    near(m.ipProfitBase, 800000), `got ${m.ipProfitBase}`);
  assert('adds the margin awarded work was bid at',
    near(m.awProfit, 111111), `got ${m.awProfit}`);
  assert('  an awarded job with no contract does not drag it down either',
    !near(m.awProfit, 111111 - 50000));
  assert('  and its base is only the awarded jobs that contributed',
    near(m.awProfitBase, 777777), `got ${m.awProfitBase}`);
  assert('and the headline figure is both halves together',
    near(m.bookProfit, 251111), `got ${m.bookProfit}`);
  assert('  over a margin base of both halves together',
    near(m.bookProfitBase, 1577777), `got ${m.bookProfitBase}`);

  console.log('\n[Total GP Earned to Date covers the work in place]');
  // Each job earns contract × (actual ÷ projected), less actual:
  //   Live A   500,000 × 150/420 − 150,000      =  28,571.43
  //   Live B   300,000 × 100/240 − 100,000      =  25,000.00
  //   Done A   200,000 − 170,000                =  30,000.00
  //   Done B   100,000 − 110,000                = −10,000.00
  //   Awarded  777,777 × 5,555/666,666 − 5,555  =     925.83
  //   Bidding  999,999 × 7,777/888,888 − 7,777  =     972.12
  //   On Hold  555,555 × 3,333/444,444 − 3,333  =     833.25
  // The two jobs with no contract earn nothing, and the awarded one with no
  // spend has earned nothing yet.
  assert('sums the gross profit each job has earned so far',
    near(m.gpEarned, 76302.64), `got ${m.gpEarned}`);
  assert('  a live job earns its share, not contract minus spend',
    !near(m.gpEarned, 76302.64 - 28571.43 + (500000 - 150000)));
  assert('  a completed job that lost money pulls it down', m.gpEarned < 76302.64 + 10000);
  assert('  it counts the jobs behind it', m.gpCount === 7, `got ${m.gpCount}`);
  assert('  and how many of those are finished', m.gpDone === 2, `got ${m.gpDone}`);
  assert('each job is projected at most once, however many figures read it',
    Object.values(m.projCalls).every(n => n === 1), JSON.stringify(m.projCalls));
  assert('  and a job with no contract, which no figure here can read, is never projected',
    !m.projCalls.c && !m.projCalls.i, JSON.stringify(m.projCalls));

  console.log('\n[nothing to report]');
  const empty = aggregate(file, []);
  assert('no projects gives zeroes, not NaN',
    empty.ipCount === 0 && empty.ipContract === 0 && empty.ipVariance === 0
    && empty.gpEarned === 0 && empty.gpCount === 0 && empty.ipPct === 0);
  assert('  and the awarded and book totals come back zero too',
    empty.awCount === 0 && empty.awContract === 0 && empty.awBid === 0
    && empty.bookCount === 0 && empty.bookContract === 0 && empty.bookProfit === 0
    && empty.bookProfitBase === 0);
  const noneLive = aggregate(file, [byId('d'), byId('f')]);
  assert('with nothing in progress the live figures are zero',
    noneLive.ipCount === 0 && noneLive.ipBid === 0 && noneLive.ipProfit === 0);
  assert('  while work already in place still reports what it earned',
    near(noneLive.gpEarned, 30000 + 972.12) && noneLive.gpDone === 1, `got ${noneLive.gpEarned}`);
  // A division between jobs — everything won, nothing started — still has a
  // book worth reporting, and no live work to measure a burn against.
  const awaitingStart = aggregate(file, [byId('g'), byId('i')]);
  assert('with only awarded work the book still reports it',
    awaitingStart.bookCount === 2 && near(awaitingStart.bookContract, 777777)
    && near(awaitingStart.bookBid, 716666) && near(awaitingStart.bookProfit, 111111),
    `got ${awaitingStart.bookCount} / ${awaitingStart.bookContract} / ${awaitingStart.bookBid}`);
  assert('  while the burn figures stay flat rather than inventing a variance',
    awaitingStart.ipActual === 0 && awaitingStart.ipVariance === 0
    && awaitingStart.ipPct === 0);
}

// ── Turf and Paving: jobs by stage and year ─────────────────────────────────
// The same lift-and-run, over the stage aggregation that replaced the strip's.
// It hands back, besides the totals, the money0 the block draws whole dollars
// with (over the page's own fmt, so it reads "$1,029" as the cards do), and
// restage: the block's addUpStages, which a change of period runs again over
// the jobs as they are then, or null on a page that adds them up once.
function aggregateStages(file, projects) {
  const src  = fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');
  const home = extractFunction(src, 'renderHomeTab');
  const from = home.indexOf('  const homeStageOf');
  const to   = home.indexOf('  const allDaily');
  if (from < 0 || to < 0) throw new Error(`stage aggregation block not found in ${file}`);
  const projCalls = {};
  const pageFmt = new Function(`${extractFunction(src, 'fmt')}\n     return fmt;`)();
  const out = new Function('projectsList', 'dailyRowCost', 'projIsDone', 'projectedCostForProject', 'fmt',
    `${contractHelperCode(src)}
     ${extractFunction(src, 'gpEarnedToDate')}
     ${extractFunction(src, '_dailySortDate')}
     ${optionalFunction(src, '_homeDeliveryRow')}
     ${extractFunction(src, '_homeJobYear')}
     ${extractFunction(src, '_homeStageOf')}
     ${optionalDecl(src, '_drHistoryWaiting')}
     ${optionalFunction(src, '_drHistoryIn')}
     ${optionalFunction(src, '_homeAllAfter')}
     ${optionalFunction(src, '_homeLateYear')}
     ${optionalFunction(src, '_homeContractYears')}
     ${home.slice(from, to)}
     const restage = typeof addUpStages === 'function' ? () => { addUpStages(); return { stageTotals, stageYears }; } : null;
     return { stageTotals, stageYears, money0: typeof money0 === 'function' ? money0 : null, restage };`
  )(
    projects,
    r => r.cost || 0,
    p => ['complete', 'closed'].includes((p && p['status'] || '').toLowerCase()),
    p => { projCalls[p.id] = (projCalls[p.id] || 0) + 1; return p._projected; },
    pageFmt,
  );
  return { ...out, projCalls };
}

function jobYear(file) {
  const src = fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');
  return new Function(`${extractFunction(src, '_dailySortDate')}
    ${optionalFunction(src, '_homeDeliveryRow')}
    ${extractFunction(src, '_homeJobYear')}
    return _homeJobYear;`)();
}

// The stage cards' money as they draw it: the table's cells (CELL), each
// stage's tiles (STAGES) and the breakdown's whole dollars ($0), lifted from
// renderHomeTab and run over the block's money0 and the page's fmt, with the
// colours and sub-lines around them stubbed.
function stageMoney(file) {
  const src  = fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');
  const home = extractFunction(src, 'renderHomeTab');
  const span = (from, end) => {
    const i = home.indexOf(from), j = i < 0 ? -1 : home.indexOf(end, i);
    if (i < 0 || j < 0) throw new Error(`no ${from.trim()} in renderHomeTab`);
    return home.slice(i, j + end.length);
  };
  const dollar = /const \$0\s*=\s*[^;\n]+;/.exec(home);
  if (!dollar) throw new Error('no $0 in renderHomeTab');
  const { money0 } = aggregateStages(file, []);
  const pageFmt = new Function(`${extractFunction(src, 'fmt')}\n     return fmt;`)();
  return new Function('money0', 'fmt', `
    const fmtPct = n => fmt(n, 1) + '%', pctOf = (a, b) => (b ? a / b * 100 : 0), burnClr = () => '';
    const posNeg = () => '', signed = v => money0(v), marginOf = () => 0, marginSub = () => '', billSub = () => '', billedAheadSub = () => '', burnSub = () => '',
          varTile = () => '', varSub = () => '', profitTile = () => '', gpTile = () => '', gpSub = () => '';
    const statusTextColor = () => '', yearsSpan = () => '', plural = (n, w) => n + ' ' + w;
    ${span('const CELL = {', '\n  };')}
    ${span('const STAGES = [', '\n  ];')}
    ${dollar[0]}
    return { CELL, STAGES, $0 };`)(money0, pageFmt);
}

// The strip's fixtures, dated, plus a substantially complete job. Unless the
// fixture says how its cost splits across its days (costs), every daily row
// carries the job's whole cost on its first date; the rest are $0, there only
// to set the span of dates the job was worked.
const dated = (o) => {
  const j = job(o);
  j['start-date'] = o.start || '';
  j['end-date']   = o.end || '';
  if (o.days) j.dailyRows = o.days.map((d, i) => ({ date: d, cost: o.costs ? o.costs[i] : i === 0 ? o.actual : 0 }));
  return j;
};
const STAGED = [
  // In progress: A has no dates on the job, so its first daily entry sets the
  // year; B's Start Date sets it, though its entries run on into 2026; the
  // unpriced one has undated rows only and reads its Start Date.
  dated({ id: 'a', name: 'Live A', status: 'In Progress', contract: 500000, bid: 400000, actual: 150000, projected: 420000,
          days: ['2026-04-02', '2026-06-10'] }),
  dated({ id: 'b', name: 'Live B', status: 'In Progress', contract: 300000, bid: 250000, actual: 100000, projected: 240000,
          start: '2025-09-15', days: ['2025-10-01', '2026-05-01'], costs: [60000, 40000] }),
  dated({ id: 'c', name: 'Live Unpriced', status: 'In Progress', contract: 0, bid: 90000, actual: 20000, projected: 90000,
          start: '2026-05-01' }),
  // Completed: A was imported this year, every entry stamped 2026 by the
  // server, and its Projected Completion says 2025 — which is what counts;
  // B has no dated rows and reads its Projected Completion.
  dated({ id: 'd', name: 'Done A', status: 'Complete', contract: 200000, bid: 180000, actual: 170000, projected: 170000,
          end: '2025-08-30', days: ['2026-03-15', '2026-03-16'] }),
  dated({ id: 'e', name: 'Done B', status: 'Complete', contract: 100000, bid: 95000, actual: 110000, projected: 110000,
          end: '2026-07-01' }),
  // Field work done, last costs still landing: it sits with Completed, at its
  // projected profit.
  dated({ id: 's', name: 'Nearly Done', status: 'Substantially Complete', contract: 400000, bid: 350000, actual: 300000,
          projected: 340000, days: ['2026-06-01', '2026-10-15'] }),
  // Awarded: one scheduled for 2027 (with early spend that must stay out of
  // live burn), one with no dates at all.
  dated({ id: 'g', name: 'Awarded', status: 'Awarded', contract: 777777, bid: 666666, actual: 5555, projected: 666666,
          start: '2027-04-01', end: '2027-09-01' }),
  dated({ id: 'i', name: 'Awarded Unpriced', status: 'Awarded', contract: 0, bid: 50000, actual: 0, projected: 50000 }),
  // In no stage.
  dated({ id: 'f', name: 'Bidding', status: 'Bidding', contract: 999999, bid: 888888, actual: 7777, projected: 888888,
          start: '2026-01-01' }),
  dated({ id: 'h', name: 'On Hold', status: 'On Hold', contract: 555555, bid: 444444, actual: 3333, projected: 444444,
          start: '2026-01-01' }),
];

for (const file of STAGE_FILES) {
  console.log(`\n══════════ ${file} — jobs by stage & year ══════════`);
  const { stageTotals: T, stageYears: Y, projCalls } = aggregateStages(file, STAGED);

  console.log('\n[every won job lands in exactly one stage]');
  assert('three in progress, three completed, two awarded',
    T.ip.jobs === 3 && T.done.jobs === 3 && T.aw.jobs === 2, `got ${T.ip.jobs} / ${T.done.jobs} / ${T.aw.jobs}`);
  assert('  Bidding and On Hold are in none of them',
    !['ip', 'done', 'aw'].some(k => T[k].list.some(j => j.name === 'Bidding' || j.name === 'On Hold')));
  assert('  and are never projected', !projCalls.f && !projCalls.h, JSON.stringify(projCalls));
  assert('Substantially Complete counts with Completed, and is flagged',
    T.done.list.some(j => j.name === 'Nearly Done' && j.subst) && T.done.subst === 1);

  console.log('\n[In Progress carries the live figures]');
  assert('contract', near(T.ip.contract, 800000), `got ${T.ip.contract}`);
  assert('bid budget', near(T.ip.bid, 740000), `got ${T.ip.bid}`);
  assert('actual spend — live work only', near(T.ip.actual, 270000), `got ${T.ip.actual}`);
  assert('  spend booked against an awarded job is not swept in', !near(T.ip.actual, 270000 + 5555));
  assert('projected profit, from the jobs with a contract', near(T.ip.profit, 140000) && near(T.ip.profitBase, 800000),
    `got ${T.ip.profit} over ${T.ip.profitBase}`);
  // Live A 500,000 × 150/420 − 150,000 = 28,571.43; Live B 300,000 × 100/240 − 100,000 = 25,000.
  assert('GP earned to date on the work in place', near(T.ip.gp, 53571.43) && T.ip.gpJobs === 2, `got ${T.ip.gp}`);
  assert('  the unpriced job is counted but carries no contract', T.ip.noContract === 1);

  console.log('\n[Completed carries what the jobs closed at]');
  assert('contract', near(T.done.contract, 700000), `got ${T.done.contract}`);
  assert('bid budget', near(T.done.bid, 625000), `got ${T.done.bid}`);
  assert('actual cost', near(T.done.actual, 580000), `got ${T.done.actual}`);
  // 200,000 − 170,000, plus 100,000 − 110,000, plus 400,000 − 340,000 projected.
  assert('GP: contract less final cost, projected for the substantially complete job',
    near(T.done.profit, 80000), `got ${T.done.profit}`);

  console.log('\n[Awarded carries the backlog]');
  assert('backlog is the awarded contracts', near(T.aw.contract, 777777), `got ${T.aw.contract}`);
  assert('bid budget includes the unpriced job', near(T.aw.bid, 716666), `got ${T.aw.bid}`);
  assert('projected profit is the margin it was bid at', near(T.aw.profit, 111111) && near(T.aw.profitBase, 777777));
  assert('  and nothing on it is counted as earned', T.aw.gp === 0 && T.aw.gpJobs === 0);

  console.log('\n[the old strip figures are the In Progress and Awarded sections added]');
  assert('Total Contract Value', near(T.ip.contract + T.aw.contract, 1577777));
  assert('Total Bid Budget', near(T.ip.bid + T.aw.bid, 1456666));
  assert('Total Projected Profit', near(T.ip.profit + T.aw.profit, 251111));

  console.log('\n[each stage breaks down by year]');
  assert('In Progress: 2026 holds A (its first entry; no dates on the job) and the unpriced job, 2025 holds B (its Start Date)',
    Y.ip['2026']?.jobs === 2 && Y.ip['2025']?.jobs === 1 && Y.ip['2025']?.list[0].name === 'Live B',
    JSON.stringify(Object.keys(Y.ip)));
  assert('Completed: 2025 for A — its Projected Completion outweighs entries stamped 2026 — and 2026 for B and the nearly-done job',
    Y.done['2025']?.list.map(j => j.name).join() === 'Done A' && Y.done['2026']?.jobs === 2,
    JSON.stringify(Object.keys(Y.done)));
  assert('Awarded: 2027 by its Start Date, and a job with no dates under ""',
    Y.aw['2027']?.jobs === 1 && Y.aw['']?.list.map(j => j.name).join() === 'Awarded Unpriced',
    JSON.stringify(Object.keys(Y.aw)));
  for (const k of ['ip', 'done', 'aw']) {
    const sum = f => Object.values(Y[k]).reduce((s, c) => s + c[f], 0);
    assert(`  ${k}: the years add up to the stage totals`,
      ['jobs', 'contract', 'bid', 'actual', 'profit', 'profitBase', 'gp', 'gpJobs', 'subst', 'noContract']
        .every(f => near(sum(f), T[k][f])));
  }
  assert('each job is projected at most once', Object.values(projCalls).every(n => n === 1), JSON.stringify(projCalls));
  assert('  and a job no figure can read — no contract — never is', !projCalls.c && !projCalls.i, JSON.stringify(projCalls));

  // The hover breakdown lists these records, so a figure can only show what
  // it really added up if every bucket's records sum to the bucket.
  console.log('\n[every figure keeps the jobs it was summed from]');
  const FIGS = ['contract', 'bid', 'actual', 'profit', 'profitBase', 'gp', 'gpJobs'];
  for (const k of ['ip', 'done', 'aw']) {
    const buckets = [['all years', T[k]], ...Object.entries(Y[k])];
    assert(`  ${k}: each bucket's job records add up to its figures`,
      buckets.every(([, c]) => c.list.length === c.jobs
        && FIGS.every(f => near(c.list.reduce((s, j) => s + j[f], 0), c[f]))),
      buckets.map(([y, c]) => `${y}: ${c.list.length}/${c.jobs}`).join(', '));
  }
  const rec = id => T.ip.list.concat(T.done.list, T.aw.list).find(j => j.id === id);
  assert('a year row and its stage total share the same record', Y.ip['2025'].list[0] === rec('b'));
  assert('a record says which date put it in its year',
    rec('b').basis.year === '2025' && rec('b').basis.from === 'Start Date' && rec('b').basis.date === '2025-09-15'
    && rec('d').basis.from === 'Projected Completion' && rec('d').basis.date === '2025-08-30'
    && rec('a').basis.from === 'first daily entry' && rec('s').basis.from === 'last daily entry'
    && rec('e').basis.from === 'Projected Completion' && rec('g').basis.from === 'Start Date'
    && rec('i').basis.year === '' && rec('i').basis.from === '', JSON.stringify(rec('b').basis));
  assert('  and how its cost splits across the years its entries are dated in',
    near(rec('b').actualByYear['2025'], 60000) && near(rec('b').actualByYear['2026'], 40000)
    && Object.keys(rec('b').actualByYear).length === 2, JSON.stringify(rec('b').actualByYear));
  assert('  undated entries split out under "", still part of the cost',
    near(rec('c').actualByYear[''], 20000) && near(rec('c').actual, 20000), JSON.stringify(rec('c').actualByYear));
  assert('  the projected cost behind its profit, only where it has a contract',
    near(rec('a').cost, 420000) && rec('c').cost === null && rec('i').cost === null && near(rec('e').cost, 110000));
  // Live A: 150/420 complete, so it has earned 500,000 × 150/420 = 178,571.43.
  assert('  and the earned share behind its GP, only on live work with a contract and spend',
    near(rec('a').earned.pct, 150 / 420) && near(rec('a').earned.earned, 178571.43) && near(rec('a').earned.gp, rec('a').gp)
    && rec('c').earned === null && rec('g').earned === null && rec('d').earned === null);
  const co = aggregateStages(file, [dated({ id: 'co', name: 'With COs', status: 'In Progress', contract: 20000,
    bid: 0, actual: 0, days: ['2026-05-01'] })].map(j => ({ ...j,
    bidItems: [{ quantity: 10, unit_cost: 1000, change_orders: [{ qty_delta: 2 }, { qty_delta: -1 }] }] })));
  assert('  and its bid lines apart from what change orders added',
    near(co.stageTotals.ip.list[0].bidLines, 10000) && near(co.stageTotals.ip.list[0].bid, 11000),
    JSON.stringify({ lines: co.stageTotals.ip.list[0].bidLines, bid: co.stageTotals.ip.list[0].bid }));

  console.log('\n[the year a job counts under]');
  const basisOf = jobYear(file);
  const yr = (p, stage) => basisOf(p, stage).year;
  const rows = (...ds) => ds.map(date => ({ date }));
  assert('Completed reads its Projected Completion over its daily entries',
    yr({ dailyRows: rows('2025-03-01', '2026-01-10'), 'end-date': '2025-12-01' }, 'done') === '2025');
  assert('  then its Start Date, then its last daily entry',
    yr({ 'start-date': '2023-05-01', dailyRows: rows('2026-01-10') }, 'done') === '2023'
    && yr({ dailyRows: rows('2025-03-01', '2026-01-10') }, 'done') === '2026');
  assert('In Progress reads its Start Date over its daily entries',
    yr({ dailyRows: rows('2026-05-01', '2025-10-03'), 'start-date': '2026-04-01' }, 'ip') === '2026');
  assert('  then its Projected Completion, then its first daily entry',
    yr({ 'end-date': '2027-01-01', dailyRows: rows('2026-05-01') }, 'ip') === '2027'
    && yr({ dailyRows: rows('2026-05-01', '2025-10-03') }, 'ip') === '2025');
  assert('Awarded reads its Start Date, then its Projected Completion, then a daily entry',
    yr({ 'start-date': '2027-03-01', 'end-date': '2028-08-01' }, 'aw') === '2027'
    && yr({ 'end-date': '2028-08-01', dailyRows: rows('2026-02-01') }, 'aw') === '2028'
    && yr({ dailyRows: rows('2026-02-01') }, 'aw') === '2026');
  // The office's case: jobs brought in this year, every entry stamped with the
  // day it was saved, and the real year set on the job's own dates.
  assert('entries stamped this year do not outvote the dates on the job',
    yr({ dailyRows: rows('2026-03-15', '2026-03-16'), 'end-date': '2024-10-01', 'start-date': '2024-05-01' }, 'done') === '2024'
    && yr({ dailyRows: rows('2026-03-15'), 'start-date': '2025-04-01' }, 'ip') === '2025');
  assert('an imported M/D/YYYY entry still reads', yr({ dailyRows: rows('10/3/2025') }, 'ip') === '2025');
  assert('a blank daily date is skipped, not read as today',
    yr({ dailyRows: rows('', '2024-06-01') }, 'done') === '2024');
  assert('no dates at all gives ""', yr({}, 'aw') === '' && yr({ dailyRows: rows('') }, 'done') === '');
  const b1 = basisOf({ dailyRows: rows('10/3/2025', '2026-02-01') }, 'ip');
  assert('it names the date it read, in ISO form',
    b1.from === 'first daily entry' && b1.date === '2025-10-03', JSON.stringify(b1));
  const b3 = basisOf({ dailyRows: rows('2026-03-15'), 'start-date': '2025-04-01' }, 'ip');
  assert('  the job\'s own date when it has one', b3.from === 'Start Date' && b3.date === '2025-04-01', JSON.stringify(b3));
  // Set years files a job under a year without touching any of its dates.
  assert('a year set by hand outranks every date',
    yr({ 'home-year': '2024', 'end-date': '2026-01-01', 'start-date': '2025-12-01', dailyRows: rows('2026-05-01') }, 'done') === '2024'
    && yr({ 'home-year': '2025', 'start-date': '2026-04-01' }, 'ip') === '2025');
  const b4 = basisOf({ 'home-year': '2024', 'end-date': '2026-01-01' }, 'done');
  assert('  and says so', b4.from === 'year set by hand' && b4.date === '', JSON.stringify(b4));
  assert('  a blank or malformed one is ignored',
    yr({ 'home-year': '', 'end-date': '2025-03-01' }, 'done') === '2025'
    && yr({ 'home-year': '25', 'end-date': '2025-03-01' }, 'done') === '2025'
    && yr({ 'home-year': 'abcd', 'start-date': '2023-03-01' }, 'ip') === '2023');
  const handSet = aggregateStages(file, [dated({ id: 'hs', name: 'Hand Set', status: 'Complete', contract: 1000,
    bid: 900, actual: 800, projected: 800, end: '2026-02-01', days: ['2026-02-01'] })].map(j => ({ ...j, 'home-year': '2023' })));
  assert('a job filed under a year by hand counts there, whatever its dates say',
    handSet.stageYears.done['2023']?.jobs === 1 && !handSet.stageYears.done['2026']
    && handSet.stageYears.done['2023'].list[0].basis.from === 'year set by hand',
    JSON.stringify(Object.keys(handSet.stageYears.done)));
  const b2 = basisOf({ 'end-date': '2027-08-01' }, 'aw');
  assert('  whichever date that was', b2.from === 'Projected Completion' && b2.date === '2027-08-01', JSON.stringify(b2));

  console.log('\n[nothing to report]');
  const empty = aggregateStages(file, []);
  assert('no projects gives empty stages, not NaN',
    ['ip', 'done', 'aw'].every(k => empty.stageTotals[k].jobs === 0 && empty.stageTotals[k].contract === 0
      && Object.keys(empty.stageYears[k]).length === 0));

  // The cards, Cost Booked's among them, draw money in whole dollars through
  // the block's money0. Read before rounding, the sign of returns that come
  // to less than a dollar was kept on a $0: "-$0".
  console.log('\n[whole dollars: money0]');
  const money0 = empty.money0;
  const dollars = vs => (money0 ? JSON.stringify(vs.map(v => money0(v))) : 'the block has no money0');
  assert('money0 rounds before it reads the sign: -$0.30 of returns, or -$0.49, is $0, not -$0',
    !!money0 && money0(-0.30) === '$0' && money0(-0.49) === '$0' && money0(0) === '$0', dollars([-0.30, -0.49, 0]));
  assert('  (control) a loss that rounds to a dollar keeps its sign: -1.5 is -$2',
    !!money0 && money0(-1.5) === '-$2' && money0(-1028.5) === '-$1,029', dollars([-1.5, -1028.5]));
  assert('  (control) and a cost rounds half up, with its thousands: 1028.5 is $1,029',
    !!money0 && money0(1028.5) === '$1,029' && money0(1028.49) === '$1,028', dollars([1028.5, 1028.49]));

  // The stage cards drew their contract, bid and cost as '$' + fmt(v, 0): a
  // credit of $4,000 read "$-4,000" and -$0.30 "$-0", beside a Cost Booked
  // card that reads "-$4,000" and "$0" for the same money.
  let SM = null, smWhy = '';
  try { SM = stageMoney(file); } catch (e) { smWhy = e.message; }
  const MONEY_F = ['contract', 'invoiced', 'bid', 'actual'];
  const moneyAt = v => ({ jobs: 1, contract: v, bid: v, actual: v, profit: 0, profitBase: 0, gp: 0, gpJobs: 0, invoiced: v, list: [] });
  const moneyTiles = v => (SM ? SM.STAGES.flatMap(st => st.tiles(moneyAt(v)).filter(x => MONEY_F.includes(x.f)).map(x => [`${st.key} ${x.label}`, x.value])) : []);
  assert('the stage tables\' Contract, Invoiced, Bid Budget and Actual cells draw through money0: a credit of $4,000 is -$4,000, not $-4,000, and -$0.30 is $0, not $-0',
    !!SM && MONEY_F.every(k => SM.CELL[k]({ [k]: -4000 }) === '-$4,000' && SM.CELL[k]({ [k]: -0.3 }) === '$0'
      && SM.CELL[k]({ [k]: 1028.5 }) === '$1,029'),
    SM ? JSON.stringify(MONEY_F.map(k => [k, SM.CELL[k]({ [k]: -4000 }), SM.CELL[k]({ [k]: -0.3 })])) : smWhy);
  assert('  so does every stage tile of contract, invoiced, bid budget or cost: Completed\'s four, In Progress\'s four, Awarded\'s backlog, invoiced and bid budget',
    moneyTiles(-4000).length === 11 && moneyTiles(-4000).every(([, v]) => v === '-$4,000')
      && moneyTiles(-0.3).every(([, v]) => v === '$0') && moneyTiles(1028.5).every(([, v]) => v === '$1,029'),
    SM ? JSON.stringify(moneyTiles(-4000).concat(moneyTiles(-0.3))) : smWhy);
  assert('  and the breakdown\'s whole dollars ($0), its jobs\' cells and totals',
    !!SM && SM.$0(-4000) === '-$4,000' && SM.$0(-0.3) === '$0' && SM.$0(1028.5) === '$1,029',
    SM ? JSON.stringify([SM.$0(-4000), SM.$0(-0.3), SM.$0(1028.5)]) : smWhy);
}

// The labels the figures sit under, and the one they replaced.
console.log('\n══════════ labels ══════════');
const LABELS = ['Active Projects', 'Total Contract Value', 'Awarded Backlog', 'Total Bid Budget',
                'Total Actual Spend', 'Total Variance', 'Total Projected Profit', 'Total GP Earned to Date'];

// Which total each card is wired to. The arithmetic tests above prove the
// totals are right; these prove the right one reaches the screen, which is the
// half a rename or a copy-paste breaks silently.
const WIRING = [
  ['Active Projects reads the book count',            '>${bookCount}<'],
  ['Total Contract Value reads the book contract',    '$${fmt(bookContract, 0)}'],
  ['Awarded Backlog reads the awarded contracts',     '$${fmt(awContract, 0)}'],
  ['Total Bid Budget reads the book budget',          '$${fmt(bookBid, 0)}'],
  ['Total Actual Spend still reads in-progress spend', '$${fmt(ipActual, 0)}'],
  ['Total Variance still reads the in-progress variance', '${money0(ipVariance)}'],
  ['Total Projected Profit reads the book profit',    '${money0(bookProfit)}'],
  ['Total GP Earned to Date reads the earned total',  '${money0(gpEarned)}'],
];
// What each Turf / Paving stage shows on its totals strip.
const STAGE_TILES = {
  done: ['Completed Jobs', 'Contract Value', 'Invoiced Revenue', 'Bid Budget', 'Actual Cost', 'Bid to Actual Variance', 'Gross Profit'],
  ip:   ['Jobs In Progress', 'Contract Value', 'Invoiced Revenue', 'Bid Budget', 'Actual Spend', 'Bid to Actual Variance', 'Projected Profit',
         'GP Earned to Date'],
  // Invoiced on Awarded too: a school can pay for a job before its work starts.
  aw:   ['Awarded Jobs', 'Awarded Backlog', 'Invoiced Revenue', 'Bid Budget', 'Projected Profit'],
};
// renderHomeTab's keep of the card the reader is on, as round 9 wrote it.
// Before the write: the top of what the reader can see (seen) — the bottom
// of the sticky header and tab bar, or the screen's own top on a phone
// showing part of a wider page (visualViewport.offsetTop), never above 0 —
// and, where the first card's top is above it, the card held: the first
// whose bottom is below it, by its top, or, every card above it, the last
// by its bottom. After the write: the window scrolled by that edge's change.
// (It read the first card's top, and kept it only where that was above 0:
// under the bars, or above a phone's screen, a card was not kept, and one
// above it growing as older rows landed moved the card being read.)
// Round 10: the card is read at the very top of renderHomeTab, before the
// phone's project cards above the tab are drawn anew, whose change of height
// moved the stage cards too (_homeKeepRead), and put back after the write
// (_homeKeepApply). It was read just before the write (round 9). Since
// 2026-12-01 both read where it stands on the screen, less how far down the
// window the screen is (visualViewport.offsetTop): read in the window, the
// screen moved down it by the browser's clamp of the scroll passed for the
// card's own move, and was cancelled against what the page lost above it.
// Since b7302ba's follow-up (2026-12-01) the window's scroll is read there
// too (scrollWas), and after the keep wherever the draw moved the window is
// marked as the page's own scroll (_homeScrollMark): the keep's scroll, and
// the browser pulling the window up to the foot of a page drawn shorter, as
// the write is laid out. Only the keep's own scroll was marked, so where the
// pull alone kept the card in place (the keep scrolling by nothing), or the
// keep could not follow it down past the new foot, the browser's scroll
// event closed a pinned breakdown.
const KEEP_BEFORE = [
  "  // Read before the phone's project cards above the tab are drawn anew: their",
  '  // change of height moves the stage cards too (_homeKeepRead), and the window',
  '  // where it makes the page shorter under a reader at its foot (_homeScrollMark).',
  '  const keepAt = _homeKeepRead(), scrollWas = window.scrollY;',
  '  if (window.innerWidth <= 768) renderMobileProjCards();',
].join('\n');
const KEEP_WRITE = [
  '  _homeWriting = true;',
  '  try {',
  '    kept = keep && _homeWriteAround(host, homeHTML, pickers);',
  '    if (kept) syncYearOptions();',
  '    else host.innerHTML = homeHTML;',
  '  } finally { _homeWriting = false; }',
].join('\n');
const KEEP_AFTER = '  _homeKeepApply(keepAt);\n  _homeScrollMark(scrollWas);';
const reEsc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

for (const file of FILES) {
  const src  = fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');
  const home = extractFunction(src, 'renderHomeTab');
  console.log(`\n[${file}]`);

  if (STRIP_FILES.includes(file)) {
    for (const l of LABELS) {
      assert(`${l} is on the strip`, src.includes(`<span class="home-metric-label">${l}</span>`));
    }
    for (const [label, wire] of WIRING) {
      assert(`  ${label}`, src.includes(wire), `no card reads ${wire}`);
    }
    // The subtitle carrying the scope is the only thing on screen saying which
    // jobs a figure covers, so a widened figure must not keep the old wording.
    assert('  and the spend subtitle names the budget it is a percentage of',
      src.includes('${fmtPct(ipPct)} of in-progress budget')
      && !src.includes('${fmtPct(ipPct)} of bid budget'));
    assert('  while the variance subtitle says it is live work only',
      src.includes("${ipVariance >= 0 ? 'under' : 'over'} budget · in progress"));
    const cards = (src.match(/<div class="home-metric-item/g) || []).length;
    assert(`  ${cards} cards are on the strip`, cards >= LABELS.length);

    // Scoped to the aggregation loop — the projects table below it projects
    // costs too, legitimately, for its own rows.
    const agg = home.slice(home.indexOf('  let ipCount = 0'), home.indexOf('  const allDaily'));
    // Three figures read a projection now, so it is memoised per job rather
    // than called at each — the behaviour is pinned by projCalls above.
    assert('  the aggregation projects through one memoised call',
      (agg.match(/projectedCostForProject\(/g) || []).length === 1
      && /if \(projContract\) \{ ipProfit \+= projContract - projCost\(\)/.test(agg)
      && /if \(projContract\) \{ awProfit \+= projContract - projCost\(\)/.test(agg)
      && /gpEarnedToDate\(projContract, projActual, projCost\(\)\)/.test(agg),
      `${(agg.match(/projectedCostForProject\(/g) || []).length} calls in the loop`);

    // The strip is a financial summary. A count of the week's daily entries
    // measured how much got typed in, not how the work is going, and it held a
    // card every week nothing was at risk — the two figures shared one slot.
    assert('  At Risk, which shared its card with the weekly count, takes a slot only when it has one',
      /const atRiskHTML = atRiskCt === 0 \? '' :/.test(home)
      && /home-metric-label">At Risk<\/span>/.test(home));

    assert('  Active Projects counts projects whose status is In Progress',
      /if \(\(p\['status'\] \|\| ''\) === 'In Progress'\) \{\s*\n\s*ipCount\+\+;/.test(src));
    // Awarded is its own branch of the same chain, so a job counted there can
    // never also land in the in-progress totals.
    assert('  plus the ones whose status is Awarded, on their own branch',
      /\} else if \(\(p\['status'\] \|\| ''\) === 'Awarded'\) \{/.test(agg)
      && /\n\s*awCount\+\+;/.test(agg));
  } else {
    // Turf and Paving: the single strip is gone, and its figures sit in the
    // stage sections, each drawn on the same shared strip component.
    assert('the eight-figure strip is gone', !src.includes('<div class="home-metric-strip">'));
    for (const l of LABELS.filter(l => l !== 'Awarded Backlog')) {
      assert(`  "${l}" with it`, !home.includes(`>${l}</span>`) && !home.includes(`label: '${l}'`));
    }
    const stageDef = k => {
      const from = home.indexOf(`{ key: '${k}',`);
      const next = ['done', 'ip', 'aw'].map(o => home.indexOf(`{ key: '${o}',`)).filter(i => i > from);
      return from < 0 ? '' : home.slice(from, next.length ? Math.min(...next) : home.indexOf('const tileHTML'));
    };
    for (const [k, labels] of Object.entries(STAGE_TILES)) {
      const def = stageDef(k);
      assert(`${k} totals: ${labels.join(', ')}`, labels.every(l => def.includes(`label: '${l}'`)),
        labels.filter(l => !def.includes(`label: '${l}'`)).join(', '));
    }
    // The strip kept spend and variance off awarded work for a reason that
    // still holds: an untouched budget reads as money saved.
    const aw = stageDef('aw');
    assert('  and Awarded shows no spend, variance or earned GP, by year or in total',
      aw && !/\['(actual|pct|variance|gp)',/.test(aw) && !/label: '(Actual|Variance|GP Earned)/.test(aw));
    assert('each stage draws its totals on the shared strip component',
      home.includes('class="home-metric-strip stage-strip"')
      && home.includes('<span class="home-metric-label">${x.label}</span>'));
    // Every figure names its stage, year and field, which is what the hover
    // breakdown is built from — the totals tiles with '*' for all years.
    // Counted within the stages' own definitions: Cost Booked, drawn after
    // them, has tiles of its own, a Jobs With Entries among them.
    const stageDefs = home.slice(home.indexOf('const STAGES = ['), home.indexOf('const tileHTML'));
    assert('every tile carries the figure its breakdown lists',
      home.includes('data-sb="${st.key}|*|${x.f}"')
      && (stageDefs.match(/\{ f: '(jobs|contract|invoiced|bid|actual|variance|profit|gp)',/g) || []).length === 20,
      `${(stageDefs.match(/\{ f: '(jobs|contract|invoiced|bid|actual|variance|profit|gp)',/g) || []).length} stage tiles`);
    // Cost Booked draws its tiles on the same component as stage 'cost', so
    // each opens the cost breakdown (data-sb="cost|*|f").
    const costCard = home.includes('const costCardHTML') && home.includes('const costTipHTML')
      ? home.slice(home.indexOf('const costCardHTML'), home.indexOf('const costTipHTML')) : '';
    const costTilesMissing = ['total', 'done', 'ip', 'aw', 'other', 'jobs'].filter(f => !costCard.includes(`{ f: '${f}',`));
    assert('  and so does every Cost Booked tile: the cost, its share on each stage and on Other jobs, and the jobs with entries',
      costCard && costTilesMissing.length === 0 && costCard.includes("tiles.map(tileHTML({ key: 'cost' }))"),
      !costCard ? 'no Cost Booked card in renderHomeTab'
        : costTilesMissing.length ? `no tile for ${costTilesMissing.join(', ')}` : "its tiles are not drawn through tileHTML({ key: 'cost' })");
    // The row's own cell shows its label: a year, a month when the sections
    // are narrowed to a year or less, or "No date" (_homePeriodLabel).
    assert('  and so does every cell of every year row, the year included',
      home.includes('<td data-sb="${st.key}|${y}|year">${esc(_homePeriodLabel(y))}</td>')
      && home.includes('<td data-sb="${st.key}|${y}|${k}">${CELL[k](c)}</td>'));
    assert('  the plain-text row tooltip it replaced is gone', !home.includes('stageRowTip'));
    // The tab is written from homeHTML with _homeWriting set (below): around
    // the period pickers in use where it keeps them (_homeWriteAround, the
    // year options then brought up to date where they stand), else whole;
    // then, scrolled past the top of the stage cards, the window is scrolled
    // by the change in the card the reader is on, read before the write
    // (KEEP_BEFORE, above), so it stays where it stood on screen
    // (_homeScrollKeep), and wherever the draw moved the window is marked as
    // the page's own scroll (_homeScrollMark); then the unsent deadline note
    // is put back, then the pinned breakdown found again on the new markup —
    // after the scroll, so it opens where its figure now stands. (Run in
    // jsdom further down.)
    // WRITE_ANY holds the write alone, whatever comes between it and the
    // deadline note.
    const WRITE = new RegExp("\\n  const host = document\\.getElementById\\('home-content'\\);\\n[\\s\\S]*?\\n"
      + reEsc(`${KEEP_WRITE}\n${KEEP_AFTER}\n`) + '  DL_DRAFT\\.forEach\\([^\\n]*\\);\\n  _stageTipAfterRender\\(\\);\\n  loadDeadlines\\(\\);');
    const WRITE_ANY = /\n  const host = document\.getElementById\('home-content'\);\n[\s\S]*?\n  _homeWriting = true;\n  try \{\n    kept = keep && _homeWriteAround\(host, homeHTML, pickers\);\n    if \(kept\) syncYearOptions\(\);\n    else host\.innerHTML = homeHTML;\n  \} finally \{ _homeWriting = false; \}\n(?:[\s\S]*?\n)?  DL_DRAFT\.forEach\([^\n]*\);\n  _stageTipAfterRender\(\);\n  loadDeadlines\(\);/;
    assert('  the breakdown is rebuilt on every draw, and a pinned one follows its figure once the tab is written, around the pickers (_homeWriteAround) or whole (host.innerHTML), and once the card the reader is on is kept where it stood on screen — read before the write against the top of what the reader can see (the bottom of the sticky header and tab bar, or the screen\'s own top: visualViewport.offsetTop), the first card whose bottom is below that by its top, or the last card\'s bottom with every card above it, the window scrolled by its change after the write (_homeScrollKeep) and the draw\'s move of the window marked (_homeScrollMark) — so the breakdown opens where its figure now stands',
      home.includes('_homeStageTipBuild = (key, full) =>') && WRITE.test(home),
      WRITE_ANY.test(home) ? 'renderHomeTab writes the tab, but does not keep the card the reader is on so between the write and _stageTipAfterRender()'
        + (home.includes('const cardTop = cardWas ? cardWas.getBoundingClientRect().top : 0;') ? ': it reads the first card\'s top, kept only where above 0' : '')
        : 'renderHomeTab does not write homeHTML around the pickers or whole, put back the deadline note, then call _stageTipAfterRender() and loadDeadlines()');
    // Writing the tab takes the period pickers away, and a list open on one
    // commits the option it has highlighted as it goes: a change nobody
    // chose. So does writing the year picker's options anew. Each write is
    // made with _homeWriting set, which setHomePeriod ignores calls under
    // (checked on the function itself, below): the tab's, whole or around
    // the pickers, and the year options' (syncYearOptions, alone in writing
    // them), in a change of period's draw (_homePeriodRedraw) as in the tab's,
    // and once a list that was open closes (_homeYearOptsLater, which calls
    // the newest draw's syncYearOptions). That write keeps the year the list
    // shows where it is still an option: one chosen as the list closed is
    // still on its way to setHomePeriod, by the change event.
    const yearsWrite = home.slice(home.indexOf('_homePeriodRedraw = p => {'), home.indexOf('_homeStageTipBuild = (key, full) =>'));
    const syncDef = home.indexOf('const syncYearOptions = () => {') < 0 ? ''
      : home.slice(home.indexOf('const syncYearOptions = () => {'), home.indexOf('\n  };', home.indexOf('const syncYearOptions = () => {')));
    const optsLater = optionalFunction(src, '_homeYearOptsLater');
    assert('  (control) the tab is written with _homeWriting set, whole or around the pickers, so a period list closed by the write commits nothing, and so are the year picker\'s options, written in syncYearOptions alone — in a change of period\'s draw as in the tab\'s, and by the watch on a list held open (_homeYearOptsLater), through the newest draw\'s syncYearOptions — keeping the year the list shows where it is still an option',
      (home.match(/\.innerHTML\s*=\s*homeHTML/g) || []).length === 1 && (home.match(/\bhost\.innerHTML\s*=\s*homeHTML;/g) || []).length === 1
      && /const homeHTML = `\n  <div class="home-wrap">/.test(home) && WRITE_ANY.test(home)
      && /\n\s*const shown = ys\.value;\s*\n\s*ys\.innerHTML = periodYearOptions\(\);\s*\n\s*ys\.value = \[\.\.\.ys\.options\]\.some\(o => o\.value === shown\) \? shown : period\.year;/.test(syncDef)
      && (home.match(/\bys\.innerHTML\s*=/g) || []).length === 1
      && /_homeWriting = true;\s*\n\s*try \{ syncYearOptions\(\); \}\s*\n\s*finally \{ _homeWriting = false; \}/.test(yearsWrite)
      && /\n\s*_homeYearOptsSync = syncYearOptions;\n/.test(home)
      && /_homeWriting = true;\s*\n\s*try \{ _homeYearOptsSync\(\); \}\s*\n\s*finally \{ _homeWriting = false; \}/.test(optsLater)
      && !/\.innerHTML\s*=/.test(optsLater),
      `${(home.match(/\.innerHTML\s*=\s*homeHTML/g) || []).length} writes of homeHTML; syncYearOptions ${syncDef ? 'is' : 'is not'} defined${/const shown = ys\.value;/.test(syncDef) ? '' : ', and does not keep the year shown'}; the change of period's draw ${/try \{ syncYearOptions\(\); \}/.test(yearsWrite) ? 'brings the year options up to date through it' : 'does not bring the year options up to date through syncYearOptions'}; `
        + (optsLater ? `_homeYearOptsLater ${/try \{ _homeYearOptsSync\(\); \}/.test(optsLater) ? 'writes through _homeYearOptsSync' : 'does not write through _homeYearOptsSync with _homeWriting set'}` : 'the page has no _homeYearOptsLater'));
    // A redraw for new data used to wipe a deadline note being written: its
    // words, its date and the job picked for it.
    assert('  an unsent deadline note — its words, its date and its job — is read before the write and put back after it',
      /const DL_DRAFT = \['dl-input', 'dl-date', 'dl-proj'\];\n  const dlDraft  = DL_DRAFT\.map\(id => \{ const el = document\.getElementById\(id\); return el \? el\.value : ''; \}\);[\s\S]*?\n  const homeHTML = `/.test(home)
      && /\n  DL_DRAFT\.forEach\(\(id, i\) => \{ const el = document\.getElementById\(id\); if \(el && dlDraft\[i\]\) el\.value = dlDraft\[i\]; \}\);\n  _stageTipAfterRender\(\);/.test(home)
      && ['dl-input', 'dl-date', 'dl-proj'].every(id => home.includes(`id="${id}"`)),
      'renderHomeTab does not carry #dl-input, #dl-date and #dl-proj across its write');
    // The deadlines, as last drawn, are carried across the write too, until
    // loadDeadlines answers: "Loading…" put in their place on every draw
    // shortened the page under a reader at its foot, and the browser's clamp
    // of the scroll undid the card kept in place. "Loading…" only where there
    // were none, on the tab's first draw. (Run in jsdom further down.)
    const DL_POSTS = "\n  const dlPosts  = (document.getElementById('deadline-posts') || {}).innerHTML\n"
      + "    || '<div class=\"home-empty\" style=\"font-size:0.78rem\">Loading…</div>';\n  const homeHTML = `";
    assert('  the deadlines as last drawn (#deadline-posts) are read before the write and drawn in their place until loadDeadlines answers, "Loading…" only where there were none — not put in their place on every draw',
      home.includes(DL_POSTS) && home.includes('\n        <div id="deadline-posts">${dlPosts}</div>\n')
      && (home.match(/id="deadline-posts"/g) || []).length === 1 && !home.includes('<div id="deadline-posts"><div class="home-empty"'),
      home.includes('<div id="deadline-posts"><div class="home-empty"') ? 'renderHomeTab draws "Loading…" in #deadline-posts on every draw'
        : `renderHomeTab ${home.includes(DL_POSTS) ? 'reads them' : 'does not read them before homeHTML'}, and ${home.includes('<div id="deadline-posts">${dlPosts}</div>') ? 'draws them' : 'does not draw them'} in #deadline-posts`);
    const tipCode = home.slice(home.indexOf('// ── How each figure was compiled'), home.indexOf('// ── Status bar widths'));
    assert('  job names reach it escaped', tipCode.includes('_cbEsc(j.name)') && !/\$\{j\.name\}/.test(tipCode));

    // Set years files jobs under a year in bulk. It writes the hand-set year
    // and saves the job, and touches no date: Start Date, Projected
    // Completion and daily entries drive schedules, pace and deadline flags.
    const setYears = extractFunction(src, '_homeYearsSet');
    assert('Set years writes the hand-set year and saves the job — and no date',
      setYears.includes("p['home-year'] = y;") && setYears.includes('saveProject(p.id)')
      && !/start-date|end-date|dailyRows|\.date\b/.test(setYears), setYears.slice(0, 200));
    assert('  only for those who may edit jobs',
      extractFunction(src, 'openHomeYears').includes('if (!perm.canEdit) return;') && setYears.includes('perm.canEdit')
      && home.includes('${perm.canEdit ? \'<button type="button" class="stage-years-btn"')
      && home.includes("f === 'jobs' && full && perm.canEdit"));
    assert('  and the Home tab reads the stages from the one place Set years does',
      home.includes('const homeStageOf = _homeStageOf;'));

    // A daily entry always has a date: a cleared one is not taken, because the
    // server would save it as the day it was saved.
    assert('a cleared daily date is neither taken nor saved',
      src.includes("    if (f === 'date' && !el.value) return;")
      && /if \(el\.dataset\.f === 'date' && !el\.value\) \{\s*\n\s*el\.value = p\.dailyRows\[i\]\.date \|\| '';/.test(src));

    const agg = home.slice(home.indexOf('  const homeStageOf'), home.indexOf('  const allDaily'));
    assert('  the aggregation projects through one memoised call',
      (agg.match(/projectedCostForProject\(/g) || []).length === 1
      && agg.includes('if (projContract) { cost = projCost(); job.profit = projContract - cost;')
      && agg.includes('gpEarnedToDate(projContract, projActual, projCost())'),
      `${(agg.match(/projectedCostForProject\(/g) || []).length} calls in the loop`);
    for (const dead of ['ipCount', 'ipContract', 'ipBid', 'ipActual', 'ipProfit', 'ipProfitBase', 'awCount',
                        'awContract', 'awBid', 'awProfit', 'awProfitBase', 'bookCount', 'bookContract', 'bookBid',
                        'bookProfit', 'bookProfitBase', 'ipVariance', 'ipPct', 'ipOverClass', 'gpCount', 'gpDone']) {
      assert(`  the strip's ${dead} is gone with it`, !new RegExp(`\\b${dead}\\b`).test(home));
    }
    // At Risk counts bid items across every job, so it belongs to no stage.
    assert('At Risk rides on the section heading, and only when it has one',
      /const atRiskHTML = atRiskCt === 0 \? '' :/.test(home)
      && home.includes('Jobs by Stage &amp; Year${atRiskHTML}'));
  }

  // The strip component itself is still in use on every page.
  // The cards do not fit one flex row on most screens, and the values are
  // nowrap + ellipsis over min-width:0 — without wrapping the money gets cut
  // off mid-number, which on a financial strip reads as a different figure.
  const strip = src.slice(src.indexOf('.home-metric-strip {'), src.indexOf('.home-metric-label {'));
  assert('the strip wraps rather than squeezing the figures',
    /\.home-metric-strip\s*\{[^}]*flex-wrap:\s*wrap/.test(strip), strip.slice(0, 160));
  assert('  and each card keeps a readable width',
    /\.home-metric-item\s*\{[^}]*flex:\s*1 1 \d+px/.test(strip));

  // The old portfolio-wide totals fed nothing after the rebuild, but the loop
  // still projected a cost for every project to compute them. thisWeek and
  // openPOs joined them when their two cards left the strip.
  for (const dead of ['totalBid', 'totalActual', 'totalProjected', 'overallPct', 'overClass',
                      'ipProjected', 'thisWeek', 'openPOs']) {
    assert(`  ${dead} is gone rather than computed and ignored`, !new RegExp(`\\b${dead}\\b`).test(home));
  }
  assert('the weekly daily-entry count is off the Home tab',
    !/home-metric-sub">daily entries</.test(home) && !/'This Week'/.test(home));

  // Open POs counted a queue that lives two tabs away, and its card was the
  // only clickable one on the strip — a card that navigated rather than
  // reported. The count moved to the queue; the hover rule went with it.
  assert('the pending-PO count is off the strip',
    !/home-metric-label">Open POs</.test(src));
  assert('  and it turns up on the Purchase Orders tab instead',
    /\$\{pendingPOs\} pending approval/.test(extractFunction(src, 'renderPOTab')));
  assert('  with no clickable-card rule left over',
    !/home-metric-item\.clickable/.test(src));

  // The old subtitle counted bid ITEMS with an Active status, so 55 projects
  // reported 149 active. There is no project status called Active at all.
  assert('the old bid-item "N active" subtitle is gone',
    !/home-metric-sub">\$\{statusCounts\.Active \|\| 0\} active/.test(src));
}

// ── Where the pending-PO count went ──────────────────────────────────────────
// On the strip it was a number that navigated: clicking it jumped to the
// Purchase Orders tab and replaced poFilters wholesale. On the tab it is the
// number and the filter at once, so it has to leave the tab's other filters
// standing — including on the way back out.
console.log('\n══════════ the pending-PO chip ══════════');
function poChip(file, filters) {
  const src  = fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');
  const code = extractFunction(src, 'poPendingOnly') + '\n' + extractFunction(src, 'togglePOPending');
  return new Function('poFilters', 'poPage', 'renderPOTab',
    `${code}\nreturn { only: poPendingOnly, toggle: togglePOPending };`
  )(filters, 0, () => {});
}

for (const file of FILES) {
  console.log(`\n[${file}]`);
  // A filter on another column, to prove the chip does not clear the board.
  const filters = { supplier: new Set(['Acme']) };
  const chip = poChip(file, filters);

  assert('reads as off while no status filter is set', !chip.only());
  chip.toggle();
  assert('clicking it narrows the table to the pending orders',
    chip.only() && filters.status.has('pending') && filters.status.size === 1);
  assert('  without disturbing the other column filters', filters.supplier.has('Acme'));
  chip.toggle();
  assert('clicking it again widens the table back',
    !chip.only() && !('status' in filters));
  assert('  and still leaves the other column filters standing', filters.supplier.has('Acme'));

  // Clear Filters was the only way back before, and it took the search and
  // every other column filter with it.
  filters.status = new Set(['pending', 'approved']);
  assert('a status filter wider than pending does not read as the pending view',
    !chip.only());
  chip.toggle();
  assert('  and clicking from there narrows to pending rather than clearing',
    chip.only() && filters.status.size === 1);
}

// ── Turf and Paving: the stage sections narrowed to a period ────────────────
// Two pickers on the section heading narrow every stage to a year, then the
// whole year, a quarter or a month of it; with a year chosen the rows go
// month by month. renderHomeTab draws all of it from _homePeriodView, which
// adds up again the job records the year aggregation kept, so these run the
// real helpers over that same aggregation (aggregateStages, above) and hold
// the two to each other. A job's month comes from its stage's own kind of
// date (_homeMonthDate, over HOME_OWN_DATES and the basis's own), and why it
// has none is _homeNoMonthWhy's. Cost Booked, the card under the stages, is
// _homeCostView: every daily entry by its own date, save a completed job's
// filed under an earlier year with Set years (_homeLateYear), which count in
// that year; a completed job whose every entry is dated after its Projected
// Completion keeps them on their dates and is named (_homeAfterFinish). Both
// wait for the job's older rows (_drHistoryIn).
//
// They run on the offices' clock, US Eastern. West of UTC a date read through
// Date as UTC midnight is the evening before, which would put the first day
// of a month or a quarter in the one before it; the day-by-day checks below
// would not see that on a UTC machine. The zone is put back afterwards.
const TZ_WAS = process.env.TZ;
process.env.TZ = 'America/New_York';
// The gate on a job's older rows: _drHistoryWaiting holds the jobs whose daily
// rows older than 90 days are still to come, from the read of their last 90
// days until a backfill has read every page; _drHistoryLanded those whose
// history a backfill brought. Lifted, a check can hand a job over (inHand,
// below) or leave it waiting (waitFor). A page from before them kept the jobs
// in hand instead (_drHistoryJobs), which is lifted where it is there, so the
// checks of what the gate decides run on it too.
const GATE_CONSTS = ['_drHistoryWaiting', '_drHistoryLanded'];
const PERIOD_CONSTS = ['HOME_MONTH_NAMES', '_homePeriodPart', 'HOME_OWN_DATES', ...GATE_CONSTS];
const OLD_GATE = '_drHistoryJobs';
const PERIOD_FNS = ['_homePeriodMonths', '_homeMonthDate', '_homeMonthOf', '_homeNoMonthWhy', '_homePeriodRow',
                    '_homePeriodOrder', '_homePeriodLabel', '_homePeriodName', '_homePeriodView', '_homeLateYear',
                    '_homeAfterFinish', '_homeCostView', '_homeContractYears'];
// What _homeCostView, _homeLateYear and _homeAfterFinish read besides: an
// entry's date, the stage a job is in now, the date its year comes from (and,
// for a job in progress, which entries are material deliveries), how the
// breakdown names that date, whether a job's every dated entry falls after a
// day, and whether its older rows are in hand.
const COST_DEPS = ['projIsDone', '_dailySortDate', '_homeStageOf', '_homeDeliveryRow', '_homeJobYear', '_homeBasisText', '_homeAllAfter',
                   '_drHistoryIn'];

// A top-level const as the page writes it: from its name, and the '=' after
// it however it is spaced, to the ';' that ends its last line.
function extractConst(src, name) {
  const m = new RegExp(`const ${name.replace(/\$/g, '\\$')}\\s*=`).exec(src);
  if (!m) throw new Error(`${name} not found`);
  const start = m.index;
  const end = src.slice(start).search(/;[ \t]*\r?\n/);
  if (end < 0) throw new Error(`${name} is not closed`);
  return src.slice(start, start + end + 1);
}
// A top-level const or let as the page writes it, from the start of its line
// to the ';' that ends it; '' where the page has none. A page from before the
// backfill's tries again, or the year options held for a list to close,
// declares none of theirs, and its code reads none of them.
function optionalDecl(src, name) {
  const m = new RegExp(`\\n(?:const|let) ${name.replace(/\$/g, '\\$')}\\s*=`).exec(src);
  if (!m) return '';
  const start = m.index + 1, end = src.slice(start).search(/;[ \t]*\r?\n/);
  return end < 0 ? '' : src.slice(start, start + end + 1);
}

// The page's merge of a read of the daily rows (_drApplyFeed, its DAILY
// ROWS FEED block, build 9), which the row loader and a job's Reload merge
// through, with stand-ins for what it reads of the page that the harness
// does not declare itself (`have`, the names it does): no write of any row
// owed, none deleted here, a level that sees job money, no Daily Tracking
// view open. '' on a page from before it.
function feedBlockOf(src, have = []) {
  const a = src.indexOf('/* ══ DAILY ROWS FEED: begin'), b = src.indexOf('/* ══ DAILY ROWS FEED: end');
  if (a < 0 || b < a) return '';
  const stand = {
    perm: 'const perm = { canSeeJobCost: true };',
    _drSavePending: 'const _drSavePending = {};',
    _drRowWrites: 'const _drRowWrites = {};',
    _deletedRowIds: 'const _deletedRowIds = new Set();',
    _walRead: 'const _walRead = () => ({});',
    _aggCacheRowCount: 'let _aggCacheRowCount = 0;',
    _projSubAggCacheRowCount: 'let _projSubAggCacheRowCount = 0;',
    dailyViewProjId: 'let dailyViewProjId = null;',
    renderDailyTable: 'const renderDailyTable = () => {};',
    _drJobs: 'const _drJobs = () => projectsList;',
  };
  return Object.keys(stand).filter(n => !have.includes(n)).map(n => stand[n]).join('\n') + '\n' + src.slice(a, b);
}

// Each helper is lifted on its own. One the page lacks throws its reason when
// a check reaches for it, so only the checks that need it fail: on the page
// from before the own-date rule, which has no _homeMonthOf, the checks of
// what the period already did still run on its own helpers, and on the one
// from before the fallback to a job's own kind of date and the late-keyed
// history, which has no _homeMonthDate or _homeLateYear, so do the rest.
function periodHelpers(file) {
  const src = fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');
  const code = [], missing = {};
  for (const n of [...PERIOD_CONSTS, OLD_GATE]) {
    try { code.push(extractConst(src, n)); } catch (e) { missing[n] = e.message; }
  }
  for (const n of [...COST_DEPS, ...PERIOD_FNS]) {
    try { code.push(extractFunction(src, n)); } catch (e) {
      missing[n] = e.message;
      code.push(`function ${n}() { throw new Error(${JSON.stringify(`not lifted: ${e.message}`)}); }`);
    }
  }
  const names = [...PERIOD_CONSTS, OLD_GATE, ...COST_DEPS, ...PERIOD_FNS].filter(n => !(n in missing));
  const lifted = new Function(`${code.join('\n')}\n    return { ${names.join(', ')} };`)();
  return new Proxy(lifted, {
    get(t, k) {
      if (typeof k === 'string' && Object.prototype.hasOwnProperty.call(missing, k)) throw new Error(`not lifted: ${missing[k]}`);
      return t[k];
    },
  });
}

// A check whose condition runs lifted code. A throw fails that one check, with
// its message, rather than ending the run: on a page without the helpers
// every check below fails, and says why.
function check(label, cond, detail) {
  let ok = false, why;
  try { ok = Boolean(cond()); } catch (e) { why = `threw: ${e.message}`; }
  if (!ok && why === undefined && detail) {
    try { why = detail(); } catch (e) { why = `threw: ${e.message}`; }
  }
  assert(label, ok, why);
}
// Stands in for helpers that could not be lifted: any use throws the reason.
const unlifted = why => new Proxy({}, { get() { throw new Error(`not lifted: ${why}`); } });

// Checks whose code awaits something — the row loader awaits its reads, and
// drGetEvery its pages — run once every other check has, page by page:
// [file, [{ label, run, detail }], what they are about].
const LATER = [];
const laterChecks = (file, checks, about = 'the daily rows: every page of the history, and the jobs waiting for it') => LATER.push([file, checks, about]);
async function runLater() {
  for (const [file, checks, about] of LATER) {
    console.log(`\n══════════ ${file} — ${about} ══════════`);
    for (const { label, run, detail } of checks) {
      let ok = false, why, got;
      try { got = await run(); ok = Boolean(got && got.ok); } catch (e) { why = `threw: ${e.message}`; }
      if (!ok && why === undefined) why = detail(got);
      assert(label, ok, why);
    }
  }
}
const pageText = file => fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');
const pageDivision = src => (/const DIVISION\s*=\s*'([^']+)'/.exec(src) || [, 'turf'])[1];

// The page's own drGetEvery and drGetAll over a stand-in for fetch that
// answers each request with the next of `pages`: { status, body }, status 200
// unless said, or an Error the request rejects with. What it saw: each
// request's address and the token it carried, and a logout.
async function readDailyRows(file, fn, pages, ...args) {
  const src = pageText(file), seen = [];
  const fetch = async (url, init) => {
    seen.push(`${url} as ${(init && init.headers && init.headers.Authorization) || 'nobody'}`);
    const p = pages[seen.length - 1];
    if (p instanceof Error) throw p;
    if (!p) throw new Error(`no page ${seen.length} to answer with`);
    const status = p.status || 200;
    return { status, ok: status >= 200 && status < 300, json: async () => p.body };
  };
  const read = new Function('fetch', 'API_BASE', 'DIVISION', 'fctToken', 'logout', 'console',
    `${declaredFunction(src, fn)}\n    return ${fn};`)(fetch, '/api', pageDivision(src), 'token-1', () => seen.push('logged out'),
    { warn: () => {}, log: () => {} });
  let rows = null, threw = null;
  try { rows = await read(...args); } catch (e) { threw = e.message; }
  return { rows: Array.isArray(rows) ? rows.map(r => r.id) : rows, threw, seen, division: pageDivision(src) };
}
// drGetAll, the page's own, over a stand-in fetch answering `answer` ({
// status, body }, status 200 unless said, or an Error the request fails
// with), called with `opts` — a paginated caller's: the 90-day read's
// { since }, a job's { projectId } — or with none, as the orphan check calls
// it. What it gave, as it gave it, and what it did: each request, a warning,
// a logout.
async function drGetAllRun(file, answer, opts) {
  const src = pageText(file), seen = [];
  const fetch = async url => {
    seen.push(`read ${url}`);
    if (answer instanceof Error) throw answer;
    const status = answer.status || 200;
    return { status, ok: status >= 200 && status < 300, json: async () => answer.body };
  };
  const read = new Function('fetch', 'API_BASE', 'DIVISION', 'fctToken', 'logout', 'console',
    `${declaredFunction(src, 'drGetAll')}\n    return drGetAll;`)(fetch, '/api', pageDivision(src), 'token-1', () => seen.push('logged out'),
    { warn: () => seen.push('warned'), log: () => {} });
  let got, threw = null;
  try { got = await (opts === undefined ? read() : read(opts)); } catch (e) { threw = e.message; }
  return { got, threw, seen };
}

// _loadAndMigrateDailyRows, the page's own, over stand-ins: the jobs in hand
// (projectsList, set with jobs()), the server's 90-day read (drGetAll({ since
// }), answering world.recent and world.hasMore), its read of every row
// (drGetEvery, page after page; on a page from before it, drGetAll(), which
// answers a read that failed with no rows, as drGetAll does), its timers, run
// by hand (backfill() runs those set so far; fire() the next, start() starts
// it without waiting for it), and the redraw. Each read of every row answers
// the next of world.answers — rows, an Error it fails with, or a promise of
// either, for a read held open — then world.every. The 90 days start on
// world.since90: the stand-in for _localDateStr gives it, whatever the
// machine's clock says. Whether a job is in hand is the page's own
// _drHistoryIn. The backfill's tries again read the page's own
// _DR_BACKFILL_RETRY_MS, _drBackfillGen, _drBackfillFailed and _drRecentFailed
// where it has them; whether the session is over (_fctSessionOver) is
// world.sessionOver, and whether this is the report robot's page
// (_AUTO_REPORT) is autoReport. With world.recentFails set — { status }, or
// an Error the request fails with — the 90-day read fails, answered by the
// page's own drGetAll over a fetch that fails so: what that read gives the
// loader is the page's to say. The jobs a read of their last 90 days has
// served are the page's own _drRecentIn, where it keeps one (recentIn()
// answers 'not kept' on a page that does not).
const RETRY_DECLS = ['_DR_BACKFILL_RETRY_MS', '_drBackfillGen', '_drBackfillFailed', '_drRecentFailed'];
const RECENT_DECLS = ['_drRecentIn'];
// The jobs the loader has looked through for rows embedded in their record.
const SEEN_DECLS = ['_drEmbeddedSeen'];
function rowLoader(file, { autoReport = false } = {}) {
  const src = pageText(file);
  const world = { since90: '2026-09-01', recent: [], hasMore: false, every: [], loadedDuring: false,
                  log: [], timers: [], reader: '', answers: [], reads: 0, sessionOver: false, recentFails: null };
  const api = new Function('world', 'autoReport', `
    let projectsList = [], _projectsLoaded = false, _drBackfillDone = Promise.resolve();
    // Turf's archived jobs, none here, and the jobs whose rows the loader holds (_drJobs).
    let archivedProjects = [];
    ${optionalFunction(src, '_drJobs')}
    const _drHistoryWaiting = new WeakSet(), _drHistoryLanded = new WeakSet(), _drHistoryJobs = new WeakSet();
    ${[...RETRY_DECLS, ...RECENT_DECLS, ...SEEN_DECLS].map(n => optionalDecl(src, n)).join('\n    ')}
    const _AUTO_REPORT = autoReport;
    const _fctSessionOver = () => world.sessionOver;
    ${extractFunction(src, '_drHistoryIn')}
    ${extractFunction(src, '_dailySortDate')}
    const API_BASE = '/api', fctToken = 'token-1', DIVISION = ${JSON.stringify(pageDivision(src))};
    const console = { warn: () => world.log.push('warned'), log: () => {} };
    const logout = () => world.log.push('logged out');
    const _localDateStr = () => world.since90;
    const _drIsInjectedRow = () => false;
    ${feedBlockOf(src, src.includes('function _drJobs(') ? ['_drJobs'] : [])}
    const drPostBulk = async () => { world.log.push('moved embedded rows'); };
    const fetch = async () => { world.log.push('saved a job'); return { ok: true, status: 200, json: async () => ({}) }; };
    const _projBlob = p => p;
    const answer = async () => (world.answers.length ? world.answers.shift() : world.every);
    // The page's own drGetAll, for a 90-day read that fails.
    const pageDrGetAll = (() => {
      const fetch = async () => {
        if (world.recentFails instanceof Error) throw world.recentFails;
        return { status: world.recentFails.status, ok: false, json: async () => ({}) };
      };
      ${declaredFunction(src, 'drGetAll')}
      return drGetAll;
    })();
    const drGetAll = async opts => {
      if (opts && opts.since) {
        world.log.push('read 90 days from ' + opts.since);
        if (world.onRecent) world.onRecent();
        if (world.recentFails) return pageDrGetAll(opts);
        return { rows: world.recent.slice(), hasMore: world.hasMore };
      }
      world.reader = 'drGetAll';
      world.reads++;
      world.log.push('read every row');
      if (world.loadedDuring) _projectsLoaded = true;
      const a = await answer();
      return a instanceof Error ? [] : a.slice();
    };
    const drGetEvery = async () => {
      world.reader = 'drGetEvery';
      world.reads++;
      world.log.push('read every row');
      if (world.loadedDuring) _projectsLoaded = true;
      const a = await answer();
      if (a instanceof Error) throw a;
      return a.slice();
    };
    const _redrawJobFigures = () => world.log.push('redrew, ' + projectsList.filter(p => _drHistoryIn(p)).length
      + ' of ' + projectsList.length + ' in hand');
    const setTimeout = (fn, ms) => { world.timers.push([fn, ms]); return world.timers.length; };
    ${declaredFunction(src, '_loadAndMigrateDailyRows')}
    const start = () => { const t = world.timers.shift(); return t ? { ms: t[1], ran: t[0]() } : null; };
    return {
      jobs: js => { projectsList = js; },
      load: opts => _loadAndMigrateDailyRows(opts),
      backfill: async () => {
        const due = world.timers.splice(0);
        for (const [fn] of due) await fn();
        await _drBackfillDone;
        return due.map(([, ms]) => ms);
      },
      start,
      fire: async () => { const s = start(); if (!s) return null; await s.ran; return s.ms; },
      pending: () => world.timers.map(([, ms]) => ms),
      done: () => _drBackfillDone,
      failed: () => (typeof _drBackfillFailed === 'undefined' ? 'not kept' : _drBackfillFailed),
      recentFailed: () => (typeof _drRecentFailed === 'undefined' ? 'not kept' : _drRecentFailed),
      recentIn: p => (typeof _drRecentIn === 'undefined' ? 'not kept' : _drRecentIn.has(p)),
      // As a job's own Reload in Daily Tracking does, its every row read.
      land: p => { _drHistoryWaiting.delete(p); _drHistoryLanded.add(p); },
      inHand: p => _drHistoryIn(p),
      landed: p => _drHistoryLanded.has(p),
    };`)(world, autoReport);
  return { world, ...api };
}
// A daily row as the server sends it, on job `job`.
const dr = (id, job, date) => ({ id, _projectId: job, date });
// Each job: in hand or waiting, landed (its history brought by a backfill),
// and the rows it holds. `landed` left out where a check holds an older page
// to it too, which kept no such mark.
const jobState = (L, ps, landed = true) => ps.map(p => `${p.id}: ${L.inHand(p) ? 'in hand' : 'waiting'}`
  + `${landed && L.landed(p) ? ', landed' : ''}, rows ${(p.dailyRows || []).map(r => r.id).sort().join(' ') || 'none'}`).join('; ');
// Two jobs' last 90 days, and every row they have: A has one older.
const RECENT2 = [dr('a1', 'A', '2026-11-20'), dr('b1', 'B', '2026-10-02')];
const EVERY2  = [dr('a0', 'A', '2025-03-01'), ...RECENT2];
// The first read of the rows for jobs A and B: their last 90 days, then the
// backfill answering `every` (rows, or an Error). `setup` sets the world
// before the read; `during` runs between the read and its backfill.
async function firstRead(file, { every = EVERY2, opts, setup, during } = {}) {
  const L = rowLoader(file);
  const A = { id: 'A', dailyRows: [] }, B = { id: 'B', dailyRows: [] }, jobs = [A, B];
  L.jobs(jobs);
  L.world.recent = RECENT2;
  L.world.every = every;
  if (setup) setup(L);
  await L.load(opts);
  const before = jobState(L, [A, B]);
  const extra = during ? during(L, jobs) : null;
  const ms = await L.backfill();
  return { L, A, B, jobs, extra, before, ms, after: jobState(L, [A, B]), log: L.world.log.join(', '), reader: L.world.reader };
}
// A reload's read (loadProjects, { replaced }): A, B and C were read and
// their history landed — A's every row within the 90 days, since90 itself
// among them, B with one the day before, C with one whose date cannot be
// read — then the reload brings new objects for them, and N, a job new to
// the list. `first` answers the first backfill; `hasMore`, whether the
// reload's 90-day read was cut off.
async function reloadRead(file, { first, hasMore = false } = {}) {
  const L = rowLoader(file);
  const was = ['A', 'B', 'C'].map(id => ({ id, dailyRows: [] }));
  L.jobs(was);
  const in90 = [dr('a1', 'A', '2026-11-20'), dr('a2', 'A', '2026-09-01'), dr('b1', 'B', '2026-10-02'), dr('c1', 'C', '2026-11-01')];
  const older = [dr('b0', 'B', '2026-08-31'), dr('c0', 'C', 'TBD')];
  L.world.recent = in90;
  L.world.every = first || [...in90, ...older];
  await L.load();
  await L.backfill();
  const landedFirst = jobState(L, was);
  const now = ['A', 'B', 'C', 'N'].map(id => ({ id, dailyRows: [] }));
  L.jobs(now);
  L.world.recent = [...in90, dr('n1', 'N', '2026-11-25')];
  L.world.every = [...in90, ...older, dr('n1', 'N', '2026-11-25')];
  L.world.hasMore = hasMore;
  await L.load({ replaced: new Map(was.map(p => [p.id, p])) });
  const atOnce = jobState(L, now), atOnceOld = jobState(L, now, false);
  await L.backfill();
  return { landedFirst, atOnce, atOnceOld, after: jobState(L, now, false) };
}
// The same reload, its own 90-day read failing as `fails` says ({ status }, or
// an Error the request fails with: answered by the page's own drGetAll), or,
// with `fails` left out, working and finding no rows — an outage of the
// reads on one side, a server whose last 90 days hold no entry on the other.
// A was in hand with every row within the 90 days, as in reloadRead. What is
// in hand at once (no landed marks: an older page kept none), and
// _drRecentFailed; the backfill is left to the check.
const IN90 = [dr('a1', 'A', '2026-11-20'), dr('a2', 'A', '2026-09-01'), dr('b1', 'B', '2026-10-02'), dr('c1', 'C', '2026-11-01')];
const OLDER3 = [dr('b0', 'B', '2026-08-31'), dr('c0', 'C', 'TBD')];
async function reloadOutage(file, { fails = null } = {}) {
  const L = rowLoader(file);
  const was = ['A', 'B', 'C'].map(id => ({ id, dailyRows: [] }));
  L.jobs(was);
  L.world.recent = IN90;
  L.world.every = [...IN90, ...OLDER3];
  await L.load();
  await L.backfill();
  const landedFirst = jobState(L, was);
  const now = ['A', 'B', 'C', 'N'].map(id => ({ id, dailyRows: [] }));
  L.jobs(now);
  if (fails) L.world.recentFails = fails;
  else L.world.recent = [];
  L.world.every = [...IN90, ...OLDER3, dr('n1', 'N', '2026-11-25')];
  await L.load({ replaced: new Map(was.map(p => [p.id, p])) });
  return { L, now, landedFirst, atOnce: jobState(L, now, false), flag: L.recentFailed(), log: L.world.log.join(', ') };
}
function rowLoaderChecks(file) {
  const div = pageDivision(pageText(file));
  const said = got => (got ? JSON.stringify(got.o) : 'no result');
  const is = (o, ok) => ({ ok, o });
  // Each scenario is read once, for the checks that look at it.
  const once = fn => { let p = null; return () => (p = p || fn()); };
  const reload = once(() => reloadRead(file));
  const firstFailed = once(() => firstRead(file, { every: new Error('offline') }));
  const PAGE = (ids, hasMore) => ({ body: { rows: ids.map(id => ({ id })), hasMore } });
  const asked = q => `/api/daily-rows?${q} as Bearer token-1`;
  return [
    // drGetEvery: every page the server has, or a throw.
    { label: `drGetEvery reads one page the server says is the last, asked for exactly as drGetAll() asks — /api/daily-rows?division=${div}, with the token — and gives its rows`,
      run: async () => {
        const every = await readDailyRows(file, 'drGetEvery', [PAGE(['r1', 'r2'], false)]);
        const all = await readDailyRows(file, 'drGetAll', [PAGE(['r1', 'r2'], false)]);
        return is({ every, all: all.seen }, same(every, { rows: ['r1', 'r2'], threw: null, seen: [asked(`division=${div}`)], division: div })
          && same(all.seen, every.seen));
      },
      detail: said },
    { label: '  three pages, page after page while the server says there are more: no offset on the first, then offset = the rows read so far, every row in the order sent',
      run: async () => {
        const got = await readDailyRows(file, 'drGetEvery', [PAGE(['r1', 'r2'], true), PAGE(['r3', 'r4'], true), PAGE(['r5'], false)]);
        return is(got, same(got.rows, ['r1', 'r2', 'r3', 'r4', 'r5']) && got.threw === null
          && same(got.seen, [asked(`division=${div}`), asked(`offset=2&division=${div}`), asked(`offset=4&division=${div}`)]));
      },
      detail: said },
    { label: '  it stops where a page says there are no more, or brings no rows though it says there are, and asks for nothing after',
      run: async () => {
        const noMore = await readDailyRows(file, 'drGetEvery', [PAGE(['r1'], true), PAGE(['r2'], false), PAGE(['r3'], false)]);
        const empty = await readDailyRows(file, 'drGetEvery', [PAGE(['r1'], true), PAGE([], true), PAGE(['r3'], false)]);
        const none = await readDailyRows(file, 'drGetEvery', [PAGE([], false)]);
        return is({ noMore, empty, none }, same(noMore.rows, ['r1', 'r2']) && noMore.seen.length === 2
          && same(empty.rows, ['r1']) && empty.seen.length === 2 && same(none.rows, []) && none.threw === null);
      },
      detail: said },
    { label: '  it throws, giving no rows, where a page cannot be read: the first answering 500, a later one 503, a request that fails, a body with no rows',
      run: async () => {
        const got = await Promise.all([
          [{ status: 500, body: {} }],
          [PAGE(['r1', 'r2'], true), { status: 503, body: {} }],
          [new Error('network down')],
          [PAGE(['r1'], true), new Error('connection reset')],
          [{ body: { hasMore: false } }],
          [PAGE(['r1'], true), { body: { rows: null, hasMore: true } }],
          [{ body: null }],
        ].map(pages => readDailyRows(file, 'drGetEvery', pages)));
        return is(got.map(g => [g.rows, g.threw, g.seen.length]),
          got.every(g => g.rows === null && typeof g.threw === 'string' && g.threw.length > 0)
          && same(got.map(g => g.seen.length), [1, 2, 1, 2, 1, 2, 1]));
      },
      detail: said },
    { label: '  a 401 signs the user out (logout()) and throws, on the first page or a later one',
      run: async () => {
        const first = await readDailyRows(file, 'drGetEvery', [{ status: 401, body: {} }]);
        const later = await readDailyRows(file, 'drGetEvery', [PAGE(['r1'], true), { status: 401, body: {} }]);
        return is({ first, later }, first.rows === null && !!first.threw && same(first.seen, [asked(`division=${div}`), 'logged out'])
          && later.rows === null && !!later.threw && same(later.seen, [asked(`division=${div}`), asked(`offset=1&division=${div}`), 'logged out']));
      },
      detail: said },
    // drGetAll: a read that fails, told from one that found no rows. Taken
    // for one, a reload during an outage carried its jobs in hand with none.
    { label: `drGetAll, for a paginated caller — the 90-day read's { since }, a job's { projectId } — answers a read that fails with { rows: [], hasMore: false, failed: true }: an answer that is not OK (500, 503), a 401 (after logout()), a request that fails; without opts, as the orphan check calls it, with [] as before`,
      run: async () => {
        const FAILS = [['500', { status: 500, body: {} }], ['503', { status: 503, body: { rows: [{ id: 'r1' }], hasMore: false } }],
                       ['401', { status: 401, body: { rows: [{ id: 'r1' }] } }], ['offline', new Error('network down')]];
        const FAILED = { rows: [], hasMore: false, failed: true };
        const o = {};
        for (const [k, ans] of FAILS) {
          o[k] = { since: await drGetAllRun(file, ans, { since: '2026-09-01' }), job: await drGetAllRun(file, ans, { projectId: 'J1' }),
                   bare: await drGetAllRun(file, ans) };
        }
        return is(Object.fromEntries(Object.entries(o).map(([k, c]) => [k, { since: c.since.got, job: c.job.got, bare: c.bare.got }])),
          Object.values(o).every(c => sameDeep(c.since.got, FAILED) && sameDeep(c.job.got, FAILED) && same(c.bare.got, [])
            && [c.since, c.job, c.bare].every(r => r.threw === null))
          && ['since', 'job', 'bare'].every(w => o['401'][w].seen.includes('logged out'))
          && o['503'].since.seen.length === 2 && o['503'].since.seen[1] === 'warned'
          && ['since=2026-09-01', `division=${div}`].every(q => o['503'].since.seen[0].startsWith('read /api/daily-rows?') && o['503'].since.seen[0].includes(q)));
      },
      detail: said },
    { label: '  (control) and a read that works is given as before: the body itself for a paginated caller, its rows and hasMore, with no failed; the rows alone without opts, none for a body with none',
      run: async () => {
        const body = { rows: [{ id: 'r1' }, { id: 'r2' }], hasMore: true };
        const o = { paged: await drGetAllRun(file, { body }, { since: '2026-09-01' }),
                    job: await drGetAllRun(file, { body: { rows: [], hasMore: false } }, { projectId: 'J1' }),
                    bare: await drGetAllRun(file, { body }), empty: await drGetAllRun(file, { body: {} }) };
        return is(Object.fromEntries(Object.entries(o).map(([k, r]) => [k, r.got])),
          sameDeep(o.paged.got, body) && !('failed' in o.paged.got) && sameDeep(o.job.got, { rows: [], hasMore: false })
          && Array.isArray(o.bare.got) && same(o.bare.got.map(r => r.id), ['r1', 'r2']) && same(o.empty.got, []));
      },
      detail: said },
    // The row loader's first read: the jobs wait from their last 90 days on.
    { label: 'the row loader reads the last 90 days, the jobs on hand waiting for the rest from then (_drHistoryWaiting); two seconds on, its backfill reads every page (drGetEvery), merges the older rows, takes the jobs out of _drHistoryWaiting into _drHistoryLanded and redraws once, with both in hand',
      run: async () => {
        const r = await firstRead(file);
        return is(r, r.before === 'A: waiting, rows a1; B: waiting, rows b1' && same(r.ms, [2000]) && r.reader === 'drGetEvery'
          && r.after === 'A: in hand, landed, rows a0 a1; B: in hand, landed, rows b1'
          && r.log === 'read 90 days from 2026-09-01, read every row, redrew, 2 of 2 in hand');
      },
      detail: got => (got ? JSON.stringify({ before: got.o.before, after: got.o.after, log: got.o.log, reader: got.o.reader, ms: got.o.ms }) : 'no result') },
    { label: '  with no rows older than 90 days, it marks and redraws alike, taking nothing in',
      run: async () => {
        const r = await firstRead(file, { every: RECENT2 });
        return is(r, r.reader === 'drGetEvery' && r.after === 'A: in hand, landed, rows a1; B: in hand, landed, rows b1'
          && r.log === 'read 90 days from 2026-09-01, read every row, redrew, 2 of 2 in hand');
      },
      detail: got => (got ? JSON.stringify({ after: got.o.after, log: got.o.log, reader: got.o.reader }) : 'no result') },
    { label: '  a read that fails takes nothing in and marks nothing: the jobs keep waiting, their entries on their dates — not taken, as drGetAll() answered it, for no older rows — and it redraws once, for the line over the cards that says so (_drBackfillFailed)',
      run: async () => {
        const r = await firstFailed();
        return is(r, r.reader === 'drGetEvery' && r.after === r.before && r.before === 'A: waiting, rows a1; B: waiting, rows b1'
          && r.log === 'read 90 days from 2026-09-01, read every row, warned, redrew, 0 of 2 in hand');
      },
      detail: got => (got ? JSON.stringify({ before: got.o.before, after: got.o.after, log: got.o.log, reader: got.o.reader }) : 'no result') },
    { label: '  a job made on the page while the rows load (addProject, an import) is in hand at once, never marked, and the backfill leaves it so',
      run: async () => {
        const r = await firstRead(file, { during: (L, jobs) => { const M = { id: 'M', dailyRows: [] }; jobs.push(M); return { M, atOnce: L.inHand(M) }; } });
        const failed = await firstRead(file, { every: new Error('offline'),
          during: (L, jobs) => { const M = { id: 'M', dailyRows: [] }; jobs.push(M); return { M, atOnce: L.inHand(M) }; } });
        return is({ ok: [r.extra.atOnce, r.L.inHand(r.extra.M), failed.extra.atOnce, failed.L.inHand(failed.extra.M)] },
          r.extra.atOnce === true && r.L.inHand(r.extra.M) && failed.extra.atOnce === true && failed.L.inHand(failed.extra.M));
      },
      detail: said },
    // A reload's jobs come with none of their rows: read in the while its
    // 90-day read is out, one taken for in hand had its contract split by
    // year from its dates alone (review of 2026-12-02).
    { label: '  the jobs it reads wait from its start, not from its 90-day read\'s answer: as that read goes out, a reload\'s jobs, which hold none of their rows, are not in hand — a job whose history has landed (a recovery pass) still is',
      run: async () => {
        const L = rowLoader(file);
        const A = { id: 'A', dailyRows: [] }, B = { id: 'B', dailyRows: [] }, K = { id: 'K', dailyRows: [] };
        L.jobs([A, B, K]);
        L.land(K);
        L.world.recent = RECENT2;
        L.world.every = EVERY2;
        let asRead = null;
        L.world.onRecent = () => { asRead = jobState(L, [A, B, K]); };
        await L.load();
        return is({ asRead }, asRead === 'A: waiting, rows none; B: waiting, rows none; K: in hand, landed, rows none');
      },
      detail: said },
    { label: '  this browser\'s copy of the jobs (a boot read that failed, { cached: true }) waits alike, and its backfill lands it alike',
      run: async () => {
        const r = await firstRead(file, { opts: { cached: true } });
        return is(r, r.before === 'A: waiting, rows a1; B: waiting, rows b1' && r.reader === 'drGetEvery'
          && r.after === 'A: in hand, landed, rows a0 a1; B: in hand, landed, rows b1');
      },
      detail: got => (got ? JSON.stringify({ before: got.o.before, after: got.o.after, log: got.o.log }) : 'no result') },
    { label: '  (control) but once the server\'s jobs have loaded during its read, it takes in, marks and redraws nothing: their own backfill will',
      run: async () => {
        const r = await firstRead(file, { opts: { cached: true }, setup: L => { L.world.loadedDuring = true; } });
        return is(r, r.after === r.before && r.before === 'A: waiting, rows a1; B: waiting, rows b1'
          && r.log === 'read 90 days from 2026-09-01, read every row');
      },
      detail: got => (got ? JSON.stringify({ before: got.o.before, after: got.o.after, log: got.o.log }) : 'no result') },
    { label: '  (control) a second read of the same jobs once their history has landed — a recovery pass — does not make them wait again, from its 90-day read on, even if its own backfill fails, which then says nothing and tries nothing again: none of its jobs waits',
      run: async () => {
        const r = await firstRead(file);
        const L = r.L;
        L.world.every = new Error('offline');
        await L.load();
        const mid = jobState(L, [r.A, r.B], false);
        await L.backfill();
        const end = jobState(L, [r.A, r.B], false);
        return is({ mid, end, failed: L.failed(), pending: L.pending() }, mid === 'A: in hand, rows a0 a1; B: in hand, rows b1' && end === mid
          && L.failed() !== true && L.pending().length === 0);
      },
      detail: said },
    // A reload's read: { replaced }, the jobs it replaces, by id.
    { label: 'a reload ({ replaced }) puts a job in hand at once, landed, where the job it replaces was in hand with every row on or after the first of the 90 days and the 90-day read, which worked, was not cut off: that read is its whole history',
      run: async () => {
        const r = await reload();
        return is(r, r.landedFirst === 'A: in hand, landed, rows a1 a2; B: in hand, landed, rows b0 b1; C: in hand, landed, rows c0 c1'
          && r.atOnce.startsWith('A: in hand, landed, rows a1 a2;'));
      },
      detail: said },
    { label: '  (control) and leaves waiting, until its own backfill, a job whose replaced one had a row the day before the 90 days or one whose date cannot be read, and a job new to the list',
      run: async () => {
        const r = await reload();
        return is(r, r.atOnceOld.endsWith('B: waiting, rows b1; C: waiting, rows c1; N: waiting, rows n1')
          && r.after === 'A: in hand, rows a1 a2; B: in hand, rows b0 b1; C: in hand, rows c0 c1; N: in hand, rows n1');
      },
      detail: said },
    { label: '  (control) as it does a job whose replaced one was itself still waiting, its backfill having failed, every row within the 90 days though they are',
      run: async () => {
        const r = await reloadRead(file, { first: new Error('offline') });
        return is(r, r.atOnceOld.startsWith('A: waiting, rows a1 a2;'));
      },
      detail: said },
    { label: '  (control) and, with the reload\'s 90-day read cut off (hasMore), every job, A among them',
      run: async () => {
        const r = await reloadRead(file, { hasMore: true });
        return is(r, /^A: waiting, rows a1 a2; B: waiting, rows b1; C: waiting, rows c1; N: waiting, rows n1$/.test(r.atOnceOld));
      },
      detail: said },
    // A reload whose own 90-day read failed: it read nothing, so it is no
    // job's history. Carried in hand with no rows, every job read "No daily
    // entries yet." and, none waiting, nothing was tried again.
    { label: 'a reload ({ replaced }) whose own 90-day read failed — the page\'s drGetAll answering a 503, a 401 or a request that fails — carries no job in hand, A neither though its replaced one held every row within the 90 days: every job waits for the backfill, and _drRecentFailed is set',
      run: async () => {
        const o = {};
        for (const [k, f] of [['503', { status: 503 }], ['401', { status: 401 }], ['offline', new Error('offline')]]) {
          const r = await reloadOutage(file, { fails: f });
          o[k] = { landedFirst: r.landedFirst, atOnce: r.atOnce, recentFailed: r.flag };
        }
        return is(o, Object.values(o).every(c => c.landedFirst === 'A: in hand, landed, rows a1 a2; B: in hand, landed, rows b0 b1; C: in hand, landed, rows c0 c1'
          && c.atOnce === 'A: waiting, rows none; B: waiting, rows none; C: waiting, rows none; N: waiting, rows none' && c.recentFailed === true));
      },
      detail: said },
    { label: '  (control) where the same reload\'s 90-day read worked and found no rows, A is carried in hand at once, as before, the rest waiting, and _drRecentFailed is not set',
      run: async () => {
        const r = await reloadOutage(file);
        return is({ atOnce: r.atOnce, recentFailed: r.flag },
          r.atOnce === 'A: in hand, rows none; B: waiting, rows none; C: waiting, rows none; N: waiting, rows none' && r.flag !== true);
      },
      detail: said },
    { label: '  and a later read whose 90-day read works — here a recovery pass, before the reload\'s backfill has run — sets _drRecentFailed back to false as it starts; the backfills, working, then land every job with its rows, both flags clear',
      run: async () => {
        const r = await reloadOutage(file, { fails: { status: 503 } });
        const o = { set: r.flag };
        r.L.world.recentFails = null;
        r.L.world.recent = [...IN90, dr('n1', 'N', '2026-11-25')];
        await r.L.load();
        o.started = r.L.recentFailed();
        await r.L.backfill();
        Object.assign(o, { after: jobState(r.L, r.now, false), failed: r.L.failed(), recent: r.L.recentFailed() });
        return is(o, o.set === true && o.started === false
          && o.after === 'A: in hand, rows a1 a2; B: in hand, rows b0 b1; C: in hand, rows c0 c1; N: in hand, rows n1'
          && o.failed === false && o.recent === false);
      },
      detail: said },
    // The jobs a read of their last 90 days has served (_drRecentIn). A read
    // again of the same jobs (a recovery pass) whose own 90-day read fails
    // leaves them their rows, so it says nothing of their recent entries:
    // read as it was, the line over the cards said "Daily entries" could not
    // be loaded, and the Activity Log that none could be read, for jobs
    // holding every entry of their last 90 days.
    { label: 'the row loader keeps the jobs a read of their last 90 days has served (_drRecentIn): every job in projectsList once that read worked, one with no entry in it too, and none from a read that failed',
      run: async () => {
        const L = rowLoader(file);
        const A = { id: 'A', dailyRows: [] }, B = { id: 'B', dailyRows: [] }, C = { id: 'C', dailyRows: [] };
        L.jobs([A, B, C]);
        L.world.recent = RECENT2;   // nothing of C's in the 90 days
        await L.load();
        const F = rowLoader(file);
        const D = { id: 'A', dailyRows: [] };
        F.jobs([D]);
        F.world.recentFails = { status: 503 };
        await F.load();
        const o = { worked: [A, B, C].map(p => L.recentIn(p)), failedRead: F.recentIn(D) };
        return is(o, same(o.worked, [true, true, true]) && o.failedRead === false);
      },
      detail: said },
    { label: '  so a recovery pass — the loader run again over the same job objects, no { replaced } — whose own 90-day read fails, after an earlier read\'s worked, leaves _drRecentFailed unset, the earlier read\'s backfill still to come or failed (_drBackfillFailed holding, as it should): the jobs keep the rows of their last 90 days, waiting for the rest',
      run: async () => {
        const pass = async firstTryFails => {
          const L = rowLoader(file);
          const A = { id: 'A', dailyRows: [] }, B = { id: 'B', dailyRows: [] };
          L.jobs([A, B]);
          L.world.recent = RECENT2;
          if (firstTryFails) L.world.answers = [OFF()];
          await L.load();
          if (firstTryFails) await L.fire();   // the first try fails: _drBackfillFailed, a try again set
          const before = { failed: L.failed(), recent: L.recentFailed() };
          L.world.recentFails = { status: 503 };
          await L.load();                        // the recovery pass, its 90-day read failing
          return { before, recent: L.recentFailed(), failed: L.failed(), state: jobState(L, [A, B]) };
        };
        const o = { pending: await pass(false), failed: await pass(true) };
        return is(o, same(o.pending.before, { failed: false, recent: false }) && o.pending.recent === false
          && same(o.failed.before, { failed: true, recent: false }) && o.failed.recent === false && o.failed.failed === true
          && [o.pending, o.failed].every(c => c.state === 'A: waiting, rows a1; B: waiting, rows b1'));
      },
      detail: said },
    { label: '  (control) while a first read, and a reload\'s new job objects, whose 90-day read fails set it, as before — no read of those jobs\' last 90 days has worked — and so does a recovery pass that brings a job new to the list (a restored project) beside jobs read before',
      run: async () => {
        const o = {};
        let L = rowLoader(file);
        L.jobs([{ id: 'A', dailyRows: [] }]);
        L.world.recentFails = { status: 503 };
        await L.load();
        o.first = L.recentFailed();
        o.reload = (await reloadOutage(file, { fails: { status: 503 } })).flag;
        L = rowLoader(file);
        const A = { id: 'A', dailyRows: [] }, B = { id: 'B', dailyRows: [] }, R = { id: 'R', dailyRows: [] };
        L.jobs([A, B]);
        L.world.recent = RECENT2;
        L.world.answers = [OFF()];
        await L.load();
        await L.fire();
        L.jobs([A, B, R]);
        L.world.recentFails = { status: 503 };
        await L.load();
        o.restored = L.recentFailed();
        return is(o, o.first === true && o.reload === true && o.restored === true);
      },
      detail: said },
  ];
}

// The backfill tried again. The first read of A's and B's rows, as in
// firstRead, its reads of every row answering `answers` in turn: rows, an
// Error a read fails with (OFF), or a promise of either, held open. `setup`
// sets the world before the read, `after` acts once it is made; `opts` goes
// to the loader ({ cached: true }).
const OFF = () => new Error('offline');
const flush = () => new Promise(resolve => setImmediate(resolve));
async function retried(file, { answers, autoReport = false, opts, setup, after } = {}) {
  const L = rowLoader(file, { autoReport });
  const A = { id: 'A', dailyRows: [] }, B = { id: 'B', dailyRows: [] };
  L.jobs([A, B]);
  L.world.recent = RECENT2;
  L.world.every = EVERY2;
  L.world.answers = answers.slice();
  if (setup) setup(L);
  await L.load(opts);
  if (after) after(L, [A, B]);
  const count = re => L.world.log.filter(x => re.test(x)).length;
  return { L, jobs: [A, B], state: () => jobState(L, [A, B]), redraws: () => count(/^redrew/), warned: () => count(/^warned$/),
           text: () => ({ failed: L.failed(), pending: L.pending(), reads: L.world.reads, state: jobState(L, [A, B]), log: L.world.log.join(', ') }) };
}
function retryChecks(file) {
  const said = got => (got ? JSON.stringify(got.o) : 'no result');
  const is = (o, ok) => ({ ok, o });
  const WAITING = 'A: waiting, rows a1; B: waiting, rows b1', LANDED = 'A: in hand, landed, rows a0 a1; B: in hand, landed, rows b1';
  return [
    { label: 'a backfill whose first try fails (2 s after the 90-day read) sets _drBackfillFailed, redraws once — for the line over the cards — and tries again 2 s on; _drBackfillDone settles with that first try, the retry still to come, and the jobs keep waiting',
      run: async () => {
        const r = await retried(file, { answers: [OFF()] });
        let settled = false;
        r.L.done().then(() => { settled = true; });
        await flush();
        const o = { setFirst: r.L.pending(), settledBefore: settled };
        o.fired = await r.L.fire();
        await flush();
        Object.assign(o, { settled, redraws: r.redraws() }, r.text());
        return is(o, same(o.setFirst, [2000]) && o.settledBefore === false && o.fired === 2000 && o.settled === true
          && o.failed === true && same(o.pending, [2000]) && o.redraws === 1 && o.state === WAITING
          && o.log === 'read 90 days from 2026-09-01, read every row, warned, redrew, 0 of 2 in hand');
      },
      detail: said },
    { label: '  its tries again come 2 s, 5 s, 15 s, 30 s, 1, 2 and 5 minutes apart, then every 5 minutes, while they fail: each reads every row anew and warns, none redraws again, the jobs keep waiting and _drBackfillFailed holds',
      run: async () => {
        const r = await retried(file, { answers: Array.from({ length: 9 }, OFF) });
        const fired = [];
        for (let i = 0; i < 9; i++) fired.push(await r.L.fire());
        const o = { fired, warned: r.warned(), redraws: r.redraws(), ...r.text() };
        delete o.log;
        return is(o, same(fired, [2000, 2000, 5000, 15000, 30000, 60000, 120000, 300000, 300000]) && same(o.pending, [300000])
          && o.reads === 9 && o.warned === 9 && o.redraws === 1 && o.failed === true && o.state === WAITING);
      },
      detail: said },
    { label: '  the try that works takes the older rows in, lands every job it marked (out of _drHistoryWaiting, into _drHistoryLanded), clears _drBackfillFailed and redraws, with both in hand; nothing more is tried',
      run: async () => {
        const r = await retried(file, { answers: [OFF(), OFF(), EVERY2] });
        await r.L.fire(); await r.L.fire();
        const flagBefore = r.L.failed();
        await r.L.fire();
        const o = { flagBefore, redraws: r.redraws(), ...r.text() };
        return is(o, o.flagBefore === true && o.failed === false && o.pending.length === 0 && o.state === LANDED && o.redraws === 2
          && /, redrew, 2 of 2 in hand$/.test(o.log));
      },
      detail: said },
    { label: '  a newer read of the rows (here a recovery pass of the same jobs) takes over: the first call\'s try again, when it comes, reads nothing and sets no other, while the newer call\'s own failure sets the flag and its own tries carry on, 2 s then 5 s, until one works and clears it',
      run: async () => {
        const r = await retried(file, { answers: [OFF()] });
        await r.L.fire();
        r.L.world.answers = [OFF(), OFF(), EVERY2];
        await r.L.load();
        const o = { bothSet: r.L.pending() };
        const reads = r.L.world.reads;
        o.oldFired = await r.L.fire();
        o.oldRead = r.L.world.reads - reads;
        o.afterOld = r.L.pending();
        await r.L.fire();
        o.afterNewFails = { failed: r.L.failed(), pending: r.L.pending() };
        await r.L.fire();
        o.afterNewFailsAgain = r.L.pending();
        await r.L.fire();
        Object.assign(o, r.text());
        delete o.log;
        return is(o, same(o.bothSet, [2000, 2000]) && o.oldFired === 2000 && o.oldRead === 0 && same(o.afterOld, [2000])
          && o.afterNewFails.failed === true && same(o.afterNewFails.pending, [2000]) && same(o.afterNewFailsAgain, [5000])
          && o.failed === false && o.pending.length === 0 && o.state === LANDED);
      },
      detail: said },
    { label: '  an older call\'s try that works once a newer call has begun lands its own jobs but leaves _drBackfillFailed to the newest, whose own try that works clears it',
      run: async () => {
        let release;
        const held = new Promise(resolve => { release = resolve; });
        const r = await retried(file, { answers: [OFF(), held, EVERY2] });
        await r.L.fire();
        const s = r.L.start();
        if (!s) return is({ why: 'its first try failing set no try again', ...r.text() }, false);
        await flush();
        await r.L.load();
        release(EVERY2);
        await s.ran;
        const o = { oldWorked: { failed: r.L.failed(), state: r.state() } };
        await r.L.fire();
        Object.assign(o, r.text());
        delete o.log;
        return is(o, o.oldWorked.failed === true && o.oldWorked.state === LANDED && o.failed === false && o.pending.length === 0 && o.state === LANDED);
      },
      detail: said },
    { label: '  (control) a first try that fails once a newer read has begun sets no flag, redraws nothing and tries nothing again: the newer one\'s own try decides',
      run: async () => {
        const r = await retried(file, { answers: [OFF(), EVERY2] });
        await r.L.load();
        await r.L.fire();
        const o = { mid: { failed: r.L.failed(), pending: r.L.pending(), redraws: r.redraws() } };
        await r.L.fire();
        Object.assign(o, r.text());
        delete o.log;
        return is(o, o.mid.failed !== true && same(o.mid.pending, [2000]) && o.mid.redraws === 0 && o.failed !== true
          && o.pending.length === 0 && o.state === LANDED);
      },
      detail: said },
    { label: '  (control) and a first try that fails sets no flag, redraws nothing and tries nothing again once the session is over (_fctSessionOver), on the report robot\'s page (_AUTO_REPORT), for this browser\'s copy once the server\'s jobs loaded during its read, or with none of its jobs still waiting, each landed meanwhile by its own Reload',
      run: async () => {
        const cases = {
          over: await retried(file, { answers: [OFF()], setup: L => { L.world.sessionOver = true; } }),
          robot: await retried(file, { answers: [OFF()], autoReport: true }),
          cached: await retried(file, { answers: [OFF()], opts: { cached: true }, setup: L => { L.world.loadedDuring = true; } }),
          reloaded: await retried(file, { answers: [OFF()], after: (L, jobs) => jobs.forEach(p => L.land(p)) }),
        };
        const o = {};
        for (const [k, r] of Object.entries(cases)) {
          await r.L.fire();
          o[k] = { redraws: r.redraws(), ...r.text() };
          delete o[k].log;
        }
        return is(o, Object.values(o).every(c => c.failed !== true && c.pending.length === 0 && c.redraws === 0 && c.reads === 1));
      },
      detail: said },
    { label: '  a try again set before the session ended, or before its jobs were landed by their own Reload, reads nothing when it comes and sets no other',
      run: async () => {
        const o = {};
        for (const [k, act] of [['ended', (L) => { L.world.sessionOver = true; }], ['reloaded', (L, jobs) => jobs.forEach(p => L.land(p))]]) {
          const r = await retried(file, { answers: [OFF(), EVERY2] });
          await r.L.fire();
          const set = r.L.pending(), reads = r.L.world.reads;
          act(r.L, r.jobs);
          await r.L.fire();
          o[k] = { set, read: r.L.world.reads - reads, pending: r.L.pending(), state: r.state() };
        }
        return is(o, same(o.ended.set, [2000]) && o.ended.read === 0 && o.ended.pending.length === 0
          && same(o.reloaded.set, [2000]) && o.reloaded.read === 0 && o.reloaded.pending.length === 0);
      },
      detail: said },
    // A try again that finds nothing left to wait for: every job it waited
    // for read whole meanwhile, by its own Reload. The flags it left set kept
    // a later read's wait reading as this failure.
    { label: '  a try again that finds every job it waited for landed meanwhile, each by its own Reload, makes no read and clears both flags, _drBackfillFailed and _drRecentFailed (set here by a 90-day read that failed too): nothing is missing now',
      run: async () => {
        const r = await retried(file, { answers: [OFF(), EVERY2], setup: L => { L.world.recentFails = { status: 503 }; } });
        await r.L.fire();
        const o = { set: { failed: r.L.failed(), recent: r.L.recentFailed(), pending: r.L.pending() } };
        r.jobs.forEach(p => r.L.land(p));
        const reads = r.L.world.reads;
        o.fired = await r.L.fire();
        Object.assign(o, { read: r.L.world.reads - reads, failed: r.L.failed(), recent: r.L.recentFailed(), pending: r.L.pending() });
        return is(o, o.set.failed === true && o.set.recent === true && same(o.set.pending, [2000]) && o.fired === 2000
          && o.read === 0 && o.failed === false && o.recent === false && o.pending.length === 0);
      },
      detail: said },
    { label: '  (control) while a try again of a read no longer the newest, or one come after the session ended, returns at once and clears neither, though every job it waited for was landed meanwhile: the flags are the newest read\'s',
      run: async () => {
        const o = {};
        // A newer read of the same jobs began after the first read's first try failed.
        let r = await retried(file, { answers: [OFF(), OFF(), OFF()], setup: L => { L.world.recentFails = { status: 503 }; } });
        await r.L.fire();
        await r.L.load();
        r.jobs.forEach(p => r.L.land(p));
        let reads = r.L.world.reads;
        await r.L.fire();
        o.older = { read: r.L.world.reads - reads, failed: r.L.failed(), recent: r.L.recentFailed() };
        // The session over.
        r = await retried(file, { answers: [OFF(), EVERY2], setup: L => { L.world.recentFails = { status: 503 }; } });
        await r.L.fire();
        r.L.world.sessionOver = true;
        r.jobs.forEach(p => r.L.land(p));
        reads = r.L.world.reads;
        await r.L.fire();
        o.ended = { read: r.L.world.reads - reads, failed: r.L.failed(), recent: r.L.recentFailed() };
        return is(o, Object.values(o).every(c => c.read === 0 && c.failed === true && c.recent !== false));
      },
      detail: said },
    // The backfill's read merged only where it held more rows than the 90-day
    // read: a try again minutes on, after rows were removed meanwhile, read
    // fewer, an older one among them, which was left out while every job was
    // marked as having its history.
    { label: '  the backfill merges every row it read, whatever their number — the merge adds only rows not in hand: a full read with fewer rows than the 90-day read had (two of B\'s removed meanwhile), holding an older one of A\'s, takes that row in, at a first try or a try again, every job landing and marked as having its history (_drFullLoaded)',
      run: async () => {
        const RECENT3 = [dr('a1', 'A', '2026-11-20'), dr('b1', 'B', '2026-10-02'), dr('b2', 'B', '2026-10-09')];
        const FEWER = [dr('a0', 'A', '2025-03-01'), dr('a1', 'A', '2026-11-20')];
        const o = {};
        for (const [k, answers] of [['first try', [FEWER]], ['a try again', [OFF(), FEWER]]]) {
          const r = await retried(file, { answers, setup: L => { L.world.recent = RECENT3; } });
          for (let n = 0; n < 4 && r.L.pending().length; n++) await r.L.fire();
          o[k] = { state: r.state(), fullLoaded: r.jobs.map(p => p._drFullLoaded === true), failed: r.L.failed(), pending: r.L.pending() };
        }
        return is(o, Object.values(o).every(c => c.state === 'A: in hand, landed, rows a0 a1; B: in hand, landed, rows b1 b2'
          && same(c.fullLoaded, [true, true]) && c.failed !== true && c.pending.length === 0));
      },
      detail: said },
    { label: '  (control) and a full read of the rows already in hand adds none of them twice: the 90-day read\'s, read again at a try again, are each on their job once',
      run: async () => {
        const r = await retried(file, { answers: [OFF(), RECENT2.slice()] });
        await r.L.fire(); await r.L.fire();
        const o = r.text();
        delete o.log;
        return is(o, o.state === 'A: in hand, landed, rows a1; B: in hand, landed, rows b1' && o.failed === false && o.pending.length === 0);
      },
      detail: said },
    { label: '  where the read\'s own 90-day read failed too, the first try failing leaves _drRecentFailed set beside _drBackfillFailed — the jobs with no entry in hand, the line over the cards says "Daily entries" — and the try again that works takes every row in, lands both jobs and clears the two',
      run: async () => {
        const r = await retried(file, { answers: [OFF(), EVERY2], setup: L => { L.world.recentFails = { status: 503 }; } });
        const o = { atLoad: { recent: r.L.recentFailed(), state: r.state() } };
        await r.L.fire();
        o.failedTry = { failed: r.L.failed(), recent: r.L.recentFailed(), pending: r.L.pending() };
        await r.L.fire();
        Object.assign(o, { recent: r.L.recentFailed() }, r.text());
        delete o.log;
        return is(o, o.atLoad.recent === true && o.atLoad.state === 'A: waiting, rows none; B: waiting, rows none'
          && o.failedTry.failed === true && o.failedTry.recent === true && same(o.failedTry.pending, [2000])
          && o.failed === false && o.recent === false && o.state === LANDED && o.pending.length === 0);
      },
      detail: said },
    { label: '  (control) _drBackfillDone settles once the first try is over, worked or failed: the report robot waits on that try alone',
      run: async () => {
        const o = {};
        for (const [k, answers] of [['worked', [EVERY2]], ['failed', [OFF()]]]) {
          const r = await retried(file, { answers });
          let settled = false;
          r.L.done().then(() => { settled = true; });
          await flush();
          const before = settled;
          await r.L.fire();
          await flush();
          o[k] = { before, after: settled };
        }
        return is(o, o.worked.before === false && o.worked.after === true && o.failed.before === false && o.failed.after === true);
      },
      detail: said },
  ];
}

// reloadDailyRows, the page's own — a job's Reload in Daily Tracking — over
// a stand-in fetch answering `answer` ({ status, body }, status 200 unless
// said, or an Error the request fails with), for job J1 marked waiting for
// its older rows unless `waiting` is false. projectsList holds J1 and the
// `others`, [id, waiting] each; `flags`, [_drBackfillFailed,
// _drRecentFailed], sets the two as a failed backfill left them. What became
// of the mark, the rows the job holds, what it did, and the flags after.
async function reloadRun(file, answer, { waiting = true, others = [], flags = [false, false] } = {}) {
  const src = pageText(file), log = [];
  const api = new Function('answer', 'log', 'division', 'otherJobs', 'flags', `
    const _drHistoryWaiting = new WeakSet(), _drHistoryLanded = new WeakSet();
    let [_drBackfillFailed, _drRecentFailed] = flags;
    const API_BASE = '/api', DIVISION = division, fctToken = 'token-1';
    let dailyViewProjId = 'J1', _aggCacheRowCount = 0, _projSubAggCacheRowCount = 0;
    const p = { id: 'J1', dailyRows: [{ id: 'r9', date: '2026-11-02' }] };
    const projectsList = [p, ...otherJobs.map(([id, waits]) => {
      const q = { id, dailyRows: [] };
      if (waits) _drHistoryWaiting.add(q);
      return q;
    })];
    const getProj = id => (id === 'J1' ? p : null);
    const document = { getElementById: () => null };
    const fetch = async url => {
      log.push('read ' + url);
      if (answer instanceof Error) throw answer;
      const status = answer.status || 200;
      return { status, ok: status >= 200 && status < 300, json: async () => answer.body };
    };
    const logout = () => log.push('logged out');
    const renderDailyTable = () => log.push('table drawn');
    const apiGet = async () => { log.push('read the old blob'); return null; };
    const drPostBulk = () => log.push('posted');
    const _drIsInjectedRow = () => false;
    ${feedBlockOf(src, ['dailyViewProjId', '_aggCacheRowCount', '_projSubAggCacheRowCount', 'renderDailyTable']) || 'const _drRowHasPendingWrite = () => false;'}
    const console = { warn: () => log.push('warned'), log: () => {} };
    ${optionalFunction(src, '_mergeReloadedRows')}
    ${declaredFunction(src, 'reloadDailyRows')}
    return { p, mark: () => _drHistoryWaiting.add(p), reload: () => reloadDailyRows('J1'),
             flags: () => ({ failed: _drBackfillFailed, recent: _drRecentFailed }),
             state: () => (_drHistoryWaiting.has(p) ? 'waiting' : 'in hand') + (_drHistoryLanded.has(p) ? ', landed' : '') };`)(answer, log, pageDivision(src), others, flags);
  if (waiting) api.mark();
  await api.reload();
  return { state: api.state(), rows: (api.p.dailyRows || []).map(r => r.id).join(' '), log: log.join(', '), flags: api.flags() };
}
function reloadChecks(file) {
  const div = pageDivision(pageText(file));
  const said = got => (got ? JSON.stringify(got.o) : 'no result');
  const is = (o, ok) => ({ ok, o });
  const ROWS = [{ id: 'r0', date: '2025-03-01' }, { id: 'r9', date: '2026-11-02' }];
  return [
    { label: `a job's own Reload in Daily Tracking (reloadDailyRows, /api/daily-rows?division=${div}&projectId=…) that reads all its rows — an array, and no hasMore, false or left out, an empty one too — has its history in hand: out of _drHistoryWaiting, into _drHistoryLanded, its rows taken`,
      run: async () => {
        const o = {
          whole:  await reloadRun(file, { body: { rows: ROWS, hasMore: false } }),
          noFlag: await reloadRun(file, { body: { rows: ROWS } }),
          empty:  await reloadRun(file, { body: { rows: [], hasMore: false } }),
        };
        return is(o, o.whole.state === 'in hand, landed' && o.whole.rows === 'r0 r9' && o.whole.log === `read /api/daily-rows?division=${div}&projectId=J1, table drawn`
          && o.noFlag.state === 'in hand, landed' && o.noFlag.rows === 'r0 r9' && o.empty.state === 'in hand, landed' && o.empty.rows === '');
      },
      detail: said },
    { label: '  (control) and one that does not keeps the job waiting: more rows than came (hasMore), rows that are not an array, an answer that is not OK, a 401 (signed out), a request that fails',
      run: async () => {
        const o = {
          more:    await reloadRun(file, { body: { rows: ROWS, hasMore: true } }),
          notRows: await reloadRun(file, { body: { rows: null, hasMore: false } }),
          noBody:  await reloadRun(file, { body: null }),
          string:  await reloadRun(file, { body: { rows: 'r0', hasMore: false } }),
          down:    await reloadRun(file, { status: 503, body: { rows: ROWS } }),
          signedOut: await reloadRun(file, { status: 401, body: { rows: ROWS } }),
          failed:  await reloadRun(file, new Error('network down')),
        };
        return is(o, Object.values(o).every(c => c.state === 'waiting') && o.signedOut.log.endsWith('logged out') && o.failed.log.endsWith('warned, table drawn'));
      },
      detail: said },
    { label: '  (control) a job that was not waiting is left so, not marked landed',
      run: async () => {
        const o = await reloadRun(file, { body: { rows: ROWS, hasMore: false } }, { waiting: false });
        return is(o, o.state === 'in hand' && o.rows === 'r0 r9');
      },
      detail: said },
    // The last job a failed backfill left waiting, landed by its own Reload:
    // nothing is missing, and the flags it left set kept the next read's
    // wait reading as that failure, the line over the cards with it.
    { label: '  and where the job it lands is the last that waits — no other job in projectsList does — it clears _drBackfillFailed and _drRecentFailed: nothing is missing now',
      run: async () => {
        const o = {
          alone:  await reloadRun(file, { body: { rows: ROWS, hasMore: false } }, { flags: [true, true] }),
          others: await reloadRun(file, { body: { rows: ROWS, hasMore: false } }, { flags: [true, true], others: [['J2', false], ['J3', false]] }),
          empty:  await reloadRun(file, { body: { rows: [], hasMore: false } }, { flags: [true, false], others: [['J2', false]] }),
        };
        return is(o, Object.values(o).every(c => c.state === 'in hand, landed' && same(c.flags, { failed: false, recent: false })));
      },
      detail: said },
    { label: '  (control) while landing it with another job still waiting leaves both set, as does a Reload that lands nothing: more rows to come (hasMore), an answer that is not OK',
      run: async () => {
        const o = {
          another: await reloadRun(file, { body: { rows: ROWS, hasMore: false } }, { flags: [true, true], others: [['J2', true], ['J3', false]] }),
          more:    await reloadRun(file, { body: { rows: ROWS, hasMore: true } }, { flags: [true, true] }),
          down:    await reloadRun(file, { status: 503, body: {} }, { flags: [true, true] }),
        };
        return is(o, o.another.state === 'in hand, landed' && o.more.state === 'waiting' && o.down.state === 'waiting'
          && Object.values(o).every(c => same(c.flags, { failed: true, recent: true })));
      },
      detail: said },
  ];
}

// The page's own row loader (_loadAndMigrateDailyRows) with its own reads of
// the rows — drGetAll for the last 90 days, drGetEvery for the rest, or, on a
// page from before it, drGetAll() alone — over a stand-in for /api/daily-rows
// that pages as api/daily-rows.js does: 10,000 rows a page unless fewer are
// asked for, in job order (project_id, then date, then as entered), from
// `offset`, with hasMore where the page is full. world.store holds the
// server's rows; world.fail, the answers to the read of every row that fail,
// each once: { offset, status } answers that page so, { offset, error } fails
// its request. The loader's timers are run by hand (fire()). Whether a job is
// in hand is the page's own _drHistoryIn, and whether a try failed its own
// _drBackfillFailed, where the page has them ('not kept' where it has not).
const PAGE_ROWS = 10000;
function pagedLoader(file) {
  const src = pageText(file);
  const world = { since90: '2026-09-01', store: [], fail: [], reads: [], log: [], timers: [] };
  const fetch = async url => {
    const q = new URL(url, 'https://datawatch.test').searchParams;
    const since = q.get('since'), pid = q.get('projectId');
    const limit = Math.min(Math.max(parseInt(q.get('limit'), 10) || PAGE_ROWS, 1), 50000);
    const offset = Math.max(parseInt(q.get('offset'), 10) || 0, 0);
    world.reads.push(`${since ? `since ${since}` : pid ? `job ${pid}` : 'every row'} @${offset}, ${q.get('division')}`);
    const f = since || pid ? -1 : world.fail.findIndex(x => x.offset === offset);
    if (f >= 0) {
      const [x] = world.fail.splice(f, 1);
      if (x.error) throw new Error(x.error);
      return { status: x.status, ok: false, json: async () => ({ error: 'server error' }) };
    }
    const rows = world.store.filter(r => (!since || r.date >= since) && (!pid || r._projectId === pid))
      .sort((a, b) => a._projectId.localeCompare(b._projectId) || a.date.localeCompare(b.date) || a.seq - b.seq);
    const page = rows.slice(offset, offset + limit).map(({ seq, ...r }) => ({ ...r }));
    return { status: 200, ok: true, json: async () => ({ rows: page, hasMore: page.length === limit }) };
  };
  const api = new Function('world', 'fetch', `
    let projectsList = [], _projectsLoaded = true, _drBackfillDone = Promise.resolve();
    let archivedProjects = [];
    ${optionalFunction(src, '_drJobs')}
    const _drHistoryWaiting = new WeakSet(), _drHistoryLanded = new WeakSet(), _drHistoryJobs = new WeakSet();
    ${[...RETRY_DECLS, ...RECENT_DECLS, ...SEEN_DECLS].map(n => optionalDecl(src, n)).join('\n    ')}
    const _AUTO_REPORT = false;
    const _fctSessionOver = () => false;
    ${optionalFunction(src, '_drHistoryIn')}
    ${extractFunction(src, '_dailySortDate')}
    const API_BASE = '/api', fctToken = 'token-1', DIVISION = ${JSON.stringify(pageDivision(src))};
    const console = { warn: () => world.log.push('warned'), log: () => {} };
    const logout = () => world.log.push('logged out');
    const _localDateStr = () => world.since90;
    const _drIsInjectedRow = () => false;
    ${feedBlockOf(src, src.includes('function _drJobs(') ? ['_drJobs'] : [])}
    const drPostBulk = async () => { world.log.push('moved embedded rows'); };
    const _projBlob = p => p;
    const _redrawJobFigures = () => world.log.push('redrew');
    const setTimeout = (fn, ms) => { world.timers.push([fn, ms]); return world.timers.length; };
    ${declaredFunction(src, 'drGetAll')}
    ${src.includes('function drGetEvery(') ? declaredFunction(src, 'drGetEvery') : ''}
    ${declaredFunction(src, '_loadAndMigrateDailyRows')}
    return {
      jobs: js => { projectsList = js; },
      load: opts => _loadAndMigrateDailyRows(opts),
      // The next timer run, awaited: the backfill's first try, then each try again.
      fire: async () => { const t = world.timers.shift(); if (!t) return null; await t[0](); return t[1]; },
      done: () => _drBackfillDone,
      pending: () => world.timers.map(([, ms]) => ms),
      inHand: p => (typeof _drHistoryIn === 'function' ? _drHistoryIn(p) : 'not kept'),
      failed: () => (typeof _drBackfillFailed === 'undefined' ? 'not kept' : _drBackfillFailed),
    };`)(world, fetch);
  return { world, ...api };
}
// A division with more daily rows than a page holds: 19 jobs of 1,100 rows,
// 20,900 in all, so three pages (10,000, 10,000, 900) with J10 and J19 each
// split across two. Two of each job's rows are within the last 90 days (from
// 2026-09-01), the rest older.
const PAGED_JOBS = Array.from({ length: 19 }, (_, i) => `J${String(i + 1).padStart(2, '0')}`);
function pagedStore() {
  const store = [];
  let seq = 0;
  PAGED_JOBS.forEach(job => {
    for (let n = 0; n < 1100; n++) {
      const date = n === 0 ? '2026-10-05' : n === 1 ? '2026-11-12'
        : `${2024 + (n % 3)}-${String(1 + (n % 8)).padStart(2, '0')}-${String(1 + (n % 28)).padStart(2, '0')}`;
      store.push({ id: `${job}-${n}`, _projectId: job, date, material_cost: '1', seq: seq++ });
    }
  });
  return store;
}
// The first read of the rows of PAGED_JOBS over pagedStore, the read of every
// row answering as `fail` says; `tries` timers run: the backfill's first try
// (2 s after the 90-day read), then each try again.
async function pagedRead(file, { fail = [], tries = 1 } = {}) {
  const L = pagedLoader(file);
  L.world.store = pagedStore();
  L.world.fail = fail.slice();
  const jobs = PAGED_JOBS.map(id => ({ id, dailyRows: [] }));
  L.jobs(jobs);
  await L.load();
  const firstMs = L.pending()[0];
  for (let i = 0; i < tries; i++) await L.fire();
  await L.done();
  const onServer = id => L.world.store.filter(r => r._projectId === id).map(r => r.id).sort();
  const held = p => (p.dailyRows || []).map(r => String(r.id)).sort();
  const short = jobs.filter(p => !same(held(p), onServer(p.id)));
  return {
    firstMs, reads: L.world.reads, pending: L.pending(), failed: L.failed(), log: L.world.log.join(', '),
    rows: jobs.reduce((n, p) => n + (p.dailyRows || []).length, 0),
    // The jobs that do not hold every row the server has for them, none twice.
    short: short.map(p => `${p.id} ${(p.dailyRows || []).length} of ${onServer(p.id).length}`),
    recentOnly: jobs.every(p => same(held(p), [`${p.id}-0`, `${p.id}-1`])),
    whole: jobs.filter(p => p._drFullLoaded === true).length,
    inHand: jobs.filter(p => L.inHand(p) === true).length,
    kept: L.inHand(jobs[0]) !== 'not kept',
  };
}
const PAGED_ABOUT = 'more daily rows than a page holds: every page of them read, or none of them taken';
function pagedChecks(file) {
  const div = pageDivision(pageText(file));
  const said = got => (got ? JSON.stringify(got.o) : 'no result');
  const is = (o, ok) => ({ ok, o });
  const EVERY_PAGE = [`since 2026-09-01 @0, ${div}`, `every row @0, ${div}`, `every row @10000, ${div}`, `every row @20000, ${div}`];
  // A first try that failed: every job keeps waiting with its last 90 days
  // alone, none of the older rows any page brought taken in, none marked read
  // whole; _drBackfillFailed holds and a try again is set 2 s on.
  const notTaken = r => r.recentOnly && r.whole === 0 && r.kept && r.inHand === 0 && r.failed === true && same(r.pending, [2000]);
  return [
    { label: `the row loader's backfill reads every page of the division's rows as the server sends them — /api/daily-rows?division=${div}, then offset=10000 and offset=20000, 10,000 rows a page — and all 20,900, over 19 jobs (two split across pages), reach their jobs: each holds every row it has on the server, none twice`,
      run: async () => {
        const r = await pagedRead(file);
        return is({ reads: r.reads, rows: r.rows, short: r.short.slice(0, 6), firstMs: r.firstMs },
          r.firstMs === 2000 && same(r.reads, EVERY_PAGE) && r.rows === 20900 && r.short.length === 0);
      },
      detail: said },
    { label: '  and once they are in, every job is in hand (_drHistoryIn) and marked read whole (_drFullLoaded, which the PO syncs trust), _drBackfillFailed unset, nothing left to try again',
      run: async () => {
        const r = await pagedRead(file);
        return is({ whole: r.whole, inHand: r.inHand, failed: r.failed, pending: r.pending, kept: r.kept },
          r.whole === 19 && r.kept && r.inHand === 19 && r.failed === false && r.pending.length === 0);
      },
      detail: said },
    { label: '  a page that cannot be read is not taken for the whole history: with the second page answering 503, the first page\'s 10,000 rows are not taken in, no job is marked read whole, every job keeps waiting with its last 90 days alone, _drBackfillFailed is set and a try again set 2 s on',
      run: async () => {
        const r = await pagedRead(file, { fail: [{ offset: 10000, status: 503 }] });
        return is({ reads: r.reads, whole: r.whole, inHand: r.inHand, recentOnly: r.recentOnly, failed: r.failed, pending: r.pending, log: r.log },
          same(r.reads, EVERY_PAGE.slice(0, 3)) && notTaken(r));
      },
      detail: said },
    { label: '  and so where the first page answers 500, and where the third page\'s request fails (offline) after two pages were read',
      run: async () => {
        const first = await pagedRead(file, { fail: [{ offset: 0, status: 500 }] });
        const third = await pagedRead(file, { fail: [{ offset: 20000, error: 'offline' }] });
        const o = c => ({ reads: c.reads.length, whole: c.whole, inHand: c.inHand, recentOnly: c.recentOnly, failed: c.failed, pending: c.pending });
        return is({ first: o(first), third: o(third) }, notTaken(first) && first.reads.length === 2 && notTaken(third) && third.reads.length === 4);
      },
      detail: said },
    { label: '  and the try again, the server answering, reads every page anew and brings every row to its job, every job in hand and read whole, _drBackfillFailed cleared',
      run: async () => {
        const r = await pagedRead(file, { fail: [{ offset: 10000, status: 503 }], tries: 2 });
        return is({ reads: r.reads, short: r.short.slice(0, 6), whole: r.whole, inHand: r.inHand, failed: r.failed, pending: r.pending },
          same(r.reads, [...EVERY_PAGE.slice(0, 3), ...EVERY_PAGE.slice(1)]) && r.rows === 20900 && r.short.length === 0
          && r.whole === 19 && r.inHand === 19 && r.failed === false && r.pending.length === 0);
      },
      detail: said },
  ];
}

// The stage fixtures, plus jobs spread over the months of 2026 (two in one
// month, the first and last days of quarters, spend spread over a quarter);
// jobs filed under a year by hand with Set years, whose own dates point at
// another month or year; and jobs whose year comes from a date of another
// kind than their stage's own, with no date of their own kind, or from a
// month that is not 01-12, which have a year and no month.
const filedIn = (year, o) => ({ ...dated(o), 'home-year': year });
const PERIODED = STAGED.concat([
  // Completed, by Projected Completion.
  dated({ id: 'p1', name: 'Done Jan 1', status: 'Complete', contract: 50000, bid: 45000, actual: 40000, projected: 40000,
          end: '2026-01-01' }),
  dated({ id: 'p2', name: 'Done Feb', status: 'Complete', contract: 120000, bid: 100000, actual: 90000, projected: 90000,
          end: '2026-02-14' }),
  dated({ id: 'p3', name: 'Done Feb Unpriced', status: 'Complete', contract: 0, bid: 30000, actual: 28000, projected: 28000,
          end: '2026-02-27' }),
  dated({ id: 'p4', name: 'Done Jun 30', status: 'Complete', contract: 70000, bid: 60000, actual: 66000, projected: 66000,
          end: '2026-06-30' }),
  dated({ id: 'p5', name: 'Done Dec 31', status: 'Closed', contract: 60000, bid: 55000, actual: 61000, projected: 61000,
          end: '2026-12-31' }),
  // Finished in 2024 and filed under 2026; finished in March 2026 and filed under 2025.
  filedIn('2026', { id: 'p6', name: 'Done Filed 2026', status: 'Complete', contract: 80000, bid: 70000, actual: 65000,
                    projected: 65000, end: '2024-05-01' }),
  filedIn('2025', { id: 'p7', name: 'Done Filed 2025', status: 'Complete', contract: 40000, bid: 35000, actual: 30000,
                    projected: 30000, end: '2026-03-01' }),
  // Finished, with only a Start Date: 2026 is its year, and it has no month.
  // It did not finish in May, the month it started.
  dated({ id: 'p8', name: 'Done Start Only', status: 'Complete', contract: 30000, bid: 25000, actual: 24000, projected: 24000,
          start: '2026-05-20' }),
  // In progress, by Start Date: the last day of Q1, the first of Q2 (Live A's
  // month too), and one whose spend runs on through the quarter it started in.
  dated({ id: 'q1', name: 'Live Mar 31', status: 'In Progress', contract: 250000, bid: 200000, actual: 50000, projected: 210000,
          start: '2026-03-31' }),
  dated({ id: 'q2', name: 'Live Apr 1', status: 'In Progress', contract: 90000, bid: 80000, actual: 10000, projected: 85000,
          start: '2026-04-01' }),
  dated({ id: 'q3', name: 'Live Spread', status: 'In Progress', contract: 100000, bid: 90000, actual: 60000, projected: 95000,
          start: '2026-07-06', days: ['2026-07-06', '2026-08-03', '2026-09-14'], costs: [10000, 20000, 30000] }),
  filedIn('2026', { id: 'q4', name: 'Live Filed 2026', status: 'In Progress', contract: 150000, bid: 120000, actual: 30000,
                    projected: 125000, start: '2027-01-15' }),
  // In progress with only a Projected Completion, due in November: no month,
  // where it went under the month it is due to finish. And one with only a
  // daily entry, imported day-first as 25/3/2026, which reads as month 25: no
  // month either, where it dropped out of its year.
  dated({ id: 'q5', name: 'Live Due Only', status: 'In Progress', contract: 80000, bid: 70000, actual: 15000, projected: 72000,
          end: '2026-11-15' }),
  dated({ id: 'q6', name: 'Live Day-First', status: 'In Progress', contract: 60000, bid: 50000, actual: 12000, projected: 52000,
          days: ['25/3/2026'] }),
  // Awarded, by Start Date: the last day of Q3 and the first of Q4.
  dated({ id: 'r1', name: 'Awarded Sep 30', status: 'Awarded', contract: 200000, bid: 170000, actual: 0, projected: 170000,
          start: '2026-09-30' }),
  dated({ id: 'r2', name: 'Awarded Oct 1', status: 'Awarded', contract: 120000, bid: 100000, actual: 0, projected: 100000,
          start: '2026-10-01' }),
  dated({ id: 'r3', name: 'Awarded Nov', status: 'Awarded', contract: 300000, bid: 260000, actual: 0, projected: 260000,
          start: '2026-11-03', end: '2027-06-30' }),
  filedIn('2026', { id: 'r4', name: 'Awarded Filed 2026', status: 'Awarded', contract: 0, bid: 40000, actual: 0,
                    projected: 40000 }),
  // Awarded with only a Projected Completion, in August: no month.
  dated({ id: 'r5', name: 'Awarded Due Only', status: 'Awarded', contract: 90000, bid: 75000, actual: 0, projected: 75000,
          end: '2026-08-20' }),
]);
// Where those land in 2026, month by month: '2026-?' is "month not set".
const ROWS_2026 = {
  done: { '2026-01': ['Done Jan 1'], '2026-02': ['Done Feb', 'Done Feb Unpriced'], '2026-06': ['Done Jun 30'],
          '2026-07': ['Done B'], '2026-10': ['Nearly Done'], '2026-12': ['Done Dec 31'],
          '2026-?': ['Done Filed 2026', 'Done Start Only'] },
  ip:   { '2026-03': ['Live Mar 31'], '2026-04': ['Live A', 'Live Apr 1'], '2026-05': ['Live Unpriced'],
          '2026-07': ['Live Spread'], '2026-?': ['Live Filed 2026', 'Live Due Only', 'Live Day-First'] },
  aw:   { '2026-09': ['Awarded Sep 30'], '2026-10': ['Awarded Oct 1'], '2026-11': ['Awarded Nov'],
          '2026-?': ['Awarded Filed 2026', 'Awarded Due Only'] },
};
// Of 2026's jobs with no month, how many each stage has filed by hand and how
// many dated otherwise: what a quarter or a month leaves out. Of those dated
// otherwise, `unread` have a month that cannot be read (Live Day-First's 25).
const NO_MONTH_2026 = { done: { hand: 1, other: 1, unread: 0 }, ip: { hand: 1, other: 2, unread: 1 },
                        aw: { hand: 1, other: 1, unread: 0 } };

const MM = Array.from({ length: 12 }, (_, i) => String(i + 1).padStart(2, '0'));
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September',
                     'October', 'November', 'December'];
const QUARTERS = { Q1: ['01', '02', '03'], Q2: ['04', '05', '06'], Q3: ['07', '08', '09'], Q4: ['10', '11', '12'] };
const PARTS = [...Object.keys(QUARTERS), ...MM];
const STAGE_KEYS = ['done', 'ip', 'aw'];
// A bucket's figures of the jobs counted in it, and those of cost. A job
// counts in one row — its count, contract and bid budget — while its cost
// counts where each daily entry is dated (_homePeriodView): those are held
// to stageCostRows, worked out apart from the page in each file's checks.
const JOB_FIELDS = ['jobs', 'contract', 'bid', 'profitBase', 'gpJobs', 'subst', 'noContract'];
const COST_FIELDS = ['actual', 'profit', 'gp'];
const BUCKET_FIELDS = [...JOB_FIELDS, ...COST_FIELDS];
const COUNTS = new Set(['jobs', 'gpJobs', 'subst', 'noContract']);
const ALL = { year: '', part: '' };
const whole = year => ({ year, part: '' });
const partOf = (year, part) => ({ year, part });
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
// The same, whatever order each object's keys were set in.
const canon = v => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object'
  ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canon(v[k])])) : v);
const sameDeep = (a, b) => same(canon(a), canon(b));
// The same records without their ids, for the checks of what else they hold.
const noIds = v => (v === undefined ? v : JSON.parse(JSON.stringify(v, (k, x) => (k === 'id' ? undefined : x))));
// The jobs counted in a bucket: a view's lines for them (jobs 1) — not the
// lines of jobs counted elsewhere whose cost dated here counts here (away,
// jobs 0) — or the year aggregation's records, which count each job whole.
const ownOf = list => list.filter(j => j.jobs !== 0);
const awayIds = list => list.filter(j => j.jobs === 0).map(j => j.id).sort();
// The same jobs, each once, by id: the order is the breakdown's to choose.
const sameJobs = (a, b) => {
  const x = ownOf(a).map(j => j.id), y = ownOf(b).map(j => j.id);
  return x.length === y.length && new Set(x).size === x.length && x.every(id => y.includes(id));
};
// The view sums the same records in the same order as the year aggregation,
// so where it stands for a year bucket its jobs' figures must match exactly.
const sameBucket = (a, b) => !!a && !!b && JOB_FIELDS.every(f => a[f] === b[f]) && sameJobs(a.list, b.list);
const bucketDiff = (a, b) => (!a || !b ? `no ${a ? 'year' : 'period'} bucket`
  : JOB_FIELDS.filter(f => a[f] !== b[f]).map(f => `${f} ${a[f]} vs ${b[f]}`)
      .concat(sameJobs(a.list, b.list) ? [] : ['not the same jobs']).join(', ') || 'same');
// Two views' rows for the same months: the same jobs, the same cost, from
// the same jobs counted elsewhere.
const sameRow = (a, b) => sameBucket(a, b) && COST_FIELDS.every(f => near(a[f], b[f])) && same(awayIds(a.list), awayIds(b.list));
// Rows added together sum in another order than the bucket did: money to the
// cent. Against the year aggregation, the jobs' figures alone (JOB_FIELDS).
const addsUpTo = (cs, b, fields = BUCKET_FIELDS) => fields.every(f => {
  const sum = cs.reduce((s, c) => s + c[f], 0);
  return COUNTS.has(f) ? sum === b[f] : near(sum, b[f]);
}) && sameJobs(cs.flatMap(c => c.list), b.list);
// Where the jobs are: each row's jobs counted in it, rows of cost alone left out.
const rowsText = rows => Object.keys(rows).sort().filter(k => ownOf(rows[k].list).length)
  .map(k => `${k} ${ownOf(rows[k].list).map(j => j.name).sort().join(' + ')}`).join('; ') || '(none)';
// Where the cost is: each row's cost, to the dollar.
const stageCostText = rows => Object.keys(rows).sort().map(k => `${k || '""'} ${Math.round(rows[k].actual)}`).join('; ') || '(none)';
const wantText = want => Object.keys(want).sort().map(k => `${k} ${want[k].slice().sort().join(' + ')}`).join('; ');
// _homeJobYear's basis, as the aggregation records it on each job: the year,
// the date that gave it, and which date that was.
const by  = (from, date) => ({ year: date.slice(0, 4), from, date });
const on  = date => by('Start Date', date);
const due = date => by('Projected Completion', date);
const byHand = year => ({ year, from: 'year set by hand', date: '' });
const NO_DATE = { year: '', from: '', date: '' };
// The dates that say when each stage happened, which alone give a month, and
// the dates that do not. Written out here rather than lifted, so the page's
// HOME_OWN_DATES is held to them. In Progress's first entry of work, read
// past a material delivery logged ahead of the crew, is named for what it is:
// its "first daily entry of work", a start like its first daily entry.
const OWN   = { done: ['Projected Completion', 'last daily entry'],
                ip: ['Start Date', 'first daily entry', 'first daily entry of work'],
                aw: ['Start Date', 'first daily entry'] };
const OTHER = { done: ['Start Date', 'first daily entry'], ip: ['Projected Completion', 'last daily entry'],
                aw: ['Projected Completion', 'last daily entry'] };
// The month a job record has in its stage, by that rule: from the date its
// year came from when that is of the stage's own kind; for a job in progress
// counted by its Projected Completion, from its first daily entry
// (_homeJobYear's own) when that falls in the same year; else none.
const ownMonth = (b, k) => {
  if (!b || !b.date) return '';
  const d = OWN[k].includes(b.from) ? b.date
    : k === 'ip' && b.own && OWN[k].includes(b.own.from) && String(b.own.date).slice(0, 4) === b.year ? String(b.own.date) : '';
  return /^(0[1-9]|1[0-2])$/.test(d.slice(5, 7)) ? d.slice(5, 7) : '';
};
// Months a date can carry that are none: 00, 13, and 25 from 25/3/2026 read month-first.
const BAD_MONTHS = ['2026-00-10', '2026-13-01', '2026-25-03'];

// Cost Booked's entries: on jobs of every stage, and of none. The rowCost the
// checks pass stands in for the page's dailyRowCost and reads amt, a field the
// page does not know, so every figure must come through it.
const entry   = (date, amt) => (amt === undefined ? { date } : { date, amt });
const costJob = (id, name, status, dailyRows, dates = {}) => ({ id, 'project-name': name, status, dailyRows, ...dates });
const COSTED = [
  // Finished in 2025 by its Projected Completion, its last costs landing in
  // 2026: the stages count it whole in 2025, Cost Booked where each entry is.
  costJob('k1', 'Cost Done', 'Complete', [entry('2025-11-20', 1000), entry('2026-01-05', 2000), entry('2026-01-20', 500),
                                          entry('2026-04-10', 300)], { 'end-date': '2025-12-15' }),
  // Started in 2025; one entry imported as M/D/YYYY.
  costJob('k2', 'Cost Live', 'In Progress', [entry('2026-01-15', 4000), entry('2026-02-02', 1500), entry('2026-07-01', 2500),
                                             entry('10/3/2026', 700)], { 'start-date': '2025-10-01' }),
  // Spend logged ahead of the start, on the awarded job.
  costJob('k3', 'Cost Awarded', 'Awarded', [entry('2026-03-31', 250)], { 'start-date': '2026-06-01' }),
  // In no stage: Other.
  costJob('k4', 'Cost Bidding', 'Bidding', [entry('2026-02-14', 90), entry('2027-01-02', 60)]),
  costJob('k5', 'Cost On Hold', 'On Hold', [entry('2024-06-30', 40)]),
  // Substantially complete: with Completed, as in the stages.
  costJob('k6', 'Cost Nearly Done', 'Substantially Complete', [entry('2026-05-05', 800)]),
  // Two entries whose date cannot be read, beside one that can.
  costJob('k7', 'Cost Undated', 'In Progress', [entry('2026-03-01', 100), entry('', 111), entry('TBD', 222)]),
  // No entries at all: in no row, and not counted.
  costJob('k8', 'Cost No Entries', 'In Progress', undefined),
  // An entry the rowCost cannot cost: an entry still, at $0.
  costJob('k9', 'Cost Free Entry', 'Closed', [entry('2026-06-06')]),
];
// A row, or the totals: [jobs, entries, on Completed, on In Progress, on Awarded, on Other].
const COST_ALL = { '2024': [1, 1, 0, 0, 0, 40], '2025': [1, 1, 1000, 0, 0, 0], '2026': [7, 12, 3600, 8800, 250, 90],
                   '2027': [1, 1, 0, 0, 0, 60], '': [1, 2, 0, 333, 0, 0] };
const COST_TOTAL_ALL = [8, 17, 4600, 9133, 250, 190];
const COST_2026 = { '2026-01': [2, 3, 2500, 4000, 0, 0], '2026-02': [2, 2, 0, 1500, 0, 90],
                    '2026-03': [2, 2, 0, 100, 250, 0],   '2026-04': [1, 1, 300, 0, 0, 0],
                    '2026-05': [1, 1, 800, 0, 0, 0],     '2026-06': [1, 1, 0, 0, 0, 0],
                    '2026-07': [1, 1, 0, 2500, 0, 0],    '2026-10': [1, 1, 0, 700, 0, 0] };
// A job's record: [name, stage now, entries, cost].
const COST_JOBS_ALL = { k1: ['Cost Done', 'done', 4, 3800], k2: ['Cost Live', 'ip', 4, 8700], k3: ['Cost Awarded', 'aw', 1, 250],
                        k4: ['Cost Bidding', 'other', 2, 150], k5: ['Cost On Hold', 'other', 1, 40],
                        k6: ['Cost Nearly Done', 'done', 1, 800], k7: ['Cost Undated', 'ip', 3, 433],
                        k9: ['Cost Free Entry', 'done', 1, 0] };
const COST_JOBS_2026 = { k1: ['Cost Done', 'done', 3, 2800], k2: ['Cost Live', 'ip', 4, 8700], k3: ['Cost Awarded', 'aw', 1, 250],
                         k4: ['Cost Bidding', 'other', 1, 90], k6: ['Cost Nearly Done', 'done', 1, 800],
                         k7: ['Cost Undated', 'ip', 1, 100], k9: ['Cost Free Entry', 'done', 1, 0] };
// The two entries whose date cannot be read, which no period holds.
const UNDATED = { cost: 333, entries: 2 };
// And an entry imported day-first, 25/3/2026: year 2026, month 25.
const COSTED_DAY_FIRST = COSTED.concat([costJob('k10', 'Cost Day-First', 'In Progress',
  [entry('25/3/2026', 444), entry('2026-03-02', 50)])]);

// Jobs counted under 2026 by the other kind of date than their stage's own,
// with dates of their own kind besides, for the stages. Only a job in
// progress counted by its Projected Completion takes its month from one: its
// first daily entry in 2026 is when the work began. A completed job's last
// entry may be a warranty visit, a punch list or the day history was keyed
// in, and an awarded job's entries are logged ahead of a start still to
// come, so neither gives a month.
const FALLBACK = [
  // Completed, counted by its Start Date (March); its last entry, in May, says nothing of when it finished.
  dated({ id: 'fb1', name: 'Done By Start, Last In May', status: 'Complete', contract: 10000, bid: 9000, actual: 8000,
          projected: 8000, start: '2026-03-10', days: ['2026-02-01', '2026-05-04'] }),
  // Its last entry is in 2027.
  dated({ id: 'fb2', name: 'Done By Start, Last In 2027', status: 'Complete', contract: 20000, bid: 18000, actual: 15000,
          projected: 15000, start: '2026-03-10', days: ['2026-02-01', '2027-01-15'] }),
  // In progress, counted by its Projected Completion (November); its first entry is in June: it started in June.
  dated({ id: 'fb3', name: 'Live By Due, First In June', status: 'In Progress', contract: 30000, bid: 27000, actual: 5000,
          projected: 26000, end: '2026-11-15', days: ['2026-06-02', '2026-09-01'] }),
  // Its first entry imported day-first, 25/3/2026: month 25, which cannot be read.
  dated({ id: 'fb4', name: 'Live By Due, First 25/3', status: 'In Progress', contract: 40000, bid: 36000, actual: 6000,
          projected: 35000, end: '2026-11-15', days: ['25/3/2026'] }),
  // Its entries open on one whose month cannot be read, 2026-00-10, then April:
  // the first that can be read, in April, is its start.
  dated({ id: 'fb7', name: 'Live By Due, First 00 Then April', status: 'In Progress', contract: 45000, bid: 40000,
          actual: 7000, projected: 41000, end: '2026-11-15', days: ['2026-00-10', '2026-04-06'] }),
  // Awarded, counted by its Projected Completion (August); spend logged ahead of the start, in July, is not its start.
  dated({ id: 'fb5', name: 'Awarded By Due, Early In July', status: 'Awarded', contract: 50000, bid: 45000, actual: 1000,
          projected: 45000, end: '2026-08-20', days: ['2026-07-01'] }),
  // Filed under 2026 by hand: no month, whatever its dates say.
  filedIn('2026', { id: 'fb6', name: 'Done Filed 2026, Last In May', status: 'Complete', contract: 60000, bid: 54000,
                    actual: 50000, projected: 50000, start: '2026-03-10', days: ['2026-05-04'] }),
];
const FALLBACK_2026 = {
  done: { '2026-?': ['Done By Start, Last In May', 'Done By Start, Last In 2027', 'Done Filed 2026, Last In May'] },
  ip:   { '2026-04': ['Live By Due, First 00 Then April'], '2026-06': ['Live By Due, First In June'],
          '2026-?': ['Live By Due, First 25/3'] },
  aw:   { '2026-?': ['Awarded By Due, Early In July'] },
};
// What a quarter or a month leaves out of them, by why: filed by hand, no date
// of their own kind in 2026 that gives a month, a month that cannot be read.
const FALLBACK_OUT = { done: { hand: 1, none: 2, unread: 0 }, ip: { hand: 0, none: 0, unread: 1 },
                       aw: { hand: 0, none: 1, unread: 0 } };

// History keyed in late, for Cost Booked. Completed jobs filed under a year
// with Set years whose every dated entry falls after that year, which count
// in that year with no month, their entries with no date that can be read
// among them; completed jobs counted by their Projected Completion whose
// every entry is dated after it, which keep their dates and are named; and
// jobs whose entries keep their dates. Listed out of order — a later year,
// a later date and less cost first — so the years, dates and jobs the notes
// name must be put in order by the view.
const LATE = [
  // Filed under 2024 with Set years, whatever its Projected Completion says:
  // keyed in in January 2026, then February 2025, and one entry whose date
  // cannot be read.
  costJob('l1', 'Filed 2024', 'Complete', [entry('2026-01-05', 300), entry('2025-02-10', 500), entry('TBD', 20)],
          { 'home-year': '2024', 'end-date': '2026-05-01' }),
  // Filed under 2023: its history keyed in in March 2026, and one entry with no date.
  costJob('l2', 'Filed 2023', 'Complete', [entry('2026-03-15', 1200), entry('2026-03-16', 800), entry('', 50)],
          { 'home-year': '2023' }),
  // Substantially complete by its Projected Completion of February 10, 2026:
  // entries in May and June, one with no date, and a day-first 25/3/2026
  // whose month cannot be read — which cannot be placed after February 10
  // within 2026 (_homeAllAfter goes by its year alone), so the job is not one
  // whose every entry is after its Projected Completion, and is never named.
  costJob('l3', 'After PC Feb', 'Substantially Complete',
          [entry('2026-05-01', 70), entry('2026-06-01', 30), entry('25/3/2026', 7), entry('', 5)], { 'end-date': '2026-02-10' }),
  // Closed, by its Projected Completion of February 20, 2026; worked in July.
  costJob('l4', 'Closed After PC', 'Closed', [entry('2026-07-01', 500)], { 'end-date': '2026-02-20' }),
  // Complete by its Projected Completion of September 30, 2023; entries in March and April 2026.
  costJob('l5', 'After PC 2023', 'Complete', [entry('2026-03-20', 900), entry('2026-04-02', 100)], { 'end-date': '2023-09-30' }),
  // An entry on the day it finished: every entry keeps its date, and the job is not named.
  costJob('l6', 'Kept On Dates', 'Complete', [entry('2026-02-10', 50), entry('2026-05-01', 25)], { 'end-date': '2026-02-10' }),
  // Filed under 2025, with an entry on its December 31: its entries keep their dates.
  costJob('l7', 'Filed 2025, Entry In It', 'Complete', [entry('2025-12-31', 60), entry('2026-02-01', 40)], { 'home-year': '2025' }),
  // In progress past its Projected Completion: work goes on, so its entries keep their dates.
  costJob('l8', 'Live Past Due', 'In Progress', [entry('2026-03-20', 400)], { 'end-date': '2023-09-30' }),
];
// A row, or the totals: [jobs, entries, on Completed, on In Progress, on Awarded, on Other].
const LATE_ALL = { '2023': [1, 3, 2050, 0, 0, 0], '2024': [1, 3, 820, 0, 0, 0], '2025': [1, 1, 60, 0, 0, 0],
                   '2026': [6, 10, 1722, 400, 0, 0], '': [1, 1, 5, 0, 0, 0] };
const LATE_TOTAL_ALL = [8, 18, 4657, 400, 0, 0];
const LATE_2026 = { '2026-02': [2, 2, 90, 0, 0, 0], '2026-03': [2, 2, 900, 400, 0, 0], '2026-04': [1, 1, 100, 0, 0, 0],
                    '2026-05': [2, 2, 95, 0, 0, 0], '2026-06': [1, 1, 30, 0, 0, 0], '2026-07': [1, 1, 500, 0, 0, 0],
                    '2026-?': [1, 1, 7, 0, 0, 0] };
// Each job's record: [the year Set years counts it in, its status now].
const LATE_RECORDS = { l1: ['2024', 'Complete'], l2: ['2023', 'Complete'], l3: ['', 'Substantially Complete'], l4: ['', 'Closed'],
                       l5: ['', 'Complete'], l6: ['', 'Complete'], l7: ['', 'Complete'], l8: ['', 'In Progress'] };
// A record's `after`, the Projected Completion its job's every entry comes
// after, on the rows where its entries are named — another row than the one
// the job finished in: a later year, every year; another month, by month —
// and on the job's whole ('*') where any is; '' on every other record. By
// period: `id|row` for each record so named, of Closed After PC (finished
// 02/20/2026) and After PC 2023 (09/30/2023); the other jobs' records, After
// PC Feb's among them, are never so named.
const LATE_AFTER = [
  [ALL, { 'l5|2026': '2023-09-30', 'l5|*': '2023-09-30' }],
  [whole('2023'), {}], [whole('2024'), {}],
  [whole('2026'), { 'l4|2026-07': '2026-02-20', 'l4|*': '2026-02-20', 'l5|2026-03': '2023-09-30', 'l5|2026-04': '2023-09-30', 'l5|*': '2023-09-30' }],
  [partOf('2026', 'Q1'), { 'l5|2026-03': '2023-09-30', 'l5|*': '2023-09-30' }],
  [partOf('2026', 'Q2'), { 'l5|2026-04': '2023-09-30', 'l5|*': '2023-09-30' }],
];
// The rows each job's entries count in, and its cost on each: those filed
// under a year with Set years, and those counted by a Projected Completion
// their every entry comes after, which keep their dates.
const HAND_WHERE = [
  [ALL, { l1: { '2024': 820 }, l2: { '2023': 2050 } }], [whole('2023'), { l1: {}, l2: { '2023-?': 2050 } }],
  [whole('2024'), { l1: { '2024-?': 820 }, l2: {} }], [whole('2025'), { l1: {}, l2: {} }], [whole('2026'), { l1: {}, l2: {} }],
  [partOf('2023', 'Q3'), { l1: {}, l2: {} }], [partOf('2024', 'Q1'), { l1: {}, l2: {} }],
];
const PC_WHERE = [
  [ALL, { l3: { '2026': 107, '': 5 }, l4: { '2026': 500 }, l5: { '2026': 1000 } }],
  [whole('2026'), { l3: { '2026-05': 70, '2026-06': 30, '2026-?': 7 }, l4: { '2026-07': 500 }, l5: { '2026-03': 900, '2026-04': 100 } }],
  [partOf('2026', 'Q1'), { l3: {}, l4: {}, l5: { '2026-03': 900 } }],
  [partOf('2026', 'Q2'), { l3: { '2026-05': 70, '2026-06': 30 }, l4: {}, l5: { '2026-04': 100 } }],
  [partOf('2026', 'Q3'), { l3: {}, l4: { '2026-07': 500 }, l5: {} }],
  [partOf('2026', '02'), { l3: {}, l4: {}, l5: {} }], [partOf('2026', '03'), { l3: {}, l4: {}, l5: { '2026-03': 900 } }],
  [partOf('2026', '05'), { l3: { '2026-05': 70 }, l4: {}, l5: {} }], [whole('2023'), { l3: {}, l4: {}, l5: {} }],
];
// What each period leaves out or names, for its notes. lateAway (and awayBy,
// by the row each entry's own date puts it in): [cost, entries, jobs, the
// years they are filed under, the years the entries are dated in, the jobs'
// names, one a job, in order], entries dated in the period that count in
// another year. lateOut: [cost, entries, jobs], those of jobs filed under
// its year, which a quarter or a month has no month for. afterIn: the
// entries it counts on jobs whose every entry comes after their Projected
// Completion, in another row than the one the job finished in — a later
// year, every year; another month, by month — with those jobs (AIN: the
// job's id and name, its Projected Completion, the cost and entries named,
// whether some are dated in a later year, whether every entry on it falls
// after the year it finished), most cost first, then by name; afterOut, the
// dated entries of such a job that finished in the period, left out of it
// (AOUT: …, whether the job has entries besides, …), most cost first.
// undatedOut and unreadOut: [cost, entries], which keep their own tallies.
const AWAY = (cost, entries, jobs, years, dated, names) => ({ cost, entries, jobs, years, dated, names });
const AFTER = (cost, entries, jobs) => ({ cost, entries, jobs });
const AIN  = (id, name, date, cost, entries, later, fileable) => ({ id, name, date, cost, entries, later, fileable });
const AOUT = (id, name, date, cost, entries, rest, fileable) => ({ id, name, date, cost, entries, rest, fileable });
const NO_AWAY = AWAY(0, 0, 0, [], [], []), NO_AFTER = AFTER(0, 0, []);
// After PC 2023 (finished 09/30/2023, its entries in 2026: Set years can file
// it) and Closed After PC (02/20/2026, its one entry in July).
const PC23_IN  = (cost, entries) => AIN('l5', 'After PC 2023', '2023-09-30', cost, entries, true, true);
const CLOSED_IN = AIN('l4', 'Closed After PC', '2026-02-20', 500, 1, false, false);
const PC23_OUT = AOUT('l5', 'After PC 2023', '2023-09-30', 1000, 2, false, true);
const CLOSED_OUT  = AFTER(500, 1, [AOUT('l4', 'Closed After PC', '2026-02-20', 500, 1, false, false)]);
// The two jobs filed under a year with Set years, listed Filed 2024 first.
const F23 = 'Filed 2023', F24 = 'Filed 2024';
const LATE_TOLD = [
  [ALL, { lateAway: AWAY(2800, 4, 2, ['2023', '2024'], ['2025', '2026'], [F23, F24]),
          awayBy: { '2025': AWAY(500, 1, 1, ['2024'], ['2025'], [F24]), '2026': AWAY(2300, 3, 2, ['2023', '2024'], ['2026'], [F23, F24]) },
          lateOut: [0, 0, 0], afterOut: NO_AFTER, undatedOut: [0, 0], unreadOut: [0, 0],
          afterIn: AFTER(1000, 2, [PC23_IN(1000, 2)]) }],
  [whole('2023'), { lateAway: NO_AWAY, awayBy: {}, lateOut: [0, 0, 0], afterIn: NO_AFTER,
                    afterOut: AFTER(1000, 2, [PC23_OUT]), undatedOut: [5, 1], unreadOut: [0, 0] }],
  [partOf('2023', 'Q3'), { lateAway: NO_AWAY, awayBy: {}, lateOut: [2050, 3, 1], afterIn: NO_AFTER,
                           afterOut: AFTER(1000, 2, [PC23_OUT]), undatedOut: [5, 1], unreadOut: [0, 0] }],
  [partOf('2023', '09'), { lateAway: NO_AWAY, awayBy: {}, lateOut: [2050, 3, 1], afterIn: NO_AFTER,
                           afterOut: AFTER(1000, 2, [PC23_OUT]), undatedOut: [5, 1], unreadOut: [0, 0] }],
  [partOf('2023', 'Q1'), { lateAway: NO_AWAY, awayBy: {}, lateOut: [2050, 3, 1], afterIn: NO_AFTER, afterOut: NO_AFTER,
                           undatedOut: [5, 1], unreadOut: [0, 0] }],
  [whole('2024'), { lateAway: NO_AWAY, awayBy: {}, lateOut: [0, 0, 0], afterIn: NO_AFTER, afterOut: NO_AFTER,
                    undatedOut: [5, 1], unreadOut: [0, 0] }],
  [partOf('2024', 'Q1'), { lateAway: NO_AWAY, awayBy: {}, lateOut: [820, 3, 1], afterIn: NO_AFTER, afterOut: NO_AFTER,
                           undatedOut: [5, 1], unreadOut: [0, 0] }],
  [whole('2025'), { lateAway: AWAY(500, 1, 1, ['2024'], ['2025'], [F24]), awayBy: { '2025-02': AWAY(500, 1, 1, ['2024'], ['2025'], [F24]) },
                    lateOut: [0, 0, 0], afterIn: NO_AFTER, afterOut: NO_AFTER, undatedOut: [5, 1], unreadOut: [0, 0] }],
  [partOf('2025', 'Q1'), { lateAway: AWAY(500, 1, 1, ['2024'], ['2025'], [F24]), awayBy: { '2025-02': AWAY(500, 1, 1, ['2024'], ['2025'], [F24]) },
                           lateOut: [0, 0, 0], afterIn: NO_AFTER, afterOut: NO_AFTER, undatedOut: [5, 1], unreadOut: [0, 0] }],
  [whole('2026'), { lateAway: AWAY(2300, 3, 2, ['2023', '2024'], ['2026'], [F23, F24]),
                    awayBy: { '2026-01': AWAY(300, 1, 1, ['2024'], ['2026'], [F24]), '2026-03': AWAY(2000, 2, 1, ['2023'], ['2026'], [F23]) },
                    lateOut: [0, 0, 0], afterOut: NO_AFTER, undatedOut: [5, 1], unreadOut: [0, 0],
                    afterIn: AFTER(1500, 3, [PC23_IN(1000, 2), CLOSED_IN]) }],
  [partOf('2026', 'Q1'), { lateAway: AWAY(2300, 3, 2, ['2023', '2024'], ['2026'], [F23, F24]),
                           awayBy: { '2026-01': AWAY(300, 1, 1, ['2024'], ['2026'], [F24]), '2026-03': AWAY(2000, 2, 1, ['2023'], ['2026'], [F23]) },
                           lateOut: [0, 0, 0], afterIn: AFTER(900, 1, [PC23_IN(900, 1)]), afterOut: CLOSED_OUT,
                           undatedOut: [5, 1], unreadOut: [7, 1] }],
  [partOf('2026', '01'), { lateAway: AWAY(300, 1, 1, ['2024'], ['2026'], [F24]), awayBy: { '2026-01': AWAY(300, 1, 1, ['2024'], ['2026'], [F24]) },
                           lateOut: [0, 0, 0], afterIn: NO_AFTER, afterOut: NO_AFTER, undatedOut: [5, 1], unreadOut: [7, 1] }],
  [partOf('2026', '02'), { lateAway: NO_AWAY, awayBy: {}, lateOut: [0, 0, 0], afterIn: NO_AFTER, afterOut: CLOSED_OUT,
                           undatedOut: [5, 1], unreadOut: [7, 1] }],
  [partOf('2026', '03'), { lateAway: AWAY(2000, 2, 1, ['2023'], ['2026'], [F23]), awayBy: { '2026-03': AWAY(2000, 2, 1, ['2023'], ['2026'], [F23]) },
                           lateOut: [0, 0, 0], afterIn: AFTER(900, 1, [PC23_IN(900, 1)]), afterOut: NO_AFTER,
                           undatedOut: [5, 1], unreadOut: [7, 1] }],
  [partOf('2026', 'Q2'), { lateAway: NO_AWAY, awayBy: {}, lateOut: [0, 0, 0], afterOut: NO_AFTER, undatedOut: [5, 1], unreadOut: [7, 1],
                           afterIn: AFTER(100, 1, [PC23_IN(100, 1)]) }],
  [partOf('2026', '05'), { lateAway: NO_AWAY, awayBy: {}, lateOut: [0, 0, 0], afterIn: NO_AFTER,
                           afterOut: NO_AFTER, undatedOut: [5, 1], unreadOut: [7, 1] }],
  [partOf('2026', 'Q3'), { lateAway: NO_AWAY, awayBy: {}, lateOut: [0, 0, 0], afterIn: AFTER(500, 1, [CLOSED_IN]),
                           afterOut: NO_AFTER, undatedOut: [5, 1], unreadOut: [7, 1] }],
  [partOf('2027', 'Q1'), { lateAway: NO_AWAY, awayBy: {}, lateOut: [0, 0, 0], afterIn: NO_AFTER, afterOut: NO_AFTER,
                           undatedOut: [5, 1], unreadOut: [0, 0] }],
];
// The same jobs while their rows older than 90 days are still on their way:
// every entry on its own date.
const LATE_WAITING_ALL  = { '2025': [2, 2, 560, 0, 0, 0], '2026': [8, 13, 4022, 400, 0, 0], '': [3, 3, 75, 0, 0, 0] };
const LATE_WAITING_2026 = { '2026-01': [1, 1, 300, 0, 0, 0], '2026-02': [2, 2, 90, 0, 0, 0], '2026-03': [3, 4, 2900, 400, 0, 0],
                            '2026-04': [1, 1, 100, 0, 0, 0], '2026-05': [2, 2, 95, 0, 0, 0], '2026-06': [1, 1, 30, 0, 0, 0],
                            '2026-07': [1, 1, 500, 0, 0, 0], '2026-?': [1, 1, 7, 0, 0, 0] };

// Costs that come to another sum in another order: $1,000.29 + $28.11 + $0.10
// is 1028.4999999999998 added entry by entry, as the job's Actual Cost adds
// them, and 1028.5 with the two 2025 entries added first, as the year rows do.
const FLOAT = [
  dated({ id: 'fl1', name: 'Float Live', status: 'In Progress', contract: 5000, bid: 4000, actual: 0, projected: 4000,
          start: '2025-06-01', days: ['2025-06-01', '2026-01-10', '2025-07-01'], costs: [1000.29, 28.11, 0.10] }),
];
// A job filed under 2024 with Set years, its history keyed in in 2026 and
// 2025 with an entry whose date cannot be read, and one counted by its
// Projected Completion whose every entry is dated after it, both in cents
// that add up to another sum in another order. In hand, the one counts in
// 2024, the other on its dates, and each whole is still its Actual Cost.
const LATE_STAGED = [
  filedIn('2024', { id: 'ls1', name: 'Staged Filed 2024', status: 'Complete', contract: 9000, bid: 8000, actual: 0,
                    projected: 7000, days: ['2026-03-15', '', '2025-06-01'], costs: [1000.29, 28.11, 0.10] }),
  dated({ id: 'ls2', name: 'Staged After PC', status: 'Complete', contract: 7000, bid: 6000, actual: 0, projected: 5000,
          end: '2025-06-30', days: ['2026-01-10', '2025-07-01', '2026-02-01'], costs: [0.10, 1000.29, 28.11] }),
];

for (const file of STAGE_FILES) {
  console.log(`\n══════════ ${file} — jobs by stage & year, narrowed to a period ══════════`);
  // The page, for the checks that lift more of it than the helpers.
  const SRC0 = pageText(file);
  let P;
  try { P = periodHelpers(file); } catch (e) { P = unlifted(e.message); }
  const months  = part => P._homePeriodMonths(part);
  const monthOf = (basis, stage) => P._homeMonthOf(basis, stage);
  // For In Progress unless a check names the stage: on() is a Start Date,
  // the date In Progress and Awarded take their month from.
  const rowOf   = (basis, period, stage = 'ip') => P._homePeriodRow(basis, period, stage);
  // With no stage, as Cost Booked places a daily entry.
  const anyRow  = (basis, period) => P._homePeriodRow(basis, period);
  const order   = (a, b) => P._homePeriodOrder(a, b);
  const label   = key => P._homePeriodLabel(key);
  const nameOf  = period => P._homePeriodName(period);
  // The basis each stage really reads, from _homeJobYear.
  const basisOf = jobYear(file);
  const { stageTotals: T, stageYears: Y } = aggregateStages(file, PERIODED);
  // A view that wrote into the aggregation would compound on every call (the
  // page draws one per render), so once one has, the rest fail at once
  // rather than grow without end.
  const AGG = JSON.stringify({ T, Y });
  const view = (period, totals = T) => {
    if (totals === T && JSON.stringify({ T, Y }) !== AGG) throw new Error('an earlier view changed the year aggregation');
    return P._homePeriodView(totals, period);
  };
  // The rule the cards count cost by, worked out apart from the page, from
  // the jobs' own daily rows: each entry in the row its own date puts it in,
  // as Cost Booked places one (anyRow) — save one with no date, every entry
  // of a completed job filed with Set years under a year all its dated
  // entries come after (history keyed in late), and every entry of an
  // awarded job, which count where the job does. An entry of $0 adds nothing
  // and makes no row. A job's own side counts where the job does: its
  // contract less any cost still to come, and the share of its contract it
  // has earned. { row: { actual, profit, gp } }, a row wherever a job or
  // some cost counts.
  const stageCostRows = (k, period, projects = PERIODED, totals = T) => {
    const rows = {};
    const at = key => rows[key] || (rows[key] = { actual: 0, profit: 0, gp: 0 });
    for (const j of totals[k].list) {
      const p = projects.find(x => x.id === j.id);
      const jobRow = rowOf(j.basis, period, k);
      const dates = (p.dailyRows || []).map(r => P._dailySortDate(r.date, '')).filter(Boolean);
      const hand = /^\d{4}$/.test(String(p['home-year'] || ''));
      const late = k === 'done' && hand && dates.length > 0 && dates.every(d => d.slice(0, 4) > p['home-year']);
      const toCome = j.cost == null ? 0 : j.cost - j.actual;
      if (jobRow !== null) {
        const r = at(jobRow);
        if (j.profitBase) r.profit += j.contract - toCome;
        if (j.gpJobs) r.gp += j.earned.earned;
      }
      // The job's cost by row first: a row its entries net to nothing in —
      // a return against its charge — is no row of its, save its own.
      const mine = {};
      for (const e of p.dailyRows || []) {
        const c = e.cost || 0, d = P._dailySortDate(e.date, '');
        if (!c) continue;
        const key = k === 'aw' || late || !d ? jobRow : anyRow({ year: d.slice(0, 4), date: d }, period);
        if (key !== null) mine[key] = (mine[key] || 0) + c;
      }
      for (const [key, c] of Object.entries(mine)) {
        if (key !== jobRow && Math.abs(c) < 0.005) continue;
        const r = at(key);
        r.actual += c;
        if (j.profitBase) r.profit -= c;
        if (j.gpJobs) r.gp -= c;
      }
    }
    return rows;
  };
  const sameStageCost = (rows, want) => same(Object.keys(rows).sort(), Object.keys(want).sort())
    && Object.keys(want).every(key => COST_FIELDS.every(f => near(rows[key][f], want[key][f])));
  const stageCostDiff = (rows, want) => `got ${Object.keys(rows).sort().map(k => `${k || '""'} ${COST_FIELDS.map(f => Math.round(rows[k][f])).join('/')}`).join('; ')}`
    + ` | want ${Object.keys(want).sort().map(k => `${k || '""'} ${COST_FIELDS.map(f => Math.round(want[k][f])).join('/')}`).join('; ')}`;
  const stageCostTotal = want => Object.fromEntries(COST_FIELDS.map(f => [f, Object.values(want).reduce((s, r) => s + r[f], 0)]));

  console.log('\n[the months a part of the year covers]');
  check('the whole year is its twelve months, January first', () => same(months(''), MM),
    () => JSON.stringify(months('')));
  check('each quarter is its three months', () => Object.entries(QUARTERS).every(([q, ms]) => same(months(q), ms)),
    () => Object.keys(QUARTERS).map(q => `${q}: ${months(q)}`).join('; '));
  check('  and the four quarters are the year, each month in one of them',
    () => same(Object.keys(QUARTERS).flatMap(q => months(q)), MM));
  check('a month is that month alone', () => MM.every(m => same(months(m), [m])),
    () => MM.filter(m => !same(months(m), [m])).map(m => `${m}: ${months(m)}`).join('; '));
  check('a picked or stored part is kept only as a quarter or a month; anything else reads as the whole year',
    () => PARTS.every(p => P._homePeriodPart(p) === p)
      && ['', undefined, null, 'Q0', 'Q5', 'q1', ' Q1', '00', '13', '1', 'March'].every(p => P._homePeriodPart(p) === ''),
    () => JSON.stringify(['Q1', '04', 'Q5', '13', '1', null].map(p => P._homePeriodPart(p))));

  // _homeMonthOf: the month a job's stage happened in, from the basis
  // _homeJobYear recorded, or '' for none.
  console.log('\n[the month a job\'s stage happened in]');
  const D = '2026-08-20';
  const monthsText = (froms, k) => froms.map(from => `${k} ${from}: ${JSON.stringify(monthOf(by(from, D), k))}`);
  check('a stage\'s own kind of date gives its month: Completed a Projected Completion or its last daily entry, In Progress and Awarded a Start Date or their first daily entry, In Progress its first daily entry of work too',
    () => STAGE_KEYS.every(k => OWN[k].every(from => monthOf(by(from, D), k) === '08')),
    () => STAGE_KEYS.flatMap(k => monthsText(OWN[k], k)).join(', '));
  check('  any other gives none: Completed by a Start Date or a first daily entry, In Progress and Awarded by a Projected Completion or a last daily entry',
    () => STAGE_KEYS.every(k => OTHER[k].every(from => monthOf(by(from, D), k) === '')),
    () => STAGE_KEYS.flatMap(k => monthsText(OTHER[k], k)).join(', '));
  check('  nor does a year set by hand, which carries no date, or no date at all',
    () => STAGE_KEYS.every(k => monthOf(byHand('2026'), k) === '' && monthOf(NO_DATE, k) === ''
      && monthOf({ year: '2026', from: OWN[k][0], date: '' }, k) === '' && monthOf(undefined, k) === '' && monthOf(null, k) === ''),
    () => JSON.stringify(STAGE_KEYS.map(k => [monthOf(byHand('2026'), k), monthOf(NO_DATE, k)])));
  check('a month that is not 01-12 is none: 00, 13, or 25 from a day-first date read month-first, on a stage\'s own date or with no stage',
    () => BAD_MONTHS.every(d => STAGE_KEYS.every(k => OWN[k].every(from => monthOf(by(from, d), k) === ''))
      && monthOf({ date: d }) === ''),
    () => BAD_MONTHS.map(d => `${d}: ${JSON.stringify(monthOf(on(d), 'ip'))} / ${JSON.stringify(monthOf({ date: d }))}`).join(', '));
  check('  while January and December are months',
    () => monthOf(on('2026-01-31'), 'aw') === '01' && monthOf(due('2026-12-01'), 'done') === '12'
      && monthOf({ date: '2026-01-01' }) === '01' && monthOf({ date: '2026-12-31' }) === '12');
  check('with no stage, any date gives its month: how Cost Booked reads a daily entry',
    () => [...OWN.done, ...OWN.ip].every(from => monthOf(by(from, D)) === '08') && monthOf({ date: '2026-03-05' }) === '03'
      && monthOf(byHand('2026')) === '' && monthOf({ date: '' }) === '',
    () => JSON.stringify([monthOf(due(D)), monthOf(on(D)), monthOf({ date: '2026-03-05' }), monthOf(byHand('2026'))]));
  check('the page names the same own dates for each stage (HOME_OWN_DATES), In Progress\'s first daily entry of work among them', () => same(P.HOME_OWN_DATES, OWN),
    () => JSON.stringify(P.HOME_OWN_DATES));
  // _homeJobYear names the date it read; a name the month rule does not share
  // would take the month from every job read by it.
  const OWN_JOBS = {
    done: [[{ 'end-date': D }, 'Projected Completion'], [{ dailyRows: [{ date: '2026-02-01' }, { date: D }] }, 'last daily entry']],
    ip:   [[{ 'start-date': D }, 'Start Date'], [{ dailyRows: [{ date: D }, { date: '2026-11-01' }] }, 'first daily entry']],
    aw:   [[{ 'start-date': D }, 'Start Date'], [{ dailyRows: [{ date: D }, { date: '2026-11-01' }] }, 'first daily entry']],
  };
  // The jobs read by another date carry no date of their own kind, which
  // would give them a month (the fallback, below).
  const OTHER_JOBS = { done: { 'start-date': D }, ip: { 'end-date': D }, aw: { 'end-date': D } };
  check('  by the names _homeJobYear gives them: a job it reads by each has its month, one it reads by another date has none',
    () => STAGE_KEYS.every(k => {
      const own = OWN_JOBS[k].every(([p, from]) => {
        const b = basisOf(p, k);
        return b.from === from && b.date === D && monthOf(b, k) === '08';
      });
      const other = basisOf(OTHER_JOBS[k], k);
      return own && other.year === '2026' && other.date === D && !OWN[k].includes(other.from) && monthOf(other, k) === '';
    }),
    () => STAGE_KEYS.flatMap(k => OWN_JOBS[k].map(([p]) => p).concat([OTHER_JOBS[k]])
      .map(p => { const b = basisOf(p, k); return `${k} ${b.from}: ${JSON.stringify(monthOf(b, k))}`; })).join(', '));

  // _homeJobYear's own: the stage's own kind of date, kept beside the date
  // its year came from, for the month when that was of the other kind.
  console.log('\n[the stage\'s own kind of date, beside the one its year came from]');
  const MAR = '2026-03-10';
  const rowsOn = (...ds) => ds.map(date => ({ date }));
  const ENTRIES = rowsOn('2026-02-01', '2026-05-04');   // the first in February, the last in May
  const ownIs = (p, k, from, date) => same(basisOf(p, k).own, { from, date });
  const basesText = (ps, k) => ps.map(p => JSON.stringify(basisOf(p, k))).join(', ');
  const DONE_MIX = [{ 'end-date': D, 'start-date': MAR, dailyRows: ENTRIES }, { 'start-date': MAR, dailyRows: ENTRIES },
                    { dailyRows: ENTRIES }];
  check('a completed job\'s own date is its finish, its Projected Completion, else its last daily entry, whatever date its year came from (its Start Date included)',
    () => ownIs(DONE_MIX[0], 'done', 'Projected Completion', D)
      && ownIs(DONE_MIX[1], 'done', 'last daily entry', '2026-05-04') && basisOf(DONE_MIX[1], 'done').from === 'Start Date'
      && ownIs(DONE_MIX[2], 'done', 'last daily entry', '2026-05-04'),
    () => basesText(DONE_MIX, 'done'));
  const START_MIX = [{ 'start-date': MAR, 'end-date': D, dailyRows: ENTRIES }, { 'end-date': D, dailyRows: ENTRIES },
                     { dailyRows: ENTRIES }];
  check('  a job in progress or awarded, its start: its Start Date, else its first daily entry, whatever date its year came from (its Projected Completion included)',
    () => ['ip', 'aw'].every(k => ownIs(START_MIX[0], k, 'Start Date', MAR)
      && ownIs(START_MIX[1], k, 'first daily entry', '2026-02-01') && basisOf(START_MIX[1], k).from === 'Projected Completion'
      && ownIs(START_MIX[2], k, 'first daily entry', '2026-02-01')),
    () => ['ip', 'aw'].map(k => `${k}: ${basesText(START_MIX, k)}`).join(' | '));
  check('  with no date of its own kind, own is null: a completed job with only a Start Date, one in progress or awarded with only a Projected Completion, a job with no date that can be read',
    () => basisOf({ 'start-date': MAR }, 'done').own === null && ['ip', 'aw'].every(k => basisOf({ 'end-date': D }, k).own === null)
      && STAGE_KEYS.every(k => basisOf({}, k).own === null && basisOf({ dailyRows: rowsOn('', 'TBD') }, k).own === null),
    () => [basesText([{ 'start-date': MAR }], 'done'), basesText([{ 'end-date': D }], 'ip'), basesText([{}], 'aw')].join(', '));
  // Set years files a job under a year and changes none of its dates: the
  // stage's own date on the job is still there, for the month (below).
  const HAND24 = { 'home-year': '2024', 'start-date': MAR, 'end-date': D, dailyRows: ENTRIES };
  check('  and a year set by hand keeps own, the stage\'s own date on the job, whatever year it is filed under: a completed job\'s Projected Completion, else its last daily entry; a job in progress\'s or an awarded one\'s Start Date, else its first daily entry; none for a job with no date',
    () => STAGE_KEYS.every(k => basisOf(HAND24, k).from === 'year set by hand' && basisOf(HAND24, k).year === '2024' && basisOf(HAND24, k).date === '')
      && ownIs(HAND24, 'done', 'Projected Completion', D) && ownIs({ ...HAND24, 'end-date': '' }, 'done', 'last daily entry', '2026-05-04')
      && ['ip', 'aw'].every(k => ownIs(HAND24, k, 'Start Date', MAR) && ownIs({ ...HAND24, 'start-date': '' }, k, 'first daily entry', '2026-02-01'))
      && STAGE_KEYS.every(k => basisOf({ 'home-year': '2024' }, k).own === null),
    () => STAGE_KEYS.map(k => `${k}: ${basesText([HAND24, { ...HAND24, 'end-date': '' }, { ...HAND24, 'start-date': '' }], k)}`).join(' | '));
  check('  its own date read as the year\'s is: an imported M/D/YYYY entry as YYYY-MM-DD, a day-first one as month 25, a Projected Completion with a time to its day, one that cannot be read passed over for the next',
    () => ownIs({ dailyRows: rowsOn('10/3/2026', '2026-11-01') }, 'ip', 'first daily entry', '2026-10-03')
      && ownIs({ 'end-date': '2026-11-15', dailyRows: rowsOn('25/3/2026') }, 'ip', 'first daily entry', '2026-25-03')
      && ownIs({ 'end-date': '2026-08-20T04:00:00.000Z' }, 'done', 'Projected Completion', '2026-08-20')
      && ownIs({ 'end-date': 'TBD', 'start-date': MAR, dailyRows: ENTRIES }, 'done', 'last daily entry', '2026-05-04'),
    () => [basesText([{ dailyRows: rowsOn('10/3/2026', '2026-11-01') }, { 'end-date': '2026-11-15', dailyRows: rowsOn('25/3/2026') }], 'ip'),
      basesText([{ 'end-date': '2026-08-20T04:00:00.000Z' }, { 'end-date': 'TBD', 'start-date': MAR, dailyRows: ENTRIES }], 'done')].join(', '));
  const recNamed = name => STAGE_KEYS.flatMap(k => T[k].list).find(j => j.name === name);
  const RECORD_OWN = [['Done A', { from: 'Projected Completion', date: '2025-08-30' }], ['Nearly Done', { from: 'last daily entry', date: '2026-10-15' }],
                      ['Live B', { from: 'Start Date', date: '2025-09-15' }], ['Live Day-First', { from: 'first daily entry', date: '2026-25-03' }],
                      ['Done Start Only', null], ['Live Due Only', null], ['Awarded Due Only', null],
                      ['Done Filed 2026', { from: 'Projected Completion', date: '2024-05-01' }],
                      ['Live Filed 2026', { from: 'Start Date', date: '2027-01-15' }], ['Awarded Filed 2026', null]];
  check('  and the year aggregation keeps it on each job\'s record, where the breakdown reads it, those filed under a year by hand among them',
    () => RECORD_OWN.every(([name, own]) => same(recNamed(name).basis.own, own)),
    () => RECORD_OWN.map(([name]) => `${name}: ${JSON.stringify(recNamed(name).basis.own)}`).join(', '));

  // A job in progress began with its first entry of work. A material
  // delivery — a purchase order's, written with Field Type "Material" and its
  // cost in material_cost, or keyed by hand — is dated the day the material
  // came, often weeks ahead of the crew, and took for the job's start.
  console.log('\n[a job in progress starts with its first entry of work: a material delivery logged ahead of the crew is passed over]');
  const delivery = r => P._homeDeliveryRow(r);
  const DELIVERIES = [
    ['Field Type "Material", no hours', { field_type: 'Material' }],
    ['Field Type "Material" with its cost, as a purchase order\'s delivery is written', { field_type: 'Material', material_cost: '840.00', supplier: 'Acme' }],
    ['"material" in any case, spaced', { field_type: ' MATERIAL ' }],
    ['a material cost under another Field Type', { field_type: 'Seeding', material_cost: 125 }],
    ['a material cost with no Field Type', { material_cost: '12.5' }],
    ['units purchased at a unit cost, no hours', { field_type: 'Irrigation', units_purchased: '10', unit_cost: '4.25' }],
    ['units purchased at a unit cost with no Field Type', { units_purchased: 3, unit_cost: 19.5 }],
    ['hours of zero', { field_type: 'Material', labor_hours: '0', equip_hours: 0 }],
  ];
  const NOT_DELIVERIES = [
    ['Field Type "Material" with labor hours', { field_type: 'Material', labor_hours: '8' }],
    ['Field Type "Material" with equipment hours', { field_type: 'Material', equip_hours: 2 }],
    ['a material cost with labor hours', { field_type: 'Seeding', material_cost: 125, labor_hours: 4 }],
    ['units at a cost with equipment hours', { units_purchased: 10, unit_cost: 4, equip_hours: '1.5' }],
    ['labor alone', { field_type: 'Labor', labor_hours: 6 }],
    ['an imported total alone', { field_type: 'Seeding', total_cost: 1200 }],
    ['units with no unit cost', { field_type: 'Seeding', units_purchased: 10 }],
    ['an empty row', {}],
    ['no row', null],
  ];
  check('_homeDeliveryRow: a row of material alone, with no labor or equipment hours — Field Type "Material" in any case, or a material cost, or units purchased at a unit cost, under any Field Type or none — is a delivery',
    () => DELIVERIES.every(([, r]) => delivery(r) === true),
    () => `not: ${DELIVERIES.filter(([, r]) => delivery(r) !== true).map(([w]) => w).join(', ')}`);
  check('  and no row with labor or equipment hours is, whatever its material, nor one with an imported total alone, units with no cost, an empty row or none',
    () => NOT_DELIVERIES.every(([, r]) => delivery(r) === false),
    () => `taken for one: ${NOT_DELIVERIES.filter(([, r]) => delivery(r) !== false).map(([w]) => w).join(', ')}`);
  const work  = (date, o = {}) => ({ date, field_type: 'Labor', labor_hours: 8, ...o });
  const deliv = (date, o = {}) => ({ date, field_type: 'Material', material_cost: 500, ...o });
  // No dates on the job: the material came in December 2025, the crew from January 6.
  const DELIVERED_EARLY = [deliv('2025-12-18'), work('2026-01-06'), work('2026-02-10')];
  check('In Progress, a job with no dates on it: a material delivery before the first entry of work is passed over, for its year, its date and its month — 2026, January 6, not December 2025 — and the date read is named for what it is, its first daily entry of work',
    () => {
      const b = basisOf({ dailyRows: DELIVERED_EARLY }, 'ip');
      return b.year === '2026' && b.from === 'first daily entry of work' && b.date === '2026-01-06'
        && same(b.own, { from: 'first daily entry of work', date: '2026-01-06' })
        && monthOf(b, 'ip') === '01' && rowOf(b, whole('2026'), 'ip') === '2026-01' && rowOf(b, whole('2025'), 'ip') === null;
    },
    () => JSON.stringify(basisOf({ dailyRows: DELIVERED_EARLY }, 'ip')));
  // Counted by its Projected Completion, in November: delivered in March, worked from April.
  const DUE_DELIVERED = { 'end-date': '2026-11-15', dailyRows: [deliv('2026-03-02'), work('2026-04-06'), deliv('2026-04-01')] };
  check('  counted by its Projected Completion, its month is that of its first entry of work, own names it so: delivered in March, worked from April 6, it started in April, in Q2 and not in March',
    () => {
      const b = basisOf(DUE_DELIVERED, 'ip');
      return b.from === 'Projected Completion' && same(b.own, { from: 'first daily entry of work', date: '2026-04-06' }) && monthOf(b, 'ip') === '04'
        && rowOf(b, partOf('2026', 'Q2'), 'ip') === '2026-04' && rowOf(b, partOf('2026', '03'), 'ip') === null;
    },
    () => JSON.stringify(basisOf(DUE_DELIVERED, 'ip')));
  // The name of the first entry read, for In Progress: "first daily entry of
  // work" only where a delivery came before the first entry of work; else the
  // job's first daily entry is the date read, and is called so. [what, the
  // job, the name of the date read (from or own), its date]
  const WORK_NAMED = [
    ['no dates on the job, delivered December 18, worked from January 6', { dailyRows: DELIVERED_EARLY }, 'from', '2026-01-06'],
    ['  the delivery first in the list or last, the same', { dailyRows: [work('2026-02-10'), work('2026-01-06'), deliv('2025-12-18')] }, 'from', '2026-01-06'],
    ['  a delivery whose month cannot be read, a day-first 25/3/2025, before the work in 2026', { dailyRows: [deliv('25/3/2025'), work('2026-04-01')] }, 'from', '2026-04-01'],
    ['counted by its Projected Completion: own, delivered in March, worked from April 6', DUE_DELIVERED, 'own', '2026-04-06'],
    ['  its first entry of work in another year than its Projected Completion', { 'end-date': '2026-11-15', dailyRows: [deliv('2026-03-02'), work('2027-01-10')] }, 'own', '2027-01-10'],
  ];
  const FIRST_NAMED = [
    ['no delivery at all', { dailyRows: [work('2026-01-06'), work('2026-02-10')] }, 'from', '2026-01-06'],
    ['a delivery after the first entry of work', { dailyRows: [work('2026-01-06'), deliv('2026-01-20')] }, 'from', '2026-01-06'],
    ['a delivery on the same day as the first entry of work', { dailyRows: [deliv('2026-01-06'), work('2026-01-06'), work('2026-02-10')] }, 'from', '2026-01-06'],
    ['nothing but deliveries', { dailyRows: [deliv('2026-03-01', { field_type: 'Seeding' }), deliv('2026-02-01')] }, 'from', '2026-02-01'],
    ['a delivery whose month cannot be read, 2026-00-10, before the work: no entry is read before it', { dailyRows: [deliv('2026-00-10'), work('2026-04-06')] }, 'from', '2026-04-06'],
    ['counted by its Projected Completion, no delivery', { 'end-date': '2026-11-15', dailyRows: [work('2026-06-02'), deliv('2026-09-01')] }, 'own', '2026-06-02'],
  ];
  const namedAs = (cases, name) => cases.filter(([, p, where, date]) => {
    const b = basisOf(p, 'ip'), d = where === 'own' ? b.own : b;
    return !d || d.from !== name || d.date !== date || (where === 'from' && !same(b.own, { from: name, date }));
  }).map(([what, p]) => `${what.trim()}: ${JSON.stringify(basisOf(p, 'ip'))}`).join(' | ');
  check('  where a delivery came before the first entry of work, the date read is the job\'s "first daily entry of work", on the basis and on own alike, its date the entry\'s: a job with no dates, whatever order its rows are in, one whose delivery\'s month cannot be read; and own for a job counted by its Projected Completion, in its year or not',
    () => namedAs(WORK_NAMED, 'first daily entry of work') === '',
    () => namedAs(WORK_NAMED, 'first daily entry of work'));
  check('  (control) and its "first daily entry" where none did: no delivery, a delivery after the first entry of work or on its day, nothing but deliveries, a delivery whose month cannot be read; own for a job counted by its Projected Completion alike',
    () => namedAs(FIRST_NAMED, 'first daily entry') === '',
    () => namedAs(FIRST_NAMED, 'first daily entry'));
  // Completed and Awarded read every entry, a delivery among them.
  const STAGES_AS_BEFORE = [
    ['done', { dailyRows: DELIVERED_EARLY }, { year: '2026', from: 'last daily entry', date: '2026-02-10', own: { from: 'last daily entry', date: '2026-02-10' } }],
    ['done', { 'start-date': '2026-03-10', dailyRows: [deliv('2026-02-01'), work('2026-05-04')] },
     { year: '2026', from: 'Start Date', date: '2026-03-10', own: { from: 'last daily entry', date: '2026-05-04' } }],
    ['aw', { dailyRows: DELIVERED_EARLY }, { year: '2025', from: 'first daily entry', date: '2025-12-18', own: { from: 'first daily entry', date: '2025-12-18' } }],
    ['aw', { 'end-date': '2026-08-20', dailyRows: [deliv('2026-06-01'), work('2026-07-01')] },
     { year: '2026', from: 'Projected Completion', date: '2026-08-20', own: { from: 'first daily entry', date: '2026-06-01' } }],
  ];
  check('  (control) Completed and Awarded never read "first daily entry of work": a completed job\'s last entry, an awarded job\'s first, a delivery among them, on the basis and on own',
    () => STAGES_AS_BEFORE.every(([k, p, want]) => same(basisOf(p, k), want)),
    () => STAGES_AS_BEFORE.map(([k, p]) => `${k} ${JSON.stringify(basisOf(p, k))}`).join(' | '));
  // The year and the month such a job counts in are what they were before
  // the date read was named so: [what, the job, its year, _homeMonthDate,
  // _homeMonthOf, _homeNoMonthWhy, its rows in the whole year, in Q2, in April].
  const AS_BEFORE = [
    ['no dates, delivered in 2025, worked from January 6', { dailyRows: DELIVERED_EARLY }, '2026', '2026-01-06', '01', '', '2026-01', null, null],
    ['due in November, delivered in March, worked from April 6', DUE_DELIVERED, '2026', '2026-04-06', '04', '', '2026-04', '2026-04', '2026-04'],
    ['due in November, delivered in 2025, worked from June 2', { 'end-date': '2026-11-15', dailyRows: [deliv('2025-12-01'), work('2026-06-02')] },
     '2026', '2026-06-02', '06', '', '2026-06', '2026-06', null],
    ['due in November, its first entry of work in 2027', { 'end-date': '2026-11-15', dailyRows: [deliv('2026-03-02'), work('2027-01-10')] },
     '2026', '', '', 'none', '2026-?', null, null],
    ['delivered 25/3/2025, worked April 1, 2026', { dailyRows: [deliv('25/3/2025'), work('2026-04-01')] }, '2026', '2026-04-01', '04', '', '2026-04', '2026-04', '2026-04'],
    ['filed under 2026 by hand, delivered in March, worked from April 6', { 'home-year': '2026', dailyRows: [deliv('2026-03-02'), work('2026-04-06')] },
     '2026', '', '', 'hand', '2026-?', null, null],
  ];
  const asBeforeOf = b => [b.year, P._homeMonthDate(b, 'ip'), monthOf(b, 'ip'), P._homeNoMonthWhy(b, 'ip'),
    rowOf(b, whole('2026'), 'ip'), rowOf(b, partOf('2026', 'Q2'), 'ip'), rowOf(b, partOf('2026', '04'), 'ip')];
  const asBeforeMisses = () => AS_BEFORE.filter(([, p, ...want]) => !same(asBeforeOf(basisOf(p, 'ip')), want))
    .map(([what, p]) => `${what}: ${JSON.stringify(asBeforeOf(basisOf(p, 'ip')))}`).join(' | ');
  check('  (control) and such a job counts where it did: _homeMonthDate, _homeMonthOf, _homeNoMonthWhy and _homePeriodRow give it the year, the date its month comes from, the month, the reason it has none and the row it had — its first entry of work in the year, or in another, or filed by hand',
    () => asBeforeMisses() === '', asBeforeMisses);
  check('  (control) a job with nothing but deliveries goes by its first entry, delivery or not, and a Start Date still comes before any entry',
    () => {
      const only = basisOf({ dailyRows: [deliv('2026-03-01', { field_type: 'Seeding' }), deliv('2026-02-01')] }, 'ip');
      const start = basisOf({ 'start-date': '2026-05-01', dailyRows: DELIVERED_EARLY }, 'ip');
      return only.from === 'first daily entry' && only.date === '2026-02-01' && monthOf(only, 'ip') === '02'
        && start.from === 'Start Date' && start.date === '2026-05-01' && same(start.own, { from: 'Start Date', date: '2026-05-01' });
    },
    () => JSON.stringify([basisOf({ dailyRows: [deliv('2026-03-01', { field_type: 'Seeding' }), deliv('2026-02-01')] }, 'ip'),
      basisOf({ 'start-date': '2026-05-01', dailyRows: DELIVERED_EARLY }, 'ip')]));
  check('  (control) Completed and Awarded read every entry as before: a completed job\'s last entry, a delivery included; an awarded job\'s first, the delivery logged ahead of the start',
    () => {
      const done = basisOf({ dailyRows: [work('2026-01-06'), deliv('2026-03-20')] }, 'done'), aw = basisOf({ dailyRows: DELIVERED_EARLY }, 'aw');
      return done.from === 'last daily entry' && done.date === '2026-03-20' && aw.from === 'first daily entry' && aw.date === '2025-12-18'
        && aw.year === '2025' && same(aw.own, { from: 'first daily entry', date: '2025-12-18' });
    },
    () => JSON.stringify([basisOf({ dailyRows: [work('2026-01-06'), deliv('2026-03-20')] }, 'done'), basisOf({ dailyRows: DELIVERED_EARLY }, 'aw')]));
  check('  and the year aggregation counts such a job in progress where its work began: in 2026, under January, not in 2025',
    () => {
      const j = { ...dated({ id: 'de1', name: 'Live Delivered Early', status: 'In Progress', contract: 10000, bid: 9000, actual: 0, projected: 9000 }),
                  dailyRows: DELIVERED_EARLY.map((r, i) => ({ ...r, cost: [500, 1200, 800][i] })) };
      const { stageTotals: t, stageYears: y } = aggregateStages(file, [j]);
      const v = view(whole('2026'), t);
      return y.ip['2026']?.jobs === 1 && !y.ip['2025'] && v.ip.rows['2026-01']?.list.map(x => x.name).join() === 'Live Delivered Early'
        && near(t.ip.actual, 2500);
    },
    () => {
      const j = { ...dated({ id: 'de1', name: 'Live Delivered Early', status: 'In Progress', contract: 10000, bid: 9000, actual: 0, projected: 9000 }),
                  dailyRows: DELIVERED_EARLY.map((r, i) => ({ ...r, cost: [500, 1200, 800][i] })) };
      return JSON.stringify(Object.keys(aggregateStages(file, [j]).stageYears.ip));
    });

  // A job's first and last entries are read among the dates whose month can
  // be read. A day-first import's '2026-25-03' sorts after every real date of
  // 2026 and '2026-00-10' before, so taken for the last or the first they
  // left a job that has a month in the year with none. One whose month cannot
  // be read is still taken for a year no other entry reaches, so the year a
  // job counts under is what it was.
  const yearOf = (ds, k) => basisOf({ dailyRows: rowsOn(...ds) }, k);
  check('a job\'s first and last daily entries are read among those whose month can be read: a completed job\'s last is May\'s, not a day-first 25/3 after it, and a job in progress\'s first is March\'s, not a 2026-00-10 before it, each with its month',
    () => {
      const last = yearOf(['2026-05-04', '25/3/2026'], 'done'), first = yearOf(['2026-00-10', '2026-03-02'], 'ip');
      return last.from === 'last daily entry' && last.date === '2026-05-04' && rowOf(last, whole('2026'), 'done') === '2026-05'
        && rowOf(last, partOf('2026', 'Q2'), 'done') === '2026-05'
        && first.from === 'first daily entry' && first.date === '2026-03-02' && rowOf(first, partOf('2026', 'Q1'), 'ip') === '2026-03';
    },
    () => JSON.stringify([yearOf(['2026-05-04', '25/3/2026'], 'done'), yearOf(['2026-00-10', '2026-03-02'], 'ip')]));
  check('  so is the start a job in progress counted by its Projected Completion takes its month from: entries of 2026-00-10, then April 6, start it in April',
    () => {
      const b = basisOf({ 'end-date': '2026-11-15', dailyRows: rowsOn('2026-00-10', '2026-04-06') }, 'ip');
      return b.from === 'Projected Completion' && same(b.own, { from: 'first daily entry', date: '2026-04-06' }) && monthOf(b, 'ip') === '04';
    },
    () => JSON.stringify(basisOf({ 'end-date': '2026-11-15', dailyRows: rowsOn('2026-00-10', '2026-04-06') }, 'ip')));
  check('  (control) one whose month cannot be read is still taken for a year no other entry reaches: 25/3/2025 before April 2026 starts a job in 2025, and April 2026 before 25/3/2027 finishes one in 2027, each in its year\'s "month not set"',
    () => {
      const a = yearOf(['25/3/2025', '2026-04-01'], 'ip'), b = yearOf(['2026-04-01', '25/3/2027'], 'done');
      return a.year === '2025' && a.date === '2025-25-03' && rowOf(a, whole('2025'), 'ip') === '2025-?'
        && b.year === '2027' && b.date === '2027-25-03' && rowOf(b, whole('2027'), 'done') === '2027-?';
    },
    () => JSON.stringify([yearOf(['25/3/2025', '2026-04-01'], 'ip'), yearOf(['2026-04-01', '25/3/2027'], 'done')]));
  const YEAR_CASES = [['2026-05-04', '25/3/2026'], ['2026-00-10', '2026-03-02'], ['25/3/2025', '2026-04-01'], ['2026-04-01', '25/3/2027'],
                      ['25/3/2026'], ['2026-13-01', '2026-00-05'], ['2025-12-31', '2026-25-01', '2027-00-02'],
                      ['10/3/2026', '2026-31-12', 'TBD', ''], ['2024-07-04', '2026-02-30', '13/13/2025']];
  const yearsOf = ds => ds.map(d => P._dailySortDate(d, '')).filter(Boolean).map(d => d.slice(0, 4)).sort();
  check('  (control) and in every case the year is the earliest entry\'s for a start and the latest\'s for a finish, whatever their months',
    () => YEAR_CASES.every(ds => {
      const ys = yearsOf(ds);
      return ys.length > 0 && ['ip', 'aw'].every(k => yearOf(ds, k).year === ys[0]) && yearOf(ds, 'done').year === ys[ys.length - 1];
    }),
    () => YEAR_CASES.map(ds => `${ds.join(' ')}: ${['ip', 'aw', 'done'].map(k => yearOf(ds, k).year).join('/')} of ${yearsOf(ds).join(',')}`).join(' | '));

  // _homeMonthDate: the date the month is read from. A daily entry stands for
  // the stage's date only where the job has no date of either kind (its year
  // then comes from an entry of the stage's own kind), and for a job in
  // progress counted by its Projected Completion, whose first entry in that
  // year is when the work began. A completed job counted by its Start Date did
  // not finish in the month it started, and its last entry may be a warranty
  // visit, a punch list or the day history was keyed in; an awarded job's
  // entries are logged ahead of a start still to come. Neither has a month.
  console.log('\n[the month, from the stage\'s own kind of date where the year came from the other]');
  const monthDate = (basis, stage) => P._homeMonthDate(basis, stage);
  const whyNone   = (basis, stage) => P._homeNoMonthWhy(basis, stage);
  const startLastMay  = () => basisOf({ 'start-date': MAR, dailyRows: ENTRIES }, 'done');
  const startLast2027 = () => basisOf({ 'start-date': MAR, dailyRows: rowsOn('2026-02-01', '2027-01-15') }, 'done');
  const startLast25   = () => basisOf({ 'start-date': MAR, dailyRows: rowsOn('25/3/2026') }, 'done');
  const dueFirstJune  = k => basisOf({ 'end-date': '2026-11-15', dailyRows: rowsOn('2026-06-02', '2026-09-01') }, k);
  const dueFirst2025  = k => basisOf({ 'end-date': '2026-11-15', dailyRows: rowsOn('2025-12-01', '2026-06-02') }, k);
  const dueFirst25    = k => basisOf({ 'end-date': '2026-11-15', dailyRows: rowsOn('25/3/2026') }, k);
  const startOnly     = () => basisOf({ 'start-date': MAR }, 'done');
  const dueOnly       = k => basisOf({ 'end-date': D }, k);
  const entriesAlone  = k => basisOf({ dailyRows: rowsOn('2026-02-10', '2026-05-04') }, k);
  const monthsOf = (bs, k) => bs.map(b => `${b.from} ${b.date} / own ${JSON.stringify(b.own)}: ${JSON.stringify(monthDate(b, k))} ${JSON.stringify(monthOf(b, k))}`).join(', ');
  check('a completed job counted by its Start Date has no month, even with its last daily entry in that year: started in March, last entry in May — a warranty visit, a punch list or history keyed in, for all the page knows — it is in no month; nor with that entry in 2027',
    () => startLastMay().from === 'Start Date' && same(startLastMay().own, { from: 'last daily entry', date: '2026-05-04' })
      && monthDate(startLastMay(), 'done') === '' && monthOf(startLastMay(), 'done') === ''
      && startLast2027().year === '2026' && monthDate(startLast2027(), 'done') === '' && monthOf(startLast2027(), 'done') === '',
    () => monthsOf([startLastMay(), startLast2027()], 'done'));
  check('  nor has an awarded job counted by its Projected Completion, even with an entry in that year: due in November, its entry in June is spend logged ahead of a start still to come',
    () => dueFirstJune('aw').from === 'Projected Completion' && same(dueFirstJune('aw').own, { from: 'first daily entry', date: '2026-06-02' })
      && monthDate(dueFirstJune('aw'), 'aw') === '' && monthOf(dueFirstJune('aw'), 'aw') === ''
      && monthDate(dueFirst2025('aw'), 'aw') === '' && monthOf(dueFirst2025('aw'), 'aw') === '',
    () => monthsOf([dueFirstJune('aw'), dueFirst2025('aw')], 'aw'));
  check('  (control) while a job in progress counted by its Projected Completion takes its month from its first daily entry in that year: due in November, first entry in June, it started in June; with that entry in 2025 it has none',
    () => dueFirstJune('ip').from === 'Projected Completion' && monthDate(dueFirstJune('ip'), 'ip') === '2026-06-02'
      && monthOf(dueFirstJune('ip'), 'ip') === '06'
      && dueFirst2025('ip').year === '2026' && monthDate(dueFirst2025('ip'), 'ip') === '' && monthOf(dueFirst2025('ip'), 'ip') === '',
    () => monthsOf([dueFirstJune('ip'), dueFirst2025('ip')], 'ip'));
  check('  a job in progress\'s own date whose month cannot be read, a day-first 25/3/2026, is the date read but gives no month; a completed or awarded job reads no date from such an entry at all',
    () => monthDate(dueFirst25('ip'), 'ip') === '2026-25-03' && monthOf(dueFirst25('ip'), 'ip') === ''
      && monthDate(dueFirst25('aw'), 'aw') === '' && monthOf(dueFirst25('aw'), 'aw') === ''
      && monthDate(startLast25(), 'done') === '' && monthOf(startLast25(), 'done') === '',
    () => `${monthsOf([dueFirst25('ip')], 'ip')} | ${monthsOf([dueFirst25('aw')], 'aw')} | ${monthsOf([startLast25()], 'done')}`);
  check('  _homeMonthDate itself: handed the same own date in the year, In Progress counted by its Projected Completion reads it, Awarded counted so and Completed counted by its Start Date read nothing',
    () => monthDate({ ...due(D), own: { from: 'first daily entry', date: '2026-06-02' } }, 'ip') === '2026-06-02'
      && monthDate({ ...due(D), own: { from: 'Start Date', date: '2026-06-02' } }, 'ip') === '2026-06-02'
      && monthDate({ ...due(D), own: { from: 'first daily entry', date: '2026-06-02' } }, 'aw') === ''
      && monthDate({ ...on(D), own: { from: 'last daily entry', date: '2026-10-02' } }, 'done') === '',
    () => JSON.stringify([monthDate({ ...due(D), own: { from: 'first daily entry', date: '2026-06-02' } }, 'ip'),
      monthDate({ ...due(D), own: { from: 'first daily entry', date: '2026-06-02' } }, 'aw'),
      monthDate({ ...on(D), own: { from: 'last daily entry', date: '2026-10-02' } }, 'done')]));
  check('  (control) a job with no dates at all reads its month from its entries in every stage, as before: Completed its last, In Progress and Awarded their first',
    () => monthDate(entriesAlone('done'), 'done') === '2026-05-04' && monthOf(entriesAlone('done'), 'done') === '05'
      && ['ip', 'aw'].every(k => monthDate(entriesAlone(k), k) === '2026-02-10' && monthOf(entriesAlone(k), k) === '02'),
    () => STAGE_KEYS.map(k => monthsOf([entriesAlone(k)], k)).join(' | '));
  check('_homeMonthDate reads the date the year came from when it is of the stage\'s own kind — In Progress\'s first daily entry of work among them — whatever own holds, and with no stage any date; nothing for a year set by hand, no date, or an own date of the other kind',
    () => STAGE_KEYS.every(k => OWN[k].every(from => monthDate({ ...by(from, D), own: { from: OWN[k][0], date: '2026-01-05' } }, k) === D)
        && monthDate(byHand('2026'), k) === '' && monthDate(NO_DATE, k) === '' && monthDate(undefined, k) === ''
        && OTHER[k].every(from => monthDate({ ...by(from, D), own: { from, date: '2026-01-05' } }, k) === ''))
      && [...OWN.done, ...OWN.ip].every(from => monthDate(by(from, D)) === D) && monthDate({ date: '2026-25-03' }) === '2026-25-03',
    () => STAGE_KEYS.flatMap(k => OWN[k].map(from => `${k} ${from}: ${JSON.stringify(monthDate({ ...by(from, D), own: { from: OWN[k][0], date: '2026-01-05' } }, k))}`)
      .concat(OTHER[k].map(from => `${k} ${from}: ${JSON.stringify(monthDate({ ...by(from, D), own: { from, date: '2026-01-05' } }, k))}`))).join(', '));
  check('through the period: a whole 2026 files the completed job counted by its Start Date, its last entry in May, under "month not set", and no quarter or month holds it, May\'s included; the awarded job counted by its Projected Completion likewise, June\'s included; the job in progress counted by its Projected Completion goes under June, in Q2, not Q4 or November, when it is due',
    () => rowOf(startLastMay(), whole('2026'), 'done') === '2026-?' && PARTS.every(p => rowOf(startLastMay(), partOf('2026', p), 'done') === null)
      && rowOf(dueFirstJune('aw'), whole('2026'), 'aw') === '2026-?' && PARTS.every(p => rowOf(dueFirstJune('aw'), partOf('2026', p), 'aw') === null)
      && rowOf(dueFirstJune('ip'), whole('2026'), 'ip') === '2026-06' && rowOf(dueFirstJune('ip'), partOf('2026', 'Q2'), 'ip') === '2026-06'
      && rowOf(dueFirstJune('ip'), partOf('2026', 'Q4'), 'ip') === null && rowOf(dueFirstJune('ip'), partOf('2026', '11'), 'ip') === null
      && rowOf(startLast2027(), whole('2026'), 'done') === '2026-?' && PARTS.every(p => rowOf(startLast2027(), partOf('2026', p), 'done') === null),
    () => JSON.stringify([rowOf(startLastMay(), whole('2026'), 'done'), rowOf(startLastMay(), partOf('2026', '05'), 'done'),
      rowOf(dueFirstJune('aw'), whole('2026'), 'aw'), rowOf(dueFirstJune('aw'), partOf('2026', '06'), 'aw'),
      rowOf(dueFirstJune('ip'), partOf('2026', 'Q2'), 'ip')]));

  // _homeNoMonthWhy: why a job counted under a year has no month, which the
  // stage notes name.
  // A job filed by hand keeps the month of its stage's own date where that
  // falls in the year (below); without one there, it has none, for 'hand'.
  const handOther = k => basisOf(k === 'done' ? { 'home-year': '2026', 'end-date': '2024-05-01', dailyRows: ENTRIES }
                                              : { 'home-year': '2026', 'start-date': '2027-01-15', dailyRows: ENTRIES }, k);
  check('(control) _homeNoMonthWhy: "hand" for a year set by hand with no date of the stage\'s own on the job in that year: none at all, a Projected Completion or Start Date in another year, daily entries alone',
    () => STAGE_KEYS.every(k => whyNone(byHand('2026'), k) === 'hand' && whyNone(handOther(k), k) === 'hand'
      && whyNone(basisOf({ 'home-year': '2026', dailyRows: ENTRIES }, k), k) === 'hand'),
    () => JSON.stringify(STAGE_KEYS.map(k => [whyNone(byHand('2026'), k), whyNone(handOther(k), k),
      whyNone(basisOf({ 'home-year': '2026', dailyRows: ENTRIES }, k), k)])));
  check('  "none" for no date of the stage\'s own kind in the year: a completed job with only a Start Date or its last entry in 2027, one in progress or awarded with only a Projected Completion or its first entry in 2025',
    () => whyNone(startOnly(), 'done') === 'none' && whyNone(startLast2027(), 'done') === 'none'
      && ['ip', 'aw'].every(k => whyNone(dueOnly(k), k) === 'none' && whyNone(dueFirst2025(k), k) === 'none')
      && STAGE_KEYS.every(k => OTHER[k].every(from => whyNone(by(from, D), k) === 'none')),
    () => JSON.stringify([whyNone(startOnly(), 'done'), whyNone(startLast2027(), 'done'), whyNone(dueOnly('ip'), 'ip'), whyNone(dueFirst2025('aw'), 'aw')]));
  check('  and "none" for a completed job counted by its Start Date whatever its last entry, May\'s or a day-first 25/3, and an awarded job counted by its Projected Completion whatever its entries: no date that says when the stage happened, rather than one whose month cannot be read',
    () => whyNone(startLastMay(), 'done') === 'none' && whyNone(startLast25(), 'done') === 'none'
      && whyNone(dueFirstJune('aw'), 'aw') === 'none' && whyNone(dueFirst25('aw'), 'aw') === 'none',
    () => JSON.stringify([whyNone(startLastMay(), 'done'), whyNone(startLast25(), 'done'), whyNone(dueFirstJune('aw'), 'aw'), whyNone(dueFirst25('aw'), 'aw')]));
  check('  (control) "unread" for a date of its own kind whose month cannot be read: the one its year came from, in any stage, or the first entry a job in progress counted by its Projected Completion takes its month from',
    () => STAGE_KEYS.every(k => BAD_MONTHS.every(d => whyNone(by(OWN[k][0], d), k) === 'unread'))
      && whyNone(dueFirst25('ip'), 'ip') === 'unread' && whyNone({ year: '2026', date: '2026-25-03' }) === 'unread',
    () => JSON.stringify([whyNone(on('2026-25-03'), 'ip'), whyNone(dueFirst25('ip'), 'ip'), whyNone({ year: '2026', date: '2026-25-03' })]));
  check('  and "" for a job with a month: by its own kind of date — In Progress\'s first daily entry of work among them — or a job in progress by its first entry in the year of its Projected Completion',
    () => STAGE_KEYS.every(k => OWN[k].every(from => whyNone(by(from, D), k) === ''))
      && whyNone(dueFirstJune('ip'), 'ip') === '' && whyNone({ year: '2026', date: '2026-03-05' }) === '',
    () => STAGE_KEYS.flatMap(k => OWN[k].map(from => `${k} ${from}: ${JSON.stringify(whyNone(by(from, D), k))}`))
      .concat([`ip by its first entry in the year: ${JSON.stringify(whyNone(dueFirstJune('ip'), 'ip'))}`]).join(', '));

  // The breakdown's Counted by names the date a job's year came from and,
  // under it, "month from its …" where the month came from another date:
  // only under a job that has a month.
  let monthFromLine;
  try {
    const home = extractFunction(fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8'), 'renderHomeTab');
    const i = home.indexOf('const monthFrom = j => {'), j = i < 0 ? -1 : home.indexOf('\n  };', i);
    if (j < 0) throw new Error('renderHomeTab has no monthFrom');
    monthFromLine = new Function('byMonth', '_homeMonthOf', '_homeMonthDate', '_homeBasisText',
      `${home.slice(i, j + 5)}\n    return monthFrom;`)(true, P._homeMonthOf, P._homeMonthDate, P._homeBasisText);
  } catch (e) { monthFromLine = () => { throw e; }; }
  const countedBy = (b, k) => monthFromLine({ basis: b, stage: k });
  check('the breakdown\'s Counted by says "month from its first daily entry 06/02/2026" under the job in progress counted by its Projected Completion, and nothing under a job with no month: the completed job counted by its Start Date, the awarded one counted by its Projected Completion, a job in progress whose first entry\'s month cannot be read',
    () => /^<div class="stage-tip-sub">month from its first daily entry 06\/02\/2026<\/div>$/.test(countedBy(dueFirstJune('ip'), 'ip'))
      && countedBy(startLastMay(), 'done') === '' && countedBy(dueFirstJune('aw'), 'aw') === '' && countedBy(dueFirst25('ip'), 'ip') === '',
    () => JSON.stringify([countedBy(dueFirstJune('ip'), 'ip'), countedBy(startLastMay(), 'done'), countedBy(dueFirstJune('aw'), 'aw'),
      countedBy(dueFirst25('ip'), 'ip')]));
  // Read past a delivery, the date is named for what it is wherever it is
  // shown: _homeBasisText, the breakdown's Counted by cell (TIP_COL.basis,
  // the page's own) with its "month from its …" line, and Set years' panel.
  // It called a later entry the job's first daily entry, which its log does
  // not show it to be.
  const deliveredFirst = () => basisOf({ dailyRows: DELIVERED_EARLY }, 'ip');
  const dueDelivered = () => basisOf(DUE_DELIVERED, 'ip');
  check('_homeBasisText names it "first daily entry of work 01/06/2026" for a job in progress delivered to before its work began, on the basis and on own, and own "first daily entry of work 04/06/2026" for one counted by its Projected Completion; "first daily entry" where no delivery came first',
    () => P._homeBasisText(deliveredFirst()) === 'first daily entry of work 01/06/2026' && P._homeBasisText(deliveredFirst().own) === 'first daily entry of work 01/06/2026'
      && P._homeBasisText(dueDelivered()) === 'Projected Completion 11/15/2026' && P._homeBasisText(dueDelivered().own) === 'first daily entry of work 04/06/2026'
      && P._homeBasisText(basisOf({ dailyRows: [work('2026-01-06'), deliv('2026-01-20')] }, 'ip')) === 'first daily entry 01/06/2026',
    () => JSON.stringify([P._homeBasisText(deliveredFirst()), P._homeBasisText(dueDelivered().own)]));
  let countedByCell;
  try {
    const home = extractFunction(SRC0, 'renderHomeTab');
    const m = /\n\s*basis:\s*(\{ h: \(\) => 'Counted by', cell: j => [^\n]*\}),\n/.exec(home);
    if (!m) throw new Error('renderHomeTab\'s breakdown has no Counted by column (TIP_COL.basis)');
    countedByCell = new Function('monthFrom', '_homeBasisText', `return (${m[1]}).cell;`)(monthFromLine, P._homeBasisText);
  } catch (e) { countedByCell = () => { throw e; }; }
  const cellOf = b => countedByCell({ basis: b, stage: 'ip' });
  check('  and the breakdown\'s Counted by cell, by month: "first daily entry of work 01/06/2026" alone for the job read by it, and "Projected Completion 11/15/2026" with "month from its first daily entry of work 04/06/2026" under it for the one counted by its Projected Completion',
    () => cellOf(deliveredFirst()) === 'first daily entry of work 01/06/2026'
      && cellOf(dueDelivered()) === 'Projected Completion 11/15/2026<div class="stage-tip-sub">month from its first daily entry of work 04/06/2026</div>',
    () => JSON.stringify([cellOf(deliveredFirst()), cellOf(dueDelivered())]));
  // Set years' panel, the page's own (_homeYearsRender), in jsdom: its
  // Counted by column for jobs in progress, every year. Its state is made as
  // openHomeYears makes it, on In Progress and every year (round 9 gave it
  // hy.same, a Set, which the panel's status reads).
  const yearsPanel = jobs => {
    const dom = new JSDOM('<!doctype html><body><div id="home-years-body"></div><span id="home-years-status"></span></body>');
    const document = dom.window.document;
    const made = (/\n  _homeYears = (\{[\s\S]*?\});\n/.exec(extractFunction(SRC0, 'openHomeYears')) || [])[1];
    if (!made) throw new Error('openHomeYears makes no _homeYears');
    new Function('document', 'projectsList', `
      let _homeYears = (() => { const stage = 'ip', year = '*', bulk = undefined, now = '2026'; return ${made}; })();
      ${extractConst(SRC0, '_cbEsc')}
      ${extractConst(SRC0, 'HOME_STAGE_LABEL')}
      ${extractFunction(SRC0, 'projIsDone')}
      ${extractFunction(SRC0, '_dailySortDate')}
      ${optionalFunction(SRC0, '_homeDeliveryRow')}
      ${extractFunction(SRC0, '_homeJobYear')}
      ${extractFunction(SRC0, '_homeStageOf')}
      ${extractFunction(SRC0, '_homeBasisText')}
      ${extractFunction(SRC0, '_homeYearOptions')}
      ${extractFunction(SRC0, '_homeYearsRows')}
      ${extractFunction(SRC0, '_homeYearsRender')}
      _homeYearsRender();`)(document, jobs);
    return [...document.querySelectorAll('.home-years-table tbody tr')]
      .map(tr => `${tr.querySelectorAll('td')[1].textContent}: ${(tr.querySelector('td.basis') || {}).textContent}`).join(' | ');
  };
  const PANEL_JOBS = [
    { id: 'yd1', 'project-name': 'Delivered First', status: 'In Progress', dailyRows: DELIVERED_EARLY },
    { id: 'yd2', 'project-name': 'No Delivery', status: 'In Progress', dailyRows: [work('2026-01-06'), work('2026-02-10')] },
    { id: 'yd3', 'project-name': 'Due, Delivered First', status: 'In Progress', 'end-date': '2026-11-15', dailyRows: DUE_DELIVERED.dailyRows },
  ];
  (JSDOM ? check : l => console.log(`  - skipped, jsdom is not installed: ${l.trim()}`))(
    '  (control) and Set years\' panel (_homeYearsRender), run in jsdom on the state openHomeYears makes: its Counted by reads "first daily entry of work 01/06/2026" for the job delivered to first, "first daily entry 01/06/2026" for one with no delivery, and the Projected Completion for the one counted by it',
    () => yearsPanel(PANEL_JOBS) === 'Delivered First: first daily entry of work 01/06/2026 | Due, Delivered First: Projected Completion 11/15/2026 | No Delivery: first daily entry 01/06/2026',
    () => yearsPanel(PANEL_JOBS));

  // Set years files a job under a year and leaves its dates be. Where the
  // stage's own date on the job — a completed job's Projected Completion,
  // another's Start Date, never a daily entry — falls in that year, the job
  // keeps its month: the office filed it under the year its date already
  // gave. Filed under 2023 by its Projected Completion of September 2023, a
  // job went under "2023, month not set" and out of Q3.
  console.log('\n[a job filed under a year by hand: the month of its stage\'s own date, where that falls in the year]');
  const handIn = k => basisOf(k === 'done' ? { 'home-year': '2026', 'start-date': '2025-11-03', 'end-date': D, dailyRows: ENTRIES }
                                           : { 'home-year': '2026', 'start-date': MAR, 'end-date': '2027-02-01', dailyRows: ENTRIES }, k);
  // [the date, its month, its row in 2026, the quarter]
  const HAND_MONTH = { done: [D, '08', '2026-08', 'Q3'], ip: [MAR, '03', '2026-03', 'Q1'], aw: [MAR, '03', '2026-03', 'Q1'] };
  const handText = (b, k) => `${k} ${JSON.stringify(b)}: ${JSON.stringify([monthDate(b, k), monthOf(b, k), whyNone(b, k), rowOf(b, whole('2026'), k)])}`;
  check('filed under 2026 by hand, a job keeps the month of its stage\'s own date in 2026 — a completed job its Projected Completion\'s, August; one in progress or awarded its Start Date\'s, March: _homeMonthDate reads it, _homeMonthOf gives it, _homeNoMonthWhy has no reason, and _homePeriodRow puts the job in that month\'s row of 2026, in its quarter and its month, and in no other part',
    () => STAGE_KEYS.every(k => {
      const b = handIn(k), [date, mm, row, q] = HAND_MONTH[k];
      return b.from === 'year set by hand' && b.year === '2026' && monthDate(b, k) === date && monthOf(b, k) === mm && whyNone(b, k) === ''
        && rowOf(b, ALL, k) === '2026' && rowOf(b, whole('2026'), k) === row && rowOf(b, partOf('2026', q), k) === row
        && rowOf(b, partOf('2026', mm), k) === row && PARTS.filter(p => p !== q && p !== mm).every(p => rowOf(b, partOf('2026', p), k) === null);
    }),
    () => STAGE_KEYS.map(k => handText(handIn(k), k)).join(' | '));
  check('  (control) with that date in another year — a Projected Completion in 2024, a Start Date in 2027 — or only a date of another kind in 2026 — a completed job\'s Start Date or last daily entry, another\'s Projected Completion or first daily entry — it has no month: "hand", in 2026\'s "month not set" row, in no quarter or month',
    () => STAGE_KEYS.every(k => [handOther(k), basisOf({ 'home-year': '2026', dailyRows: ENTRIES }, k),
      basisOf(k === 'done' ? { 'home-year': '2026', 'start-date': MAR, dailyRows: ENTRIES } : { 'home-year': '2026', 'end-date': D, dailyRows: ENTRIES }, k)]
      .every(b => b.from === 'year set by hand' && monthDate(b, k) === '' && monthOf(b, k) === '' && whyNone(b, k) === 'hand'
        && rowOf(b, whole('2026'), k) === '2026-?' && PARTS.every(p => rowOf(b, partOf('2026', p), k) === null))),
    () => STAGE_KEYS.map(k => handText(handOther(k), k)).join(' | '));
  const handBasis = own => ({ year: '2026', from: 'year set by hand', date: '', own });
  check('  _homeMonthDate itself, for a year set by hand: the own date in the year of the stage\'s own first kind — a Projected Completion for Completed, a Start Date for In Progress and Awarded — and nothing for a daily entry, another kind, another year, no own date or no stage',
    () => monthDate(handBasis({ from: 'Projected Completion', date: D }), 'done') === D
      && ['ip', 'aw'].every(k => monthDate(handBasis({ from: 'Start Date', date: MAR }), k) === MAR
        && monthDate(handBasis({ from: 'first daily entry', date: MAR }), k) === '' && monthDate(handBasis({ from: 'Projected Completion', date: D }), k) === ''
        && monthDate(handBasis({ from: 'Start Date', date: '2027-03-10' }), k) === '')
      && monthDate(handBasis({ from: 'last daily entry', date: D }), 'done') === '' && monthDate(handBasis({ from: 'Start Date', date: MAR }), 'done') === ''
      && monthDate(handBasis({ from: 'Projected Completion', date: '2025-08-20' }), 'done') === ''
      && STAGE_KEYS.every(k => monthDate(handBasis(null), k) === '') && monthDate(handBasis({ from: 'Projected Completion', date: D })) === '',
    () => JSON.stringify([monthDate(handBasis({ from: 'Projected Completion', date: D }), 'done'), monthDate(handBasis({ from: 'Start Date', date: MAR }), 'ip'),
      monthDate(handBasis({ from: 'first daily entry', date: MAR }), 'ip'), monthDate(handBasis({ from: 'last daily entry', date: D }), 'done')]));
  // Through the year aggregation and the view, and the breakdown's Counted by.
  const HANDSET = [
    filedIn('2026', { id: 'hm1', name: 'Filed 2026, Finished Aug', status: 'Complete', contract: 10000, bid: 9000, actual: 8000,
                      projected: 8000, end: D, days: ['2026-11-02'] }),
    filedIn('2026', { id: 'hm2', name: 'Filed 2026, Started Mar', status: 'In Progress', contract: 20000, bid: 18000, actual: 5000,
                      projected: 17000, start: MAR, days: ['2026-04-01'] }),
    filedIn('2026', { id: 'hm3', name: 'Filed 2026, Set To Start Mar', status: 'Awarded', contract: 30000, bid: 27000, actual: 0,
                      projected: 27000, start: MAR }),
    filedIn('2026', { id: 'hm4', name: 'Filed 2026, Finished 2024', status: 'Complete', contract: 5000, bid: 4500, actual: 4000,
                      projected: 4000, end: '2024-05-01' }),
  ];
  const HT = aggregateStages(file, HANDSET).stageTotals;
  const hView = period => view(period, HT);
  const HAND_ROWS = { done: { '2026-08': ['Filed 2026, Finished Aug'], '2026-?': ['Filed 2026, Finished 2024'] },
                      ip: { '2026-03': ['Filed 2026, Started Mar'] }, aw: { '2026-03': ['Filed 2026, Set To Start Mar'] } };
  check('  through the year aggregation and the view: a whole 2026 files them under August (Completed) and March (In Progress, Awarded), the one finished in 2024 under "month not set"; Q3 and Q1 hold them, leaving that one out as filed by hand',
    () => STAGE_KEYS.every(k => rowsText(hView(whole('2026'))[k].rows) === wantText(HAND_ROWS[k]))
      && rowsText(hView(partOf('2026', 'Q3')).done.rows) === wantText({ '2026-08': HAND_ROWS.done['2026-08'] }) && hView(partOf('2026', 'Q3')).done.handSetOut === 1
      && ['ip', 'aw'].every(k => rowsText(hView(partOf('2026', 'Q1'))[k].rows) === wantText(HAND_ROWS[k]) && hView(partOf('2026', 'Q1'))[k].handSetOut === 0)
      && hView(partOf('2026', 'Q1')).done.totals.jobs === 0 && hView(partOf('2026', 'Q1')).done.handSetOut === 1,
    () => STAGE_KEYS.map(k => `${k}: ${rowsText(hView(whole('2026'))[k].rows)}`).join(' | '));
  check('  and the breakdown\'s Counted by says "year set by hand", then "month from its Projected Completion 08/20/2026" (Completed) or "month from its Start Date 03/10/2026" (In Progress, Awarded); nothing under the one with no month',
    () => {
      const rec = id => STAGE_KEYS.flatMap(k => HT[k].list).find(j => j.id === id);
      return P._homeBasisText(rec('hm1').basis) === 'year set by hand'
        && countedBy(rec('hm1').basis, 'done') === '<div class="stage-tip-sub">month from its Projected Completion 08/20/2026</div>'
        && countedBy(rec('hm2').basis, 'ip') === '<div class="stage-tip-sub">month from its Start Date 03/10/2026</div>'
        && countedBy(rec('hm3').basis, 'aw') === '<div class="stage-tip-sub">month from its Start Date 03/10/2026</div>'
        && countedBy(rec('hm4').basis, 'done') === '';
    },
    () => ['hm1', 'hm2', 'hm3', 'hm4'].map(id => { const j = STAGE_KEYS.flatMap(k => HT[k].list).find(x => x.id === id); return `${id}: ${JSON.stringify(countedBy(j.basis, j.stage))}`; }).join(', '));

  console.log('\n[the row a job goes in]');
  check('every year: a dated job goes in its year',
    () => rowOf(on('2026-04-02'), ALL) === '2026' && rowOf(on('2025-12-31'), ALL) === '2025');
  check('  a job filed under a year by hand, in that year', () => rowOf(byHand('2023'), ALL) === '2023');
  check('  a job with no date, in the "No date" row', () => rowOf(NO_DATE, ALL) === '',
    () => JSON.stringify(rowOf(NO_DATE, ALL)));
  check('a whole year: a dated job goes in its month',
    () => rowOf(on('2026-01-01'), whole('2026')) === '2026-01' && rowOf(on('2026-04-02'), whole('2026')) === '2026-04'
      && rowOf(on('2026-12-31'), whole('2026')) === '2026-12',
    () => ['2026-01-01', '2026-04-02', '2026-12-31'].map(d => `${d}: ${rowOf(on(d), whole('2026'))}`).join(', '));
  check('  a job filed under the year by hand, in "month not set": it has no month',
    () => rowOf(byHand('2026'), whole('2026')) === '2026-?', () => JSON.stringify(rowOf(byHand('2026'), whole('2026'))));
  check('  a job of another year, dated or filed by hand, in none',
    () => rowOf(on('2025-04-02'), whole('2026')) === null && rowOf(on('2027-01-01'), whole('2026')) === null
      && rowOf(byHand('2025'), whole('2026')) === null);
  check('  a job with no date, in none', () => rowOf(NO_DATE, whole('2026')) === null);
  const quarterMisses = () => Object.entries(QUARTERS).flatMap(([q, ms]) => MM
    .filter(m => rowOf(on(`2026-${m}-15`), partOf('2026', q)) !== (ms.includes(m) ? `2026-${m}` : null))
    .map(m => `${m} under ${q}: ${rowOf(on(`2026-${m}-15`), partOf('2026', q))}`));
  check('a quarter: each month\'s jobs are in its own quarter, in their month, and in no other quarter',
    () => quarterMisses().length === 0, () => quarterMisses().join(', '));
  const EDGES = [['Q1', '2026-01-01', '2026-03-31'], ['Q2', '2026-04-01', '2026-06-30'],
                 ['Q3', '2026-07-01', '2026-09-30'], ['Q4', '2026-10-01', '2026-12-31']];
  check('  its first and last days are in it, and the days either side are not', () => EDGES.every(([q, first, last], i) => {
    const p = partOf('2026', q);
    const before = i ? EDGES[i - 1][2] : '2025-12-31', after = i < 3 ? EDGES[i + 1][1] : '2027-01-01';
    return rowOf(on(first), p) === first.slice(0, 7) && rowOf(on(last), p) === last.slice(0, 7)
      && rowOf(on(before), p) === null && rowOf(on(after), p) === null;
  }));
  check('  a job filed under the year by hand is in no quarter',
    () => Object.keys(QUARTERS).every(q => rowOf(byHand('2026'), partOf('2026', q)) === null));
  check('  nor is the same quarter of another year, or a job with no date',
    () => rowOf(on('2025-05-01'), partOf('2026', 'Q2')) === null && rowOf(on('2027-05-01'), partOf('2026', 'Q2')) === null
      && rowOf(NO_DATE, partOf('2026', 'Q2')) === null);
  const monthMisses = () => MM.flatMap(p => MM
    .filter(m => rowOf(on(`2026-${m}-15`), partOf('2026', p)) !== (m === p ? `2026-${m}` : null))
    .map(m => `${m} under ${p}: ${rowOf(on(`2026-${m}-15`), partOf('2026', p))}`));
  check('a month: its own jobs are in it, and no other month\'s', () => monthMisses().length === 0,
    () => monthMisses().join(', '));
  check('  nor a job filed under the year by hand, the month of another year, or a job with no date',
    () => rowOf(byHand('2026'), partOf('2026', '04')) === null && rowOf(on('2025-04-10'), partOf('2026', '04')) === null
      && rowOf(NO_DATE, partOf('2026', '04')) === null);
  const rowsOf = (froms, k, period) => froms.map(from => `${k} ${from}: ${JSON.stringify(rowOf(by(from, D), period, k))}`);
  check('a whole year files a job under the month of its stage\'s own kind of date: Completed a Projected Completion or its last daily entry, In Progress and Awarded a Start Date or their first daily entry, In Progress its first daily entry of work too',
    () => STAGE_KEYS.every(k => OWN[k].every(from => rowOf(by(from, D), whole('2026'), k) === '2026-08')),
    () => STAGE_KEYS.flatMap(k => rowsOf(OWN[k], k, whole('2026'))).join(', '));
  check('  dated by another kind, a job has no month, so "month not set": a completed job by its Start Date, one in progress or awarded by its Projected Completion',
    () => STAGE_KEYS.every(k => OTHER[k].every(from => rowOf(by(from, D), whole('2026'), k) === '2026-?')),
    () => STAGE_KEYS.flatMap(k => rowsOf(OTHER[k], k, whole('2026'))).join(', '));
  check('  and is in no quarter or month of the year, August\'s included',
    () => STAGE_KEYS.every(k => OTHER[k].every(from => PARTS.every(p => rowOf(by(from, D), partOf('2026', p), k) === null))),
    () => STAGE_KEYS.flatMap(k => rowsOf(OTHER[k], k, partOf('2026', 'Q3'))).join(', '));
  check('  (control) while every year still counts it in its year',
    () => STAGE_KEYS.every(k => OTHER[k].every(from => rowOf(by(from, D), ALL, k) === '2026')));
  check('a month that is not 01-12 is no month: dated so by its own kind of date — 25 (a day-first date read month-first), 13 or 00 — a job is in its year\'s "month not set" row, and in no quarter or month',
    () => BAD_MONTHS.every(d => STAGE_KEYS.every(k => {
      const b = by(OWN[k][0], d);
      return rowOf(b, ALL, k) === '2026' && rowOf(b, whole('2026'), k) === '2026-?'
        && PARTS.every(p => rowOf(b, partOf('2026', p), k) === null);
    })),
    () => BAD_MONTHS.map(d => `${d}: ${JSON.stringify(rowOf(on(d), whole('2026')))}`).join(', '));
  check('(control) with no stage, as Cost Booked places a daily entry, any date gives its month',
    () => anyRow(due('2026-11-15'), whole('2026')) === '2026-11' && anyRow(due('2026-11-15'), partOf('2026', 'Q4')) === '2026-11'
      && anyRow(by('last daily entry', '2026-02-03'), partOf('2026', '02')) === '2026-02'
      && anyRow(due('2026-11-15'), partOf('2026', 'Q3')) === null,
    () => JSON.stringify([anyRow(due('2026-11-15'), whole('2026')), anyRow(due('2026-11-15'), partOf('2026', 'Q4'))]));
  check('  but a month outside 01-12 is still none: "month not set" in the whole year, in no quarter or month',
    () => BAD_MONTHS.every(d => anyRow({ year: '2026', date: d }, whole('2026')) === '2026-?'
      && PARTS.every(p => anyRow({ year: '2026', date: d }, partOf('2026', p)) === null)),
    () => BAD_MONTHS.map(d => `${d}: ${JSON.stringify(anyRow({ year: '2026', date: d }, whole('2026')))}`).join(', '));
  const span = { 'start-date': '2026-03-10', 'end-date': '2026-08-20' };
  check('each stage reads its own date: started in March, due to finish in August, a job is in Q1 as In Progress or Awarded, Q3 as Completed',
    () => rowOf(basisOf(span, 'ip'), partOf('2026', 'Q1'), 'ip') === '2026-03'
      && rowOf(basisOf(span, 'ip'), partOf('2026', 'Q3'), 'ip') === null
      && rowOf(basisOf(span, 'aw'), partOf('2026', 'Q1'), 'aw') === '2026-03'
      && rowOf(basisOf(span, 'done'), partOf('2026', 'Q3'), 'done') === '2026-08'
      && rowOf(basisOf(span, 'done'), partOf('2026', 'Q1'), 'done') === null);
  const onlyStart = () => basisOf({ 'start-date': '2026-03-10' }, 'done');
  const onlyDue = k => basisOf({ 'end-date': '2026-08-20' }, k);
  check('  with only a Start Date, in March, a completed job has no month — it did not finish in March; nor, with only a Projected Completion, in August, has a job in progress or awarded',
    () => {
      const noMonth = (b, k) => rowOf(b, ALL, k) === '2026' && rowOf(b, whole('2026'), k) === '2026-?'
        && PARTS.every(p => rowOf(b, partOf('2026', p), k) === null);
      return onlyStart().from === 'Start Date' && noMonth(onlyStart(), 'done')
        && ['ip', 'aw'].every(k => onlyDue(k).from === 'Projected Completion' && noMonth(onlyDue(k), k));
    },
    () => JSON.stringify([rowOf(onlyStart(), partOf('2026', 'Q1'), 'done'), rowOf(onlyDue('ip'), partOf('2026', 'Q3'), 'ip'),
      rowOf(onlyDue('aw'), partOf('2026', 'Q3'), 'aw')]));
  const entriesOnly = { dailyRows: [{ date: '2026-02-10' }, { date: '2026-05-04' }] };
  check('  (control) by daily entries alone, Completed reads its last and In Progress and Awarded their first, each with its month',
    () => rowOf(basisOf(entriesOnly, 'done'), partOf('2026', 'Q2'), 'done') === '2026-05'
      && rowOf(basisOf(entriesOnly, 'ip'), partOf('2026', 'Q1'), 'ip') === '2026-02'
      && rowOf(basisOf(entriesOnly, 'aw'), partOf('2026', '02'), 'aw') === '2026-02');
  check('  filed under 2026 by hand, the same job keeps the month of its stage\'s own date: Completed August, its Projected Completion; In Progress and Awarded March, its Start Date — Q3 as Completed, Q1 as the others, as before',
    () => [['done', '2026-08', 'Q3'], ['ip', '2026-03', 'Q1'], ['aw', '2026-03', 'Q1']].every(([k, row, q]) => {
      const b = basisOf({ ...span, 'home-year': '2026' }, k);
      return b.from === 'year set by hand' && rowOf(b, ALL, k) === '2026' && rowOf(b, whole('2026'), k) === row
        && rowOf(b, partOf('2026', q), k) === row && PARTS.filter(p => p !== q && p !== row.slice(5)).every(p => rowOf(b, partOf('2026', p), k) === null);
    }),
    () => STAGE_KEYS.map(k => `${k}: ${JSON.stringify(rowOf(basisOf({ ...span, 'home-year': '2026' }, k), whole('2026'), k))}`).join(', '));
  check('  (control) filed under 2025 by hand, it has no month in any stage, whatever its dates say: "2025, month not set", in no quarter or month',
    () => STAGE_KEYS.every(k => {
      const b = basisOf({ ...span, 'home-year': '2025' }, k);
      return rowOf(b, ALL, k) === '2025' && rowOf(b, whole('2025'), k) === '2025-?'
        && PARTS.every(p => rowOf(b, partOf('2025', p), k) === null) && rowOf(b, whole('2026'), k) === null;
    }));
  check('  an imported M/D/YYYY daily entry finds its month',
    () => rowOf(basisOf({ dailyRows: [{ date: '10/3/2025' }] }, 'ip'), partOf('2025', 'Q4')) === '2025-10'
      && rowOf(basisOf({ dailyRows: [{ date: '10/3/2025' }] }, 'ip'), partOf('2025', '10')) === '2025-10');
  const dayFirstBasis = () => basisOf({ dailyRows: [{ date: '25/3/2026' }] }, 'ip');
  check('  an imported day-first one, 25/3/2026, reads as month 25 and gives none: its job is in "2026, month not set", and in no quarter',
    () => dayFirstBasis().year === '2026' && rowOf(dayFirstBasis(), whole('2026')) === '2026-?'
      && PARTS.every(p => rowOf(dayFirstBasis(), partOf('2026', p)) === null),
    () => `${JSON.stringify(dayFirstBasis())}: ${JSON.stringify(rowOf(dayFirstBasis(), whole('2026')))}`);

  console.log('\n[the order the rows go in]');
  const sorted = keys => keys.slice().sort(order);
  check('every year: newest first, "No date" last', () => sorted(['2025', '', '2027', '2026']).join() === '2027,2026,2025,',
    () => JSON.stringify(sorted(['2025', '', '2027', '2026'])));
  check('a year by month: newest month first, "month not set" last',
    () => sorted(['2026-02', '2026-?', '2026-11', '2026-01', '2026-10']).join() === '2026-11,2026-10,2026-02,2026-01,2026-?',
    () => JSON.stringify(sorted(['2026-02', '2026-?', '2026-11', '2026-01', '2026-10'])));
  const YEAR_KEYS = ['2027', '2026', '2025', ''], MONTH_KEYS = ['2026-12', '2026-10', '2026-02', '2026-01', '2026-?'];
  check('  whatever order they come in: a goes before b exactly when b goes after a',
    () => [YEAR_KEYS, MONTH_KEYS].every(ks => ks.every((a, i) => ks.every((b, j) => Math.sign(order(a, b)) === Math.sign(i - j)))));

  console.log('\n[what a row is called]');
  check('a year row: the year', () => label('2026') === '2026' && label('2025') === '2025');
  check('a month row: the month, short, and the year, Jan 2026 to Dec 2026',
    () => MM.every((m, i) => label(`2026-${m}`) === `${MONTH_NAMES[i].slice(0, 3)} 2026`),
    () => MM.map(m => label(`2026-${m}`)).join(', '));
  check('the row of jobs with no month: "2026, month not set"', () => label('2026-?') === '2026, month not set',
    () => label('2026-?'));
  check('the row of jobs with no date: "No date"',
    () => label('') === 'No date' && label(null) === 'No date' && label(undefined) === 'No date');

  console.log('\n[what the period is called]');
  check('every year: "all years"', () => nameOf(ALL) === 'all years', () => nameOf(ALL));
  check('a whole year: the year', () => nameOf(whole('2026')) === '2026', () => nameOf(whole('2026')));
  check('a quarter: "Q1 2026" to "Q4 2026"', () => Object.keys(QUARTERS).every(q => nameOf(partOf('2026', q)) === `${q} 2026`),
    () => Object.keys(QUARTERS).map(q => nameOf(partOf('2026', q))).join(', '));
  check('a month: its full name and the year, "January 2026" to "December 2026"',
    () => MM.every((m, i) => nameOf(partOf('2026', m)) === `${MONTH_NAMES[i]} 2026`),
    () => MM.map(m => nameOf(partOf('2026', m))).join(', '));

  console.log('\n[every year: the year aggregation, figure for figure]');
  // The breakdown's Month column reads a job's month with the stage on its
  // record, so a record without one would show another month than its row's.
  check('each job record carries the stage it counts in',
    () => STAGE_KEYS.every(k => T[k].list.length > 0 && T[k].list.every(j => j.stage === k)),
    () => STAGE_KEYS.map(k => `${k}: ${[...new Set(T[k].list.map(j => String(j.stage)))].join('/')}`).join(', '));
  check('a view for each stage, and with nothing left out, no note',
    () => same(Object.keys(view(ALL)).sort(), Object.keys(T).sort())
      && STAGE_KEYS.every(k => view(ALL)[k].handSetOut === 0 && view(ALL)[k].otherOut === 0),
    () => STAGE_KEYS.map(k => `${k}: ${view(ALL)[k].handSetOut} filed by hand, ${view(ALL)[k].otherOut} dated otherwise`).join('; '));
  for (const k of STAGE_KEYS) {
    check(`  ${k}: a row for each of its years (${Object.keys(Y[k]).map(y => y || '""').join(', ')}), each that year's jobs exactly — count, contract, bid budget — and a row of cost alone for any other year its jobs' entries are dated in`,
      () => {
        const v = view(ALL)[k];
        return same(Object.keys(v.rows).sort(), Object.keys(stageCostRows(k, ALL)).sort()) && Object.keys(Y[k]).every(y => sameBucket(v.rows[y], Y[k][y]))
          && Object.keys(v.rows).filter(y => !(y in Y[k])).every(y => v.rows[y].jobs === 0 && !ownOf(v.rows[y].list).length);
      },
      () => `rows ${JSON.stringify(Object.keys(view(ALL)[k].rows))}; `
        + Object.keys(Y[k]).map(y => `${y || '""'}: ${bucketDiff(view(ALL)[k].rows[y], Y[k][y])}`).join(' | '));
    check(`  ${k}: each year's cost — actual, profit, GP earned — is its jobs' entries dated in it, with each job's contract side where the job counts`,
      () => sameStageCost(view(ALL)[k].rows, stageCostRows(k, ALL)), () => stageCostDiff(view(ALL)[k].rows, stageCostRows(k, ALL)));
    check(`  ${k}: and the stage's totals exactly, every figure: over every year each job is whole`,
      () => sameBucket(view(ALL)[k].totals, T[k]) && COST_FIELDS.every(f => view(ALL)[k].totals[f] === T[k][f]),
      () => `${bucketDiff(view(ALL)[k].totals, T[k])}; ${COST_FIELDS.map(f => `${f} ${view(ALL)[k].totals[f]} vs ${T[k][f]}`).join(', ')}`);
  }
  check('  each period bucket carries every figure a year bucket does, and the counts of lines bearing a profit and a GP earned (withContract, gpLines)',
    () => STAGE_KEYS.every(k => [view(ALL)[k].totals, ...Object.values(view(ALL)[k].rows)]
      .every(c => same(Object.keys(c).sort(), [...Object.keys(T[k]), 'withContract', 'gpLines'].sort()))),
    () => `${Object.keys(view(ALL).done.totals).sort()} vs ${Object.keys(T.done).sort()}`);
  check('  listed as the table lists them: Awarded 2027, 2026, then No date',
    () => Object.keys(view(ALL).aw.rows).sort(order).map(k => label(k)).join(', ') === '2027, 2026, No date',
    () => Object.keys(view(ALL).aw.rows).sort(order).map(k => label(k)).join(', '));

  console.log('\n[a whole year: its months add up to it]');
  for (const k of STAGE_KEYS) {
    const years = Object.keys(Y[k]).filter(Boolean);   // a job with no date has no year to choose
    check(`${k}: each of its years chosen whole (${years.join(', ')}) holds that year's jobs exactly, and the cost dated in it`,
      () => years.every(y => sameBucket(view(whole(y))[k].totals, Y[k][y])
        && COST_FIELDS.every(f => near(view(whole(y))[k].totals[f], stageCostTotal(stageCostRows(k, whole(y)))[f]))),
      () => years.map(y => `${y}: ${bucketDiff(view(whole(y))[k].totals, Y[k][y])}; ${COST_FIELDS.map(f => `${f} ${view(whole(y))[k].totals[f]} vs ${stageCostTotal(stageCostRows(k, whole(y)))[f]}`).join(', ')}`).join(' | '));
    check('  and its month rows add up to it, each of its jobs in one row',
      () => years.every(y => addsUpTo(Object.values(view(whole(y))[k].rows), Y[k][y], JOB_FIELDS)
        && addsUpTo(Object.values(view(whole(y))[k].rows), view(whole(y))[k].totals)),
      () => years.map(y => `${y}: ${rowsText(view(whole(y))[k].rows)}`).join(' | '));
    check('  each month\'s cost is its jobs\' entries dated in it',
      () => years.every(y => sameStageCost(view(whole(y))[k].rows, stageCostRows(k, whole(y)))),
      () => years.map(y => `${y}: ${stageCostDiff(view(whole(y))[k].rows, stageCostRows(k, whole(y)))}`).join(' | '));
    check('  each row a month of the year holding the jobs its stage\'s own date puts there, or "month not set" holding those with none',
      () => years.every(y => Object.entries(view(whole(y))[k].rows).every(([key, c]) => (key === `${y}-?`
        ? ownOf(c.list).every(j => j.basis.year === y && !ownMonth(j.basis, k))
        : new RegExp(`^${y}-(0[1-9]|1[0-2])$`).test(key) && ownOf(c.list).every(j => `${j.basis.year}-${ownMonth(j.basis, k)}` === key)))),
      () => years.map(y => `${y}: ${rowsText(view(whole(y))[k].rows)}`).join(' | '));
    check(`  ${k} in 2026, month by month: ${wantText(ROWS_2026[k])}`,
      () => rowsText(view(whole('2026'))[k].rows) === wantText(ROWS_2026[k]),
      () => `got ${rowsText(view(whole('2026'))[k].rows)}`);
  }
  // Mar 2026 holds no job: Done A's entries, stamped March 2026 when it was
  // keyed in, while the job counts in 2025 by its Projected Completion.
  check('listed as the table lists them: Completed in 2026 runs Dec 2026 back to Jan 2026, then "month not set" — Mar 2026 among them, the cost of a job finished in 2025',
    () => Object.keys(view(whole('2026')).done.rows).sort(order).map(k => label(k)).join(', ')
      === 'Dec 2026, Oct 2026, Jul 2026, Jun 2026, Mar 2026, Feb 2026, Jan 2026, 2026, month not set'
      && view(whole('2026')).done.rows['2026-03'].jobs === 0 && awayIds(view(whole('2026')).done.rows['2026-03'].list).join() === 'd',
    () => Object.keys(view(whole('2026')).done.rows).sort(order).map(k => label(k)).join(', '));
  const febRow = () => view(whole('2026')).done.rows['2026-02'];
  check('a month row adds up its own jobs: Feb 2026, two jobs, one with no contract', () => {
    const c = febRow();
    return c.jobs === 2 && c.noContract === 1 && c.subst === 0 && near(c.contract, 120000) && near(c.bid, 130000)
      && near(c.actual, 118000) && near(c.profit, 30000) && near(c.profitBase, 120000);
  }, () => JSON.stringify({ ...febRow(), list: febRow().list.map(j => j.name) }));
  // Live A earns 500,000 × 150/420 − 150,000; Live Apr 1 earns 90,000 × 10/85 − 10,000.
  const aprRow = () => view(whole('2026')).ip.rows['2026-04'];
  check('  and so does the busiest live month: Apr 2026, GP earned on both its jobs', () => {
    const c = aprRow();
    return c.jobs === 2 && c.gpJobs === 2 && near(c.gp, 500000 * 150 / 420 - 150000 + 90000 * 10 / 85 - 10000)
      && near(c.contract, 590000) && near(c.actual, 160000) && near(c.profit, 85000) && near(c.profitBase, 590000);
  }, () => JSON.stringify({ ...aprRow(), list: aprRow().list.map(j => j.name) }));

  console.log('\n[a quarter or a month of the year]');
  for (const k of STAGE_KEYS) {
    const year = () => view(whole('2026'))[k];
    check(`${k}: each quarter of 2026 holds the year's rows for its three months, figure for figure`,
      () => Object.entries(QUARTERS).every(([q, ms]) => {
        const v = view(partOf('2026', q))[k], rows = year().rows;
        const want = Object.keys(rows).filter(r => ms.includes(r.slice(5))).sort();
        return same(Object.keys(v.rows).sort(), want) && want.every(r => sameRow(v.rows[r], rows[r]))
          && addsUpTo(Object.values(v.rows), v.totals);
      }),
      () => Object.keys(QUARTERS).map(q => `${q}: ${rowsText(view(partOf('2026', q))[k].rows)}`).join(' | '));
    check('  each month of 2026 is the year\'s row for it, or nothing', () => MM.every(m => {
      const v = view(partOf('2026', m))[k], r = year().rows[`2026-${m}`];
      return r ? same(Object.keys(v.rows), [`2026-${m}`]) && sameRow(v.rows[`2026-${m}`], r) && sameRow(v.totals, r)
               : same(v.rows, {}) && v.totals.jobs === 0 && v.totals.list.length === 0;
    }), () => MM.map(m => `${m}: ${rowsText(view(partOf('2026', m))[k].rows)}`).join(' | '));
    check('  and the four quarters, with the jobs that have no month, make up the year', () => {
      const qs = Object.keys(QUARTERS).map(q => view(partOf('2026', q))[k].totals);
      const noMonth = year().rows['2026-?'];
      return addsUpTo(qs.concat(noMonth ? [noMonth] : []), year().totals);
    });
  }

  console.log('\n[jobs with a year but no month: filed by hand, or dated otherwise for their stage]');
  const rowsHolding = (k, name, period = whole('2026')) => Object.entries(view(period)[k].rows)
    .filter(([, c]) => ownOf(c.list).some(j => j.name === name)).map(([key]) => key);
  const inNoPart = (k, name) => PARTS.every(p => !ownOf(view(partOf('2026', p))[k].totals.list).some(j => j.name === name));
  check('a whole year leaves none out: each stage\'s "month not set" row holds them all, filed by hand or dated otherwise',
    () => STAGE_KEYS.every(k => {
      const v = view(whole('2026'))[k];
      return v.handSetOut === 0 && v.otherOut === 0
        && (v.rows['2026-?']?.list || []).map(j => j.name).sort().join() === ROWS_2026[k]['2026-?'].slice().sort().join();
    }),
    () => STAGE_KEYS.map(k => `${k}: ${view(whole('2026'))[k].handSetOut} + ${view(whole('2026'))[k].otherOut} out, `
      + `${(view(whole('2026'))[k].rows['2026-?']?.list || []).map(j => j.name).join(' + ') || 'no "month not set" row'}`).join(' | '));
  check('a quarter or a month leaves them out and counts them for its note, those filed by hand (handSetOut) apart from those dated otherwise (otherOut): the same in every part of 2026',
    () => PARTS.every(p => STAGE_KEYS.every(k => {
      const v = view(partOf('2026', p))[k];
      return v.handSetOut === NO_MONTH_2026[k].hand && v.otherOut === NO_MONTH_2026[k].other && !v.rows['2026-?']
        && v.totals.list.every(j => ownMonth(j.basis, k));
    })),
    () => PARTS.map(p => `${p}: ${STAGE_KEYS.map(k => `${view(partOf('2026', p))[k].handSetOut}+${view(partOf('2026', p))[k].otherOut}`).join('/')}`).join(', '));
  // The note names the three reasons apart: of those dated otherwise,
  // unreadOut have a date of their own kind whose month cannot be read.
  check('  of those dated otherwise, unreadOut counts the ones whose month cannot be read, Live Day-First\'s 25, in every part of 2026; none in the whole year, every year or another year',
    () => PARTS.every(p => STAGE_KEYS.every(k => view(partOf('2026', p))[k].unreadOut === NO_MONTH_2026[k].unread))
      && STAGE_KEYS.every(k => [ALL, whole('2026'), partOf('2025', 'Q1'), partOf('2027', 'Q2')].every(p => view(p)[k].unreadOut === 0)),
    () => [partOf('2026', 'Q1'), whole('2026'), ALL].map(p => `${nameOf(p)}: ${STAGE_KEYS.map(k => view(p)[k].unreadOut).join('/')}`).join(', '));
  check('  counting only those filed under the year chosen: Q1 2025 leaves out the one Completed job filed there',
    () => {
      const v = view(partOf('2025', 'Q1'));
      return v.done.handSetOut === 1 && v.ip.handSetOut === 0 && v.aw.handSetOut === 0
        && STAGE_KEYS.every(k => view(partOf('2027', 'Q2'))[k].handSetOut === 0);
    },
    () => STAGE_KEYS.map(k => `${k}: ${view(partOf('2025', 'Q1'))[k].handSetOut}`).join(', '));
  check('  and only those dated in the year chosen: Q1 2025 and Q2 2027 count none of 2026\'s',
    () => STAGE_KEYS.every(k => view(partOf('2025', 'Q1'))[k].otherOut === 0 && view(partOf('2027', 'Q2'))[k].otherOut === 0),
    () => STAGE_KEYS.map(k => `${k}: ${view(partOf('2025', 'Q1'))[k].otherOut} / ${view(partOf('2027', 'Q2'))[k].otherOut}`).join(', '));
  check('  each counts under the year it was filed in, whatever its own dates say',
    () => !view(partOf('2026', 'Q1')).done.totals.list.some(j => j.name === 'Done Filed 2025')
      && view(whole('2025')).done.rows['2025-?']?.list.map(j => j.name).join() === 'Done Filed 2025'
      && view(whole('2024')).done.totals.jobs === 0);
  check('a completed job with only a Start Date is in "2026, month not set", and in no part of 2026: not May, the month it started',
    () => same(rowsHolding('done', 'Done Start Only'), ['2026-?']) && inNoPart('done', 'Done Start Only'),
    () => `rows ${JSON.stringify(rowsHolding('done', 'Done Start Only'))}`);
  check('  a job in progress or awarded with only a Projected Completion, likewise: not November or August, the month it is due',
    () => same(rowsHolding('ip', 'Live Due Only'), ['2026-?']) && inNoPart('ip', 'Live Due Only')
      && same(rowsHolding('aw', 'Awarded Due Only'), ['2026-?']) && inNoPart('aw', 'Awarded Due Only'),
    () => `rows ${JSON.stringify([rowsHolding('ip', 'Live Due Only'), rowsHolding('aw', 'Awarded Due Only')])}`);
  check('  and a job whose first entry reads as month 25 keeps its place in 2026, under "month not set", rather than leave the year',
    () => same(rowsHolding('ip', 'Live Day-First'), ['2026-?']) && inNoPart('ip', 'Live Day-First')
      && view(whole('2026')).ip.totals.jobs === Y.ip['2026'].jobs,
    () => `rows ${JSON.stringify(rowsHolding('ip', 'Live Day-First'))}; ${view(whole('2026')).ip.totals.jobs} of 2026's ${Y.ip['2026'].jobs} jobs`);
  check('a job with no date is in the every-year view alone, under "No date", and never counted as left out',
    () => view(ALL).aw.rows['']?.list.map(j => j.name).join() === 'Awarded Unpriced'
      && ['2025', '2026', '2027'].flatMap(y => [whole(y), ...PARTS.map(p => partOf(y, p))])
        .every(p => STAGE_KEYS.every(k => !ownOf(view(p)[k].totals.list).some(j => !j.basis.year)))
      && view(partOf('2026', 'Q1')).aw.handSetOut === 1);

  // FALLBACK: jobs counted under 2026 by the other kind of date, with dates
  // of their own kind besides, through the year aggregation and the view.
  console.log('\n[jobs counted by the other kind of date, with one of their own kind]');
  const FT = aggregateStages(file, FALLBACK).stageTotals;
  const fbView = period => view(period, FT);
  const FALLBACK_WHAT = {
    done: 'files each completed job counted by its Start Date under "month not set", whatever its last entry says, beside the one filed by hand',
    ip:   'files each job in progress counted by its Projected Completion under the month of its first entry in 2026 that has one, the rest under "month not set"',
    aw:   'files the awarded job counted by its Projected Completion under "month not set", whatever its entries say',
  };
  for (const k of STAGE_KEYS) {
    check(`${k}: a whole 2026 ${FALLBACK_WHAT[k]}: ${wantText(FALLBACK_2026[k])}`,
      () => rowsText(fbView(whole('2026'))[k].rows) === wantText(FALLBACK_2026[k]),
      () => `got ${rowsText(fbView(whole('2026'))[k].rows)}`);
  }
  check('  a quarter or a month holds each where its month is: the jobs in progress due in November in Q2, April and June, not Q4 or November; the completed job counted by its March start and the awarded one due in August in none, not May or July, the months of their entries',
    () => STAGE_KEYS.every(k => PARTS.every(p => {
      const want = Object.fromEntries(Object.entries(FALLBACK_2026[k])
        .filter(([m]) => m !== '2026-?' && P._homePeriodMonths(p).includes(m.slice(5))));
      return rowsText(fbView(partOf('2026', p))[k].rows) === (wantText(want) || '(none)');
    })),
    () => ['Q1', 'Q2', 'Q3', '05'].map(p => `${p}: ${STAGE_KEYS.map(k => rowsText(fbView(partOf('2026', p))[k].rows)).join(' / ')}`).join(' | '));
  check('  and leaves the rest out, counted by why: handSetOut filed by hand, otherOut the rest — the completed jobs counted by their Start Date and the awarded one by its Projected Completion among them — unreadOut of those the one whose month cannot be read',
    () => STAGE_KEYS.every(k => PARTS.every(p => {
      const v = fbView(partOf('2026', p))[k], w = FALLBACK_OUT[k];
      return v.handSetOut === w.hand && v.otherOut === w.none + w.unread && v.unreadOut === w.unread;
    })),
    () => ['Q1', '05'].map(p => `${p}: ${STAGE_KEYS.map(k => {
      const v = fbView(partOf('2026', p))[k];
      return `${k} ${v.handSetOut}/${v.otherOut}/${v.unreadOut}`;
    }).join(', ')}`).join(' | '));
  check('  (control) the four quarters, with "month not set", make up the year, every job of 2026 in one of them',
    () => STAGE_KEYS.every(k => {
      const yr = fbView(whole('2026'))[k];
      const qs = Object.keys(QUARTERS).map(q => fbView(partOf('2026', q))[k].totals);
      return addsUpTo(qs.concat(yr.rows['2026-?'] ? [yr.rows['2026-?']] : []), yr.totals)
        && yr.totals.jobs === FT[k].list.filter(j => j.basis.year === '2026').length && yr.totals.jobs > 0;
    }));

  // A job counts where its date puts it; its cost, where each entry is
  // dated. The stage cards counted a job's spend whole where the job was —
  // a 2026-finished job's 2025 costs in 2026 — till 2026-12-01.
  console.log('\n[a job counts where its date puts it, its cost where each entry is dated]');
  check('Live B counts in Sep 2025, its start, with none of its spend: the $60,000 dated Oct 2025 counts in October, the $40,000 dated May 2026 in May 2026', () => {
    const sep = view(partOf('2025', '09')).ip, oct = view(partOf('2025', '10')).ip, may = view(partOf('2026', '05')).ip;
    const lb = c => c.list.find(j => j.name === 'Live B');
    return sep.totals.jobs === 1 && lb(sep.totals).jobs === 1 && near(sep.totals.actual, 0)
      && oct.totals.jobs === 0 && lb(oct.totals) && lb(oct.totals).jobs === 0 && near(lb(oct.totals).actual, 60000)
      && near(oct.rows['2025-10'].actual, 60000) && near(lb(may.rows['2026-05']).actual, 40000)
      && !ownOf(view(whole('2026')).ip.totals.list).some(j => j.name === 'Live B');
  }, () => stageCostText(view(whole('2025')).ip.rows) + ' | ' + stageCostText(view(whole('2026')).ip.rows));
  // Live B: contract 300,000, projected 240,000, 100,000 spent, so 140,000
  // still to come and 125,000 earned (300,000 × 100/240).
  check('  over every year, 2025 holds the job, its $60,000 dated 2025, and its profit less that — $300,000 less the $140,000 still to come less $60,000 — while 2026 carries the $40,000 dated there, as cost against profit and GP earned',
    () => {
      const v = view(ALL).ip, a = v.rows['2025'].list.find(j => j.id === 'b'), b = v.rows['2026'].list.find(j => j.id === 'b');
      return !!a && !!b && a.jobs === 1 && b.jobs === 0 && near(a.actual, 60000) && near(b.actual, 40000)
        && near(a.profit, 300000 - 140000 - 60000) && near(b.profit, -40000)
        && near(a.gp, 125000 - 60000) && near(b.gp, -40000)
        && near(a.profit + b.profit, 60000) && near(a.gp + b.gp, 25000);
    }, () => JSON.stringify([view(ALL).ip.rows['2025'], view(ALL).ip.rows['2026']].map(c => c && c.list.filter(j => j.id === 'b').map(j => [j.jobs, j.actual, j.profit, j.gp]))));
  check('  and Live Spread, entries through Jul, Aug and Sep, counts in Jul 2026, the month it started, with its July $10,000; August\'s $20,000 and September\'s $30,000 count in those months',
    () => {
      const q3 = view(partOf('2026', 'Q3')).ip;
      return same(Object.keys(q3.rows).sort(), ['2026-07', '2026-08', '2026-09']) && near(q3.rows['2026-07'].actual, 10000)
        && near(q3.rows['2026-08'].actual, 20000) && near(q3.rows['2026-09'].actual, 30000) && near(q3.totals.actual, 60000)
        && q3.rows['2026-07'].jobs === 1 && q3.rows['2026-08'].jobs === 0 && q3.rows['2026-09'].jobs === 0
        && near(view(partOf('2026', '07')).ip.totals.actual, 10000)
        && view(partOf('2026', '08')).ip.totals.jobs === 0 && near(view(partOf('2026', '08')).ip.totals.actual, 20000)
        && view(partOf('2026', '09')).ip.totals.jobs === 0 && near(view(partOf('2026', '09')).ip.totals.actual, 30000);
    }, () => stageCostText(view(partOf('2026', 'Q3')).ip.rows));

  // The job that brought the rule (2026-12-01): Woodland Hills ran over the
  // new year — a $4,348,274.35 entry dated 12/01/2025, the rest of its work
  // in 2026 — and finished in 2026 by its Projected Completion. Completed's
  // 2026 row carried all $4,514,163 of it; the 2025 entry counts in 2025.
  const WOODLAND = [dated({ id: 'wh', name: 'Woodland Hills', status: 'Complete', contract: 200000, bid: 164971,
    actual: 0, projected: 4514163.35, end: '2026-06-09', days: ['2025-12-01', '2026-03-13', '2026-09-09'],
    costs: [4348274.35, 589.5, 165299.5] })];
  const WT = aggregateStages(file, WOODLAND).stageTotals;
  const wh = (period, key) => view(period, WT).done.rows[key];
  check('Woodland Hills, finished 06/09/2026: its $4,348,274 dated 12/01/2025 counts in Completed\'s 2025, and 2026 holds the job with the $165,889 dated there',
    () => {
      const y25 = wh(ALL, '2025'), y26 = wh(ALL, '2026');
      return !!y25 && !!y26 && y25.jobs === 0 && near(y25.actual, 4348274.35) && y26.jobs === 1 && near(y26.actual, 165889)
        && near(y26.bid, 164971) && near(y26.contract, 200000) && near(y25.bid, 0) && near(y25.contract, 0);
    }, () => stageCostText(view(ALL, WT).done.rows));
  check('  its GP follows: 2026 is its contract less the cost dated 2026, 2025 the cost dated 2025 alone — and over every year it is whole, $200,000 less $4,514,163',
    () => near(wh(ALL, '2026').profit, 200000 - 165889) && near(wh(ALL, '2025').profit, -4348274.35)
      && view(ALL, WT).done.totals.actual === WT.done.actual && view(ALL, WT).done.totals.profit === WT.done.profit
      && near(WT.done.profit, 200000 - 4514163.35),
    () => JSON.stringify([wh(ALL, '2025'), wh(ALL, '2026')].map(c => c && [c.actual, c.profit])));
  check('  2026 by month: the job in June, its Projected Completion, with none of its cost; March\'s and September\'s entries in those months; 2025\'s outside the year, said on the view',
    () => {
      const v = view(whole('2026'), WT).done;
      return v.rows['2026-06']?.jobs === 1 && near(v.rows['2026-06'].actual, 0) && near(v.rows['2026-06'].profit, 200000)
        && v.rows['2026-03']?.jobs === 0 && near(v.rows['2026-03'].actual, 589.5)
        && v.rows['2026-09']?.jobs === 0 && near(v.rows['2026-09'].actual, 165299.5)
        && near(v.totals.actual, 165889) && v.split === 1 && near(v.outCost, 4348274.35) && v.awayJobs === 0;
    }, () => stageCostText(view(whole('2026'), WT).done.rows));
  check('  and 2025 holds none of its jobs, only the cost dated there of a job finished outside it',
    () => {
      const v = view(whole('2025'), WT).done;
      return v.totals.jobs === 0 && v.rows['2025-12']?.jobs === 0 && near(v.totals.actual, 4348274.35)
        && v.awayJobs === 1 && near(v.awayCost, 4348274.35) && v.split === 0;
    }, () => stageCostText(view(whole('2025'), WT).done.rows));
  check('  each line says how the job\'s cost splits, for its breakdown: 2025, then 2026',
    () => same(view(ALL, WT).done.rows['2026'].list[0].pieces.map(([k, c]) => [k, Math.round(c)]), [['2025', 4348274], ['2026', 165889]])
      && view(ALL, WT).done.rows['2025'].list[0].away === true && view(ALL, WT).done.rows['2025'].list[0].at === '2026',
    () => JSON.stringify(view(ALL, WT).done.rows['2026'].list[0].pieces));

  // A contract split by year by hand on the job's card (the user's call of
  // 2026-12-02): each year's part of it, and of the bid budget, counts in that
  // year, the year that takes the rest with the cost still to come; the job
  // itself still counts in its one year, and is billed against the whole.
  const SPLIT_YEARS = [
    dated({ id: 'sp1', name: 'Split Done', status: 'Complete', contract: 1000000, bid: 900000, actual: 0, projected: 900000,
            start: '2025-11-01', end: '2026-04-30', days: ['2025-11-15', '2026-03-10'], costs: [600000, 300000] }),
    dated({ id: 'sp2', name: 'Split Live', status: 'In Progress', contract: 500000, bid: 400000, actual: 0, projected: 400000,
            start: '2025-10-01', end: '2026-06-30', days: ['2025-10-15', '2026-02-10'], costs: [100000, 100000] }),
    dated({ id: 'sp3', name: 'Split Awarded', status: 'Awarded', contract: 300000, bid: 250000, actual: 0, projected: 250000,
            start: '2027-03-01' }),
  ];
  SPLIT_YEARS[0]['contract-years'] = { rest: '2026', years: [{ year: '2025', amount: '650000', bid: '585000' }] };
  SPLIT_YEARS[1]['contract-years'] = { rest: '2026', years: [{ year: '2025', amount: '150000', bid: '120000' }] };
  SPLIT_YEARS[2]['contract-years'] = { rest: '2028', years: [{ year: '2027', amount: '100000' }] };
  let SA = null;
  try { SA = aggregateStages(file, SPLIT_YEARS); } catch (e) { SA = { error: e.message }; }
  const ST = SA.stageTotals || { done: { list: [] }, ip: { list: [] }, aw: { list: [] } };
  const sv = period => (SA.error ? (() => { throw new Error(SA.error); })() : view(period, ST));
  const fig = c => (c ? JSON.stringify({ jobs: c.jobs, contract: c.contract, bid: c.bid, actual: c.actual, profit: c.profit, profitBase: c.profitBase, gp: c.gp }) : 'none');
  console.log('\n[a contract split by year on the job\'s card]');
  check('a completed job split 2025 $650,000 / 2026 the rest: Completed\'s 2025 row carries its 2025 part and bid budget against the cost dated 2025, 2026 holds the job with the rest',
    () => {
      const y25 = sv(ALL).done.rows['2025'], y26 = sv(ALL).done.rows['2026'];
      return !!y25 && !!y26 && y25.jobs === 0 && near(y25.contract, 650000) && near(y25.bid, 585000) && near(y25.actual, 600000)
        && near(y25.profit, 50000) && near(y25.profitBase, 650000) && y25.noContract === 0
        && y26.jobs === 1 && near(y26.contract, 350000) && near(y26.bid, 315000) && near(y26.actual, 300000) && near(y26.profit, 50000)
        && y26.noContract === 0;
    }, () => `2025 ${fig(sv(ALL).done.rows['2025'])} 2026 ${fig(sv(ALL).done.rows['2026'])}`);
  check('  over every year it is whole: $1,000,000, bid budget $900,000, profit $100,000 — the stage\'s own totals',
    () => {
      const t = sv(ALL).done.totals;
      return t.jobs === 1 && near(t.contract, 1000000) && near(t.bid, 900000) && near(t.actual, 900000) && near(t.profit, 100000)
        && near(t.contract, ST.done.contract) && near(t.profit, ST.done.profit) && near(t.bid, ST.done.bid);
    }, () => fig(sv(ALL).done.totals));
  check('  its bid lines split in step, so each row\'s change orders stay what its budget less its lines is',
    () => {
      const a = sv(ALL).done.rows['2025'].list.find(j => j.id === 'sp1'), b = sv(ALL).done.rows['2026'].list.find(j => j.id === 'sp1');
      return !!a && !!b && near(a.bidLines, 585000) && near(b.bidLines, 315000) && near(a.bidLines + b.bidLines, 900000);
    }, () => JSON.stringify(sv(ALL).done.rows['2025'].list.map(j => [j.id, j.bidLines])));
  check('  the 2025 line a part of the contract (contractLine), away from the job counted in 2026, and each line says how the contract splits',
    () => {
      const a = sv(ALL).done.rows['2025'].list.find(j => j.id === 'sp1'), b = sv(ALL).done.rows['2026'].list.find(j => j.id === 'sp1');
      return a.contractLine === true && a.away === true && a.jobs === 0 && a.at === '2026'
        && same(a.sharePieces.map(([k, v]) => [k, Math.round(v)]), [['2025', 650000], ['2026', 350000]]) && a.shareOut === 0
        && b.jobs === 1 && near(b.contractWhole, 1000000);
    }, () => JSON.stringify(sv(ALL).done.rows['2025'].list.map(j => [j.id, j.contractLine, j.away, j.jobs, j.at, j.sharePieces])));
  check('a job in progress, started 2025, split 2025 $150,000 / 2026 the rest: 2025 holds the job and its part — its earned share that part — 2026 the rest, with the cost still to come and the rest of what it has earned',
    () => {
      const y25 = sv(ALL).ip.rows['2025'], y26 = sv(ALL).ip.rows['2026'];
      // $500,000, $200,000 spent of $400,000 projected: $250,000 earned, $200,000 still to come.
      return !!y25 && !!y26 && y25.jobs === 1 && near(y25.contract, 150000) && near(y25.bid, 120000) && near(y25.actual, 100000)
        && near(y25.profit, 50000) && near(y25.gp, 50000) && y25.gpJobs === 1
        && y26.jobs === 0 && near(y26.contract, 350000) && near(y26.bid, 280000) && near(y26.actual, 100000)
        && near(y26.profit, 350000 - 200000 - 100000) && near(y26.gp, 0) && y26.gpLines === 1;
    }, () => `2025 ${fig(sv(ALL).ip.rows['2025'])} 2026 ${fig(sv(ALL).ip.rows['2026'])}`);
  check('  and over every year the job whole: profit $100,000, GP earned $50,000',
    () => near(sv(ALL).ip.totals.contract, 500000) && near(sv(ALL).ip.totals.profit, 100000) && near(sv(ALL).ip.totals.gp, 50000)
      && near(sv(ALL).ip.totals.gp, ST.ip.gp) && near(sv(ALL).ip.totals.profit, ST.ip.profit),
    () => fig(sv(ALL).ip.totals));
  check('an awarded job counts whole in the year it is set to start, its split waiting for the work',
    () => near(sv(ALL).aw.rows['2027'].contract, 300000) && !sv(ALL).aw.rows['2028'] && ST.aw.list[0].split === null,
    () => JSON.stringify(Object.keys(sv(ALL).aw.rows)));
  check('the year aggregation keeps each job whole in its year, and its record carries the whole contract and the split',
    () => {
      const Ys = SA.stageYears, r = ST.done.list.find(j => j.id === 'sp1');
      return !!Ys && near(Ys.done['2026'].contract, 1000000) && !Ys.done['2025'] && near(r.contractWhole, 1000000) && r.split.rest === '2026'
        && same(Object.keys(r.split.parts), ['2025', '2026']) && near(r.split.parts['2026'].contract, 350000) && near(r.split.parts['2026'].bid, 315000);
    }, () => JSON.stringify(ST.done.list.map(j => [j.id, j.contractWhole, j.split])));
  check('2025 by month: the 2025 part has no month — in "2025, month not set" — beside the cost dated in November; the view says a job counted outside 2025 has a part here',
    () => {
      const v = sv(whole('2025')).done;
      return near(v.rows['2025-?'].contract, 650000) && v.rows['2025-?'].jobs === 0 && near(v.rows['2025-11'].actual, 600000)
        && near(v.rows['2025-11'].contract, 0) && v.totals.jobs === 0 && near(v.totals.contract, 650000) && near(v.totals.profit, 50000)
        && v.contractAwayJobs === 1 && near(v.contractAway, 650000) && v.contractSplit === 0;
    }, () => `${stageCostText(sv(whole('2025')).done.rows)} | ${JSON.stringify({ away: sv(whole('2025')).done.contractAwayJobs, split: sv(whole('2025')).done.contractSplit })}`);
  check('  2026 by month: the job in April with the rest; its 2025 part outside the year, said on the view',
    () => {
      const v = sv(whole('2026')).done;
      return v.rows['2026-04'].jobs === 1 && near(v.rows['2026-04'].contract, 350000) && near(v.totals.contract, 350000)
        && v.contractSplit === 1 && near(v.contractOut, 650000) && v.contractAwayJobs === 0;
    }, () => stageCostText(sv(whole('2026')).done.rows));
  check('  a quarter holds no part that has no month: Q4 2025 has November\'s cost, and none of the contract',
    () => {
      const v = sv(partOf('2025', 'Q4')).done;
      return near(v.totals.contract, 0) && near(v.totals.actual, 600000) && v.contractAwayJobs === 0;
    }, () => fig(sv(partOf('2025', 'Q4')).done.totals));
  check('  in progress, 2025 by month: the job in October with its 2025 part; the rest, and the cost still to come, outside the year',
    () => {
      const v = sv(whole('2025')).ip;
      return v.rows['2025-10'].jobs === 1 && near(v.rows['2025-10'].contract, 150000) && near(v.rows['2025-10'].profit, 50000)
        && near(v.totals.contract, 150000) && v.contractSplit === 1 && near(v.contractOut, 350000);
    }, () => stageCostText(sv(whole('2025')).ip.rows));
  check('  and 2026 by month: the rest in "2026, month not set" with the cost still to come and the rest of what it earned; February\'s cost in February',
    () => {
      const v = sv(whole('2026')).ip;
      return near(v.rows['2026-?'].contract, 350000) && near(v.rows['2026-?'].profit, 350000 - 200000) && near(v.rows['2026-?'].gp, 100000)
        && near(v.rows['2026-02'].actual, 100000) && near(v.rows['2026-02'].profit, -100000)
        && near(v.totals.profit, 50000) && near(v.totals.gp, 0) && v.contractAwayJobs === 1;
    }, () => stageCostText(sv(whole('2026')).ip.rows));
  // Filed with Set years under 2027, its split 2025 and 2026: Home counts the
  // job in 2027, where its contract has no part.
  const FILED = [filedIn('2027', { id: 'sp4', name: 'Split, Filed Later', status: 'Complete', contract: 400000, bid: 300000, actual: 0,
                                   projected: 300000, end: '2026-05-01', days: ['2025-12-01', '2026-02-01'], costs: [200000, 100000] })];
  FILED[0]['contract-years'] = { rest: '2026', years: [{ year: '2025', amount: '250000' }] };
  let FLT = null;
  try { FLT = aggregateStages(file, FILED).stageTotals; } catch (e) { FLT = null; }
  check('a job filed under a year its split gives no part: its row there carries none of the contract, and is no job "with no contract value"; the parts count in their years',
    () => {
      const v = view(ALL, FLT).done, y27 = v.rows['2027'], y25 = v.rows['2025'], y26 = v.rows['2026'];
      return !!y27 && y27.jobs === 1 && near(y27.contract, 0) && y27.noContract === 0 && near(y25.contract, 250000) && near(y26.contract, 150000)
        && v.totals.noContract === 0 && near(v.totals.contract, 400000);
    }, () => FLT ? stageCostText(view(ALL, FLT).done.rows) + ' ' + JSON.stringify(Object.fromEntries(Object.entries(view(ALL, FLT).done.rows).map(([k, c]) => [k, [c.jobs, c.contract, c.noContract]]))) : 'no aggregation');
  // "+ Later year" on the card fixes the year that had the rest at what it
  // has and gives the new year the rest — $0 until a year before it is
  // lowered. The rest's row stays: it takes the cost still to come and, of
  // what the job has earned, what is beyond the other years' parts, so the
  // rows still add up to the job (review of 2026-12-02).
  const LATER = [dated({ id: 'sp5', name: 'Split, Later Year', status: 'In Progress', contract: 500000, bid: 400000, actual: 0, projected: 400000,
                         start: '2025-10-01', end: '2026-06-30', days: ['2025-10-15', '2026-02-10'], costs: [100000, 100000] }),
                 dated({ id: 'sp6', name: 'Split, All Before The Rest', status: 'In Progress', contract: 500000, bid: 400000, actual: 0, projected: 400000,
                         start: '2025-10-01', end: '2026-06-30', days: ['2025-11-15'], costs: [200000] }),
                 dated({ id: 'sp7', name: 'Split Done, Later Year', status: 'Complete', contract: 1000000, bid: 900000, actual: 0, projected: 900000,
                         start: '2025-11-01', end: '2026-04-30', days: ['2025-11-15', '2026-03-10'], costs: [600000, 300000] })];
  LATER[0]['contract-years'] = { rest: '2027', years: [{ year: '2025', amount: '150000', bid: '120000' }, { year: '2026', amount: '350000', bid: '280000' }] };
  LATER[1]['contract-years'] = { rest: '2026', years: [{ year: '2025', amount: '500000', bid: '400000' }] };
  LATER[2]['contract-years'] = { rest: '2027', years: [{ year: '2025', amount: '650000', bid: '585000' }, { year: '2026', amount: '350000', bid: '315000' }] };
  let LTR = null;
  try { LTR = aggregateStages(file, LATER).stageTotals; } catch (e) { LTR = null; }
  const lv = (period, id) => {
    const T = { ...LTR, ip: { ...LTR.ip, list: LTR.ip.list.filter(j => j.id === id) } };
    return view(period, T).ip;
  };
  const ldv = (period, id) => {
    const T = { ...LTR, done: { ...LTR.done, list: LTR.done.list.filter(j => j.id === id) } };
    return view(period, T).done;
  };
  const rowsAdd = (v, k) => Object.values(v.rows).reduce((s, c) => s + c[k], 0);
  check('"+ Later year" — 2025 $150,000, 2026 $350,000, 2027 the rest at $0: 2027 keeps its row, with the cost still to come ($200,000) and what the job has earned beyond the parts before it (-$250,000)',
    () => {
      const v = lv(ALL, 'sp5'), y27 = v.rows['2027'];
      // $500,000, $200,000 spent of $400,000 projected: $250,000 earned, against $500,000 of parts before 2027.
      return !!y27 && y27.jobs === 0 && near(y27.contract, 0) && near(y27.profit, -200000) && near(y27.gp, -250000) && y27.gpLines === 1
        && y27.list[0].contractLine === true && y27.list[0].restAt === '2027' && near(y27.list[0].cost, 200000);
    }, () => LTR ? stageCostText(lv(ALL, 'sp5').rows) : 'no aggregation');
  check('  its rows add up to the job whole: contract $500,000, profit $100,000, GP earned $50,000 — as do its totals',
    () => {
      const v = lv(ALL, 'sp5');
      return near(rowsAdd(v, 'contract'), 500000) && near(rowsAdd(v, 'profit'), 100000) && near(rowsAdd(v, 'gp'), 50000)
        && near(v.totals.profit, 100000) && near(v.totals.gp, 50000) && near(v.totals.contract, 500000);
    }, () => LTR ? `${stageCostText(lv(ALL, 'sp5').rows)} totals ${fig(lv(ALL, 'sp5').totals)}` : 'no aggregation');
  check('  2027 chosen: its "month not set" row holds the rest — the cost still to come, the earned shortfall — and the view says a job counted outside 2027 takes its rest there',
    () => {
      const v = lv(whole('2027'), 'sp5'), r = v.rows['2027-?'];
      return !!r && near(r.contract, 0) && near(r.profit, -200000) && near(r.gp, -250000)
        && near(v.totals.profit, -200000) && near(v.totals.gp, -250000)
        && v.contractAwayJobs === 1 && near(v.contractAway, 0) && v.contractAwayRest === 1;
    }, () => LTR ? `${stageCostText(lv(whole('2027'), 'sp5').rows)} ${JSON.stringify({ away: lv(whole('2027'), 'sp5').contractAwayJobs, rest: lv(whole('2027'), 'sp5').contractAwayRest })}` : 'no aggregation');
  check('  2025, the job\'s own year, chosen: its rows are its totals, the rest outside it',
    () => {
      const v = lv(whole('2025'), 'sp5');
      return near(rowsAdd(v, 'profit'), v.totals.profit) && near(rowsAdd(v, 'gp'), v.totals.gp) && near(rowsAdd(v, 'contract'), v.totals.contract)
        && near(v.totals.contract, 150000) && v.contractAwayRest === 0 && v.totals.list[0].restAt === null;
    }, () => LTR ? `${stageCostText(lv(whole('2025'), 'sp5').rows)} totals ${fig(lv(whole('2025'), 'sp5').totals)}` : 'no aggregation');
  check('a $0 rest outside the period — 2025 took all the contract, 2026 the rest: 2025\'s totals are its rows\', not the job whole, the cost still to come being 2026\'s',
    () => {
      const v = lv(whole('2025'), 'sp6');
      // In 2025: the whole $500,000, earned in its year, less the $200,000 spent in November.
      return near(rowsAdd(v, 'profit'), 300000) && near(v.totals.profit, 300000) && near(rowsAdd(v, 'gp'), 300000) && near(v.totals.gp, 300000);
    }, () => LTR ? `${stageCostText(lv(whole('2025'), 'sp6').rows)} totals ${fig(lv(whole('2025'), 'sp6').totals)}` : 'no aggregation');
  check('  over every year it is whole again: 2026 holds its $0 rest with the cost still to come, the rows adding up to the totals',
    () => {
      const v = lv(ALL, 'sp6');
      return near(v.rows['2026'].profit, -200000) && near(v.rows['2026'].gp, -250000)
        && near(rowsAdd(v, 'profit'), 100000) && near(v.totals.profit, 100000) && near(rowsAdd(v, 'gp'), 50000) && near(v.totals.gp, 50000);
    }, () => LTR ? `${stageCostText(lv(ALL, 'sp6').rows)} totals ${fig(lv(ALL, 'sp6').totals)}` : 'no aggregation');
  check('  (control) a finished job\'s $0 rest takes nothing — no cost still to come, nothing earned: no empty 2027 row, and 2027 chosen holds nothing of it',
    () => {
      const v = ldv(ALL, 'sp7'), v27 = ldv(whole('2027'), 'sp7');
      return same(Object.keys(v.rows).sort(), ['2025', '2026']) && near(rowsAdd(v, 'profit'), 100000) && near(v.totals.profit, 100000)
        && Object.keys(v27.rows).length === 0 && v27.contractAwayJobs === 0;
    }, () => LTR ? `${stageCostText(ldv(ALL, 'sp7').rows)} | 2027: ${stageCostText(ldv(whole('2027'), 'sp7').rows)}` : 'no aggregation');
  check('a quarter that holds no part of a split contract lists the job under no figure of the contract: its totals line is no part line',
    () => {
      const t = sv(partOf('2025', 'Q4')).done.totals.list.find(j => j.id === 'sp1');
      return !!t && t.jobs === 0 && t.contractLine === false && near(t.contract, 0) && t.costLine === true;
    }, () => JSON.stringify(sv(partOf('2025', 'Q4')).done.totals.list.map(j => [j.id, j.jobs, j.contractLine, j.contract])));
  const cy = (o, c = 1000000, b = 900000) => P._homeContractYears({ 'contract-years': o }, c, b);
  check('the split read to the cent: each year its amount, the rest year what is left, the parts adding up to the whole',
    () => {
      const s = cy({ rest: '2026', years: [{ year: '2024', amount: '333333.33' }, { year: '2025', amount: '333333.33' }] }, 1000000.01, 0);
      return s && near(s.parts['2026'].contract, 333333.35) && Math.round((s.parts['2024'].contract + s.parts['2025'].contract + s.parts['2026'].contract) * 100) === 100000001
        && s.over === false;
    }, () => JSON.stringify(cy({ rest: '2026', years: [{ year: '2024', amount: '333333.33' }, { year: '2025', amount: '333333.33' }] }, 1000000.01, 0)));
  check('  a year\'s bid budget as kept, else the same share of the budget; a blank amount is none',
    () => {
      const s = cy({ rest: '2026', years: [{ year: '2024', amount: '250000', bid: '100000' }, { year: '2025', amount: '500000' }, { year: '2023', amount: '' }] });
      return s && near(s.parts['2024'].bid, 100000) && near(s.parts['2025'].bid, 450000) && near(s.parts['2026'].bid, 350000)
        && near(s.parts['2023'].contract, 0) && near(s.parts['2026'].contract, 250000);
    }, () => JSON.stringify(cy({ rest: '2026', years: [{ year: '2024', amount: '250000', bid: '100000' }, { year: '2025', amount: '500000' }, { year: '2023', amount: '' }] })));
  check('  more than the contract before the rest: said (over), the rest below zero, the parts still adding up',
    () => { const s = cy({ rest: '2026', years: [{ year: '2025', amount: '1200000' }] }); return s && s.over === true && near(s.parts['2026'].contract, -200000); },
    () => JSON.stringify(cy({ rest: '2026', years: [{ year: '2025', amount: '1200000' }] })));
  check('  nothing read from a split that cannot be: no rest year, a year twice, a year that is the rest, a year not of four digits, no years, or no contract to split',
    () => [{ years: [] }, { rest: '26', years: [] }, { rest: '2026', years: [{ year: '2025' }, { year: '2025' }] },
           { rest: '2026', years: [{ year: '2026', amount: '1' }] }, { rest: '2026', years: [{ year: '25', amount: '1' }] },
           { rest: '2026' }, [], 'x', null].every(o => cy(o) === null)
      && cy({ rest: '2026', years: [] }, 0) === null && cy({ rest: '2026', years: [] }) !== null,
    () => 'one was read');
  // History keyed in late: a job filed with Set years under a year all its
  // entries come after counts them with it, as Cost Booked does (the user's
  // rule of 2026-11-30); one with an entry in that year keeps their dates.
  const LATE_CARD = [
    filedIn('2023', { id: 'lc1', name: 'Keyed In Late', status: 'Complete', contract: 50000, bid: 40000, actual: 0,
                      projected: 30000, end: '2023-07-01', days: ['2026-02-10', '2026-02-11'], costs: [20000, 10000] }),
    filedIn('2023', { id: 'lc2', name: 'Filed, Worked In It', status: 'Complete', contract: 50000, bid: 40000, actual: 0,
                      projected: 30000, end: '2023-07-01', days: ['2023-06-10', '2026-02-11'], costs: [20000, 10000] }),
  ];
  const LT = aggregateStages(file, LATE_CARD).stageTotals;
  check('a completed job filed under 2023 with Set years, every entry dated 2026, counts its cost in 2023 with it — not in 2026',
    () => {
      const v = view(ALL, LT).done, k = v.rows['2023'].list.find(j => j.id === 'lc1');
      return !!k && k.jobs === 1 && near(k.actual, 30000) && near(k.profit, 20000)
        && !(v.rows['2026'] || { list: [] }).list.some(j => j.id === 'lc1');
    }, () => stageCostText(view(ALL, LT).done.rows));
  check('  (control) one filed so with an entry dated in 2023 is no history keyed in late: its 2026 entry counts in 2026',
    () => {
      const v = view(ALL, LT).done, a = v.rows['2023'].list.find(j => j.id === 'lc2'), b = (v.rows['2026'] || { list: [] }).list.find(j => j.id === 'lc2');
      return !!a && !!b && near(a.actual, 20000) && near(b.actual, 10000) && b.jobs === 0;
    }, () => stageCostText(view(ALL, LT).done.rows));
  check('  and the cards hold it to the rule worked out apart from the page, every year and by month',
    () => [ALL, whole('2023'), whole('2026')].every(p => sameStageCost(view(p, LT).done.rows, stageCostRows('done', p, LATE_CARD, LT))),
    () => [ALL, whole('2023'), whole('2026')].map(p => stageCostDiff(view(p, LT).done.rows, stageCostRows('done', p, LATE_CARD, LT))).join(' || '));

  // Where every entry is dated, the cards' cost in each row is Cost Booked's
  // for that stage: the same entries, placed alike.
  const BOTH = WOODLAND.concat([
    dated({ id: 'cb1', name: 'Rolled Live', status: 'In Progress', contract: 300000, bid: 250000, actual: 0, projected: 240000,
            start: '2025-11-03', days: ['2025-11-04', '2025-12-15', '2026-04-20', '2026-25-03'], costs: [30000, 25000, 40000, 5000] }),
    dated({ id: 'cb2', name: 'Three Years', status: 'Complete', contract: 90000, bid: 80000, actual: 0, projected: 70000,
            end: '2025-05-30', days: ['2024-10-01', '2025-04-02', '2026-01-05'], costs: [20000, 45000, 5000] }),
    dated({ id: 'cb3', name: 'Nearly There', status: 'Substantially Complete', contract: 60000, bid: 50000, actual: 0, projected: 52000,
            end: '2026-08-15', days: ['2026-07-01', '2026-09-02'], costs: [30000, 15000] }),
    dated({ id: 'cb4', name: 'Unpriced Rollover', status: 'In Progress', contract: 0, bid: 20000, actual: 0, projected: 20000,
            start: '2026-02-01', days: ['2025-12-20', '2026-02-02'], costs: [3000, 4000] }),
  ]);
  const BT = aggregateStages(file, BOTH).stageTotals;
  const BOTH_PERIODS = [ALL, whole('2024'), whole('2025'), whole('2026'), partOf('2026', 'Q1'), partOf('2026', 'Q3'), partOf('2025', '12'), partOf('2026', '09')];
  const cardVsBooked = p => {
    const card = view(p, BT), booked = P._homeCostView(BOTH, p, r => r.cost || 0);
    const keys = new Set([...Object.keys(booked.rows), ...['done', 'ip'].flatMap(k => Object.keys(card[k].rows))]);
    return [...keys].every(key => ['done', 'ip'].every(k => near((card[k].rows[key] || { actual: 0 }).actual, (booked.rows[key] || { [k]: 0 })[k])))
      && ['done', 'ip'].every(k => near(card[k].totals.actual, booked.totals[k]));
  };
  check('where every entry is dated, Completed\'s and In Progress\'s cost in each row is Cost Booked\'s for that stage: every year, a whole year, a quarter, a month',
    () => BOTH_PERIODS.every(cardVsBooked),
    () => BOTH_PERIODS.filter(p => !cardVsBooked(p)).map(p => `${nameOf(p)}: cards ${['done', 'ip'].map(k => stageCostText(view(p, BT)[k].rows)).join(' / ')}; Cost Booked ${JSON.stringify(Object.fromEntries(Object.entries(P._homeCostView(BOTH, p, r => r.cost || 0).rows).map(([k, c]) => [k, [Math.round(c.done), Math.round(c.ip)]])))}`).join(' || '));
  check('  and every figure of theirs is the rule worked out apart from the page: profit and GP earned too, the substantially complete job\'s cost still to come with it',
    () => BOTH_PERIODS.every(p => ['done', 'ip', 'aw'].every(k => sameStageCost(view(p, BT)[k].rows, stageCostRows(k, p, BOTH, BT)))),
    () => BOTH_PERIODS.map(p => `${nameOf(p)}: ${['done', 'ip'].map(k => stageCostDiff(view(p, BT)[k].rows, stageCostRows(k, p, BOTH, BT))).join(' / ')}`).join(' || '));
  // A charge and its return in one month, on a job counted in another, net
  // to nothing: they made a row of $0 with no job in it, and counted the
  // job's cost as split.
  const NETS = [dated({ id: 'nz1', name: 'Returned In July', status: 'In Progress', contract: 40000, bid: 30000, actual: 0,
    projected: 30000, start: '2026-05-04', days: ['2026-05-05', '2026-07-01', '2026-07-02'], costs: [9000, 800, -800] })];
  const NT = aggregateStages(file, NETS).stageTotals;
  check('a charge and its return in one month on a job counted in another net to nothing: no row of $0 for July, and the job is no split one',
    () => [ALL, whole('2026'), partOf('2026', 'Q3'), partOf('2026', '07')].every(p => {
      const v = view(p, NT).ip;
      return !Object.keys(v.rows).some(k => k === '2026-07') && v.split === 0
        && sameStageCost(v.rows, stageCostRows('ip', p, NETS, NT));
    }) && near(view(whole('2026'), NT).ip.rows['2026-05'].actual, 9000),
    () => [ALL, whole('2026'), partOf('2026', 'Q3')].map(p => `${nameOf(p)}: ${stageCostText(view(p, NT).ip.rows)}, split ${view(p, NT).ip.split}`).join(' | '));
  // The "month not set" row's note counts the jobs the row holds — not a job
  // counted in another year whose entry, its month unreadable, counts there.
  const NM_SRC = fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');
  const nmHome = extractFunction(NM_SRC, 'renderHomeTab');
  const nmFrom = nmHome.indexOf('  const noMonthNote = (st, v) => {');
  const noMonthNote = nmFrom < 0 ? null : new Function('period', 'byMonth', 'periodName', '_homeNoMonthWhy', `
    const plural = (n, w) => n + ' ' + w + (n === 1 ? '' : 's');
    const andList = xs => (xs.length > 1 ? xs.slice(0, -1).join(', ') + ' and ' + xs[xs.length - 1] : xs[0] || '');
    ${nmHome.slice(nmFrom, nmHome.indexOf('\n  };', nmFrom) + 5)}
    return noMonthNote;`);
  const NO_MONTH_AWAY = [
    dated({ id: 'nm1', name: 'Started 2025, No Finish', status: 'Complete', contract: 50000, bid: 40000, actual: 0,
            projected: 45000, start: '2025-04-01', days: ['2025-05-05', '25/03/2026'], costs: [40000, 5000] }),
    dated({ id: 'nm2', name: 'Finished Mar 2026', status: 'Complete', contract: 60000, bid: 50000, actual: 0,
            projected: 30000, end: '2026-03-10', days: ['2026-03-01'], costs: [30000] }),
  ];
  const NMT = aggregateStages(file, NO_MONTH_AWAY).stageTotals;
  check('the "month not set" row\'s note counts the jobs it holds, not a job counted in 2025 whose 2026 entry, its month unreadable, counts there',
    () => {
      const p = whole('2026'), v = view(p, NMT).done;
      const note = noMonthNote(p, true, '2026', P._homeNoMonthWhy)({ key: 'done', own: 'finish date' }, v);
      return v.rows['2026-?'] && v.rows['2026-?'].jobs === 0 && near(v.rows['2026-?'].actual, 5000) && note === '';
    },
    () => { const v = view(whole('2026'), NMT).done; return `${stageCostText(v.rows)}; note "${noMonthNote(whole('2026'), true, '2026', P._homeNoMonthWhy)({ key: 'done', own: 'finish date' }, v)}"`; });
  check('  (control) over every year each stage\'s totals are its jobs whole, to the cent, whatever rows their cost is spread over',
    () => ['done', 'ip', 'aw'].every(k => BUCKET_FIELDS.every(f => view(ALL, BT)[k].totals[f] === BT[k][f])),
    () => ['done', 'ip'].map(k => BUCKET_FIELDS.map(f => `${k}.${f} ${view(ALL, BT)[k].totals[f]} vs ${BT[k][f]}`).join(', ')).join(' | '));

  // Invoices by their dates (the user's call, 2026-12-01): each invoice counts
  // in the year, or month, it is dated, on every stage, as Invoiced vs Cost
  // counts it; one with no date — Invoiced to Date keyed in before invoices
  // were dated — with its job. A line of invoices alone carries no profit.
  const billedJob = (o, inv) => ({ ...dated(o),
    invoices: inv.map(([date, amount], i) => ({ id: `${o.id}-${i}`, date, amount: String(amount), number: '', note: '' })) });
  const INV_BOOK = [
    billedJob({ id: 'iv1', name: 'Billed Over Years', status: 'Complete', contract: 200000, bid: 150000, actual: 0, projected: 50000,
                end: '2026-06-30', days: ['2026-03-01'], costs: [50000] },
              [['2025-12-10', 40000], ['2026-04-15', 100000], ['', 20000]]),
    billedJob({ id: 'iv2', name: 'Paid Ahead', status: 'Awarded', contract: 600000, bid: 450000, actual: 0, projected: 450000,
                start: '2027-03-15' }, [['2026-10-01', 60000]]),
    billedJob({ id: 'iv3', name: 'Billed And Credited', status: 'In Progress', contract: 100000, bid: 80000, actual: 0, projected: 80000,
                start: '2026-02-01', days: ['2026-02-05'], costs: [30000] },
              [['2026-05-01', 25000], ['2026-07-01', 10000], ['2026-07-02', -10000]]),
    { ...dated({ id: 'iv4', name: 'Legacy Billed', status: 'Complete', contract: 90000, bid: 70000, actual: 0, projected: 60000,
                 end: '2024-05-01', days: ['2024-04-01'], costs: [60000] }), invoiced: '85000' },
  ];
  const IVT = aggregateStages(file, INV_BOOK).stageTotals;
  const iv = (p, st) => view(p, IVT)[st];
  const lineIn = (c, id) => (c ? c.list.find(j => j.id === id) : null);
  const invText = rows => JSON.stringify(Object.fromEntries(Object.entries(rows).map(([k, c]) => [k, [c.jobs, Math.round(c.actual), Math.round(c.invoiced)]])));
  check('an invoice counts in the year it is dated: Billed Over Years, finished in 2026, has its 12/10/2025 invoice in Completed\'s 2025 — a line of invoices alone, with no profit — its 2026 one and the one with no date in 2026, and all of it in the totals',
    () => {
      const v = iv(ALL, 'done'), a = lineIn(v.rows['2025'], 'iv1'), b = lineIn(v.rows['2026'], 'iv1'), t = lineIn(v.totals, 'iv1');
      return !!a && !!b && !!t && a.jobs === 0 && near(a.invoiced, 40000) && a.invLine === true && a.costLine === false
        && a.withContract === 0 && a.gpLines === 0 && a.profit === 0 && a.cost === null && a.actual === 0
        && b.jobs === 1 && near(b.invoiced, 120000) && near(b.invTotal, 160000) && near(b.invNoDate, 20000)
        && same(b.invPieces, [['2025', 40000], ['2026', 100000]])
        && near(t.invoiced, 160000) && near(v.totals.invoiced, 160000 + 85000) && v.invSplit === 1 && v.invAwayJobs === 0;
    }, () => invText(iv(ALL, 'done').rows));
  check('  a job keyed in before invoices were dated keeps its Invoiced to Date with it, in 2024, its year: no split',
    () => { const v = iv(ALL, 'done'), l = lineIn(v.rows['2024'], 'iv4');
      return !!l && near(l.invoiced, 85000) && near(l.invNoDate, 85000) && same(l.invPieces, []) && near(v.rows['2024'].invoiced, 85000); },
    () => JSON.stringify(lineIn(iv(ALL, 'done').rows['2024'], 'iv4')));
  check('  2026 by month: its April invoice in Apr 2026, a row of invoices alone; its undated one with it in June; its December 2025 one left out, said on the view',
    () => {
      const v = iv(whole('2026'), 'done'), mar = lineIn(v.rows['2026-03'], 'iv1');
      return near(v.rows['2026-04'].invoiced, 100000) && v.rows['2026-04'].jobs === 0 && v.rows['2026-04'].actual === 0
        && near(v.rows['2026-06'].invoiced, 20000) && v.rows['2026-06'].jobs === 1
        && near(v.rows['2026-03'].actual, 50000) && v.rows['2026-03'].invoiced === 0 && !!mar && mar.costLine === true && mar.invLine === false
        && near(v.totals.invoiced, 120000) && v.invSplit === 1 && near(v.invOutCost, 40000) && v.invAwayJobs === 0;
    }, () => invText(iv(whole('2026'), 'done').rows));
  check('  and 2025 holds none of its jobs, only the invoice dated there of a job finished outside it — not its undated one',
    () => { const v = iv(whole('2025'), 'done');
      return v.totals.jobs === 0 && near(v.totals.invoiced, 40000) && near(v.rows['2025-12'].invoiced, 40000)
        && v.invAwayJobs === 1 && near(v.invAwayCost, 40000) && v.awayJobs === 0; },
    () => invText(iv(whole('2025'), 'done').rows));
  check('Awarded: a job set to start in 2027, billed ahead in October 2026, has that invoice in 2026 — a row of no job — and none in 2027; whole in the totals',
    () => {
      const all = iv(ALL, 'aw'), y26 = iv(whole('2026'), 'aw'), y27 = iv(whole('2027'), 'aw');
      return near(all.rows['2026'].invoiced, 60000) && all.rows['2026'].jobs === 0 && all.rows['2027'].invoiced === 0 && all.rows['2027'].jobs === 1
        && near(all.totals.invoiced, 60000) && all.invSplit === 1
        && near(y26.rows['2026-10'].invoiced, 60000) && y26.invAwayJobs === 1 && near(y26.invAwayCost, 60000)
        && y27.totals.invoiced === 0 && y27.invSplit === 1 && near(y27.invOutCost, 60000)
        && near(lineIn(y27.rows['2027-03'], 'iv2').invTotal, 60000);
    }, () => [invText(iv(ALL, 'aw').rows), invText(iv(whole('2026'), 'aw').rows), invText(iv(whole('2027'), 'aw').rows)].join(' | '));
  check('  an invoice and its credit in one month net to nothing: no July row for them, and nothing of the job\'s invoices left out',
    () => { const v = iv(whole('2026'), 'ip');
      return !v.rows['2026-07'] && near(v.rows['2026-05'].invoiced, 25000) && v.rows['2026-05'].jobs === 0 && near(v.totals.invoiced, 25000)
        && v.invOutCost === 0; },
    () => invText(iv(whole('2026'), 'ip').rows));
  check('  (control) the year aggregation keeps each job\'s invoiced whole',
    () => near(IVT.done.invoiced, 160000 + 85000) && near(IVT.aw.invoiced, 60000) && near(IVT.ip.invoiced, 25000),
    () => JSON.stringify([IVT.done.invoiced, IVT.aw.invoiced, IVT.ip.invoiced]));
  check('  2025 leaves out Billed Over Years, finished in 2026, and with it the invoice that has no date: what its line says 2025 leaves out is that one and its 2026 invoice, $120,000; its totals line is of invoices alone',
    () => { const v = iv(whole('2025'), 'done'), l = lineIn(v.rows['2025-12'], 'iv1'), t = lineIn(v.totals, 'iv1');
      return !!l && !!t && near(l.invOut, 120000) && l.invNoDate === 0 && same(l.invPieces, [['2025-12', 40000]]) && near(t.invOut, 120000)
        && t.costLine === false && t.invLine === true && t.withContract === 0 && near(v.invAwayCost, 40000) && v.invAwayNoDate === 0; },
    () => JSON.stringify(lineIn(iv(whole('2025'), 'done').rows['2025-12'], 'iv1')));
  check('  a line of invoices alone on a job in progress carries no GP earned and no profit: Billed And Credited\'s May 2026 invoice',
    () => { const r = iv(whole('2026'), 'ip').rows['2026-05'], l = lineIn(r, 'iv3');
      return !!l && l.jobs === 0 && l.costLine === false && l.gpLines === 0 && l.withContract === 0 && l.gp === 0 && l.profit === 0
        && r.gpLines === 0 && r.withContract === 0 && r.gp === 0; },
    () => JSON.stringify(lineIn(iv(whole('2026'), 'ip').rows['2026-05'], 'iv3')));

  // A dated invoice gives no job a year, as a dated entry does: a job with no
  // date of its own counts with no date, and its dated invoices where they
  // are dated — said apart from the jobs whose invoices are dated outside
  // their own year. Hand Filed Field, filed under 2026 by hand, has no month
  // there; Cost Away has only cost dated in 2026.
  const ND_BOOK = [
    billedJob({ id: 'nd1', name: 'Hillside Academy', status: 'Awarded', contract: 400000, bid: 300000, actual: 0, projected: 300000 },
              [['2026-11-01', 50000]]),
    billedJob({ id: 'nd2', name: 'Undated Field', status: 'Complete', contract: 80000, bid: 60000, actual: 0, projected: 60000 },
              [['2026-02-01', 10000]]),
    { ...billedJob({ id: 'hf1', name: 'Hand Filed Field', status: 'Complete', contract: 150000, bid: 120000, actual: 0, projected: 20000,
                     end: '2025-11-30', days: ['2025-11-10'], costs: [20000] }, [['2026-05-10', 30000]]), 'home-year': '2026' },
    dated({ id: 'ca1', name: 'Cost Away', status: 'Complete', contract: 90000, bid: 70000, actual: 0, projected: 40000,
            end: '2025-09-30', days: ['2026-03-15'], costs: [40000] }),
  ];
  const NDT = aggregateStages(file, ND_BOOK).stageTotals;
  const nd = (p, st) => view(p, NDT)[st];
  const ndText = v => JSON.stringify({ invSplit: v.invSplit, invSplitNoDate: v.invSplitNoDate, invAwayJobs: v.invAwayJobs,
    invAwayNoDate: v.invAwayNoDate, invAwayNoMonth: v.invAwayNoMonth, awayJobs: v.awayJobs, awayNoDate: v.awayNoDate, rows: JSON.parse(invText(v.rows)) });
  check('a job with no date and invoices dated in a year: every year counts it with no date, its invoices in their year, and says so apart from a job billed outside its own year',
    () => { const aw = nd(ALL, 'aw'), dn = nd(ALL, 'done');
      return aw.invSplit === 1 && aw.invSplitNoDate === 1 && near(aw.rows['2026'].invoiced, 50000) && aw.rows['2026'].jobs === 0 && aw.rows[''].jobs === 1
        && dn.invSplit === 1 && dn.invSplitNoDate === 1 && near(dn.rows['2026'].invoiced, 10000 + 30000) && dn.rows[''].jobs === 1; },
    () => [ndText(nd(ALL, 'aw')), ndText(nd(ALL, 'done'))].join(' | '));
  check('  2026 leaves it out, and counts it apart, with no date — not as finished, or set to start, outside 2026',
    () => { const aw = nd(whole('2026'), 'aw'), dn = nd(whole('2026'), 'done');
      return aw.invAwayJobs === 1 && aw.invAwayNoDate === 1 && aw.invAwayNoMonth === 0 && near(aw.invAwayCost, 50000)
        && dn.invAwayJobs === 1 && dn.invAwayNoDate === 1 && dn.invAwayNoMonth === 0 && near(dn.invAwayCost, 10000)
        && dn.awayJobs === 1 && dn.awayNoDate === 0 && aw.invSplitNoDate === 0 && dn.invSplitNoDate === 0; },
    () => [ndText(nd(whole('2026'), 'aw')), ndText(nd(whole('2026'), 'done'))].join(' | '));
  check('  Q2 2026 leaves out Hand Filed Field, in 2026 with no month, and counts its May invoice as of a job with no month',
    () => { const q2 = nd(partOf('2026', 'Q2'), 'done');
      return q2.invAwayJobs === 1 && q2.invAwayNoMonth === 1 && q2.invAwayNoDate === 0 && near(q2.invAwayCost, 30000); },
    () => ndText(nd(partOf('2026', 'Q2'), 'done')));
  check('  a job whose cost alone is dated in the period has a totals line of cost alone: Cost Away, finished in 2025, its cost dated in 2026',
    () => { const t = lineIn(nd(whole('2026'), 'done').totals, 'ca1');
      return !!t && t.jobs === 0 && t.costLine === true && t.invLine === false && near(t.actual, 40000) && t.invoiced === 0; },
    () => JSON.stringify(lineIn(nd(whole('2026'), 'done').totals, 'ca1')));

  console.log('\n[drawing a period]');
  check('leaves the year aggregation as it was', () => {
    const before = JSON.stringify({ T, Y });
    [ALL, whole('2026'), partOf('2026', 'Q2'), partOf('2026', '02'), partOf('2025', 'Q1'), ALL].forEach(p => view(p));
    return JSON.stringify({ T, Y }) === before;
  });
  check('with no projects, every stage is empty under any period: zeros, not NaN', () => {
    const E = aggregateStages(file, []).stageTotals;
    return [ALL, whole('2026'), partOf('2026', 'Q3'), partOf('2026', '11')].every(p => {
      const v = view(p, E);
      return STAGE_KEYS.every(k => v[k] && same(v[k].rows, {}) && v[k].handSetOut === 0 && v[k].otherOut === 0
        && BUCKET_FIELDS.every(f => v[k].totals[f] === 0) && v[k].totals.list.length === 0);
    });
  });
  // The period is worked out in setView, once for the tab and again for each
  // change of period, which draws the cards alone (_homePeriodRedraw). Cost
  // Booked's is given the page's today, for the entries dated after it.
  const WIRES = [/\n\s*homeView\s*=\s*_homePeriodView\(stageTotals, p\);/,
                 /\n\s*costView\s*=\s*_homeCostView\(projectsList, p, dailyRowCost, _localDateStr\(\)\);/,
                 /\n\s*setView\(_homePeriod\);/,
                 /const v\s*=\s*homeView\[st\.key\];/, /const v\s*=\s*homeView\[sk\];/,
                 /const c\s*=\s*all \? costView\.totals : costView\.rows\[yr\];/];
  const homeSrc = () => extractFunction(fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8'), 'renderHomeTab');
  check('the stage cards, Cost Booked and their breakdowns draw from the period views, worked out for the chosen period over the year aggregation, Cost Booked\'s with today',
    () => WIRES.every(w => w.test(homeSrc())),
    () => `renderHomeTab has no ${WIRES.filter(w => !w.test(homeSrc())).map(String).join(', ')}`);
  const redraw = () => {
    const h = homeSrc(), i = h.indexOf('_homePeriodRedraw = p => {');
    return i < 0 ? '' : h.slice(i, h.indexOf('\n  };', i));
  };
  // Drawn from the aggregation of the last full draw, the stage cards missed
  // the rows that landed since (the history older than 90 days, while a
  // picker had the focus), beside a Cost Booked that read them afresh.
  check('  and a change of period adds the stages up again from the jobs as they are (addUpStages), then works them out for the new one, before it draws the cards',
    () => /\n\s*addUpStages\(\);\s*\n\s*setView\(p\);[\s\S]*\bSTAGES\.map\(stageCardHTML\)[\s\S]*\bcostCardHTML\(\)/.test(redraw()),
    () => redraw() || 'renderHomeTab sets no _homePeriodRedraw');
  check('  adding them up again reads the jobs as they are then: the older rows that landed reach the stage cards, a job finished since moves to Completed, and nothing is counted twice',
    () => {
      const jobs = [dated({ id: 'u1', name: 'Rows Landing', status: 'In Progress', contract: 100000, bid: 80000, actual: 1000,
                            projected: 90000, start: '2026-04-01', days: ['2026-04-02'] }),
                    dated({ id: 'u2', name: 'Finishing', status: 'In Progress', contract: 50000, bid: 40000, actual: 2000,
                            projected: 41000, start: '2026-02-01', end: '2026-06-30', days: ['2026-02-03'] })];
      const drawn = aggregateStages(file, jobs);
      if (!drawn.restage) throw new Error('renderHomeTab adds the stages up once: it has no addUpStages to run again');
      const first = drawn.stageTotals;
      const firstIp = [first.ip.jobs, first.ip.actual].join();
      jobs[0].dailyRows.push({ date: '2025-12-15', cost: 5000 });   // the backfill: an older row
      jobs[1].status = 'Complete';                                    // a poll: the job finished
      const { stageTotals: again, stageYears: againYears } = drawn.restage();
      const v = P._homePeriodView(again, whole('2026'));
      // The older row is dated 2025: it counts there, not in April 2026.
      const every = P._homePeriodView(again, ALL);
      return firstIp === '2,3000' && [first.ip.jobs, first.ip.actual].join() === firstIp
        && again.ip.jobs === 1 && again.ip.actual === 6000 && againYears.ip['2026']?.actual === 6000
        && again.done.jobs === 1 && again.done.list[0].id === 'u2' && again.done.actual === 2000
        && v.ip.rows['2026-04']?.actual === 1000 && v.ip.totals.jobs === 1 && v.done.rows['2026-06']?.jobs === 1
        && every.ip.rows['2025']?.actual === 5000 && every.ip.rows['2026']?.actual === 1000 && every.ip.totals.actual === 6000;
    });

  // New data — the older rows landing, a poll's reload, a boot read tried
  // again, boot's last draw — used to draw the whole tab anew, which took a
  // period picker in use away: a list open on it closed, committing the
  // option it had highlighted, and the letters typed to find a year started
  // over. Drawing the figures alone around it instead left the rest of the
  // tab — the Projects table, the ticker — at the last draw until the focus
  // left the pickers. Each goes through _homeRedrawData, which draws the whole
  // tab (renderHomeTab), and renderHomeTab writes it around a picker in use
  // that shows the period drawn, which stays where it stands
  // (_homeWriteAround). These run the page's own functions over stand-ins,
  // in jsdom where they need a document.
  console.log('\n[new data drawn around a period picker in use]');
  const SRC = fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');
  const PICKER = { tagName: 'SELECT', picker: true };
  const BOX = { tagName: 'INPUT' };
  const isPicker = el => Boolean(el && el.picker);
  // A check that needs a document: skipped, and said so, without jsdom.
  const domCheck = (label, cond, detail) => {
    if (!JSDOM) { console.log(`  - skipped, jsdom is not installed: ${label.trim()}`); return; }
    check(label, cond, detail);
  };
  // _homeRedrawData, with a picker focused or not, beside a redraw of the
  // figures alone (_homePeriodRedraw) it could reach for.
  const redrawData = focused => {
    const calls = [];
    new Function('document', '_homePickerFocused', '_homePeriodRedraw', '_homePeriod', '_stageTipAfterRender', 'renderHomeTab',
      `let _homeRestDue = false;\n${extractFunction(SRC, '_homeRedrawData')}\n    _homeRedrawData();`)(
      { activeElement: focused ? PICKER : null }, isPicker, () => { calls.push('figures alone'); return true; },
      { year: '2026', part: 'Q2' }, () => calls.push('pinned breakdown found again'), () => calls.push('whole tab'));
    return calls.join(', ');
  };
  check('_homeRedrawData draws the whole tab (renderHomeTab), a period picker in use or not, its body that call alone: never the figures alone, the rest held back',
    () => redrawData(true) === 'whole tab' && redrawData(false) === 'whole tab'
      && /^function _homeRedrawData\(\) \{\s*renderHomeTab\(\);\s*\}$/.test(extractFunction(SRC, '_homeRedrawData')),
    () => JSON.stringify([redrawData(true), redrawData(false), extractFunction(SRC, '_homeRedrawData').slice(0, 120)]));
  const focusouts = () => [...SRC.matchAll(/addEventListener\('focusout',/g)].map(m => SRC.slice(m.index, m.index + 400));
  check('  and nothing is held back for the focus to leave the pickers: no _homeRestDue, and no focusout listener for them',
    () => !/\b_homeRestDue\b/.test(SRC) && !focusouts().some(t => /_homePickerFocused|_homeRestDue/.test(t)),
    () => `${(SRC.match(/\b_homeRestDue\b/g) || []).length} mentions of _homeRestDue; ${focusouts().filter(t => /_homePickerFocused|_homeRestDue/.test(t)).length} focusout listeners for the pickers`);

  // _homeWriteAround, the page's own, in jsdom: `html` written into `host`
  // around `keep`, which stays where it stands, in its place in the tab.
  const AROUND_OLD = '<p class="lead">old lead</p><div class="home-wrap" data-old="1" title="old"><div class="job-ticker">old ticker</div>'
    + '<p class="home-section-title" data-n="1">Jobs<b>old b</b><span class="stage-period" data-kept="yes"><select><option value="">All years</option>'
    + '<option value="2026" selected>2026</option></select></span><i>old i</i></p><div class="stage-stack">old cards</div></div><p class="tail">old tail</p>';
  const AROUND_NEW = '<p class="lead2">new lead</p><!-- c --><div class="home-wrap" title="new" data-new="2"><div class="job-ticker">new ticker</div>'
    + '<p class="home-section-title" data-n="2" data-m="3">Jobs by Stage<em>new em</em><span class="stage-period" data-kept="no"><select><option>other</option>'
    + '</select></span><u>new u</u><s>new s</s></p><div class="stage-stack">new cards</div><div class="extra">new extra</div></div>tail text';
  const aroundRun = html => {
    const dom = new JSDOM(`<!doctype html><body><div id="host">${AROUND_OLD}</div></body>`);
    const document = dom.window.document;
    const host = document.getElementById('host'), keep = document.querySelector('.stage-period');
    const old = { keep, sel: keep.querySelector('select'), wrap: document.querySelector('.home-wrap'),
                  title: document.querySelector('.home-section-title'), stack: document.querySelector('.stage-stack') };
    old.sel.focus();
    const before = host.innerHTML;
    const ok = new Function('document', `${extractFunction(SRC, '_homeWriteAround')}\n    return _homeWriteAround;`)(document)(host, html, keep);
    return { ok, document, host, old, before };
  };
  // A node's children, for the detail: tag.class, "text", <!--comment-->.
  const shapeOf = n => [...n.childNodes].map(c => (c.nodeType === 3 ? `"${c.textContent}"` : c.nodeType === 8 ? `<!--${c.textContent}-->`
    : `${c.tagName.toLowerCase()}${c.className ? '.' + c.className : ''}`)).join(' ');
  const attrsOf = n => [...n.attributes].map(a => `${a.name}=${a.value}`).sort().join(' ');
  const aroundText = r => (r ? `${r.ok}: ${shapeOf(r.host)} | ${shapeOf(r.old.wrap)} [${attrsOf(r.old.wrap)}] | ${shapeOf(r.old.title)} [${attrsOf(r.old.title)}]` : 'no run');
  domCheck('_homeWriteAround writes the new markup around the element kept: its siblings, and its ancestors\' siblings up to the host, become the new markup\'s, in its order — comments and text among them',
    () => {
      const r = aroundRun(AROUND_NEW);
      return r.ok === true && shapeOf(r.host) === 'p.lead2 <!-- c --> div.home-wrap "tail text"'
        && shapeOf(r.old.wrap) === 'div.job-ticker p.home-section-title div.stage-stack div.extra'
        && shapeOf(r.old.title) === '"Jobs by Stage" em span.stage-period u s'
        && r.document.querySelector('.stage-stack').textContent === 'new cards' && r.document.querySelector('.stage-stack') !== r.old.stack
        && r.document.querySelector('.job-ticker').textContent === 'new ticker' && r.host.textContent.includes('new lead') && !r.host.textContent.includes('old');
    },
    () => aroundText(aroundRun(AROUND_NEW)));
  domCheck('  its ancestors stay where they stand and take the new markup\'s attributes: added, changed and removed',
    () => {
      const r = aroundRun(AROUND_NEW);
      return r.document.querySelector('.home-wrap') === r.old.wrap && r.document.querySelector('.home-section-title') === r.old.title
        && attrsOf(r.old.wrap) === 'class=home-wrap data-new=2 title=new' && attrsOf(r.old.title) === 'class=home-section-title data-m=3 data-n=2';
    },
    () => aroundText(aroundRun(AROUND_NEW)));
  domCheck('  and the element kept is the same node, its own attributes and its children untouched: the picker in it keeps its options, its value and the focus',
    () => {
      const r = aroundRun(AROUND_NEW);
      const sel = r.document.querySelector('.stage-period select');
      return r.document.querySelector('.stage-period') === r.old.keep && r.old.keep.getAttribute('data-kept') === 'yes' && sel === r.old.sel
        && sel.value === '2026' && [...sel.options].map(o => o.value).join() === ',2026' && r.document.activeElement === r.old.sel;
    },
    () => { const r = aroundRun(AROUND_NEW); return `${aroundText(r)}; kept ${r.document.querySelector('.stage-period') === r.old.keep}, focus on ${r.document.activeElement && r.document.activeElement.tagName}`; });
  const NO_PLACE = [
    ['has no element of its class', AROUND_NEW.replace(/<span class="stage-period"[\s\S]*?<\/span>/, '')],
    ['has it at another depth', AROUND_NEW.replace(/(<span class="stage-period"[\s\S]*?<\/span>)/, '<b>$1</b>')],
    ['has it under another kind of element', AROUND_NEW.replace('<p class="home-section-title" data-n="2" data-m="3">', '<div class="home-section-title">').replace('<s>new s</s></p>', '<s>new s</s></div>')],
    ['has it as another kind of element', AROUND_NEW.replace(/<span class="stage-period" data-kept="no">([\s\S]*?)<\/span>/, '<em class="stage-period">$1</em>')],
    ['has its ancestors one level deeper', `<div class="outer">${AROUND_NEW}</div>`],
  ];
  domCheck('  where the new markup has no place for it — no element of its class, one at another depth, under or of another kind of element — it gives false and writes nothing',
    () => NO_PLACE.every(([, html]) => {
      const r = aroundRun(html);
      return r.ok === false && r.host.innerHTML === r.before && r.document.querySelector('.home-wrap') === r.old.wrap
        && r.document.activeElement === r.old.sel;
    }),
    () => NO_PLACE.map(([what, html]) => { const r = aroundRun(html); return `${what}: ${r.ok}${r.host.innerHTML === r.before ? '' : ', written'}`; }).join(' | '));

  // renderHomeTab from the picker it finds in use to its end, in jsdom, over
  // a tab drawn with the period pickers showing `shows` ({ year, part }; part
  // null for no part picker), the picker at `focus` in use (null for none),
  // the period drawn being `period` and the markup written (homeHTML) the
  // same tab drawn anew for it. What it did, in order: the writes, each with
  // _homeWriting set unless said, the window scrolled to keep the cards
  // where they stood (_homeScrollKeep, a stand-in), the focus given, and what
  // the tab shows. `before` is the tab as drawn, where not the pickers' own;
  // `tops`, each element's top on screen by its data-at (0 for the rest) —
  // its bottom 100 below, or [top, bottom] — which jsdom does not lay out;
  // `chrome`, the page's own bars drawn before the tab (its sticky header
  // and tab bar), and `vv` the screen's own top within the page
  // (visualViewport.offsetTop; no visualViewport where left out, as in
  // jsdom), or [before the write, after it] where the browser's clamp of the
  // scroll moves the screen down the window as the page is written shorter. With `dl`, the deadlines' place in the new markup
  // (<!--deadline-posts-->) is renderHomeTab's own line, run where it reads
  // dlPosts, and what it holds after the write is said (dl in the result).
  // `scroll`, the window's scroll (scrollY; 0 where left out, as in jsdom),
  // or [before the write, after it] where the browser pulls the window up to
  // the foot of a page written shorter; the keep's stand-in scroll does not
  // move it. The window's move marked as the page's own (_homeScrollMark,
  // the page's own) is said where it marks.
  const pickersHTML = (y, part) => `<span class="stage-period"><select aria-label="Period: year">${['', '2027', '2026', '2025']
    .map(v => `<option value="${v}"${v === y ? ' selected' : ''}>${v || 'All years'}</option>`).join('')}</select>${part === null ? ''
    : `<select aria-label="Period: part of the year">${['', 'Q1', 'Q2', '03', '04'].map(v => `<option value="${v}"${v === part ? ' selected' : ''}>${v || 'Whole year'}</option>`).join('')}</select>`}</span>`;
  const tabHTML = (pickers, tag) => `
  <div class="home-wrap" data-drawn="${tag}">
    <div class="job-ticker">${tag} ticker</div>
    <p class="home-section-title">Jobs by Stage &amp; Year${pickers}<span class="stage-hint">${tag} hint</span></p>
    <div class="stage-stack">${tag} cards</div>
  </div><!-- /.home-wrap -->
  `;
  const writeTab = ({ shows, period, focus = 0, html, before, tops = null, chrome = '', vv, dl, scroll }) => {
    const home = extractFunction(SRC, 'renderHomeTab');
    const at = home.indexOf('_homePickerFocused(document.activeElement)');
    const i = home.lastIndexOf('\n', at) + 1, close = '\n  `;\n';
    const h0 = at < 0 ? -1 : home.indexOf('  const homeHTML = `', i), h1 = h0 < 0 ? -1 : home.indexOf(close, h0);
    if (h1 < 0) throw new Error('renderHomeTab finds no picker in use, or writes no homeHTML');
    let homeLine = '  const homeHTML = HOME_HTML;\n';
    if (dl !== undefined) {
      // The page's own line for the deadlines, a template run in its scope.
      const m = /\n([ \t]*<div id="deadline-posts">[^\n`]*<\/div>)\n/.exec(home.slice(h0, h1));
      if (!m) throw new Error('renderHomeTab\'s homeHTML has no #deadline-posts');
      homeLine = `  const homeHTML = HOME_HTML.replace('<!--deadline-posts-->', () => \`${m[1]}\`);\n`;
    }
    const tail = home.slice(i, h0) + homeLine + home.slice(h1 + close.length, home.lastIndexOf('}'));
    const dom = new JSDOM(`<!doctype html><body>${chrome}<div id="home-content">${before === undefined ? tabHTML(pickersHTML(shows.year, shows.part), 'old') : before}</div></body>`);
    const { window } = dom, document = window.document;
    if (tops) {
      window.Element.prototype.getBoundingClientRect = function () {
        const r = tops[this.getAttribute('data-at')];
        const [top, bottom] = Array.isArray(r) ? r : [Number(r) || 0, (Number(r) || 0) + 100];
        return { top, bottom, left: 0, right: 0, x: 0, y: top, width: 0, height: bottom - top };
      };
    }
    if (vv !== undefined) {
      // Once the tab is written (the log says so), the screen's top after it.
      const [v0, v1] = Array.isArray(vv) ? vv : [vv, vv];
      const vTop = () => (log.some(l => l.startsWith('written')) ? v1 : v0);
      Object.defineProperty(window, 'visualViewport', { configurable: true, value: { get offsetTop() { return vTop(); }, get pageTop() { return vTop(); } } });
    }
    if (scroll !== undefined) {
      // Once the tab is written (the log says so), where the browser's pull
      // left the window.
      const [y0, y1] = Array.isArray(scroll) ? scroll : [scroll, scroll];
      Object.defineProperty(window, 'scrollY', { configurable: true, get: () => (log.some(l => l.startsWith('written')) ? y1 : y0) });
    }
    const pickers = () => [...document.querySelectorAll('#home-content .stage-period select')];
    const was = pickers(), log = [];
    if (focus !== null) was[focus].focus();
    const focusOf = el => (el === was[focus] ? 'the picker in use' : pickers().includes(el) ? `new picker ${pickers().indexOf(el)}` : el ? el.tagName.toLowerCase() : 'none');
    const realFocus = window.HTMLElement.prototype.focus;
    window.HTMLElement.prototype.focus = function (o) { log.push(`focus to ${focusOf(this)}`); return realFocus.call(this, o); };
    new Function('document', 'window', 'period', 'HOME_HTML', 'log', `
      let _homeWriting = false, _homeRestDue = false;
      ${extractFunction(SRC, '_homePickerFocused')}
      ${optionalFunction(SRC, '_homeWriteAround').replace('function _homeWriteAround(', 'function _homeWriteAroundOwn(')}
      const _homeWriteAround = (h, html, keep) => {
        const ok = _homeWriteAroundOwn(h, html, keep);
        log.push((ok ? 'written around the pickers' : 'no place for the pickers') + (_homeWriting ? '' : ', nothing held'));
        return ok;
      };
      const syncYearOptions = () => log.push('year options brought up to date' + (_homeWriting ? '' : ', nothing held'));
      const _homeScrollKeep = by => log.push('window scrolled by ' + by + (_homeWriting ? ', still writing' : ''));
      const _stageTipAfterRender = () => log.push('pinned breakdown found again');
      const loadDeadlines = () => log.push('deadlines');
      ${optionalDecl(SRC, '_homeScrolledTo')}
      ${optionalFunction(SRC, '_homeScrollMark').replace('function _homeScrollMark(', 'function _homeScrollMarkOwn(')}
      const _homeScrollMark = y => {
        const was = _homeScrolledTo;
        _homeScrollMarkOwn(y);
        if (_homeScrolledTo !== was) log.push('the window\\'s move marked at ' + _homeScrolledTo + (_homeWriting ? ', still writing' : ''));
      };
      // Round 10 reads the card at renderHomeTab's top, outside the part run
      // here, and since b7302ba's follow-up the window's scroll with it.
      ${optionalFunction(SRC, '_homeKeepRead')}
      ${optionalFunction(SRC, '_homeKeepParts')}
      ${optionalFunction(SRC, '_homeKeepKey')}
      ${optionalFunction(SRC, '_homeKeepApply')}
      const keepAt = typeof _homeKeepRead === 'function' ? _homeKeepRead() : null, scrollWas = window.scrollY;
      const host0 = document.getElementById('home-content');
      const own = Object.getOwnPropertyDescriptor(window.Element.prototype, 'innerHTML');
      Object.defineProperty(host0, 'innerHTML', { configurable: true, get() { return own.get.call(this); },
        set(v) { log.push('written whole' + (_homeWriting ? '' : ', nothing held')); own.set.call(this, v); } });
      ${tail}`)(document, window, period, html === undefined ? tabHTML(pickersHTML(period.year, period.year ? period.part : null), 'new') : html, log);
    const now = pickers();
    const posts = document.getElementById('deadline-posts');
    return { log: log.join(', '), kept: was.length > 0 && now.length === was.length && now.every((el, k) => el === was[k]),
             focus: focusOf(document.activeElement), drawn: `${document.querySelector('.home-wrap') ? document.querySelector('.home-wrap').dataset.drawn : 'none'}: `
               + `${document.querySelector('.stage-stack') ? document.querySelector('.stage-stack').textContent : 'no cards'}, `
               + `${document.querySelector('.job-ticker') ? document.querySelector('.job-ticker').textContent : 'no ticker'}`,
             ...(dl === undefined ? {} : { dl: posts ? posts.innerHTML : 'no #deadline-posts' }) };
  };
  const KEPT = { log: 'written around the pickers, year options brought up to date, pinned breakdown found again, deadlines', kept: true,
                 focus: 'the picker in use', drawn: 'new: new cards, new ticker' };
  const keptCases = () => [
    writeTab({ shows: { year: '2026', part: 'Q2' }, period: { year: '2026', part: 'Q2' } }),
    writeTab({ shows: { year: '2026', part: 'Q2' }, period: { year: '2026', part: 'Q2' }, focus: 1 }),
    writeTab({ shows: { year: '', part: null }, period: { year: '', part: '' } }),
    writeTab({ shows: { year: '2026', part: '' }, period: { year: '2026', part: '' }, focus: 1 })];
  domCheck('renderHomeTab, with a period picker in use that shows the period drawn — its year, and its part where a year is chosen — writes the tab around the pickers (_homeWriteAround) with _homeWriting set, brings the year options up to date there (syncYearOptions), and moves no focus: the picker in use is the same, and keeps it',
    () => keptCases().every(r => same(r, KEPT)),
    () => JSON.stringify(keptCases()));
  // [what, the pickers show, the period drawn, the picker in use, the new picker given the focus]
  const NOT_SHOWN = [
    ['another year', { year: '2025', part: 'Q2' }, { year: '2026', part: 'Q2' }, 0, 0],
    ['another part', { year: '2026', part: 'Q1' }, { year: '2026', part: 'Q2' }, 1, 1],
    ['a part picker though every year is drawn', { year: '', part: 'Q2' }, { year: '', part: '' }, 1, 0],
    ['no part picker though a year is drawn', { year: '2026', part: null }, { year: '2026', part: '' }, 0, 0],
  ];
  const notShownCases = () => NOT_SHOWN.map(([what, shows, period, focus, to]) => [what, to, writeTab({ shows, period, focus })]);
  domCheck('  (control) where the pickers in use show another period than the one drawn — another year, another part, a part picker for every year, none for a year — it writes the tab whole, with _homeWriting set, and gives the focus to the new picker in the same place, or the first',
    () => notShownCases().every(([, to, r]) => same(r, { log: `written whole, pinned breakdown found again, deadlines, focus to new picker ${to}`,
      kept: false, focus: `new picker ${to}`, drawn: 'new: new cards, new ticker' })),
    () => JSON.stringify(notShownCases()));
  domCheck('  (control) and with no picker in use it writes the tab whole and gives no focus',
    () => same(writeTab({ shows: { year: '2026', part: 'Q2' }, period: { year: '2026', part: 'Q2' }, focus: null }),
      { log: 'written whole, pinned breakdown found again, deadlines', kept: false, focus: 'body', drawn: 'new: new cards, new ticker' }),
    () => JSON.stringify(writeTab({ shows: { year: '2026', part: 'Q2' }, period: { year: '2026', part: 'Q2' }, focus: null })));
  domCheck('  where the new tab has no place for the pickers (no jobs: no section title), the write around them (_homeWriteAround) finds none and gives way to the whole write, so the tab is still written, and no picker gets the focus',
    () => same(writeTab({ shows: { year: '2026', part: 'Q2' }, period: { year: '2026', part: 'Q2' }, html: '\n  <div class="home-wrap" data-drawn="new"><div class="job-ticker">new ticker</div></div>\n  ' }),
      { log: 'no place for the pickers, written whole, pinned breakdown found again, deadlines', kept: false, focus: 'body', drawn: 'new: no cards, new ticker' }),
    () => JSON.stringify(writeTab({ shows: { year: '2026', part: 'Q2' }, period: { year: '2026', part: 'Q2' }, html: '\n  <div class="home-wrap" data-drawn="new"><div class="job-ticker">new ticker</div></div>\n  ' })));

  // The same, by its source, which holds where jsdom is not installed: the
  // pickers are kept only while they show the period drawn, written around
  // with _homeWriting set, and the focus is moved only where they were not.
  const homeTail = () => { const h = extractFunction(SRC, 'renderHomeTab'), i = h.indexOf('  const host = document.getElementById(\'home-content\');'); return i < 0 ? '' : h.slice(i); };
  check('  renderHomeTab, by its source: the pickers in use (_homePickerFocused) kept only while the year picker shows the year drawn, the part picker is there exactly when a year is, showing the part drawn; written around them inside _homeWriting, the year options brought up to date there, whole otherwise; the new picker given the focus only where they were not kept',
    () => /const picker   = _homePickerFocused\(document\.activeElement\) \? document\.activeElement : null;/.test(extractFunction(SRC, 'renderHomeTab'))
      && /const pickers  = picker \? picker\.closest\('\.stage-period'\) : null;/.test(extractFunction(SRC, 'renderHomeTab'))
      && /const \[ys0, ps0\] = pickers \? pickers\.querySelectorAll\('select'\) : \[\];\n\s*const keep = Boolean\(ys0\) && ys0\.value === period\.year && Boolean\(ps0\) === Boolean\(period\.year\)\n\s*&& \(!ps0 \|\| ps0\.value === period\.part\);/.test(homeTail())
      && /_homeWriting = true;\n\s*try \{\n\s*kept = keep && _homeWriteAround\(host, homeHTML, pickers\);\n\s*if \(kept\) syncYearOptions\(\);\n\s*else host\.innerHTML = homeHTML;\n\s*\} finally \{ _homeWriting = false; \}/.test(homeTail())
      && /\n  if \(!kept && pickerAt >= 0\) \{\n[^}]*\.focus\(\{ preventScroll: true \}\);\n  \}\n\}$/.test(homeTail()),
    () => homeTail().slice(0, 700) || 'renderHomeTab has no host write');

  // Scrolled past the top of the stage cards, a draw keeps the card the
  // reader is on where it stood on screen. Drawn anew, the tab gave the
  // browser nothing to hold the scroll to, so the line over the cards coming
  // or going moved every figure by its height under a finger about to tap
  // one. The tops are stand-ins: the first card's before the write ('old')
  // and after it ('new'); the line's ('line') and the second card's
  // ('second') are not the one to read. With no bars over the tab and no
  // visualViewport, what the reader can see starts at the viewport's top,
  // and the first card, its bottom on screen, is the one held.
  const cardTab = (tag, line) => tabHTML(pickersHTML('2026', 'Q2'), tag).replace(`<div class="stage-stack">${tag} cards</div>`,
    `<div class="stage-stack">${line ? '<div class="stage-load-note" data-at="line">line</div>' : ''}`
    + `<section class="stage-card" data-at="${tag}">${tag} cards</section><section class="stage-card" data-at="second">second card</section></div>`);
  const NO_STACK = '\n  <div class="home-wrap" data-drawn="new"><div class="job-ticker">new ticker</div></div>\n  ';
  // [old, new] tops; the line comes (or goes, with comes false); the pickers
  // in use and kept, or none; no card before, or none after.
  const keepRun = ([old, now], { comes = true, kept = false, noneBefore = false, noneAfter = false } = {}) => writeTab({
    shows: { year: '2026', part: 'Q2' }, period: { year: '2026', part: 'Q2' }, focus: kept ? 0 : null,
    before: noneBefore ? tabHTML(pickersHTML('2026', 'Q2'), 'old') : cardTab('old', !comes),
    html: noneAfter ? NO_STACK : cardTab('new', comes), tops: { old, new: now, line: -999, second: -5 } }).log;
  const WHOLE_THEN = s => `written whole, ${s ? `${s}, ` : ''}pinned breakdown found again, deadlines`;
  const KEEPS = [
    ['the line comes, scrolled past the top of the cards: 40 down', [-60, -20], {}, WHOLE_THEN('window scrolled by 40')],
    ['  the line goes: 40 up', [-60, -100], { comes: false }, WHOLE_THEN('window scrolled by -40')],
    ['  written around a picker in use', [-60, -20], { kept: true },
     'written around the pickers, year options brought up to date, window scrolled by 40, pinned breakdown found again, deadlines'],
    ['  the change rounded to whole pixels', [-60.6, -20.2], {}, WHOLE_THEN('window scrolled by 40')],
  ];
  const keepMisses = cases => cases.filter(([, tops, o, want]) => keepRun(tops, o) !== want)
    .map(([what, tops, o]) => `${what.trim()}: ${keepRun(tops, o)}`);
  domCheck('(control) renderHomeTab, scrolled past the top of the stage cards (the first card\'s top, read before the write, above the viewport, its bottom on screen), scrolls the window by that card\'s change across the write (_homeScrollKeep), whole or around the pickers, rounded, once the write is over and before the pinned breakdown is found again — the line over the cards coming or going leaves the cards where they stood; that card read, not the line before it or the card after',
    () => keepMisses(KEEPS).length === 0, () => keepMisses(KEEPS).join(' | '));
  const NO_KEEP = [
    ['the first card\'s top well on screen', [400, 440], {}],
    ['  a change that rounds to nothing', [-60, -60.4], {}],
    ['  no card before the write (no jobs then)', [-60, -20], { noneBefore: true }],
    ['  no card after it (no jobs now)', [-60, -20], { noneAfter: true }],
  ];
  const noKeepMisses = () => NO_KEEP.filter(([, tops, o]) => keepRun(tops, o) !== WHOLE_THEN(''))
    .map(([what, tops, o]) => `${what.trim()}: ${keepRun(tops, o)}`);
  domCheck('  (control) and scrolls nothing where the first card\'s top was well on screen, where the change rounds to nothing, or with no card before or after the write',
    () => noKeepMisses().length === 0, () => noKeepMisses().join(' | '));
  // What the reader can see starts under the page's sticky header and tab
  // bar, and, on a phone showing part of a page laid out wider than its
  // screen, at the screen's own top within it (visualViewport.offsetTop):
  // whichever is lowest (seen). A card whose top is above that, though at or
  // below the top of the viewport (0), is out of sight all the same: it was
  // not kept, and the line coming moved the figures under the reader's
  // finger. The card held is the first whose bottom is below it, by its top
  // — one above it growing as older rows land moves it — or, every card above
  // it, the last card's bottom, which holds what follows. Each case: the
  // header's and tab bar's [top, bottom] (none where left out), the screen's
  // top (vv), and the cards' [top, bottom] before the write and after it,
  // the line over them coming with it.
  const cardsTab = (tag, n, line) => tabHTML(pickersHTML('2026', 'Q2'), tag).replace(`<div class="stage-stack">${tag} cards</div>`,
    `<div class="stage-stack">${line ? '<div class="stage-load-note" data-at="line">line</div>' : ''}`
    + Array.from({ length: n }, (_, k) => `<section class="stage-card" data-at="${tag}${k}">${tag} card ${k}</section>`).join('') + '</div>');
  const seenRun = ({ header, tabBar, vv, was, now }) => {
    const tops = { line: -999 };
    was.forEach((r, k) => { tops[`old${k}`] = r; });
    now.forEach((r, k) => { tops[`new${k}`] = r; });
    if (header) tops.header = header;
    if (tabBar) tops['tab-bar'] = tabBar;
    const chrome = `${header ? '<header data-at="header">header</header>' : ''}${tabBar ? '<nav class="tab-bar" data-at="tab-bar">tabs</nav>' : ''}`;
    return writeTab({ shows: { year: '2026', part: 'Q2' }, period: { year: '2026', part: 'Q2' }, focus: null,
      before: cardsTab('old', was.length, false), html: cardsTab('new', now.length, true), tops, chrome, vv }).log;
  };
  const seenMisses = cases => cases.filter(([, o, by]) => seenRun(o) !== WHOLE_THEN(by === null ? '' : `window scrolled by ${by}`))
    .map(([what, o]) => `${what.trim()}: ${seenRun(o)}`);
  // The bars about as the pages draw them: the header to 47 (the tab bar is
  // sticky at 47), the tab bar to 100.
  const H47 = [0, 47], T100 = [47, 100];
  const SEEN = [
    ['under the sticky header, its bottom below the tab bar\'s', { header: [0, 120], tabBar: [0, 60], was: [[100, 500]], now: [[140, 540]] }, 40],
    ['  under the tab bar, its bottom below the header\'s', { header: [0, 47], tabBar: [47, 112], was: [[100, 500]], now: [[140, 540]] }, 40],
    ['  above a phone\'s screen showing part of a wider page: its top below the bars (visualViewport.offsetTop 147, the bars to 85)',
     { header: [0, 47], tabBar: [47, 85], vv: 147, was: [[120, 600]], now: [[160, 640]] }, 40],
  ];
  domCheck('renderHomeTab keeps the first stage card where it stood when its top is above the top of what the reader can see though at or below the viewport\'s — under the sticky header or the tab bar, whichever reaches lower, or above a phone\'s screen (visualViewport.offsetTop) where that is lower still — scrolling the window by its change across the write',
    () => seenMisses(SEEN).length === 0, () => seenMisses(SEEN).join(' | '));
  const HELD = [
    ['the first card above it entire, the second across it: the second held by its top, the first growing above it (by 60) made up for',
     { header: H47, tabBar: T100, was: [[-500, -100], [-100, 300], [300, 700]], now: [[-500, -40], [-40, 400], [400, 800]] }, 60],
    ['  a card whose bottom is at it is above it: the next held',
     { header: H47, tabBar: T100, was: [[-300, 100], [100, 500]], now: [[-300, 130], [130, 530]] }, 30],
    ['every card above it: the last card\'s bottom held — what follows the cards stays where it stood as they grow',
     { header: H47, tabBar: T100, was: [[-900, -500], [-500, -100]], now: [[-900, -450], [-450, 0]] }, 100],
  ];
  domCheck('  the card held is the first whose bottom is below the top of what the reader can see, by its top — a card above it growing as older rows land does not move it — or, every card above it, the last card\'s bottom',
    () => seenMisses(HELD).length === 0, () => seenMisses(HELD).join(' | '));
  // Within the card held, the first part of it the reader can see is held:
  // its head, its tiles, a row (by its first figure's key), its note. Each
  // card here has a head, two rows and a note, [top, bottom] by data-at;
  // `gain` puts a row of cost alone (2023) before the note in the new markup,
  // or, 'top', one (2027) above the rows.
  const partsTab = (tag, line, gain) => tabHTML(pickersHTML('2026', 'Q2'), tag).replace(`<div class="stage-stack">${tag} cards</div>`,
    `<div class="stage-stack">${line ? '<div class="stage-load-note" data-at="line">line</div>' : ''}`
    + [0, 1].map(k => `<section class="stage-card" data-at="${tag}${k}"><div class="stage-card-head" data-at="${tag}${k}h">head</div>`
      + `<table class="stage-table"><tbody>`
      + (gain === 'top' ? `<tr data-at="${tag}${k}r27"><td data-sb="done|2027|year">2027</td></tr>` : '')
      + `<tr data-at="${tag}${k}r26"><td data-sb="done|2026|year">2026</td></tr>`
      + `<tr data-at="${tag}${k}r25"><td data-sb="done|2025|year">2025</td></tr>`
      + (gain === true ? `<tr data-at="${tag}${k}r23"><td data-sb="done|2023|year">2023</td></tr>` : '')
      + `</tbody></table><div class="stage-note" data-at="${tag}${k}n">note</div></section>`).join('') + '</div>');
  const partsRun = ({ was, now, gain }) => {
    const tops = { line: -999, header: H47, 'tab-bar': T100, ...was, ...now };
    return writeTab({ shows: { year: '2026', part: 'Q2' }, period: { year: '2026', part: 'Q2' }, focus: null,
      before: partsTab('old', false, false), html: partsTab('new', true, gain), tops,
      chrome: '<header data-at="header">header</header><nav class="tab-bar" data-at="tab-bar">tabs</nav>' }).log;
  };
  // Seen at 100. The first card [-300, 140]: its 2025 row [40, 70] above,
  // its note [80, 130] across what can be seen; the second card from 150.
  const PART_CASES = [
    ['the note across the top of what can be seen held by its foot: a 2023 row gained above it (by 30), and the line over the cards (by 50), made up for, the second card\'s head where it stood',
     { gain: true,
       was: { old0: [-300, 140], old0h: [-300, -260], old0r26: [-20, 10], old0r25: [40, 70], old0n: [80, 130], old1: [150, 600], old1h: [150, 190] },
       now: { new0: [-250, 220], new0h: [-250, -210], new0r26: [30, 60], new0r25: [90, 120], new0r23: [120, 150], new0n: [160, 210], new1: [230, 680], new1h: [230, 270] } },
     80],
    ['  (control) a row in sight held by its top: the 2025 row [110, 140] under what can be seen, a row gained below it moving nothing above it',
     { gain: true,
       was: { old0: [-300, 240], old0h: [-300, -260], old0r26: [60, 90], old0r25: [110, 140], old0n: [150, 230], old1: [250, 700] },
       now: { new0: [-250, 320], new0h: [-250, -210], new0r26: [110, 140], new0r25: [160, 190], new0r23: [190, 220], new0n: [230, 310], new1: [330, 780] } },
     50],
    // The row held is found by its key, its first figure's data-sb: a row
    // gained above it takes its place in the table, so by its place the 2026
    // row, 50 down, would be held, and the 2025 row the reader sees moved.
    ['a row gained above the row held (2027, by 50, with the line\'s 50): the 2025 row held by its key, by 100 — not the 2026 row now in its place, by 50',
     { gain: 'top',
       was: { old0: [-300, 240], old0h: [-300, -260], old0r26: [60, 90], old0r25: [110, 140], old0n: [150, 230], old1: [250, 700] },
       now: { new0: [-250, 340], new0h: [-250, -210], new0r27: [110, 140], new0r26: [160, 190], new0r25: [210, 240], new0n: [250, 330], new1: [350, 800] } },
     100],
    // A part across the top of what can be seen is held by its foot: grown by
    // 20 as well as moved 80, it is moved by its foot's 100, not its top's 80.
    ['  the note across the top of what can be seen, grown by 20 as it moved 80, held by its foot (by 100), not its top (by 80)',
     { gain: true,
       was: { old0: [-300, 140], old0h: [-300, -260], old0r26: [-20, 10], old0r25: [40, 70], old0n: [80, 130], old1: [150, 600], old1h: [150, 190] },
       now: { new0: [-250, 240], new0h: [-250, -210], new0r26: [30, 60], new0r25: [90, 120], new0r23: [120, 150], new0n: [160, 230], new1: [250, 700], new1h: [250, 290] } },
     100],
    // Every part of the card held above what can be seen, its foot below it:
    // the card's foot is held.
    ['  every part of the card held above what can be seen, its foot alone in sight: the card held by its foot (140 to 230, by 90)',
     { gain: true,
       was: { old0: [-300, 140], old0h: [-300, -260], old0r26: [-20, 10], old0r25: [40, 70], old0n: [70, 95], old1: [150, 600], old1h: [150, 190] },
       now: { new0: [-250, 230], new0h: [-250, -210], new0r26: [30, 60], new0r25: [90, 120], new0r23: [120, 150], new0n: [150, 175], new1: [240, 690], new1h: [240, 280] } },
     90],
  ];
  const partMisses = () => PART_CASES.filter(([, o, by]) => partsRun(o) !== WHOLE_THEN(`window scrolled by ${by}`))
    .map(([what, o]) => `${what.trim()}: ${partsRun(o)}`);
  domCheck('  within the card held, the first part the reader can see stays where it stood — a row of cost alone gained above it as older rows land (_homePeriodView) moved the card below it, the card\'s top held',
    () => partMisses().length === 0, () => partMisses().join(' | '));
  const NOT_HELD = [
    ['the first card\'s top at the tab bar\'s bottom', { header: H47, tabBar: T100, was: [[100, 500]], now: [[140, 540]] }, null],
    ['  below it', { header: H47, tabBar: T100, was: [[150, 550]], now: [[190, 590]] }, null],
    ['  below a phone\'s screen top', { header: H47, tabBar: [47, 85], vv: 147, was: [[200, 600]], now: [[240, 640]] }, null],
  ];
  domCheck('  (control) and scrolls nothing where the first card\'s top is at or below the top of what the reader can see: the bars\' bottom, a phone\'s screen top',
    () => seenMisses(NOT_HELD).length === 0, () => seenMisses(NOT_HELD).join(' | '));
  // On a phone showing part of a page laid out wider than its screen, a draw
  // that makes the page shorter under a reader near its foot has the browser
  // pull the window up to the new foot and move the screen down the window
  // as far as it can (vv: [before the write, after it]). Read in the window,
  // that move of the screen passed for the card's own, and was cancelled
  // against what the page lost above the part held: the keep scrolled by
  // nothing, or the wrong way, and the part went up the screen by as much.
  // As measured on a 390 × 844 phone: the line over the cards gone (157 px),
  // the window pulled up as much, the screen moved down it 88 → 223 — the
  // first card's 2026 row, at 120 in the window before the write and after
  // it, was 32 down the screen, and is 103 above it. Seen at 100, the bars'
  // bottom.
  const clampRun = ({ vv, was, now }) => {
    const tops = { line: -999, header: H47, 'tab-bar': T100, ...was, ...now };
    return writeTab({ shows: { year: '2026', part: 'Q2' }, period: { year: '2026', part: 'Q2' }, focus: null,
      before: partsTab('old', true, false), html: partsTab('new', false, false), tops, vv,
      chrome: '<header data-at="header">header</header><nav class="tab-bar" data-at="tab-bar">tabs</nav>' }).log;
  };
  const CLAMP_PARTS = { old0: [-300, 400], old0h: [-300, -260], old0r26: [120, 150], old0r25: [150, 180], old0n: [180, 400], old1: [414, 800], old1h: [414, 454] };
  const clampNow = Object.fromEntries(Object.entries(CLAMP_PARTS).map(([k, r]) => [k.replace('old', 'new'), r]));
  const CLAMPED = [
    ['the measured case: the first card\'s 2026 row held by its top, the screen moved down the window 88 → 223 as the window was pulled up by what the page lost above the row: scrolled up by the screen\'s move',
     () => clampRun({ vv: [88, 223], was: CLAMP_PARTS, now: clampNow }), WHOLE_THEN('window scrolled by -135')],
    ['  every card above what can be seen, the last card\'s foot held: the cards above it 116 shorter, the window pulled up 87 — to the new foot — and the screen moved down it 143 → 230',
     () => seenRun({ header: H47, tabBar: T100, vv: [143, 230], was: [[-900, -500], [-486, 127.6]], now: [[-860, -460], [-446, 98.4]] }),
     WHOLE_THEN('window scrolled by -116')],
  ];
  const clampMisses = cases => cases.filter(([, run, want]) => run() !== want).map(([what, run]) => `${what.trim()}: ${run()}`);
  domCheck('  where things stand is read on the screen, less how far down the window it is (visualViewport.offsetTop), before the write and again after it: on a phone, a draw that makes the page shorter under a reader near its foot moves the screen down the window — the browser\'s clamp of the scroll — and the part held stays where it stood on the screen; read in the window, the keep scrolled by nothing, or the wrong way',
    () => clampMisses(CLAMPED).length === 0, () => clampMisses(CLAMPED).join(' | '));
  const CLAMP_STILL = [
    ['the same write, the screen where it was in the window (88): nothing to scroll',
     () => clampRun({ vv: [88, 88], was: CLAMP_PARTS, now: clampNow }), WHOLE_THEN('')],
    ['  the last card\'s foot, the screen where it was (143): the window\'s change alone',
     () => seenRun({ header: H47, tabBar: T100, vv: [143, 143], was: [[-900, -500], [-486, 127.6]], now: [[-860, -460], [-446, 98.4]] }),
     WHOLE_THEN('window scrolled by -29')],
  ];
  domCheck('  (control) and, the screen where it was in the window, the change in the window alone, as before',
    () => clampMisses(CLAMP_STILL).length === 0, () => clampMisses(CLAMP_STILL).join(' | '));
  // However the draw moved the window — the keep's scroll, or the browser
  // pulling it up to the foot of a page written shorter as the write is laid
  // out (scroll: [before the write, after it]) — where it landed is marked
  // as the page's own scroll once the keep has run (_homeScrollMark, against
  // the scroll read before the draw), so that the scroll listener lets its
  // one scroll event pass. Only the keep's own scroll was marked: where the
  // pull alone kept the part held where it stood, the keep scrolled by
  // nothing and nothing was marked, and where the keep asked the window down
  // past its new foot, its scroll moved nothing and the mark was cleared;
  // either way the browser's scroll event closed a pinned breakdown. As
  // measured on a 1400 × 1150 screen at the very foot of the page: the page
  // drawn 76 px shorter above the part held — the line over the cards and
  // the notes on the entries that could not load gone, what changed below
  // it about evening out — and the window pulled up as much, 863 → 787: the
  // part where it stood on the screen. On a 390 × 844 phone at the very foot, the
  // screen at the bottom of the window (278 down it, before and after): the
  // window pulled up 1435 → 1308, the page 116 shorter above the head of the
  // card held, which went down the screen 2.9 → 13.8, the keep asking the
  // window 11 down, which at its new foot it cannot go. Seen at 100, the
  // bars' bottom, on the screen; on the phone, at its top.
  const pullRun = ({ vv, was, now, scroll }) => {
    const tops = { line: -999, header: H47, 'tab-bar': T100, ...was, ...now };
    return writeTab({ shows: { year: '2026', part: 'Q2' }, period: { year: '2026', part: 'Q2' }, focus: null,
      before: partsTab('old', true, false), html: partsTab('new', false, false), tops, vv, scroll,
      chrome: '<header data-at="header">header</header><nav class="tab-bar" data-at="tab-bar">tabs</nav>' }).log;
  };
  // The phone's: the first card above the screen, the second's head held,
  // in the window; vv adds the screen's 278 to each.
  const PHONE_PARTS = { old0: [-600, 260], old0h: [-600, -560], old1: [280.9, 602.4], old1h: [280.9, 312.1],
    old1r26: [504.4, 533.2], old1r25: [533.2, 561.5], old1n: [561.5, 602.4] };
  const phoneNow = Object.fromEntries(Object.entries(PHONE_PARTS).map(([k, [t, b]]) => [k.replace('old', 'new'), k.startsWith('old0') ? [t, b] : [t + 10.9, b + 10.9]]));
  const MARKED = [
    ['the measured case on a desktop screen: the window pulled up 863 → 787, the first card\'s 2026 row where it stood on the screen, the keep scrolling by nothing: the pull marked',
     () => pullRun({ was: CLAMP_PARTS, now: clampNow, scroll: [863, 787] }), WHOLE_THEN('the window\'s move marked at 787')],
    ['  on a phone, the screen at the bottom of the window: the window pulled up 1435 → 1308, the card\'s head gone 10.9 down the screen, the keep asking 11 down, which at its new foot the window cannot go: the pull marked, after the keep',
     () => pullRun({ vv: [278, 278], was: PHONE_PARTS, now: phoneNow, scroll: [1435, 1308] }),
     WHOLE_THEN('window scrolled by 11, the window\'s move marked at 1308')],
    ['  no card held, the cards\' top in view (_homeKeepRead finds none), the page drawn shorter at its foot: the window pulled up 120 → 60 by the line\'s height, marked all the same',
     () => writeTab({ shows: { year: '2026', part: 'Q2' }, period: { year: '2026', part: 'Q2' }, focus: null,
       before: cardTab('old', true), html: cardTab('new', false), tops: { old: 400, new: 400, line: [340, 400], second: 800 }, scroll: [120, 60] }).log,
     WHOLE_THEN('the window\'s move marked at 60')],
  ];
  domCheck('  wherever the draw moved the window — the browser pulling it up to the foot of a page written shorter, with the keep scrolling by nothing, or by what the window at its new foot cannot go, or with no card held — where it landed is marked as the page\'s own scroll (_homeScrollMark), once the keep has run and before the pinned breakdown is found again',
    () => clampMisses(MARKED).length === 0, () => clampMisses(MARKED).join(' | '));
  const UNMARKED = [
    ['the window where it was (500), the part held where it stood: nothing marked',
     () => pullRun({ was: CLAMP_PARTS, now: clampNow, scroll: [500, 500] }), WHOLE_THEN('')],
    ['  no card held, the window where it was (120), the cards gone up the screen by the line\'s height: nothing marked',
     () => writeTab({ shows: { year: '2026', part: 'Q2' }, period: { year: '2026', part: 'Q2' }, focus: null,
       before: cardTab('old', true), html: cardTab('new', false), tops: { old: 400, new: 340, line: [340, 400], second: 800 }, scroll: [120, 120] }).log,
     WHOLE_THEN('')],
  ];
  domCheck('  (control) and a draw that did not move the window marks nothing',
    () => clampMisses(UNMARKED).length === 0, () => clampMisses(UNMARKED).join(' | '));
  // The deadlines, as last drawn, are carried across the write until
  // loadDeadlines (a stand-in, 'deadlines') answers: renderHomeTab's own
  // dlPosts, read before the write, drawn by its own line for
  // #deadline-posts. "Loading…" in their place on every draw shortened the
  // page under a reader at its foot, where the browser's clamp of the scroll
  // undid the card kept in place; it is drawn only where there were none —
  // no #deadline-posts yet (the tab's first draw), or one with nothing in it.
  const LOADING = '<div class="home-empty" style="font-size:0.78rem">Loading…</div>';
  const DL_SHOWN = '<div class="dl-post" id="dlpost-7"><div class="dl-post-msg">Pour the footings</div></div>';
  const DL_FAILED = '<div class="home-empty" style="font-size:0.78rem">Could not load deadlines.</div>';
  const dlTab = (tag, place) => tabHTML(pickersHTML('2026', 'Q2'), tag).replace('  </div><!-- /.home-wrap -->',
    `    <div class="home-widgets-row">${place}</div>\n  </div><!-- /.home-wrap -->`);
  const dlRun = (posts, { kept = false } = {}) => {
    const r = writeTab({ shows: { year: '2026', part: 'Q2' }, period: { year: '2026', part: 'Q2' }, focus: kept ? 0 : null,
      before: dlTab('old', posts === null ? '' : `<div id="deadline-posts">${posts}</div>`), html: dlTab('new', '<!--deadline-posts-->'), dl: true });
    return { log: r.log, dl: r.dl };
  };
  const DL_KEPT = [
    ['a deadline shown, the tab written whole', DL_SHOWN, {}, WHOLE_THEN('')],
    ['  written around a picker in use', DL_SHOWN, { kept: true }, 'written around the pickers, year options brought up to date, pinned breakdown found again, deadlines'],
    ['  the last answer\'s "Could not load deadlines."', DL_FAILED, {}, WHOLE_THEN('')],
  ];
  const dlMisses = (cases, want) => cases.filter(([, posts, o, log]) => !same(dlRun(posts, o), { log, dl: want(posts) }))
    .map(([what, posts, o]) => `${what.trim()}: ${JSON.stringify(dlRun(posts, o))}`);
  domCheck('renderHomeTab, run in jsdom, draws the deadlines in #deadline-posts as they were shown before the write, whole or around the pickers, until loadDeadlines answers — not "Loading…", which shortened the page under a reader at its foot',
    () => dlMisses(DL_KEPT, posts => posts).length === 0, () => dlMisses(DL_KEPT, posts => posts).join(' | '));
  const DL_NONE = [
    ['no #deadline-posts yet: the tab\'s first draw', null, {}, WHOLE_THEN('')],
    ['  one with nothing in it', '', {}, WHOLE_THEN('')],
  ];
  domCheck('  (control) and "Loading…" where there were none to show: the tab\'s first draw, or a #deadline-posts with nothing in it',
    () => dlMisses(DL_NONE, () => LOADING).length === 0, () => dlMisses(DL_NONE, () => LOADING).join(' | '));
  // The same by its source, on each page: what _homeScrollKeep and
  // _homeScrollMark do, where renderHomeTab reads the card and the window's
  // scroll and puts them back, and the scroll listener letting the page's
  // own scroll pass, once.
  const scrollKeepSrc = optionalFunction(SRC, '_homeScrollKeep');
  const scrollMarkSrc = optionalFunction(SRC, '_homeScrollMark');
  const OWN_SCROLL = /document\.addEventListener\('scroll', e => \{\n(?:\s*\/\/[^\n]*\n)*\s*if \(_homeScrolledTo !== null && \(e\.target === document \|\| e\.target === document\.documentElement\)\) \{\n\s*const own = window\.scrollY === _homeScrolledTo;\n\s*_homeScrolledTo = null;\n\s*if \(own\) return;\n\s*\}\n\s*if \(_stageTip && !\(_stageTip\.pinned && _stageTip\.el\.contains\(e\.target\)\)\) _stageTipClose\(\);\n\s*\}, true\);/;
  const KEEP_HELPERS = [
    "  const vo = window.visualViewport ? window.visualViewport.offsetTop : 0;\n  const seen = Math.max(0, vo, ...[...document.querySelectorAll('header, .tab-bar')].map(b => b.getBoundingClientRect().bottom));",
    '  if (cards[0].getBoundingClientRect().top >= seen) return null;',
    "  let held = cards.findIndex(c => c.getBoundingClientRect().bottom > seen), edge = 'top';\n  if (held < 0) { held = cards.length - 1; edge = 'bottom'; }",
    // Where it stands, on the screen: less how far down the window it is.
    '  const k = { held, edge, at: cards[held].getBoundingClientRect()[edge] - vo, part: null };',
    // Within the card, the first part the reader can see, held by its top or,
    // running under what can be seen, its foot; with none, the card's foot.
    "    const part = parts.find(el => el.getBoundingClientRect().bottom > seen);",
    "      const r = part.getBoundingClientRect(), pe = r.top < seen ? 'bottom' : 'top';\n      k.part = { key: _homeKeepKey(part), edge: pe, at: r[pe] - vo };",
    "    } else if (parts.length && cards[held].getBoundingClientRect().top < seen) {\n      k.edge = 'bottom';\n      k.at = cards[held].getBoundingClientRect().bottom - vo;",
    // After the write, on the screen again: it may stand further down the window.
    '  const vo = window.visualViewport ? window.visualViewport.offsetTop : 0;\n  const by = part ? Math.round(part.getBoundingClientRect()[k.part.edge] - vo - k.part.at)\n                  : Math.round(now.getBoundingClientRect()[k.edge] - vo - k.at);\n  if (by) _homeScrollKeep(by);',
  ];
  const KEEP_SRC = [
    ['_homeScrollKeep scrolls the window by the change, and does no more',
     () => scrollKeepSrc === 'function _homeScrollKeep(by) {\n  window.scrollBy(0, by);\n}'],
    ['_homeScrollMark marks where the window stands (_homeScrolledTo) where that is not where it stood before the draw, and otherwise leaves the mark as it is',
     () => /\nlet _homeScrolledTo = null;\nfunction _homeScrollMark\(y\) \{/.test(SRC)
       && scrollMarkSrc === 'function _homeScrollMark(y) {\n  if (window.scrollY !== y) _homeScrolledTo = window.scrollY;\n}'],
    ['renderHomeTab reads, before the write and before the phone\'s project cards are drawn anew, the window\'s scroll (scrollWas), the top of what the reader can see (seen: 0, the bottom of the header and tab bar, visualViewport.offsetTop) and, where the first card\'s top is above it, the card held — the first whose bottom is below it, by its top, else the last, by its bottom — where it stands on the screen (less visualViewport.offsetTop); after the write it scrolls by that edge\'s change on the screen, visualViewport.offsetTop read again, then marks the window\'s move since scrollWas (_homeScrollMark)',
     () => homeTail().includes(`\n${KEEP_WRITE}\n${KEEP_AFTER}\n`)
       && extractFunction(SRC, 'renderHomeTab').startsWith(`function renderHomeTab() {\n${KEEP_BEFORE}\n`)
       && KEEP_HELPERS.every(w => (optionalFunction(SRC, '_homeKeepRead') + optionalFunction(SRC, '_homeKeepApply')).includes(w))
       && optionalFunction(SRC, '_homeKeepParts').includes(".stage-card-head, .stage-strip, .stage-empty, .stage-table tbody tr, .stage-note")
       && (SRC.match(/\b_homeScrollKeep\(/g) || []).length === 2 && (SRC.match(/\b_homeKeepApply\(/g) || []).length === 2
       && (SRC.match(/\b_homeScrollMark\(/g) || []).length === 2],
    ['the scroll listener lets a scroll of the page that lands where _homeScrollMark marked pass, once, the mark cleared either way, before it would close a breakdown',
     () => OWN_SCROLL.test(SRC) && (SRC.match(/_homeScrolledTo = /g) || []).length === 3],
  ];
  check('  by its source: _homeScrollKeep scrolls the window by the change; _homeScrollMark marks where the window stands (_homeScrolledTo) where the draw moved it; renderHomeTab reads, before the write, the window\'s scroll, the top of what the reader can see — 0, the bottom of the header and tab bar, visualViewport.offsetTop — and the card held there, where it stands on the screen, and after it scrolls by its change on the screen and marks the window\'s move; the scroll listener lets a page scroll that lands on the mark pass, once',
    () => KEEP_SRC.every(([, ok]) => ok()),
    () => `not so: ${KEEP_SRC.filter(([, ok]) => !ok()).map(([what]) => what).join('; ')}`);
  // The scroll listener, the page's own, in jsdom, with _homeScrollKeep and
  // _homeScrollMark, over a stand-in window whose scrollY a step sets as a
  // reader's scroll would, and a pinned breakdown open. Each step: a draw,
  // marked as renderHomeTab marks it, against the scroll before it (DRAWS:
  // 'keep', the page keeps the cards 40 px up; 'pull', the browser pulls the
  // window up 76 px to the foot of the page drawn shorter, the keep scrolling
  // by nothing; 'pull, keep', pulled, then kept 40 px up; 'pull, keep down',
  // pulled, the keep then asking 12 px down, which the window at its new foot
  // cannot go; 'still', a draw that moves nothing), a number (the reader
  // scrolls there), or where a scroll event is fired: 'page' (the document),
  // 'root' (its element), 'panel' (inside the breakdown), 'table' (a table on
  // the tab). What became of the panel. On a page with no _homeScrollMark the
  // draw is the keep alone (_homeScrollKeep marked its own scroll).
  const DRAWS = { keep: [0, -40, 'kept at'], pull: [76, 0, 'pulled up to'], 'pull, keep': [76, -40, 'pulled up and kept at'],
                  'pull, keep down': [76, 12, 'pulled up, held at'], still: [0, 0, 'drawn in place at'] };
  const listenerCode = () => {
    const i = SRC.indexOf('(function () {\n  const figureAt = '), j = i < 0 ? -1 : SRC.indexOf('\n})();', i);
    if (j < 0) throw new Error('the page has no listeners for the breakdowns');
    return SRC.slice(i, j + 6);
  };
  const scrollRun = (steps, startY = 500) => {
    const dom = new JSDOM('<!doctype html><body><div id="home-content"><div class="stage-table-wrap">table</div></div>'
      + '<div class="stage-tip pinned"><div class="stage-tip-body">rows</div></div></body>');
    const { window } = dom, document = window.document;
    const tip = document.querySelector('.stage-tip'), log = [];
    // `foot`, how far the window goes: the page's foot once a pull drew it shorter.
    const win = { scrollY: startY, foot: Infinity, scrollBy(x, y) { this.scrollY = Math.max(0, Math.min(this.foot, this.scrollY + y)); }, addEventListener: () => {} };
    const draw = new Function('document', 'window', 'tip', 'log', `
      let _stageTip = { el: tip, key: 'cost|*|total', pinned: true, anchor: null };
      const _stageTipOpen = () => log.push('opened');
      const _stageTipClose = () => { log.push('closed'); _stageTip = null; };
      ${optionalDecl(SRC, '_homeScrolledTo')}
      ${scrollKeepSrc}
      ${scrollMarkSrc}
      ${listenerCode()}
      return (pull, by) => {
        if (typeof _homeScrollKeep !== 'function') throw new Error('the page has no _homeScrollKeep');
        const y = window.scrollY;
        if (pull) { window.scrollY = Math.max(0, y - pull); window.foot = window.scrollY; }
        if (by) _homeScrollKeep(by);
        if (typeof _homeScrollMark === 'function') _homeScrollMark(y);
      };`)(document, win, tip, log);
    const at = { page: document, root: document.documentElement, panel: tip.firstChild, table: document.querySelector('.stage-table-wrap') };
    for (const s of steps) {
      if (DRAWS[s]) { const [pull, by, said] = DRAWS[s]; draw(pull, by); log.push(`${said} ${win.scrollY}`); }
      else if (typeof s === 'number') win.scrollY = s;
      else { log.push(`${s} scrolled`); at[s].dispatchEvent(new window.Event('scroll')); }
    }
    return log.join(', ');
  };
  const OWN_SCROLLS = [
    ['the page\'s own scroll passes, and the reader\'s next one closes the breakdown', ['keep', 'page', 600, 'page'], 'kept at 460, page scrolled, page scrolled, closed'],
    ['  fired at the document\'s element alike', ['keep', 'root', 600, 'root'], 'kept at 460, root scrolled, root scrolled, closed'],
    ['  a reader\'s scroll come with it, the two in one event, closes it', ['keep', 520, 'page'], 'kept at 460, page scrolled, closed'],
    ['  the breakdown\'s own scroll between the two leaves the mark for the page\'s', ['keep', 'panel', 'page', 600, 'page'], 'kept at 460, panel scrolled, page scrolled, page scrolled, closed'],
    ['  pulled up and kept, the two moves in one scroll event, which passes', ['pull, keep', 'page', 300, 'page'], 'pulled up and kept at 384, page scrolled, page scrolled, closed'],
  ];
  const ownMisses = cases => cases.filter(([, steps, want, y]) => scrollRun(steps, y) !== want).map(([what, steps, , y]) => `${what.trim()}: ${scrollRun(steps, y)}`);
  domCheck('(control) the scroll listener, the page\'s own, lets the scroll the keep makes pass, and only that one: a pinned breakdown stays on its figure through it, a reader\'s next scroll — or one come in the same event — still closes it',
    () => ownMisses(OWN_SCROLLS).length === 0, () => ownMisses(OWN_SCROLLS).join(' | '));
  // The browser pulling the window up to the foot of a page drawn shorter,
  // as the write is laid out, is the draw's own scroll as much as the keep's:
  // where the pull alone kept the part held where it stood, the keep scrolled
  // by nothing and nothing was marked; where the keep asked the window down
  // past its new foot, its scroll moved nothing and the mark was cleared.
  // Either way the pull's scroll event closed the breakdown.
  const PULLS = [
    ['the browser\'s pull of the window up to the foot of a page drawn shorter, the keep scrolling by nothing: its scroll passes, and the reader\'s next closes the breakdown', ['pull', 'page', 300, 'page'], 'pulled up to 424, page scrolled, page scrolled, closed'],
    ['  pulled up, the keep asking the window down past its new foot, which it cannot go: the pull\'s scroll passes', ['pull, keep down', 'page', 300, 'page'], 'pulled up, held at 424, page scrolled, page scrolled, closed'],
    ['  a reader\'s scroll come with the pull, the two in one event, closes it', ['pull', 380, 'page'], 'pulled up to 424, page scrolled, closed'],
    ['  a draw that did not move the window leaves the mark of one before it, whose scroll event is still to come', ['pull', 'still', 'page', 300, 'page'], 'pulled up to 424, drawn in place at 424, page scrolled, page scrolled, closed'],
  ];
  domCheck('  and so does the browser\'s pull of the window up to the foot of a page drawn shorter, made as the page draws, the keep scrolling by nothing or unable to follow: its one scroll event passes, a reader\'s next scroll — or one come in the same event — still closes the breakdown',
    () => ownMisses(PULLS).length === 0, () => ownMisses(PULLS).join(' | '));
  // A draw that did not move the window marks nothing, so no mark is left
  // over for a reader's scroll to pass for the page's: the first scroll event
  // of the page after a mark clears it, and every move of the window fires
  // one, but a mark made where nothing moved would wait for the reader's,
  // and let it pass wherever it left the window where it stood (a sideways
  // scroll, or one there and back within a frame).
  const UNMOVED = [
    ['a keep that could not move the window (at the top), nothing pulled, marks nothing: the reader\'s scroll closes the breakdown', ['keep', 120, 'page'], 'kept at 0, page scrolled, closed', 0],
    ['  a draw that moved nothing marks nothing: the next scroll event of the page, the window where it stood — a reader\'s sideways scroll — closes it', ['still', 'page'], 'drawn in place at 500, page scrolled, closed'],
    ['  nor once the draw\'s own scroll has taken its mark: a later draw that moves nothing leaves none, and the reader\'s scroll, the window where it stood, closes it', ['pull, keep', 'page', 'still', 'page'], 'pulled up and kept at 384, page scrolled, drawn in place at 384, page scrolled, closed'],
  ];
  domCheck('  (control) a draw that did not move the window marks nothing, so no mark is left over for a reader\'s scroll: the next scroll event of the page closes the breakdown, the window where the draw left it or not',
    () => ownMisses(UNMOVED).length === 0, () => ownMisses(UNMOVED).join(' | '));
  const READER_SCROLLS = [
    ['a reader\'s scroll of the page closes a pinned breakdown', [600, 'page'], 'page scrolled, closed'],
    ['  as does a scroll of a table on the tab', ['table'], 'table scrolled, closed'],
    ['  and the breakdown\'s own scroll does not', ['panel'], 'panel scrolled'],
  ];
  domCheck('  (control) and a reader\'s scroll of the page, or of a table on the tab, closes a pinned breakdown, while its own scroll does not',
    () => ownMisses(READER_SCROLLS).length === 0, () => ownMisses(READER_SCROLLS).join(' | '));

  // syncYearOptions: the year picker's options, written anew where it stands
  // when the years differ — but not while its list is open, where the
  // highlight would move onto another year and Enter take that one: it is
  // held for the list to close (_homeYearOptsLater, a stand-in here).
  const syncRun = ({ options, open = false, openThrows = false, noSelect = false }) => {
    const home = extractFunction(SRC, 'renderHomeTab');
    const i = home.indexOf('  const syncYearOptions = () => {'), j = i < 0 ? -1 : home.indexOf('\n  };', i);
    if (j < 0) throw new Error('renderHomeTab has no syncYearOptions');
    const log = [], years = ['2027', '2026', '2025'];
    const ys = { options: options.map(value => ({ value })), value: 'as it was',
      matches: sel => { if (sel !== ':open') throw new Error(`asked whether it matches ${sel}`); if (openThrows) throw new SyntaxError('no :open'); return open; },
      set innerHTML(v) { log.push(`options written: ${v}`); }, get innerHTML() { return ''; } };
    new Function('document', 'periodYears', 'periodYearOptions', 'period', '_homeYearOptsLater', `${home.slice(i, j + 5)}\n    syncYearOptions();`)(
      { querySelector: sel => (sel === '#home-content .stage-period select' && !noSelect ? ys : null) },
      () => years, () => years.map(y => `<${y}>`).join(''), { year: '2026', part: '' }, () => log.push('held until the list closes'));
    return log.concat(/written/.test(log.join()) ? [`value ${ys.value}`] : []).join(', ');
  };
  check('syncYearOptions writes the year picker\'s options anew where it stands, with the year drawn chosen, when its years are not the years there are — but not while its list is open, where it holds them for the list to close (_homeYearOptsLater), nor where they are the same; a browser with no :open reads as closed',
    () => syncRun({ options: ['', '2026', '2025'] }) === 'options written: <2027><2026><2025>, value 2026'
      && syncRun({ options: ['', '2026', '2025'], open: true }) === 'held until the list closes' && syncRun({ options: ['', '2027', '2026', '2025'] }) === ''
      && syncRun({ options: ['', '2027', '2026', '2025'], open: true }) === ''
      && syncRun({ options: ['', '2026', '2025'], openThrows: true }) === 'options written: <2027><2026><2025>, value 2026'
      && syncRun({ options: [], noSelect: true }) === '',
    () => JSON.stringify([syncRun({ options: ['', '2026', '2025'] }), syncRun({ options: ['', '2026', '2025'], open: true }),
      syncRun({ options: ['', '2026', '2025'], openThrows: true })]));
  // The options held back, written once the list closes: _homeYearOptsLater,
  // the page's own, with renderHomeTab's syncYearOptions and
  // periodYearOptions, in jsdom, over a year picker whose list is open while
  // `list.open` says (its matches(':open') answers it, and throws with
  // list.noOpen, as a browser with no :open does), a stand-in clock for the
  // watch (setInterval, run a tick at a time) and each write of its options
  // logged, with whether _homeWriting was set. render(period, years) is a
  // draw of the tab: its own syncYearOptions, set as the newest
  // (_homeYearOptsSync) where the page keeps one.
  const yearList = (options, shown) => {
    const home = extractFunction(SRC, 'renderHomeTab');
    const span = (from, end) => {
      const i = home.indexOf(from), j = i < 0 ? -1 : home.indexOf(end, i);
      if (j < 0) throw new Error(`renderHomeTab has no ${from.trim()}`);
      return home.slice(i, j + end.length);
    };
    const sync = span('  const syncYearOptions = () => {', '\n  };'), opts = span('  const periodYearOptions = () => `', '`;\n');
    const newest = /\n\s*_homeYearOptsSync = syncYearOptions;\n/.test(home) ? '_homeYearOptsSync = syncYearOptions;' : '';
    const dom = new JSDOM(`<!doctype html><body><div id="home-content"><p class="home-section-title"><span class="stage-period"><select aria-label="Period: year">${options
      .map(v => `<option value="${v}"${v === shown ? ' selected' : ''}>${v || 'All years'}</option>`).join('')}</select></span></p></div></body>`);
    const { window } = dom, document = window.document;
    const ys = document.querySelector('#home-content .stage-period select');
    const list = { open: false, noOpen: false }, log = [];
    const matches = window.Element.prototype.matches;
    ys.matches = function (sel) {
      if (sel !== ':open') return matches.call(this, sel);
      if (list.noOpen) throw new window.DOMException(`'${sel}' is not a valid selector`, 'SyntaxError');
      return list.open;
    };
    let writing = () => false;
    const html = Object.getOwnPropertyDescriptor(window.Element.prototype, 'innerHTML');
    Object.defineProperty(ys, 'innerHTML', { configurable: true, get() { return html.get.call(this); },
      set(v) { log.push(`written${writing() ? ' with _homeWriting set' : ''}`); html.set.call(this, v); } });
    const watches = new Map();
    let ids = 0;
    const setInterval = (fn, ms) => { watches.set(++ids, fn); log.push(`a watch every ${ms} ms`); return ids; };
    const clearInterval = id => { if (watches.delete(id)) log.push('the watch stopped'); };
    const lifted = new Function('document', 'setInterval', 'clearInterval', 'hook', `
      let _homeWriting = false;
      ${optionalDecl(SRC, '_homeYearOptsSync')}
      ${optionalDecl(SRC, '_homeYearOptsTimer')}
      ${optionalFunction(SRC, '_homeYearOptsLater')}
      hook(() => _homeWriting);
      return {
        render: (period, years) => {
          const periodYears = () => years.slice();
          ${opts}
          ${sync}
          ${newest}
          return syncYearOptions;
        },
        writing: () => _homeWriting,
      };`)(document, setInterval, clearInterval, w => { writing = w; });
    const shows = () => `${[...ys.options].map(o => o.value || 'all').join(' ')}; showing ${ys.value || 'all'}`;
    return { ...lifted, ys, list, log, shows, said: () => log.join(', '), watching: () => watches.size,
             tick: () => [...watches.values()].forEach(fn => fn()) };
  };
  const Y26 = { year: '2026', part: '' }, YEARS3 = ['2027', '2026', '2025'];
  const listText = r => `${r.said() || 'nothing'} | ${r.shows()} | watching ${r.watching()}`;
  domCheck('(control) with the year picker\'s options already the years there are, syncYearOptions writes nothing and starts no watch, its list open or not',
    () => {
      const r = yearList(['', '2027', '2026', '2025'], '2026'), sync = r.render(Y26, YEARS3);
      sync(); r.list.open = true; sync();
      return r.said() === '' && r.watching() === 0 && r.shows() === 'all 2027 2026 2025; showing 2026';
    },
    () => { const r = yearList(['', '2027', '2026', '2025'], '2026'), sync = r.render(Y26, YEARS3); sync(); r.list.open = true; sync(); return listText(r); });
  const openList = () => {
    const r = yearList(['', '2026', '2025'], '2026');
    r.list.open = true;
    const sync = r.render(Y26, YEARS3);
    sync(); sync(); r.render(Y26, YEARS3)();   // called again, and from a second draw
    return r;
  };
  domCheck('while its list is open, syncYearOptions writes nothing and starts a watch (_homeYearOptsLater), every 250 ms — one, however often it is called and from however many draws',
    () => { const r = openList(); return r.said() === 'a watch every 250 ms' && r.watching() === 1 && r.shows() === 'all 2026 2025; showing 2026'; },
    () => listText(openList()));
  // [what, done to the list between the ticks, the year it shows as it
  // closes, the options and the year shown after]
  const closings = () => {
    const out = {};
    // Still open at the first tick, closed with Esc by the second.
    let r = openList();
    r.tick();
    const stillOpen = r.said();
    r.list.open = false;
    r.tick();
    out.esc = { stillOpen, said: r.said(), shows: r.shows(), after: r.writing(), watching: r.watching() };
    // Closed on a choice of 2025, on its way to setHomePeriod.
    r = openList(); r.ys.value = '2025'; r.list.open = false; r.tick();
    out.chosen = { said: r.said(), shows: r.shows() };
    // The year it shows is no longer an option: the period's year.
    r = yearList(['', '2026', '2024'], '2026'); r.list.open = true; r.render(Y26, YEARS3)();
    r.ys.value = '2024'; r.list.open = false; r.tick();
    out.gone = { said: r.said(), shows: r.shows() };
    // A draw while it was open brought another year (2028): the newest
    // draw's options are the ones written.
    r = openList(); r.render({ year: '2026', part: '' }, ['2028', ...YEARS3]); r.list.open = false; r.tick();
    out.newest = { said: r.said(), shows: r.shows() };
    // Stopped, the next list held open starts a watch again.
    r.list.open = true; r.render(Y26, ['2029', '2028', ...YEARS3])();
    out.again = { said: r.said(), watching: r.watching() };
    return out;
  };
  domCheck('  once the list closes, the next tick writes the options the newest draw has, with _homeWriting set, keeping the year the list shows where that is still an option (one chosen as it closed, on its way to setHomePeriod), else the period\'s; the watch stops, and the next list held open starts another',
    () => {
      const c = closings();
      return c.esc.stillOpen === 'a watch every 250 ms' && c.esc.said === 'a watch every 250 ms, the watch stopped, written with _homeWriting set'
        && c.esc.shows === 'all 2027 2026 2025; showing 2026' && c.esc.after === false && c.esc.watching === 0
        && c.chosen.said === 'a watch every 250 ms, the watch stopped, written with _homeWriting set' && c.chosen.shows === 'all 2027 2026 2025; showing 2025'
        && c.gone.said === 'a watch every 250 ms, the watch stopped, written with _homeWriting set' && c.gone.shows === 'all 2027 2026 2025; showing 2026'
        && c.newest.said === 'a watch every 250 ms, the watch stopped, written with _homeWriting set' && c.newest.shows === 'all 2028 2027 2026 2025; showing 2026'
        && c.again.said === 'a watch every 250 ms, the watch stopped, written with _homeWriting set, a watch every 250 ms' && c.again.watching === 1;
    },
    () => JSON.stringify(closings()));
  const listGone = () => {
    const r = openList();
    r.ys.closest('.stage-period').remove();   // the tab drawn anew without a year picker
    r.tick();
    return r;
  };
  domCheck('  with the year picker gone from the tab, the watch stops at its next tick and writes nothing',
    () => { const r = listGone(); return r.said() === 'a watch every 250 ms, the watch stopped' && r.watching() === 0; },
    () => listText(listGone()));
  const noOpen = () => {
    const r = yearList(['', '2026', '2025'], '2026');
    r.list.noOpen = true;
    r.render(Y26, YEARS3)();
    return r;
  };
  domCheck('  (control) in a browser with no :open (matches throws), syncYearOptions writes the options at once and starts no watch',
    () => { const r = noOpen(); return r.said() === 'written' && r.watching() === 0 && r.shows() === 'all 2027 2026 2025; showing 2026'; },
    () => listText(noOpen()));
  // _homePeriodRedraw, setHomePeriod's draw of the stage stack alone. The
  // line over the cards (loadNoteHTML) answers `note`, nothing unless given;
  // given, what the stack was written with comes back too (html).
  const periodRedrawRun = note => {
    const home = extractFunction(SRC, 'renderHomeTab');
    const i = home.indexOf('  _homePeriodRedraw = p => {'), j = i < 0 ? -1 : home.indexOf('\n  };', i);
    if (j < 0) throw new Error('renderHomeTab sets no _homePeriodRedraw');
    const log = [], written = [];
    let writing = () => false;
    const stack = { set innerHTML(v) { written.push(v); log.push(`cards drawn${writing() ? ', held' : ''}`); } };
    const ok = new Function('document', 'log', 'hook', 'note', `
      let _homeWriting = false, _homePeriodRedraw = null;
      hook(() => _homeWriting);
      const addUpStages = () => log.push('stages added up');
      const setView = p => log.push('view for ' + p.year + '/' + p.part);
      const STAGES = ['done'], stageCardHTML = () => '<card>', costCardHTML = () => '<cost>', invoiceCardHTML = () => '<inv>';
      const loadNoteHTML = () => note;
      const syncYearOptions = () => log.push('year options brought up to date' + (_homeWriting ? ', held' : ''));
      ${home.slice(i, j + 5)}
      const drew = _homePeriodRedraw({ year: '2026', part: 'Q2' });
      log.push(_homeWriting ? 'still held' : 'let go');
      return drew;`)({ querySelector: sel => (sel === '#home-content .stage-stack' ? stack : null) }, log, w => { writing = w; }, note || '');
    return note === undefined ? { ok, log: log.join(', ') } : { ok, log: log.join(', '), html: written.join(' | ') };
  };
  check('  _homePeriodRedraw, a change of period\'s draw, adds the stages up, draws the cards, then brings the year options up to date through syncYearOptions with _homeWriting set, and lets it go',
    () => same(periodRedrawRun(), { ok: true, log: 'stages added up, view for 2026/Q2, cards drawn, year options brought up to date, held, let go' }),
    () => JSON.stringify(periodRedrawRun()));
  // While a failed read of the daily rows is tried again, a line over every
  // card says so (loadNoteHTML, checked below): a change of period draws the
  // stack anew, and the line with it, first.
  check('  and it writes the line over the cards (loadNoteHTML) first in the stack, before the stage cards, Cost Booked and Invoiced vs Cost, as the tab\'s own draw does',
    () => same(periodRedrawRun('<line>'), { ok: true, log: 'stages added up, view for 2026/Q2, cards drawn, year options brought up to date, held, let go',
      html: '<line><card><cost><inv>' }),
    () => JSON.stringify(periodRedrawRun('<line>')));
  // _stageTipAfterRender: a pinned breakdown opened again on its figure.
  const tipAfter = ({ pinned = true, found = true, top = 140 }) => {
    const log = [];
    const out = new Function('log', 'pinned', 'found', 'top', `
      let _stageTip = { el: { scrollTop: top }, key: 'cost|2026-05|total', pinned };
      const anchor = { dataset: { sb: 'cost|2026-05|total' } };
      const document = { querySelectorAll: () => (found ? [{ dataset: { sb: 'done|*|jobs' } }, anchor] : [{ dataset: { sb: 'done|*|jobs' } }]) };
      const _stageTipOpen = (a, pin) => { log.push('opened ' + (a === anchor ? 'on its figure' : 'elsewhere') + (pin ? ', pinned' : '')); _stageTip = { el: { scrollTop: 0 }, key: a.dataset.sb, pinned: pin }; };
      const _stageTipClose = () => { log.push('closed'); _stageTip = null; };
      ${extractFunction(SRC, '_stageTipAfterRender')}
      _stageTipAfterRender();
      return _stageTip ? _stageTip.el.scrollTop : null;`)(log, pinned, found, top);
    return { log: log.join(', '), top: out };
  };
  check('_stageTipAfterRender opens a pinned breakdown again on its figure scrolled where it was read to: the old panel\'s scrollTop',
    () => same(tipAfter({ top: 140 }), { log: 'opened on its figure, pinned', top: 140 }),
    () => JSON.stringify(tipAfter({ top: 140 })));
  check('  (control) at the top it opens it at the top; with its figure gone it closes it, and a hover preview simply goes',
    () => same(tipAfter({ top: 0 }), { log: 'opened on its figure, pinned', top: 0 }) && same(tipAfter({ found: false }), { log: 'closed', top: null })
      && same(tipAfter({ pinned: false }), { log: 'closed', top: null }),
    () => JSON.stringify([tipAfter({ top: 0 }), tipAfter({ found: false }), tipAfter({ pinned: false })]));
  // _redrawJobFigures, the backfill's and boot's redraw, on the Home tab.
  const jobFigures = focused => {
    const calls = [];
    new Function('clearTimeout', 'setTimeout', '_AUTO_REPORT', 'document', '_homePickerFocused', 'activeTab', '_homeRedrawData', 'renderHomeTab',
      'renderProjectInfoComputed', `let _jobFiguresTimer = null;\n${extractFunction(SRC, '_redrawJobFigures')}\n    _redrawJobFigures();`)(
      () => {}, (fn, ms) => calls.push(`again in ${ms} ms`), false, { activeElement: focused }, isPicker, 'home',
      () => calls.push('_homeRedrawData'), () => calls.push('renderHomeTab'), () => calls.push('dashboard'));
    return calls.join(', ');
  };
  check('_redrawJobFigures draws the Home tab through _homeRedrawData, a picker in use or not, and waits while another box has the caret',
    () => jobFigures(null) === '_homeRedrawData' && jobFigures(PICKER) === '_homeRedrawData' && jobFigures(BOX) === 'again in 1000 ms',
    () => JSON.stringify([jobFigures(null), jobFigures(PICKER), jobFigures(BOX)]));
  // The other redraws for new data, each on this page's own form: Turf's
  // boot read tried again also reads the schedules' completion, and Paving's
  // boot draws its tabs in a setTimeout.
  const bootTail = (() => {
    const i = SRC.indexOf('const _bootReady = (async () => {'), j = i < 0 ? -1 : SRC.indexOf('\n})();', i);
    const k = j < 0 ? -1 : SRC.indexOf('_poServerCatchUp();', i);
    return k < 0 || k > j ? '' : SRC.slice(k, j);
  })();
  const homeDraws = code => (code.match(/if \(activeTab === 'home'\) (\w+)\(\);/g) || []).join(' ');
  check('  and so do a boot read tried again (_retryLoadProjects), a poll\'s reload (_pollProjects) and boot\'s last draw, none of them drawing the tab anew around a picker in use',
    () => {
      const retry = extractFunction(SRC, '_retryLoadProjects'), poll = extractFunction(SRC, '_pollProjects');
      return homeDraws(retry) === "if (activeTab === 'home') _homeRedrawData();" && !/renderHomeTab\(/.test(retry)
        && homeDraws(poll) === "if (activeTab === 'home') _homeRedrawData();" && !/renderHomeTab\(/.test(poll)
        && /perm\.visibleTabs\.has\('home'\)\) _homeRedrawData\(\);/.test(bootTail) && !/renderHomeTab\(/.test(bootTail);
    },
    () => `retry: ${homeDraws(extractFunction(SRC, '_retryLoadProjects')) || 'none'}; poll: ${homeDraws(extractFunction(SRC, '_pollProjects')) || 'none'}; `
      + `boot's last draw: ${(/perm\.visibleTabs\.has\('home'\)\) (\w+)\(\);/.exec(bootTail) || [, 'none'])[1]}`);
  // setHomePeriod, called while the tab is being written (_homeWriting) and not.
  const periodSet = (writing, year, part) => {
    const seen = { stored: 0, closed: 0, drawn: 0 };
    const after = new Function('localStorage', 'HOME_PERIOD_KEY', '_homePeriodPart', '_stageTipClose', 'document', 'renderHomeTab', 'writing',
      `let _homeWriting = writing, _homePeriodRedraw = null, _homePeriod = { year: '2026', part: 'Q1' };
       ${extractFunction(SRC, 'setHomePeriod')}
       setHomePeriod(${JSON.stringify(year)}, ${JSON.stringify(part)});
       return _homePeriod;`)(
      { setItem: () => seen.stored++ }, 'fct_home_period_check', P._homePeriodPart, () => seen.closed++,
      { querySelector: () => null }, () => seen.drawn++, writing);
    return { ...after, ...seen };
  };
  check('setHomePeriod ignores a call made while the tab is being written (_homeWriting): the option a closing list commits is nobody\'s choice, so the period, what is kept on this device and the cards stay as they were',
    () => same(periodSet(true, '2025', '03'), { year: '2026', part: 'Q1', stored: 0, closed: 0, drawn: 0 }),
    () => JSON.stringify(periodSet(true, '2025', '03')));
  check('  (control) while nothing is being written, a change of period is taken, kept and drawn',
    () => same(periodSet(false, '2025', '03'), { year: '2025', part: '03', stored: 1, closed: 1, drawn: 1 }),
    () => JSON.stringify(periodSet(false, '2025', '03')));

  // Who marks a job waiting for its older rows, and when: the row loader, the
  // reload and the boot that feed it (historyMarkChecks, run for Kiewit too).
  historyMarkChecks(file, SRC, P);
  // The row loader and drGetEvery await, so their checks run once the rest have.
  laterChecks(file, rowLoaderChecks(file));
  laterChecks(file, retryChecks(file), 'a backfill that fails, tried again');
  laterChecks(file, reloadChecks(file), 'a job\'s own Reload in Daily Tracking: its history in hand');
  laterChecks(file, pagedChecks(file), PAGED_ABOUT);

  // Whether a job's daily rows older than 90 days are in hand (_drHistoryIn):
  // a job waits (_drHistoryWaiting) from the read of its last 90 days until a
  // backfill has read every page, and only once it is in hand may Set years
  // move its entries, or Cost Booked name it by its Projected Completion.
  // Each check hands over its jobs as the backfill would (inHand: out of
  // _drHistoryWaiting), unless it says they are still waiting (waitFor: into
  // it). A page from before it kept the jobs in hand instead
  // (_drHistoryJobs), which is handed them alike; a page that keeps neither
  // waits for nothing.
  const gateSet = n => { try { return P[n]; } catch (e) { return null; } };
  const handOver = (jobs, inHandNow) => {
    const waiting = gateSet('_drHistoryWaiting'), held = waiting ? null : gateSet(OLD_GATE);
    [].concat(jobs).forEach(p => {
      if (!p || typeof p !== 'object') return;
      if (waiting) { if (inHandNow) waiting.delete(p); else waiting.add(p); }
      else if (held) { if (inHandNow) held.add(p); else held.delete(p); }
    });
    return jobs;
  };
  const inHand  = jobs => handOver(jobs, true);
  const waitFor = jobs => handOver(jobs, false);
  inHand(COSTED_DAY_FIRST);   // COSTED's jobs among them

  // _homeCostView, over COSTED. Its rows and totals each carry the jobs and
  // entries, the cost on each stage and the whole, and a record per job.
  console.log('\n[Cost Booked: every daily entry, in the period its own date falls in]');
  const cost = (period, projects = COSTED, rowCost = r => r.amt) => P._homeCostView(projects, period, rowCost);
  const COST_SUMS = ['done', 'ip', 'aw', 'other', 'total'];
  const costFig = ([jobs, entries, done, ip, aw, other]) => ({ jobs, entries, done, ip, aw, other, total: done + ip + aw + other });
  // Its figures, and the job records its breakdown lists adding up to them,
  // stage by stage: a stage's figure lists the jobs now in that stage.
  const sameCost = (c, want) => {
    if (!c) return false;
    const w = costFig(want), sum = (f, list) => list.reduce((s, j) => s + j[f], 0);
    return Object.keys(w).every(f => c[f] === w[f]) && c.list.length === c.jobs && new Set(c.list.map(j => j.id)).size === c.jobs
      && sum('entries', c.list) === c.entries && sum('cost', c.list) === c.total
      && ['done', 'ip', 'aw', 'other'].every(s => sum('cost', c.list.filter(j => j.stage === s)) === c[s]);
  };
  const costText = c => (c ? `${c.jobs} jobs, ${c.entries} entries, ${COST_SUMS.map(f => `${f} ${c[f]}`).join(' ')}` : 'none');
  const costRows = rows => Object.keys(rows).sort().map(k => `${k || '""'}: ${costText(rows[k])}`).join(' | ') || '(none)';
  const sameRows = (rows, want) => same(Object.keys(rows).sort(), Object.keys(want).sort())
    && Object.keys(want).every(k => sameCost(rows[k], want[k]));
  // The totals are the rows added up, a job counted once however many rows it is in.
  const rowsAddUp = v => ['entries', ...COST_SUMS].every(f => Object.values(v.rows).reduce((s, c) => s + c[f], 0) === v.totals[f])
    && v.totals.jobs === new Set(Object.values(v.rows).flatMap(c => c.list.map(j => j.id))).size
    && v.totals.list.every(j => Object.values(v.rows).flatMap(c => c.list).filter(x => x.id === j.id)
      .reduce((s, x) => s + x.cost, 0) === j.cost);
  const jobsOf = c => Object.fromEntries(c.list.map(j => [j.id, [j.name, j.stage, j.entries, j.cost]]));
  const sameMap = (a, b) => same(Object.keys(a).sort().map(k => [k, a[k]]), Object.keys(b).sort().map(k => [k, b[k]]));
  check('every year: a row for each year an entry is dated in, and "No date" for the entries whose date cannot be read',
    () => same(Object.keys(cost(ALL).rows).sort(), Object.keys(COST_ALL).sort()),
    () => JSON.stringify(Object.keys(cost(ALL).rows)));
  check('  each holds its jobs and entries and their cost, split by the stage each job is in now: Completed (substantially complete with it), In Progress, Awarded, Other for bidding or on hold',
    () => sameRows(cost(ALL).rows, COST_ALL), () => costRows(cost(ALL).rows));
  check('  the totals are the rows added up, a job with entries in several years counted once',
    () => sameCost(cost(ALL).totals, COST_TOTAL_ALL) && rowsAddUp(cost(ALL)), () => costText(cost(ALL).totals));
  check('  with a record for each job with entries: its name, the stage it is in now, its entries and their cost',
    () => sameMap(jobsOf(cost(ALL).totals), COST_JOBS_ALL), () => JSON.stringify(jobsOf(cost(ALL).totals)));
  check('  and no entry left out', () => same(cost(ALL).undatedOut, { cost: 0, entries: 0 }),
    () => JSON.stringify(cost(ALL).undatedOut));
  check('each entry is costed by the rowCost given: one that costs it twice as much doubles every figure',
    () => {
      const t = cost(ALL).totals, t2 = cost(ALL, COSTED, r => 2 * (r.amt || 0)).totals;
      return COST_SUMS.every(f => t2[f] === 2 * t[f]) && t2.entries === t.entries && t2.jobs === t.jobs && t.total > 0;
    },
    () => costText(cost(ALL, COSTED, r => 2 * (r.amt || 0)).totals));
  check('a whole year: a row for each month an entry is dated in, the one imported as 10/3/2026 under October',
    () => sameRows(cost(whole('2026')).rows, COST_2026), () => costRows(cost(whole('2026')).rows));
  check('  adding up to that year\'s row of every year, with a record for each job',
    () => sameCost(cost(whole('2026')).totals, COST_ALL['2026']) && rowsAddUp(cost(whole('2026')))
      && sameMap(jobsOf(cost(whole('2026')).totals), COST_JOBS_2026),
    () => `${costText(cost(whole('2026')).totals)}; ${JSON.stringify(jobsOf(cost(whole('2026')).totals))}`);
  check('  each entry where it is dated, whatever the job\'s own dates: Cost Done, finished in 2025, books $2,800 in 2026 and $1,000 in 2025',
    () => same(jobsOf(cost(whole('2026')).totals).k1, COST_JOBS_2026.k1)
      && sameRows(cost(whole('2025')).rows, { '2025-11': [1, 1, 1000, 0, 0, 0] }),
    () => `${JSON.stringify(jobsOf(cost(whole('2026')).totals).k1)}; 2025: ${costRows(cost(whole('2025')).rows)}`);
  check('a quarter: the year\'s rows for its three months, figure for figure, and the four quarters make up the year',
    () => {
      const qs = Object.entries(QUARTERS).map(([q, ms]) => {
        const v = cost(partOf('2026', q));
        const want = Object.fromEntries(Object.entries(COST_2026).filter(([m]) => ms.includes(m.slice(5))));
        return sameRows(v.rows, want) && rowsAddUp(v) ? v.totals : null;
      });
      return qs.every(Boolean)
        && ['entries', ...COST_SUMS].every(f => qs.reduce((s, t) => s + t[f], 0) === cost(whole('2026')).totals[f]);
    },
    () => Object.keys(QUARTERS).map(q => `${q}: ${costRows(cost(partOf('2026', q)).rows)}`).join(' || '));
  check('a month: that month\'s row alone, or nothing',
    () => MM.every(m => {
      const v = cost(partOf('2026', m)), want = COST_2026[`2026-${m}`];
      return want ? sameRows(v.rows, { [`2026-${m}`]: want }) && sameCost(v.totals, want)
                  : same(v.rows, {}) && sameCost(v.totals, [0, 0, 0, 0, 0, 0]);
    }),
    () => MM.map(m => `${m}: ${costRows(cost(partOf('2026', m)).rows)}`).join(' | '));
  check('a period holds no entry whose date cannot be read, and counts them for its note: the whole year, each quarter and month, another year alike',
    () => [whole('2026'), ...PARTS.map(p => partOf('2026', p)), whole('2025'), partOf('2024', 'Q2')].every(p => {
      const v = cost(p);
      return same(v.undatedOut, UNDATED) && !('' in v.rows) && !Object.keys(v.rows).some(k => /\?$/.test(k));
    }),
    () => [whole('2026'), partOf('2026', 'Q1'), whole('2025')].map(p => JSON.stringify(cost(p).undatedOut)).join(', '));
  check('a year with no entries: no rows, and totals of zero, not NaN',
    () => {
      const v = cost(whole('2023'));
      return same(v.rows, {}) && sameCost(v.totals, [0, 0, 0, 0, 0, 0]) && same(v.undatedOut, UNDATED);
    },
    () => costText(cost(whole('2023')).totals));
  check('the years, for the year picker: every year an entry is dated in, whatever the period, and no blank one for the undated',
    () => [ALL, whole('2026'), partOf('2026', 'Q1'), partOf('2023', '05')]
      .every(p => same(cost(p).years.slice().sort(), ['2024', '2025', '2026', '2027'])),
    () => JSON.stringify(cost(ALL).years));
  check('a job with no entries is in no row and not counted; an entry the rowCost cannot cost is an entry at $0, not NaN',
    () => [ALL, whole('2026'), partOf('2026', 'Q2')].every(p => {
      const v = cost(p), cs = Object.values(v.rows).concat([v.totals]);
      return cs.every(c => !c.list.some(j => j.id === 'k8') && COST_SUMS.every(f => Number.isFinite(c[f])));
    }) && sameMap(jobsOf(cost(partOf('2026', '06')).totals), { k9: COST_JOBS_2026.k9 }),
    () => JSON.stringify(jobsOf(cost(partOf('2026', '06')).totals)));
  check('with no projects: no rows, no years, totals of zero',
    () => [ALL, whole('2026'), partOf('2026', 'Q1')].every(p => [[], undefined].every(ps => {
      const v = P._homeCostView(ps, p, r => r.amt);
      return same(v.rows, {}) && same(v.years, []) && sameCost(v.totals, [0, 0, 0, 0, 0, 0])
        && same(v.undatedOut, { cost: 0, entries: 0 });
    })));
  const NONE = { cost: 0, entries: 0 };
  // Each tally as the view hands it over, empty: what is left out or held
  // besides, with the jobs and years the notes name.
  const NO_LATE_OUT = { ...NONE, jobs: 0 };
  check('  and nothing left out, late, named or ahead of today: every tally empty, in the shape its note reads — lateOut with its jobs, lateAway with its jobs, years, dated and names, awayBy with no row, afterIn and afterOut with no job',
    () => [ALL, whole('2026'), partOf('2026', 'Q1')].every(p => [[], undefined].every(ps => {
      const v = P._homeCostView(ps, p, r => r.amt, '2026-06-15');
      return [v.undatedOut, v.unreadOut, v.ahead].every(t => same(t, NONE)) && same(v.lateOut, NO_LATE_OUT)
        && same(v.lateAway, NO_AWAY) && same(v.awayBy, {}) && same(v.afterIn, NO_AFTER) && same(v.afterOut, NO_AFTER);
    })),
    () => { const v = P._homeCostView([], whole('2026'), r => r.amt, '2026-06-15'); return JSON.stringify([v.unreadOut, v.lateOut, v.lateAway, v.awayBy, v.afterIn, v.afterOut, v.ahead]); });
  // The breakdown names the stage each job is in now under its name.
  const allRecs = v => Object.values(v.rows).flatMap(c => c.list).concat(v.totals.list);
  check('each record carries the status its job is in now, for the breakdown ("now In Progress"); none of these jobs is filed under a year with Set years (late \'\') or counted by a Projected Completion its every entry comes after (after \'\'), and no record carries the old finished',
    () => [ALL, whole('2026'), partOf('2026', 'Q1')].every(p => allRecs(cost(p)).every(j => {
      const job = COSTED.find(x => x.id === j.id);
      return j.status === job.status && j.late === '' && j.after === '' && !('finished' in j);
    })),
    () => JSON.stringify(cost(ALL).totals.list.map(j => [j.id, j.status, j.late, j.after, j.finished])));
  // An entry whose month is no month, which the year views dropped.
  const dayFirst = p => cost(p, COSTED_DAY_FIRST);
  check('(control) an entry whose month is not 01-12, imported day-first as 25/3/2026 and read month-first, still counts in 2026 under every year',
    () => sameCost(dayFirst(ALL).rows['2026'], [8, 14, 3600, 9294, 250, 90]), () => costText(dayFirst(ALL).rows['2026']));
  check('  a whole 2026 holds it in a "2026, month not set" row, so the year still adds up to 2026 under every year',
    () => {
      const v = dayFirst(whole('2026'));
      return sameCost(v.rows['2026-?'], [1, 1, 0, 444, 0, 0]) && v.totals.total === dayFirst(ALL).rows['2026'].total
        && v.totals.entries === dayFirst(ALL).rows['2026'].entries && same(v.undatedOut, UNDATED);
    },
    () => `${costRows(dayFirst(whole('2026')).rows)}; out ${JSON.stringify(dayFirst(whole('2026')).undatedOut)}`);
  check('  where its record, on that row and in the job\'s whole, says how much of it has a month that cannot be read (unread); no other record has any, and none is left out for it',
    () => {
      const v = dayFirst(whole('2026'));
      const onRow = v.rows['2026-?']?.list.find(j => j.id === 'k10'), inAll = v.totals.list.find(j => j.id === 'k10');
      const unread = allRecs(v).filter(j => j.unread.cost || j.unread.entries);
      return !!onRow && onRow.cost === 444 && same(onRow.unread, { cost: 444, entries: 1 })
        && !!inAll && inAll.cost === 494 && inAll.entries === 2 && same(inAll.unread, { cost: 444, entries: 1 })
        && unread.length === 2 && unread.includes(onRow) && unread.includes(inAll)
        && same(v.unreadOut, NONE) && same(v.undatedOut, UNDATED);
    },
    () => { const v = dayFirst(whole('2026')); return JSON.stringify([allRecs(v).map(j => [j.id, j.unread]), v.unreadOut]); });
  // The note says why an entry is in no part of the year: no date that can be
  // read, or a date with no month.
  check('  a quarter or a month of 2026 leaves it out, and counts it apart from the entries with no date that can be read: in unreadOut, not undatedOut',
    () => PARTS.every(p => {
      const v = dayFirst(partOf('2026', p));
      return same(v.unreadOut, { cost: 444, entries: 1 }) && same(v.undatedOut, UNDATED) && !('2026-?' in v.rows)
        && v.totals.list.every(j => j.id !== 'k10' || (j.cost === 50 && same(j.unread, NONE)));
    }) && same(jobsOf(dayFirst(partOf('2026', 'Q1')).totals).k10, ['Cost Day-First', 'ip', 1, 50]),
    () => PARTS.map(p => `${p}: ${JSON.stringify([dayFirst(partOf('2026', p)).unreadOut, dayFirst(partOf('2026', p)).undatedOut])}`).join(', '));
  check('  (control) while another year leaves it alone',
    () => same(dayFirst(whole('2025')).undatedOut, UNDATED) && same(dayFirst(partOf('2027', 'Q1')).undatedOut, UNDATED)
      && !dayFirst(whole('2025')).totals.list.some(j => j.id === 'k10'),
    () => JSON.stringify([dayFirst(whole('2025')).undatedOut, dayFirst(partOf('2027', 'Q1')).undatedOut]));
  check('  every year and another year: nothing is unread, on any record or left out',
    () => [ALL, whole('2025'), partOf('2027', 'Q1')].every(p => {
      const v = dayFirst(p);
      return same(v.unreadOut, NONE) && allRecs(v).every(j => same(j.unread, NONE));
    }),
    () => JSON.stringify([ALL, whole('2025')].map(p => [dayFirst(p).unreadOut, allRecs(dayFirst(p)).filter(j => !same(j.unread, NONE)).map(j => j.id)])));

  // _homeLateYear: a completed job the office filed under a year with Set
  // years, whose every dated entry falls after that year — history keyed in
  // late — counts its entries in that year. Only a year set by hand moves
  // money (the office's call): a completed job counted by its Projected
  // Completion whose every entry falls after it may be a job pushed to a
  // later season whose date was never moved, and spent its money when its
  // entries say. _homeAfterFinish names such a job instead. Neither decides
  // before the job's rows older than 90 days are in hand.
  console.log('\n[history keyed in late: a completed job filed under a year with Set years, every entry dated after that year]');
  const lateOf  = p => P._homeLateYear(p);
  const afterOf = p => P._homeAfterFinish(p);
  // A job with its dates and its entries' dates, handed over unless still waiting.
  const finished = (dates, ds, status = 'Complete', waiting = false) => {
    const p = { status, ...dates, dailyRows: ds.map(date => ({ date })) };
    return waiting ? waitFor(p) : inHand(p);
  };
  const PC23 = { 'end-date': '2023-09-30' }, H24 = { 'home-year': '2024' };
  check('(control) a completed job filed under a year with Set years, its every dated entry after that year, gives the year, whatever its Projected Completion says, earlier or later',
    () => lateOf(finished(H24, ['2025-01-01', '2026-01-05'])) === '2024'
      && lateOf(finished({ ...H24, 'end-date': '2026-05-01' }, ['2025-02-10', '2026-01-05'])) === '2024'
      && lateOf(finished({ ...H24, 'end-date': '2021-01-01' }, ['2025-02-10'])) === '2024',
    () => JSON.stringify([lateOf(finished(H24, ['2025-01-01'])), lateOf(finished({ ...H24, 'end-date': '2026-05-01' }, ['2025-02-10']))]));
  check('  (control) one entry dated in that year or before it, its December 31 included, and every entry keeps its date: ""',
    () => lateOf(finished(H24, ['2024-12-31', '2026-01-05'])) === '' && lateOf(finished(H24, ['2024-06-01', '2026-01-05'])) === ''
      && lateOf(finished(H24, ['2021-04-01', '2026-01-05'])) === '' && lateOf(finished(H24, ['2026-01-05', '12/31/2024'])) === '',
    () => JSON.stringify([lateOf(finished(H24, ['2024-12-31', '2026-01-05'])), lateOf(finished(H24, ['2026-01-05', '12/31/2024']))]));
  check('a completed job counted by its Projected Completion, its every entry dated after it, gives "" now: a Projected Completion moves no money, complete, substantially complete or closed',
    () => lateOf(finished(PC23, ['2026-03-15', '2026-03-16'])) === '' && lateOf(finished({ 'end-date': '2026-02-10' }, ['2026-05-01'])) === ''
      && ['Substantially Complete', 'Closed'].every(st => lateOf(finished(PC23, ['2026-03-15'], st)) === ''),
    () => JSON.stringify([lateOf(finished(PC23, ['2026-03-15', '2026-03-16'])), lateOf(finished({ 'end-date': '2026-02-10' }, ['2026-05-01'])),
      lateOf(finished(PC23, ['2026-03-15'], 'Substantially Complete'))]));
  check('  (control) nor any other stage filed by hand — in progress, awarded, bidding, on hold or no status — a completed job with only a Start Date or only its entries, or one with no dated entry: all ""',
    () => ['In Progress', 'Awarded', 'Bidding', 'On Hold', ''].every(st => lateOf(finished(H24, ['2026-03-15'], st)) === '')
      && lateOf(finished({ 'start-date': '2023-01-10' }, ['2026-03-15'])) === '' && lateOf(finished({}, ['2023-05-01', '2026-03-15'])) === ''
      && lateOf(finished(H24, [])) === '' && lateOf(finished(H24, ['', 'TBD'])) === '' && lateOf(inHand({ status: 'Complete', ...H24 })) === ''
      && lateOf(null) === '' && lateOf(undefined) === '',
    () => JSON.stringify([lateOf(finished(H24, ['2026-03-15'], 'In Progress')), lateOf(finished({ 'start-date': '2023-01-10' }, ['2026-03-15'])),
      lateOf(finished(H24, []))]));
  check('  (control) an entry whose date cannot be read is passed over, and Substantially Complete and Closed are done, as on the Completed card',
    () => lateOf(finished(H24, ['', 'TBD', '2025-03-15'])) === '2024'
      && ['Substantially Complete', 'Closed'].every(st => lateOf(finished(H24, ['2025-03-15'], st)) === '2024'),
    () => JSON.stringify([lateOf(finished(H24, ['', 'TBD', '2025-03-15'])), lateOf(finished(H24, ['2025-03-15'], 'Closed'))]));
  check('  and while the job\'s rows older than 90 days are on their way (_drHistoryIn) it gives "" whatever its dates — an entry dated in its year may be among them — and the year once they are in hand',
    () => {
      const p = finished(H24, ['2025-01-01', '2026-01-05'], 'Complete', true);
      const waiting = lateOf(p);
      inHand(p);
      return waiting === '' && lateOf(p) === '2024';
    },
    () => { const p = finished(H24, ['2025-01-01'], 'Complete', true); return `waiting: ${JSON.stringify(lateOf(p))}`; });

  console.log('\n[a completed job whose every entry is dated after its Projected Completion: named, its entries on their dates]');
  check('_homeAfterFinish: a completed job counted by its Projected Completion whose every dated entry falls after it, the day after included, gives that day, as YYYY-MM-DD',
    () => afterOf(finished(PC23, ['2026-03-15', '2026-03-16'])) === '2023-09-30' && afterOf(finished(PC23, ['2023-10-01'])) === '2023-09-30'
      && afterOf(finished({ 'end-date': '2026-02-10' }, ['2026-05-01'])) === '2026-02-10'
      && afterOf(finished({ 'end-date': '2026-08-20T04:00:00.000Z' }, ['2026-09-01'])) === '2026-08-20'
      && afterOf(finished({ ...PC23, 'start-date': '2023-04-01' }, ['2026-03-15'])) === '2023-09-30',
    () => JSON.stringify([afterOf(finished(PC23, ['2026-03-15'])), afterOf(finished({ 'end-date': '2026-08-20T04:00:00.000Z' }, ['2026-09-01']))]));
  check('  "" with one entry on its day or before it, an imported M/D/YYYY one included',
    () => afterOf(finished(PC23, ['2026-03-15', '2023-09-30'])) === '' && afterOf(finished(PC23, ['2026-03-15', '9/29/2023'])) === ''
      && afterOf(finished(PC23, ['2021-04-01', '2026-03-15'])) === '',
    () => JSON.stringify([afterOf(finished(PC23, ['2026-03-15', '2023-09-30'])), afterOf(finished(PC23, ['2026-03-15', '9/29/2023']))]));
  check('  "" for a job filed under a year with Set years, whatever its Projected Completion; for a completed job counted by its Start Date alone or its entries alone; and for one with no dated entry',
    () => afterOf(finished({ ...H24, ...PC23 }, ['2025-01-01'])) === '' && afterOf(finished({ ...H24, 'end-date': '2026-05-01' }, ['2026-06-01'])) === ''
      && afterOf(finished({ 'start-date': '2023-01-10' }, ['2026-03-15'])) === '' && afterOf(finished({}, ['2023-05-01', '2026-03-15'])) === ''
      && afterOf(finished(PC23, [])) === '' && afterOf(finished(PC23, ['', 'TBD'])) === '' && afterOf(inHand({ status: 'Complete', ...PC23 })) === ''
      && afterOf(null) === '' && afterOf(undefined) === '',
    () => JSON.stringify([afterOf(finished({ ...H24, ...PC23 }, ['2025-01-01'])), afterOf(finished({ 'start-date': '2023-01-10' }, ['2026-03-15'])),
      afterOf(finished(PC23, []))]));
  check('  "" for any other stage: in progress, awarded, bidding, on hold or no status',
    () => ['In Progress', 'Awarded', 'Bidding', 'On Hold', ''].every(st => afterOf(finished(PC23, ['2026-03-15'], st)) === ''),
    () => JSON.stringify(['In Progress', 'Awarded', 'Bidding', 'On Hold', ''].map(st => afterOf(finished(PC23, ['2026-03-15'], st)))));
  check('  an entry whose date cannot be read is passed over: beside one dated after it, the day; on its own, ""',
    () => afterOf(finished(PC23, ['', 'TBD', '2026-03-15'])) === '2023-09-30' && afterOf(finished(PC23, ['', 'TBD'])) === '',
    () => JSON.stringify([afterOf(finished(PC23, ['', 'TBD', '2026-03-15'])), afterOf(finished(PC23, ['', 'TBD']))]));
  check('  Substantially Complete and Closed are done here too, as on the Completed card: the day',
    () => ['Substantially Complete', 'Closed'].every(st => afterOf(finished(PC23, ['2026-03-15'], st)) === '2023-09-30'),
    () => JSON.stringify(['Substantially Complete', 'Closed'].map(st => afterOf(finished(PC23, ['2026-03-15'], st)))));
  check('  and while the job\'s rows older than 90 days are on their way it gives "" whatever its dates, and the day once they are in hand',
    () => {
      const p = finished(PC23, ['2026-03-15'], 'Complete', true);
      const waiting = afterOf(p);
      inHand(p);
      return waiting === '' && afterOf(p) === '2023-09-30';
    },
    () => { const p = finished(PC23, ['2026-03-15'], 'Complete', true); return `waiting: ${JSON.stringify(afterOf(p))}`; });

  // _homeCostView over LATE: where each job's entries count, and what a
  // period leaves out or names, for its notes. First with the jobs' older
  // rows still on their way, then with them in hand.
  const late = (period, today, jobs = LATE) => P._homeCostView(jobs, period, r => r.amt, today);
  const LATE_WAITING = waitFor(LATE.map(j => ({ ...j })));   // the same jobs, still waiting
  const lateText = v => `${costRows(v.rows)}; lateAway ${JSON.stringify(v.lateAway)}, awayBy ${JSON.stringify(v.awayBy)}, `
    + `lateOut ${JSON.stringify(v.lateOut)}, afterIn ${JSON.stringify(v.afterIn)}, afterOut ${JSON.stringify(v.afterOut)}, `
    + `undatedOut ${JSON.stringify(v.undatedOut)}, unreadOut ${JSON.stringify(v.unreadOut)}`;
  const costWhere = (v, id) => Object.fromEntries(Object.entries(v.rows).flatMap(([k, c]) => c.list.filter(j => j.id === id).map(j => [k, j.cost])));
  const tallyOf = ([c, e, jobs]) => (jobs === undefined ? { cost: c, entries: e } : { cost: c, entries: e, jobs });
  // awayBy's rows are compared by key, in any order.
  const told = (v, w, keys) => keys.every(k => (k === 'awayBy' ? sameMap(v[k], w[k]) : sameDeep(v[k], Array.isArray(w[k]) ? tallyOf(w[k]) : w[k])));
  const toldDiff = keys => LATE_TOLD.filter(([p, w]) => !told(late(p), w, keys)).slice(0, 3)
    .map(([p, w]) => `${nameOf(p)}: ${keys.map(k => `${k} ${JSON.stringify(late(p)[k])} not ${JSON.stringify(Array.isArray(w[k]) ? tallyOf(w[k]) : w[k])}`).join('; ')}`).join(' | ') || 'none differ';
  console.log('\n[Cost Booked: before a job\'s rows older than 90 days are in hand, every entry on its own date]');
  // Nothing moved: the empty tallies, whatever names an older page's lateAway
  // does not carry (the names have checks of their own).
  const nothingMoved = v => same({ ...v.lateAway, names: v.lateAway.names || [] }, NO_AWAY) && same(v.awayBy, {}) && same(v.lateOut, { ...NONE, jobs: 0 })
    && same(v.afterIn, NO_AFTER) && same(v.afterOut, NO_AFTER) && allRecs(v).every(j => j.late === '' && j.after === '');
  check('while the older rows are on their way, Set years moves no entry and no job is named: every year and 2026 book each entry where it is dated, nothing moved away or counted elsewhere, nothing named, and the entries with no date left out of 2026',
    () => sameRows(late(ALL, undefined, LATE_WAITING).rows, LATE_WAITING_ALL) && sameRows(late(whole('2026'), undefined, LATE_WAITING).rows, LATE_WAITING_2026)
      && [ALL, whole('2023'), whole('2026'), partOf('2026', 'Q1'), partOf('2023', 'Q3')].every(p => nothingMoved(late(p, undefined, LATE_WAITING)))
      && same(late(whole('2026'), undefined, LATE_WAITING).undatedOut, { cost: 75, entries: 3 }),
    () => `${lateText(late(ALL, undefined, LATE_WAITING))} || ${lateText(late(whole('2026'), undefined, LATE_WAITING))}`);
  inHand(LATE);

  console.log('\n[Cost Booked: a job filed under a year with Set years counts in that year, with no month; one counted by its Projected Completion keeps its dates]');
  check('every year: each job filed under a year with Set years counts its entries in that year, the one with no date that can be read among them — Filed 2023\'s three in 2023, Filed 2024\'s three in 2024 — and the jobs counted by their Projected Completion count theirs where they are dated',
    () => sameRows(late(ALL).rows, LATE_ALL) && sameCost(late(ALL).totals, LATE_TOTAL_ALL),
    () => `${costRows(late(ALL).rows)}; totals ${costText(late(ALL).totals)}`);
  check('  (control) the whole year it is filed under holds such a job in its "month not set" row, its entry with no date among them; every other year holds none of it',
    () => HAND_WHERE.every(([p, want]) => Object.entries(want).every(([id, rows]) => sameMap(costWhere(late(p), id), rows))),
    () => HAND_WHERE.map(([p, want]) => `${nameOf(p)}: ${Object.keys(want).map(id => `${id} ${JSON.stringify(costWhere(late(p), id))}`).join(', ')}`).join(' | '));
  check('  a quarter or a month of that year holds none of it, and counts its entries in lateOut with the job they are on, the one with no date among them: Filed 2023\'s three ($2,050, one job) in Q1, Q3 and September 2023',
    () => LATE_TOLD.every(([p, w]) => told(late(p), w, ['lateOut'])),
    () => toldDiff(['lateOut']));
  check('  and a period of another year holds its entry with no date nowhere, not among its own entries with none: undatedOut counts only the other jobs\', $5 on After PC Feb',
    () => LATE_TOLD.every(([p, w]) => told(late(p), w, ['undatedOut'])),
    () => toldDiff(['undatedOut']));
  check('the periods its entries are dated in hold none of them, and count them in lateAway, and awayBy row by row, with the jobs they are on, the years those jobs are filed under, the years the entries are dated in and the jobs\' names, one a job however many of its entries — each in order: every year, 2026, Q1 2026, January and March 2026, 2025, Q1 2025',
    () => LATE_TOLD.every(([p, w]) => told(late(p), w, ['lateAway', 'awayBy']))
      && ['l1', 'l2'].every(id => sameMap(costWhere(late(whole('2026')), id), {}) && sameMap(costWhere(late(whole('2025')), id), {})),
    () => toldDiff(['lateAway', 'awayBy']));
  // Each record's `after`, by `id|row` ('*' for the job's whole).
  const aftersOf = v => {
    const got = {};
    Object.entries(v.rows).forEach(([k, c]) => c.list.forEach(j => { got[`${j.id}|${k}`] = j.after; }));
    v.totals.list.forEach(j => { got[`${j.id}|*`] = j.after; });
    return got;
  };
  const afterMisses = () => LATE_AFTER.flatMap(([p, want]) => {
    const got = aftersOf(late(p));
    return Object.keys({ ...got, ...want }).filter(key => (key in want ? got[key] !== want[key] : got[key] !== ''))
      .map(key => `${nameOf(p)} ${key}: ${JSON.stringify(got[key])} not ${JSON.stringify(key in want ? want[key] : '')}`);
  });
  check('each record says why its entries count where they do: late, the year Set years counts it in; the status it is in now; no record carries finished; and after, the Projected Completion its every entry comes after, only on a row other than the one the job finished in — a later year, every year; another month, by month — and on the job\'s whole where it has such a row: every year names only After PC 2023, whose entries are in 2026',
    () => [ALL, whole('2023'), whole('2024'), whole('2026'), partOf('2026', 'Q1'), partOf('2026', 'Q2')].every(p => allRecs(late(p)).every(j => {
      const [y, status] = LATE_RECORDS[j.id];
      return j.late === y && j.status === status && !('finished' in j);
    })) && late(ALL).totals.list.length === LATE.length && afterMisses().length === 0,
    () => afterMisses().slice(0, 6).join(' | ') || JSON.stringify(late(ALL).totals.list.map(j => [j.id, j.late, j.after, j.status, j.finished])));
  check('  and how much of it has a month that cannot be read: After PC Feb\'s 25/3 entry on its 2026 "month not set" row, and none on a job filed by hand, whose entries have no month at all',
    () => {
      const v = late(whole('2026')), onRow = (v.rows['2026-?']?.list || []).find(j => j.id === 'l3');
      return !!onRow && same(onRow.unread, { cost: 7, entries: 1 }) && same(v.unreadOut, NONE)
        && [whole('2023'), whole('2024')].every(p => allRecs(late(p)).every(j => same(j.unread, NONE)));
    },
    () => JSON.stringify([late(whole('2026')).rows['2026-?'], allRecs(late(whole('2023'))).map(j => [j.id, j.unread])]));
  check('a completed job counted by its Projected Completion, its every entry dated after it, keeps each entry on its date in every kind of period: every year, the whole year, its quarters and months; the one whose month cannot be read under "month not set"',
    () => PC_WHERE.every(([p, want]) => Object.entries(want).every(([id, rows]) => sameMap(costWhere(late(p), id), rows)))
      && sameRows(late(whole('2026')).rows, LATE_2026),
    () => PC_WHERE.map(([p, want]) => `${nameOf(p)}: ${Object.keys(want).map(id => `${id} ${JSON.stringify(costWhere(late(p), id))}`).join(', ')}`).join(' | '));
  check('  and each period names in afterIn the jobs whose entries it counts in another row than the one Completed has the job finish in — a later year, every year; another month, by month — with the Projected Completion, the cost and entries named, whether some are dated in a later year than it (later) and whether every entry falls after the year it finished (fileable), each by its id, most cost first: every year names After PC 2023 alone, 2026 it and Closed After PC; After PC Feb, its 25/3 entry not placed after its February 10, never',
    () => LATE_TOLD.every(([p, w]) => told(late(p), w, ['afterIn'])),
    () => toldDiff(['afterIn']));
  check('  the period a job finished in by its Projected Completion counts in afterOut its dated entries that fall outside it, with the entries, whether the job has others (rest) and whether it is fileable, each job by its id — 2023, Q3 and September 2023 After PC 2023\'s two, $1,000, all it has; Q1 and February 2026 Closed After PC\'s one, $500 — while entries with no date or no month keep their own tallies',
    () => LATE_TOLD.every(([p, w]) => told(late(p), w, ['afterOut', 'undatedOut', 'unreadOut'])),
    () => toldDiff(['afterOut', 'undatedOut', 'unreadOut']));
  check('(control) a completed job with an entry on the day it finished, one filed under a year with an entry on its December 31, and a job in progress whose entries run past its Projected Completion keep every entry on its date',
    () => {
      const v = late(whole('2026'));
      return sameMap(costWhere(v, 'l6'), { '2026-02': 50, '2026-05': 25 }) && sameMap(costWhere(v, 'l7'), { '2026-02': 40 })
        && sameMap(costWhere(v, 'l8'), { '2026-03': 400 }) && sameMap(costWhere(late(whole('2025')), 'l7'), { '2025-12': 60 });
    },
    () => ['l6', 'l7', 'l8'].map(id => `${id} ${JSON.stringify(costWhere(late(whole('2026')), id))}`).join(', '));
  check('  (control) and in every period the totals are the rows added up, each job once, and each quarter and month of 2026 holds the whole year\'s rows for its months, figure for figure',
    () => LATE_TOLD.every(([p]) => rowsAddUp(late(p)))
      && PARTS.every(part => {
        const v = late(partOf('2026', part)), year = late(whole('2026')).rows, ms = P._homePeriodMonths(part);
        const want = Object.keys(year).filter(k => ms.includes(k.slice(5)));
        return same(Object.keys(v.rows).sort(), want.sort()) && want.every(k => sameCost(v.rows[k], [year[k].jobs, year[k].entries,
          year[k].done, year[k].ip, year[k].aw, year[k].other]));
      }),
    () => LATE_TOLD.filter(([p]) => !rowsAddUp(late(p))).map(([p]) => `${nameOf(p)}: ${costText(late(p).totals)}`).join(' | ') || 'a part of 2026 differs from the year');

  // Where Cost Booked names a completed job whose every entry is dated after
  // its Projected Completion. Completed counts the job in the row of its
  // Projected Completion (finRow): its entries in that row say no more than
  // Completed does, so it is named where its entries count in another — a
  // later year, every year; another month, by month, the year's "month not
  // set" among them — and every counted entry where the period does not hold
  // its finish. A job finished 04/24 and worked 04/27, after rain, was named
  // as history keyed in late.
  console.log('\n[Cost Booked: a completed job whose every entry is after its Projected Completion is named only where the two cards part]');
  const NAMING = inHand([
    // Finished April 24, worked April 27 and 28: the same month.
    costJob('n1', 'Rain Slip', 'Complete', [entry('2026-04-27', 300), entry('2026-04-28', 200)], { 'end-date': '2026-04-24' }),
    // Finished April 30, worked in May: a later month, the same year.
    costJob('n2', 'Month-End Slip', 'Complete', [entry('2026-05-02', 400), entry('2026-05-20', 100)], { 'end-date': '2026-04-30' }),
    // Finished in 2023, its history keyed in in 2026: Set years can file it.
    costJob('n3', 'Keyed In Late', 'Complete', [entry('2026-03-10', 900), entry('2026-04-02', 100)], { 'end-date': '2023-09-30' }),
    // Finished in February, $5,000 in March: costlier, and the same year.
    costJob('n4', 'Costlier Same-Year', 'Closed', [entry('2026-03-05', 5000)], { 'end-date': '2026-02-10' }),
    // Finished April 24, worked April 27 and May 3: one entry in its month, one after.
    costJob('n5', 'Worked Into May', 'Complete', [entry('2026-04-27', 50), entry('2026-05-03', 70)], { 'end-date': '2026-04-24' }),
    // Finished November 15, 2025, worked December 20 and in January 2026: a
    // later year for one entry, but one in the year it finished.
    costJob('n6', 'Late And Same-Year', 'Substantially Complete', [entry('2025-12-20', 80), entry('2026-01-10', 20)], { 'end-date': '2025-11-15' }),
  ]);
  const named = period => P._homeCostView(NAMING, period, r => r.amt);
  const N2_IN = c => AIN('n2', 'Month-End Slip', '2026-04-30', c, 2, false, false);
  const N3_IN = (c, n) => AIN('n3', 'Keyed In Late', '2023-09-30', c, n, true, true);
  const N4_IN = AIN('n4', 'Costlier Same-Year', '2026-02-10', 5000, 1, false, false);
  const N5_IN = AIN('n5', 'Worked Into May', '2026-04-24', 70, 1, false, false);
  const N6_IN = (c, later) => AIN('n6', 'Late And Same-Year', '2025-11-15', c, 1, later, false);
  const NAMING_TOLD = [
    [ALL, { afterIn: AFTER(1020, 3, [N3_IN(1000, 2), N6_IN(20, true)]), afterOut: NO_AFTER }],
    [whole('2026'), { afterIn: AFTER(6590, 7, [N4_IN, N3_IN(1000, 2), N2_IN(500), N5_IN, N6_IN(20, true)]), afterOut: NO_AFTER }],
    [partOf('2026', 'Q1'), { afterIn: AFTER(5920, 3, [N4_IN, N3_IN(900, 1), N6_IN(20, true)]), afterOut: NO_AFTER }],
    [partOf('2026', 'Q2'), { afterIn: AFTER(670, 4, [N2_IN(500), N3_IN(100, 1), N5_IN]), afterOut: NO_AFTER }],
    [partOf('2026', '02'), { afterIn: NO_AFTER, afterOut: AFTER(5000, 1, [AOUT('n4', 'Costlier Same-Year', '2026-02-10', 5000, 1, false, false)]) }],
    [partOf('2026', '03'), { afterIn: AFTER(5900, 2, [N4_IN, N3_IN(900, 1)]), afterOut: NO_AFTER }],
    [partOf('2026', '04'), { afterIn: AFTER(100, 1, [N3_IN(100, 1)]),
      afterOut: AFTER(570, 3, [AOUT('n2', 'Month-End Slip', '2026-04-30', 500, 2, false, false), AOUT('n5', 'Worked Into May', '2026-04-24', 70, 1, true, false)]) }],
    [partOf('2026', '05'), { afterIn: AFTER(570, 3, [N2_IN(500), N5_IN]), afterOut: NO_AFTER }],
    [partOf('2026', 'Q3'), { afterIn: NO_AFTER, afterOut: NO_AFTER }],
    [whole('2025'), { afterIn: AFTER(80, 1, [N6_IN(80, false)]), afterOut: AFTER(20, 1, [AOUT('n6', 'Late And Same-Year', '2025-11-15', 20, 1, true, false)]) }],
    [whole('2023'), { afterIn: NO_AFTER, afterOut: AFTER(1000, 2, [AOUT('n3', 'Keyed In Late', '2023-09-30', 1000, 2, false, true)]) }],
  ];
  const namedIn = (period, name) => named(period).afterIn.jobs.some(j => j.name === name);
  const namedOut = (period, name) => named(period).afterOut.jobs.some(j => j.name === name);
  const namingDiff = keys => NAMING_TOLD.filter(([p, w]) => !keys.every(k => sameDeep(named(p)[k], w[k])))
    .map(([p, w]) => `${nameOf(p)}: ${keys.filter(k => !sameDeep(named(p)[k], w[k])).map(k => `${k} ${JSON.stringify(named(p)[k])}`).join('; ')}`).join(' | ') || 'none differ';
  check('a job finished April 24 and worked April 27 and 28 is named nowhere — every year, 2026, Q2, April, May — and none of its records carries after: its entries count where Completed has it finish',
    () => NAMING_TOLD.every(([p]) => !namedIn(p, 'Rain Slip') && !namedOut(p, 'Rain Slip'))
      && NAMING_TOLD.every(([p]) => allRecs(named(p)).filter(j => j.id === 'n1').every(j => j.after === '')),
    () => NAMING_TOLD.filter(([p]) => namedIn(p, 'Rain Slip') || namedOut(p, 'Rain Slip')).map(([p]) => nameOf(p)).join(', ') || 'a record carries after');
  check('  one finished April 30 and worked in May is named by month — in 2026, Q2 and May where its entries count (afterIn), in April where it finished (afterOut) — and never under every year, where its entries are in the year it finished',
    () => [whole('2026'), partOf('2026', 'Q2'), partOf('2026', '05')].every(p => namedIn(p, 'Month-End Slip')) && namedOut(partOf('2026', '04'), 'Month-End Slip')
      && !namedIn(ALL, 'Month-End Slip') && !namedOut(ALL, 'Month-End Slip') && !namedIn(partOf('2026', '04'), 'Month-End Slip')
      && allRecs(named(ALL)).filter(j => j.id === 'n2').every(j => j.after === ''),
    () => namingDiff(['afterIn', 'afterOut']));
  // afterIn lists its jobs most cost first, whatever their kind: the note
  // names them in two kinds, each in its own sentence (costNotes, below), so
  // the order no longer has to put the jobs Set years can file first.
  check('  a job finished in 2023 whose entries are keyed in in 2026 is named wherever they count — every year, 2026, Q1, Q2, March, April — later and fileable, and listed by its cost like any other: after Costlier Same-Year\'s $5,000, a job named for a later month of the year it finished, in 2026, Q1 and March, though it is the one Set years can file',
    () => [ALL, whole('2026'), partOf('2026', 'Q1'), partOf('2026', 'Q2'), partOf('2026', '03'), partOf('2026', '04')]
      .every(p => { const j = named(p).afterIn.jobs.find(x => x.name === 'Keyed In Late'); return j && j.later === true && j.fileable === true; })
      && [whole('2026'), partOf('2026', 'Q1'), partOf('2026', '03')].every(p => {
        const ns = named(p).afterIn.jobs.map(j => j.name);
        return ns.indexOf('Costlier Same-Year') >= 0 && ns.indexOf('Costlier Same-Year') < ns.indexOf('Keyed In Late');
      }),
    () => [whole('2026'), partOf('2026', '03')].map(p => `${nameOf(p)}: ${named(p).afterIn.jobs.map(j => `${j.name} ${j.cost}${j.later ? ' later' : ''}`).join(', ')}`).join(' | '));
  // Two jobs of the same cost go by name; two of the same name are two jobs,
  // told apart by id.
  const TIES = inHand([
    costJob('t1', 'Same Cost B', 'Complete', [entry('2026-03-10', 400)], { 'end-date': '2023-09-30' }),
    costJob('t2', 'Same Cost A', 'Closed', [entry('2026-05-10', 400)], { 'end-date': '2026-02-10' }),
    costJob('t3', 'Twin Name', 'Complete', [entry('2026-04-10', 250)], { 'end-date': '2024-06-30' }),
    costJob('t4', 'Twin Name', 'Complete', [entry('2026-06-10', 150)], { 'end-date': '2025-06-30' }),
  ]);
  const tied = () => P._homeCostView(TIES, whole('2026'), r => r.amt).afterIn.jobs.map(j => `${j.id} ${j.name} ${j.cost}`);
  check('  each job afterIn names carries its id, most cost first, then by name: Same Cost A before Same Cost B at $400 each, whatever their kind, then the two jobs named Twin Name, each with its own id',
    () => same(tied(), ['t2 Same Cost A 400', 't1 Same Cost B 400', 't3 Twin Name 250', 't4 Twin Name 150']),
    () => JSON.stringify(tied()));
  check('  where the period does not hold the job\'s finish (finRow null), every entry it counts is named: 2026 names all of Keyed In Late\'s and Late And Same-Year\'s January entry, May all of Month-End Slip\'s, March Costlier Same-Year\'s',
    () => sameDeep(noIds(named(whole('2026')).afterIn.jobs.find(j => j.name === 'Keyed In Late')), noIds(N3_IN(1000, 2)))
      && sameDeep(noIds(named(whole('2026')).afterIn.jobs.find(j => j.name === 'Late And Same-Year')), noIds(N6_IN(20, true)))
      && sameDeep(noIds(named(partOf('2026', '05')).afterIn.jobs.find(j => j.name === 'Month-End Slip')), noIds(N2_IN(500)))
      && sameDeep(noIds(named(partOf('2026', '03')).afterIn.jobs.find(j => j.name === 'Costlier Same-Year')), noIds(N4_IN)),
    () => namingDiff(['afterIn']));
  check('  afterIn and afterOut in full, in every kind of period: each job named by its id and name, with its Projected Completion, the cost and entries named, later (a later year than it finished) and fileable (every entry after that year) for afterIn, rest (entries besides) and fileable for afterOut, each most cost first',
    () => NAMING_TOLD.every(([p, w]) => sameDeep(named(p).afterIn, w.afterIn) && sameDeep(named(p).afterOut, w.afterOut)),
    () => namingDiff(['afterIn', 'afterOut']));
  check('  fileable only where every entry on the job falls after the year it finished: Keyed In Late, not Late And Same-Year with its December 20 entry, nor any job whose entries are in the year it finished',
    () => NAMING_TOLD.every(([p]) => [...named(p).afterIn.jobs, ...named(p).afterOut.jobs].every(j => j.fileable === (j.name === 'Keyed In Late'))),
    () => NAMING_TOLD.map(([p]) => `${nameOf(p)}: ${[...named(p).afterIn.jobs, ...named(p).afterOut.jobs].map(j => `${j.name} ${j.fileable}`).join(', ')}`).join(' | '));
  check('  afterOut\'s rest where the job has entries besides those left out: Worked Into May in April (its April 27 entry counts there) and Late And Same-Year in 2025; not Month-End Slip in April, Keyed In Late in 2023 or Costlier Same-Year in February, all of whose entries are left out',
    () => {
      const rest = (p, name) => (named(p).afterOut.jobs.find(j => j.name === name) || {}).rest;
      return rest(partOf('2026', '04'), 'Worked Into May') === true && rest(whole('2025'), 'Late And Same-Year') === true
        && rest(partOf('2026', '04'), 'Month-End Slip') === false && rest(whole('2023'), 'Keyed In Late') === false
        && rest(partOf('2026', '02'), 'Costlier Same-Year') === false;
    },
    () => namingDiff(['afterOut']));
  // An entry whose date cannot be read is in no month and no named row.
  const UNDATED_TOO = inHand([costJob('u7', 'Undated Too', 'Complete', [entry('2026-02-02', 60), entry('', 40), entry('TBD', 5)],
                                      { 'end-date': '2024-06-30' })]);
  const undatedToo = period => P._homeCostView(UNDATED_TOO, period, r => r.amt);
  check('  only dated entries are named: on such a job, the entries with no date that can be read are in the "No date" row every year, their record there unnamed, and left out of a year (undatedOut), named nowhere',
    () => {
      const all = undatedToo(ALL), y26 = undatedToo(whole('2026')), y24 = undatedToo(whole('2024'));
      const IN = AIN('u7', 'Undated Too', '2024-06-30', 60, 1, true, true);
      return sameDeep(noIds(all.afterIn), noIds(AFTER(60, 1, [IN]))) && all.rows['']?.list[0].after === '' && all.rows['']?.list[0].entries === 2
        && all.rows['2026']?.list[0].after === '2024-06-30' && all.totals.list[0].after === '2024-06-30'
        && sameDeep(noIds(y26.afterIn), noIds(AFTER(60, 1, [IN]))) && same(y26.undatedOut, { cost: 45, entries: 2 })
        && sameDeep(noIds(y24.afterOut), noIds(AFTER(60, 1, [AOUT('u7', 'Undated Too', '2024-06-30', 60, 1, true, true)]))) && same(y24.undatedOut, { cost: 45, entries: 2 });
    },
    () => JSON.stringify([undatedToo(ALL).afterIn, undatedToo(whole('2026')).afterIn, undatedToo(whole('2024')).afterOut]));
  // A record's after: the breakdown's "every entry dated after its Projected
  // Completion" under the job's name follows it.
  const NAMING_AFTER = [
    [ALL, { 'n3|2026': '2023-09-30', 'n3|*': '2023-09-30', 'n6|2026': '2025-11-15', 'n6|*': '2025-11-15' }],
    [whole('2026'), { 'n2|2026-05': '2026-04-30', 'n2|*': '2026-04-30', 'n3|2026-03': '2023-09-30', 'n3|2026-04': '2023-09-30', 'n3|*': '2023-09-30',
                      'n4|2026-03': '2026-02-10', 'n4|*': '2026-02-10', 'n5|2026-05': '2026-04-24', 'n5|*': '2026-04-24',
                      'n6|2026-01': '2025-11-15', 'n6|*': '2025-11-15' }],
    [partOf('2026', '04'), { 'n3|2026-04': '2023-09-30', 'n3|*': '2023-09-30' }],
    [whole('2025'), { 'n6|2025-12': '2025-11-15', 'n6|*': '2025-11-15' }],
  ];
  const namingAfterMisses = () => NAMING_AFTER.flatMap(([p, want]) => {
    const got = aftersOf(named(p));
    return Object.keys({ ...got, ...want }).filter(key => (key in want ? got[key] !== want[key] : got[key] !== ''))
      .map(key => `${nameOf(p)} ${key}: ${JSON.stringify(got[key])} not ${JSON.stringify(key in want ? want[key] : '')}`);
  });
  check('  a record\'s after — the breakdown\'s "every entry dated after its Projected Completion" — only on a row other than the one the job finished in, and on the job\'s whole only where some row is: Worked Into May\'s May row, not its April one, in 2026; Late And Same-Year\'s 2026 row, not its 2025 one, every year; nothing on a job named nowhere',
    () => namingAfterMisses().length === 0,
    () => namingAfterMisses().slice(0, 8).join(' | '));

  // costNotes, costCardHTML and costTipHTML, renderHomeTab's own, over Cost
  // Booked's view of some of these jobs: what the card says of them under
  // its table, and what a figure's breakdown says it is made of and leaves
  // out. Lifted from Cost Booked's names (CB_STAGE) to the end of its
  // breakdown — loadLeft among them, on a page that has it — with what they
  // read: whether the user may edit jobs (perm.canEdit, for the note's Set
  // years); and whether the backfill failed (_drBackfillFailed) or the read
  // of the last 90 days did (_drRecentFailed, `recent`) while a job of
  // projectsList (`list`) waits for its older rows. The card is drawn only
  // where the view has no entry (its empty state): its tiles are another
  // lift's.
  const M0 = aggregateStages(file, []).money0;
  const cbLift = (jobs, period, { canEdit = false, failed = false, recent = false, list = [] } = {}) => {
    const home = extractFunction(SRC, 'renderHomeTab');
    const i = home.indexOf('  const CB_STAGE = '), j = i < 0 ? -1 : home.indexOf('  const stageHTML = ', i);
    if (j < 0) throw new Error('renderHomeTab has no Cost Booked card');
    const line = re => (re.exec(home) || [''])[0];
    return new Function('money0', '_homeBasisText', '_homePeriodLabel', '_homePeriodOrder', 'costView', 'byMonth', 'periodName', 'period', 'perm',
      '_drBackfillFailed', '_drRecentFailed', 'projectsList', '_drHistoryIn', `
      ${extractConst(SRC, '_cbEsc')}
      ${extractConst(SRC, 'STAGE_TIP_MAX')}
      ${extractFunction(SRC, 'esc')}
      ${line(/  const andList = [^\n]*\n/)}
      ${line(/  const plural   = [^\n]*\n/)}
      const fmtPct = v => v.toFixed(1) + '%', thisYear = '2026', thisMonth = '2026-11';
      const tileHTML = () => () => { throw new Error('the tiles are not lifted here'); };
      ${home.slice(i, j)}
      return { notes: costNotes, tip: (yr, field) => costTipHTML(yr, field, true), away: cbAway, card: costCardHTML };`)(
      M0, P._homeBasisText, P._homePeriodLabel, P._homePeriodOrder, P._homeCostView(jobs, period, r => r.amt), Boolean(period.year),
      P._homePeriodName(period), period, { canEdit }, failed, recent, list, P._drHistoryIn);
  };
  const notesFor = (jobs, period, opts) => cbLift(jobs, period, opts).notes();
  // A cost figure's breakdown: the sentence on how it is made, its "Left out" among it.
  const howOf = (jobs, period, yr, field = 'total') => (/<div class="stage-tip-how">([\s\S]*?)<\/div>/.exec(cbLift(jobs, period).tip(yr, field)) || [, 'no breakdown'])[1];
  const jobsBy = ids => ids.map(id => NAMING.concat(LATE, TIES).find(j => j.id === id));
  const ALL_NAMING = NAMING.map(j => j.id);
  // The note's last words: a remedy for each case it can be.
  const IF_LATE = 'if the job ran late, its Projected Completion needs moving; if the entries are warranty or punch-list visits, they already count where they belong.';
  const IF_A_LATE = 'if a job ran late, its Projected Completion needs moving; if the entries are warranty or punch-list visits, they already count where they belong.';
  const ITS_DATES = `If that is history keyed in late, its entries need the dates the work was done; ${IF_LATE}`;
  const THEIR_DATES = `If that is history keyed in late, their entries need the dates the work was done; ${IF_A_LATE}`;
  const FILE_ONE = (y, setYears = 'Set years') => `If that is history keyed in late, ${setYears} can file the job under ${y}, the year it finished, and its entries then count there, with no month; ${IF_LATE}`;
  const FILE_ALL = (setYears = 'Set years') => `If that is history keyed in late, ${setYears} can file a job under the year it finished, and its entries then count there, with no month; ${IF_A_LATE}`;
  // Several Set years can file, beside the rest: "on the others" where the
  // rest are several jobs, the job named where it is one.
  const FILE_SOME = (setYears = 'Set years', rest = 'the others') => `If that is history keyed in late, ${setYears} can file a job under the year it finished, where every entry on it is dated after that year, `
    + `and its entries then count there, with no month; on ${rest}, the entries need the dates the work was done; ${IF_A_LATE}`;
  // One Set years can file, beside the rest: that job named, with its year.
  const FILE_NAMED = (name, y, rest = 'the others', setYears = 'Set years') => `If that is history keyed in late, ${setYears} can file ${name} under ${y}, the year it finished, `
    + `and its entries then count there, with no month; on ${rest}, the entries need the dates the work was done; ${IF_A_LATE}`;
  // The note's Set years for one who may edit jobs: the panel on Completed and
  // the year, "Move ticked jobs to" on that year too, or, for every year (*),
  // on no year ('?'): on From dates there, Move moved nothing and said
  // "moved — saved".
  const SET_YEARS_AT = y => `<button type="button" class="stage-note-link" onclick="openHomeYears('done','${y}','${y === '*' ? '?' : y}')">Set years</button>`;
  const AFTER_YEAR = 'every entry on that completed job is dated after the year it finished.';
  const KEYED_IN = (n, cost) => `Includes ${n} ($${cost}) on Keyed In Late dated in a later year than its Projected Completion 09/30/2023: ${AFTER_YEAR}`;
  const PC_NOTES = [
    ['a job keyed in late, in 2026', ['n3'], whole('2026'), `${KEYED_IN('2 entries', '1,000')} ${FILE_ONE('2023')}`],
    ['a job worked the month after it finished, in that month', ['n2'], partOf('2026', '05'),
     `Includes 2 entries ($500) on Month-End Slip dated in a later month than its Projected Completion 04/30/2026: every entry on that completed job is dated after it. ${ITS_DATES}`],
    ['  and in the month it finished, all its entries after it', ['n2'], partOf('2026', '04'),
     `Month-End Slip finished in April 2026 by its Projected Completion 04/30/2026, but its 2 entries ($500) are dated after April 2026 and count where they are dated. ${ITS_DATES}`],
    ['a job with one entry in the month it finished and one after', ['n5'], partOf('2026', '04'),
     `Worked Into May finished in April 2026 by its Projected Completion 04/24/2026, but 1 of its entries ($70) is dated after April 2026 and counts where it is dated. ${ITS_DATES}`],
    ['every job, in April 2026: Keyed In Late the one to file, two others', ALL_NAMING, partOf('2026', '04'),
     `${KEYED_IN('1 entry', '100')} `
     + '2 jobs finished in April 2026 by their Projected Completion, but 3 of their entries ($570) are dated after April 2026 and count where they are dated: '
     + `Month-End Slip (Projected Completion 04/30/2026) and Worked Into May (Projected Completion 04/24/2026). ${FILE_NAMED('Keyed In Late', '2023')}`],
    ['every job, in 2026: the kind with more cost first, each in its own unit; Keyed In Late the one to file, four others', ALL_NAMING, whole('2026'),
     'Includes 5 entries ($5,590) on 4 completed jobs dated in a later month than their Projected Completion, every entry on each dated after it: '
     + 'Costlier Same-Year (Projected Completion 02/10/2026), Month-End Slip (Projected Completion 04/30/2026), Worked Into May (Projected Completion 04/24/2026) and 1 more. '
     + `${KEYED_IN('2 entries', '1,000')} ${FILE_NAMED('Keyed In Late', '2023')}`],
    ['every job, every year: Keyed In Late the one to file, Late And Same-Year the one other', ALL_NAMING, ALL,
     `${KEYED_IN('2 entries', '1,000')} `
     + 'Includes 1 entry ($20) on Late And Same-Year dated in a later year than its Projected Completion 11/15/2025: every entry on that completed job is dated after it. '
     + FILE_NAMED('Keyed In Late', '2023', 'Late And Same-Year')],
    ['two jobs keyed in late, every year', ['n3', 'l5'], ALL,
     'Includes 4 entries ($2,000) on 2 completed jobs dated in a later year than their Projected Completion, every entry on each dated after the year it finished: '
     + `After PC 2023 (Projected Completion 09/30/2023) and Keyed In Late (Projected Completion 09/30/2023). ${FILE_ALL()}`],
    ['two jobs, neither one Set years can file, in 2026', ['n2', 'n4'], whole('2026'),
     'Includes 3 entries ($5,500) on 2 completed jobs dated in a later month than their Projected Completion, every entry on each dated after it: '
     + `Costlier Same-Year (Projected Completion 02/10/2026) and Month-End Slip (Projected Completion 04/30/2026). ${THEIR_DATES}`],
    ['two jobs that share a name, each Set years can file, in 2026', ['t3', 't4'], whole('2026'),
     'Includes 2 entries ($400) on 2 completed jobs dated in a later year than their Projected Completion, every entry on each dated after the year it finished: '
     + `Twin Name (Projected Completion 06/30/2024) and Twin Name (Projected Completion 06/30/2025). ${FILE_ALL()}`],
    ['a job finished April 24 and worked April 27, in April', ['n1'], partOf('2026', '04'), ''],
    ['  every year', ['n1'], ALL, ''],
    ['  in 2026', ['n1'], whole('2026'), ''],
  ];
  const noteMisses = (cases, opts) => cases.filter(([, ids, p, want]) => notesFor(jobsBy(ids), p, opts) !== want)
    .map(([what, ids, p]) => `${what.trim()}: ${JSON.stringify(notesFor(jobsBy(ids), p, opts))}`);
  check('Cost Booked\'s note names such a job where the two cards part, and says what the office can do: a later year or month than its Projected Completion, in two kinds — those whose every entry is dated after the year they finished, and the rest — each its own sentence and unit, the kind with more cost first; Set years for a job of the first kind (that year named for the one job), the dates the work was done for the rest, a late finish, or warranty and punch-list visits that already count where they belong — the remedy naming the job, and its year, where it is the one Set years can file among several, and the job whose entries need their dates where it is the one beside them; "N of its entries" for a job with others; jobs told apart by id, two of one name two jobs; nothing for a job worked in the month it finished',
    () => noteMisses(PC_NOTES).length === 0,
    () => noteMisses(PC_NOTES).slice(0, 3).join(' | '));
  // The two kinds' order when their cost is the same: the kind Set years can
  // file first, whichever job comes first by name.
  const TIED_KINDS = inHand([
    costJob('k0a', 'Tie Z Keyed', 'Complete', [entry('2026-02-02', 500)], { 'end-date': '2023-09-30' }),
    costJob('k0b', 'Tie A Same-Year', 'Complete', [entry('2025-12-20', 80), entry('2026-01-10', 500)], { 'end-date': '2025-11-15' }),
  ]);
  const tiedNote = () => notesFor(TIED_KINDS, ALL);
  check('  two kinds of the same cost: the jobs Set years can file first, though the other\'s job comes first by name in afterIn; the remedy names each, one of its kind: Tie Z Keyed to file under 2023, Tie A Same-Year to date',
    () => P._homeCostView(TIED_KINDS, ALL, r => r.amt).afterIn.jobs.map(j => j.name).join() === 'Tie A Same-Year,Tie Z Keyed'
      && tiedNote() === 'Includes 1 entry ($500) on Tie Z Keyed dated in a later year than its Projected Completion 09/30/2023: every entry on that completed job is dated after the year it finished. '
        + 'Includes 1 entry ($500) on Tie A Same-Year dated in a later year than its Projected Completion 11/15/2025: every entry on that completed job is dated after it. '
        + FILE_NAMED('Tie Z Keyed', '2023', 'Tie A Same-Year'),
    () => JSON.stringify(tiedNote()));
  // A job in both afterIn and afterOut: worked in May and in the next year,
  // it finished April 24.
  const BOTH_WAYS = inHand([costJob('b1', 'Both Ways', 'Complete', [entry('2026-05-03', 300), entry('2027-01-10', 200)], { 'end-date': '2026-04-24' })]);
  check('  one job named both ways in a period — some entries counted in a later month, others dated after the period it finished in — is one job: "its" entries, "the job"',
    () => notesFor(BOTH_WAYS, whole('2026')) === 'Includes 1 entry ($300) on Both Ways dated in a later month than its Projected Completion 04/24/2026: every entry on that completed job is dated after it. '
      + `Both Ways finished in 2026 by its Projected Completion 04/24/2026, but 1 of its entries ($200) is dated after 2026 and counts where it is dated. ${ITS_DATES}`,
    () => JSON.stringify(notesFor(BOTH_WAYS, whole('2026'))));
  // For one who may edit jobs, the note's Set years opens the panel on the
  // year the jobs it can file count in on Completed: their Projected
  // Completion's, or every year where they have more than one.
  const EDIT_NOTES = [
    ['the one job keyed in late, in 2026: 2023', ['n3'], whole('2026'), `${KEYED_IN('2 entries', '1,000')} ${FILE_ONE('2023', SET_YEARS_AT('2023'))}`],
    ['it beside a job of the other kind, in 2026: 2023 still, each job named', ['n3', 'n2'], whole('2026'),
     `${KEYED_IN('2 entries', '1,000')} Includes 2 entries ($500) on Month-End Slip dated in a later month than its Projected Completion 04/30/2026: every entry on that completed job is dated after it. `
     + FILE_NAMED('Keyed In Late', '2023', 'Month-End Slip', SET_YEARS_AT('2023'))],
    ['two it can file, finished 2024 and 2025: every year (*)', ['t3', 't4'], whole('2026'),
     'Includes 2 entries ($400) on 2 completed jobs dated in a later year than their Projected Completion, every entry on each dated after the year it finished: '
     + `Twin Name (Projected Completion 06/30/2024) and Twin Name (Projected Completion 06/30/2025). ${FILE_ALL(SET_YEARS_AT('*'))}`],
    ['none it can file: no Set years at all', ['n2'], partOf('2026', '05'),
     `Includes 2 entries ($500) on Month-End Slip dated in a later month than its Projected Completion 04/30/2026: every entry on that completed job is dated after it. ${ITS_DATES}`],
  ];
  check('  for one who may edit jobs (perm.canEdit), its Set years is a button (stage-note-link) opening the panel on Completed and the year the jobs it can file finished in, its "Move ticked jobs to" on that year too (openHomeYears\' third argument) — 2023 for Keyed In Late, beside a job of the other kind too — or on every year (*) and on no year (\'?\', not From dates) where they finished in more than one; none where no job can be filed; the words the same',
    () => noteMisses(EDIT_NOTES, { canEdit: true }).length === 0,
    () => noteMisses(EDIT_NOTES, { canEdit: true }).slice(0, 3).join(' | '));
  check('  (control) and without the right to edit jobs the note carries no button',
    () => PC_NOTES.concat(EDIT_NOTES).every(([, ids, p]) => !/<button/.test(notesFor(jobsBy(ids), p))),
    () => PC_NOTES.concat(EDIT_NOTES).filter(([, ids, p]) => /<button/.test(notesFor(jobsBy(ids), p))).map(([what]) => what.trim()).join(', '));
  // The remedy names the job meant where it is the one of its kind among
  // several: "a job …, where every entry on it is dated after that year" left
  // the office to work out which, and "the others" was said of one. Jobs are
  // told apart by id: two that share a name are two, and one named both ways
  // in a period is one.
  const TWIN_SLIPS = inHand([
    costJob('s1', 'Twin Slip', 'Complete', [entry('2026-05-02', 300)], { 'end-date': '2026-04-30' }),
    costJob('s2', 'Twin Slip', 'Complete', [entry('2026-05-12', 200)], { 'end-date': '2026-04-24' }),
  ]);
  const anyJobs = ids => ids.map(id => NAMING.concat(LATE, TIES, TWIN_SLIPS, BOTH_WAYS).find(j => j.id === id));
  const MONTH_END = 'Includes 2 entries ($500) on Month-End Slip dated in a later month than its Projected Completion 04/30/2026: every entry on that completed job is dated after it.';
  const ONE_OF_A_KIND = [
    ['one Set years can file beside one it cannot, in 2026: each named', ['n3', 'n2'], whole('2026'),
     `${KEYED_IN('2 entries', '1,000')} ${MONTH_END} ${FILE_NAMED('Keyed In Late', '2023', 'Month-End Slip')}`],
    ['one it can file beside two it cannot, in 2026: that one named, "the others" for the two', ['n3', 'n2', 'n4'], whole('2026'),
     'Includes 3 entries ($5,500) on 2 completed jobs dated in a later month than their Projected Completion, every entry on each dated after it: '
     + `Costlier Same-Year (Projected Completion 02/10/2026) and Month-End Slip (Projected Completion 04/30/2026). ${KEYED_IN('2 entries', '1,000')} ${FILE_NAMED('Keyed In Late', '2023')}`],
    ['two it can file, sharing a name, beside one it cannot, in 2026: "a job …", the one beside them named', ['t3', 't4', 't2'], whole('2026'),
     'Includes 2 entries ($400) on 2 completed jobs dated in a later year than their Projected Completion, every entry on each dated after the year it finished: '
     + 'Twin Name (Projected Completion 06/30/2024) and Twin Name (Projected Completion 06/30/2025). '
     + 'Includes 1 entry ($400) on Same Cost A dated in a later month than its Projected Completion 02/10/2026: every entry on that completed job is dated after it. '
     + FILE_SOME('Set years', 'Same Cost A')],
    ['two it cannot, sharing a name, beside one it can: "the others", two jobs', ['n3', 's1', 's2'], whole('2026'),
     `${KEYED_IN('2 entries', '1,000')} Includes 2 entries ($500) on 2 completed jobs dated in a later month than their Projected Completion, every entry on each dated after it: `
     + `Twin Slip (Projected Completion 04/30/2026) and Twin Slip (Projected Completion 04/24/2026). ${FILE_NAMED('Keyed In Late', '2023')}`],
    ['one it cannot named both ways in the period, beside one it can: one job, named', ['n3', 'b1'], whole('2026'),
     `${KEYED_IN('2 entries', '1,000')} Includes 1 entry ($300) on Both Ways dated in a later month than its Projected Completion 04/24/2026: every entry on that completed job is dated after it. `
     + `Both Ways finished in 2026 by its Projected Completion 04/24/2026, but 1 of its entries ($200) is dated after 2026 and counts where it is dated. ${FILE_NAMED('Keyed In Late', '2023', 'Both Ways')}`],
  ];
  const kindMisses = (cases, opts) => cases.filter(([, ids, p, want]) => notesFor(anyJobs(ids), p, opts) !== want)
    .map(([what, ids, p]) => `${what.trim()}: ${JSON.stringify(notesFor(anyJobs(ids), p, opts))}`);
  check('the remedy names the job meant where it is the one of its kind among several: the one Set years can file, with its year ("Set years can file Keyed In Late under 2023"), and the one whose entries need their dates beside those it can file ("on Month-End Slip", "on Same Cost A"); "a job …" and "the others" where they are several; jobs told apart by id — two that share a name are two, one named both ways in a period one',
    () => kindMisses(ONE_OF_A_KIND).length === 0,
    () => kindMisses(ONE_OF_A_KIND).slice(0, 3).join(' | '));
  check('  (control) and the remedy is as it was for one job — to file, or to date — for several all to file, several none, and a job worked in the month it finished',
    () => noteMisses(PC_NOTES.filter(([what]) => !what.includes('the one to file'))).length === 0,
    () => noteMisses(PC_NOTES.filter(([what]) => !what.includes('the one to file'))).slice(0, 3).join(' | '));
  // But a name another job the note names shares tells neither apart: "Set
  // years can file Hempfield North under 2023 …; on Hempfield North, the
  // entries need the dates …" named the two jobs alike. Such a job is not
  // named: "a job …, where every entry on it is dated after that year", and
  // "the other" for the one beside them.
  const SHARED_JOBS = inHand([
    costJob('h1', 'Hempfield North', 'Complete', [entry('2026-03-10', 900)], { 'end-date': '2023-09-30' }),   // Set years can file it
    costJob('h2', 'Hempfield North', 'Complete', [entry('2026-05-02', 400)], { 'end-date': '2026-04-30' }),   // a later month
    costJob('h3', 'Pond South', 'Complete', [entry('2026-06-12', 300)], { 'end-date': '2026-05-31' }),        // a later month
    costJob('h4', 'Oval North', 'Complete', [entry('2026-02-02', 700)], { 'end-date': '2024-08-31' }),        // Set years can file it
    costJob('h5', 'Oval North', 'Complete', [entry('2026-07-20', 200)], { 'end-date': '2026-06-30' }),        // a later month
    costJob('h6', 'Hempfield North', 'In Progress', [entry('2026-04-04', 50)], { 'start-date': '2026-03-01' }),   // named nowhere
  ]);
  const sharedOf = ids => ids.map(id => SHARED_JOBS.find(j => j.id === id));
  const HN_FILE = 'Includes 1 entry ($900) on Hempfield North dated in a later year than its Projected Completion 09/30/2023: every entry on that completed job is dated after the year it finished.';
  const HN_SLIP = 'Includes 1 entry ($400) on Hempfield North dated in a later month than its Projected Completion 04/30/2026: every entry on that completed job is dated after it.';
  const PS_SLIP = 'Includes 1 entry ($300) on Pond South dated in a later month than its Projected Completion 05/31/2026: every entry on that completed job is dated after it.';
  const SHARED_REMEDY = [
    ['the one Set years can file and the one beside it share a name: "a job …", "the other", neither named', ['h1', 'h2'], whole('2026'),
     `${HN_FILE} ${HN_SLIP} ${FILE_SOME('Set years', 'the other')}`],
    ['two it can file, and the one beside them shares a name with one of them: "the other"', ['h4', 'h1', 'h5'], whole('2026'),
     'Includes 2 entries ($1,600) on 2 completed jobs dated in a later year than their Projected Completion, every entry on each dated after the year it finished: '
     + 'Hempfield North (Projected Completion 09/30/2023) and Oval North (Projected Completion 08/31/2024). '
     + 'Includes 1 entry ($200) on Oval North dated in a later month than its Projected Completion 06/30/2026: every entry on that completed job is dated after it. '
     + FILE_SOME('Set years', 'the other')],
    ['the one it can file shares its name with one of the two beside it: "a job …", "the others"', ['h1', 'h2', 'h3'], whole('2026'),
     `${HN_FILE} Includes 2 entries ($700) on 2 completed jobs dated in a later month than their Projected Completion, every entry on each dated after it: `
     + `Hempfield North (Projected Completion 04/30/2026) and Pond South (Projected Completion 05/31/2026). ${FILE_SOME()}`],
  ];
  const sharedMissesOf = cases => cases.filter(([, ids, p, want]) => notesFor(sharedOf(ids), p) !== want)
    .map(([what, ids, p]) => `${what.trim()}: ${JSON.stringify(notesFor(sharedOf(ids), p))}`);
  check('  but the remedy names no job whose name another job the note names shares (alone), which would tell neither apart: one Set years can file whose name the job beside it shares is "a job under the year it finished, where every entry on it is dated after that year", and a job beside those it can file that shares a name with one of them is "the other"',
    () => sharedMissesOf(SHARED_REMEDY).length === 0, () => sharedMissesOf(SHARED_REMEDY).join(' | '));
  check('  (control) a name shared only with a job the note does not name (one in progress) is no bar: the one job of each kind is named, as before',
    () => notesFor(sharedOf(['h1', 'h3', 'h6']), whole('2026')) === `${HN_FILE} ${PS_SLIP} ${FILE_NAMED('Hempfield North', '2023', 'Pond South')}`,
    () => JSON.stringify(notesFor(sharedOf(['h1', 'h3', 'h6']), whole('2026'))));
  // The panel the note's Set years opens: openHomeYears, the page's own, in
  // jsdom, with Set years' panel (_homeYearsRender), its handlers and what
  // they read, over copies of `jobs` — by default jobs that finished in 2022,
  // 2023, 2025 and 2026, so the years asked for are among its options
  // whatever the machine's clock says. A handler runs as the panel's markup
  // calls it (fire: the element's on… attribute, `this` the element); a save
  // (saveProject) and a draw of the tab behind (renderHomeTab) are logged.
  // What the panel shows (state): the stage and year it lists, the option
  // "Move ticked jobs to" shows (and whether it can be picked), whether Move
  // can be clicked, the status, and each job listed — ticked, marked moved.
  const YEARS_JOBS = [
    { id: 'yo1', 'project-name': 'Keyed In Late', status: 'Complete', 'end-date': '2023-09-30', dailyRows: [{ date: '2026-03-10' }] },
    { id: 'yo2', 'project-name': 'Done 2022', status: 'Complete', 'end-date': '2022-06-30', dailyRows: [] },
    { id: 'yo3', 'project-name': 'Done 2025', status: 'Complete', 'end-date': '2025-06-30', dailyRows: [] },
    { id: 'yo4', 'project-name': 'Done 2026', status: 'Complete', 'end-date': '2026-06-30', dailyRows: [] },
  ];
  const YEARS_HANDLERS = ['_homeYearsSet', '_homeYearsRowSet', '_homeYearsBulkPick', '_homeYearsBulk', '_homeYearsFilter',
                          '_homeYearsCheck', '_homeYearsCheckAll'];
  const setYearsPanel = (jobs = YEARS_JOBS) => {
    const dom = new JSDOM('<!doctype html><body></body>');
    const document = dom.window.document;
    const log = [], list = jobs.map(j => ({ ...j }));
    const fns = new Function('document', 'projectsList', 'log', `
      let _homeYears = null;
      const perm = { canEdit: true }, _stageTipClose = () => {}, activeTab = 'home';
      const saveProject = id => log.push('saved ' + id);
      const renderHomeTab = () => log.push('tab drawn');
      ${extractConst(SRC, '_cbEsc')}
      ${extractConst(SRC, 'HOME_STAGE_LABEL')}
      ${extractConst(SRC, '_homeProj')}
      ${extractFunction(SRC, 'projIsDone')}
      ${extractFunction(SRC, '_dailySortDate')}
      ${optionalFunction(SRC, '_homeDeliveryRow')}
      ${extractFunction(SRC, '_homeJobYear')}
      ${extractFunction(SRC, '_homeStageOf')}
      ${extractFunction(SRC, '_homeBasisText')}
      ${extractFunction(SRC, '_homeYearOptions')}
      ${extractFunction(SRC, '_homeYearsRows')}
      ${extractFunction(SRC, '_homeYearsRender')}
      ${extractFunction(SRC, 'openHomeYears')}
      ${YEARS_HANDLERS.map(n => optionalFunction(SRC, n)).join('\n')}
      return { openHomeYears, hy: () => _homeYears,
               ${YEARS_HANDLERS.map(n => `${n}: typeof ${n} === 'function' ? ${n} : null`).join(', ')} };`)(document, list, log);
    // A handler sees the page's functions and its global _homeYears, the panel's state.
    const fire = (el, attr) => {
      const code = el && el.getAttribute(attr);
      if (!code) throw new Error(`no ${attr} to run`);
      const names = Object.keys(fns).filter(n => n !== 'hy' && typeof fns[n] === 'function');
      new Function(...names, '_homeYears', `return function () { ${code} };`)(...names.map(n => fns[n]), fns.hy()).call(el);
    };
    const bulk = () => document.getElementById('home-years-bulk-year');
    const move = () => document.querySelector('.home-years-bulk button');
    const rowBox = id => document.querySelector(`.home-years-table input[type="checkbox"][data-id="${id}"]`);
    const state = () => {
      const sel = bulk(), filters = [...document.querySelectorAll('.home-years-filters select')];
      const shown = sel ? sel.options[sel.selectedIndex] : null;
      return {
        open: !!document.querySelector('#home-years-overlay.open'), stage: filters[0] ? filters[0].value : 'none',
        year: filters[1] ? filters[1].value : 'none',
        moveTo: !sel ? 'no panel' : !shown ? 'nothing' : `${shown.textContent}${shown.disabled ? ' (cannot be picked)' : ''}`,
        move: move() ? (move().disabled ? 'Move disabled' : 'Move enabled') : 'no Move',
        status: (document.getElementById('home-years-status') || {}).textContent || '',
        rows: [...document.querySelectorAll('.home-years-table tbody tr')].map(tr => {
          const box = tr.querySelector('input[type="checkbox"]');
          return box ? `${box.dataset.id}${box.checked ? ' ticked' : ''}${tr.classList.contains('moved') ? ' moved' : ''}` : 'none';
        }).join(', '),
      };
    };
    return { document, fns, fire, bulk, move, rowBox, state, log, list,
             open: (...a) => { fns.openHomeYears(...a); return state(); },
             tickAll: () => { const box = document.querySelector('.home-years-bulk input[type="checkbox"]'); box.checked = true; fire(box, 'onchange'); },
             tick: id => { const box = rowBox(id); box.checked = true; fire(box, 'onchange'); },
             pick: value => { const sel = bulk(); sel.value = value; fire(sel, 'onchange'); },
             said: () => log.join(', ') };
  };
  // As the earlier checks read the panel: "Move ticked jobs to"'s value, '' as From dates.
  const yearsOpened = call => {
    const p = setYearsPanel();
    call(p.fns.openHomeYears);
    const s = p.state(), sel = p.bulk();
    return { open: s.open, stage: s.stage, year: s.year, moveTo: sel ? (sel.value || 'From dates') : 'no panel' };
  };
  domCheck('Set years\' panel opened with a bulk year (openHomeYears\' third argument), run in jsdom, starts "Move ticked jobs to" on it: \'2023\' on 2023, \'\' on From dates — listing Completed and the year asked for',
    () => same(yearsOpened(o => o('done', '2023', '2023')), { open: true, stage: 'done', year: '2023', moveTo: '2023' })
      && same(yearsOpened(o => o('done', '*', '')), { open: true, stage: 'done', year: '*', moveTo: 'From dates' }),
    () => JSON.stringify([yearsOpened(o => o('done', '2023', '2023')), yearsOpened(o => o('done', '*', ''))]));
  domCheck('  (control) and with none, as the heading\'s Set years… opens it — which passes none — on the year before the one listed, as before: 2025 for 2026, 2022 for 2023',
    () => same(yearsOpened(o => o('done', '2026')), { open: true, stage: 'done', year: '2026', moveTo: '2025' })
      && same(yearsOpened(o => o('done', '2023', undefined)), { open: true, stage: 'done', year: '2023', moveTo: '2022' })
      && extractFunction(SRC, 'renderHomeTab').includes("onclick=\"openHomeYears(\\'\\', _homePeriod.year || undefined)\">Set years&hellip;</button>"),
    () => JSON.stringify([yearsOpened(o => o('done', '2026')), yearsOpened(o => o('done', '2023', undefined))]));
  // The note's Set years, clicked: its onclick, as costNotes writes it, run
  // on the panel above, every job of the default list ticked (Select all).
  const setYearsClicked = (ids, period) => {
    const note = notesFor(jobsBy(ids), period, { canEdit: true });
    const m = /<button type="button" class="stage-note-link" onclick="([^"]*)">Set years<\/button>/.exec(note);
    if (!m) throw new Error(`the note has no Set years button: ${note}`);
    const p = setYearsPanel();
    new Function('openHomeYears', m[1])(p.fns.openHomeYears);
    p.tickAll();
    const s = p.state();
    return { open: s.open, stage: s.stage, year: s.year, moveTo: s.moveTo, move: s.move };
  };
  domCheck('  so the note\'s Set years, clicked, opens the panel on Completed and the year its job finished in, "Move ticked jobs to" on that year — Keyed In Late\'s 2023, where the year before it filed the job a year early — and, for jobs that finished in several years, on every year and on no year: "Choose a year…", which cannot be picked, Move disabled with jobs ticked until a year is',
    () => same(setYearsClicked(['n3'], whole('2026')), { open: true, stage: 'done', year: '2023', moveTo: '2023', move: 'Move enabled' })
      && same(setYearsClicked(['t3', 't4'], whole('2026')), { open: true, stage: 'done', year: '*', moveTo: 'Choose a year… (cannot be picked)', move: 'Move disabled' }),
    () => JSON.stringify([setYearsClicked(['n3'], whole('2026')), setYearsClicked(['t3', 't4'], whole('2026'))]));
  // Set years' panel opened on no year ('?'), as the note's for several years
  // opens it: on From dates, Move took the jobs ticked back to their dates —
  // moving nothing where none was filed — and said "moved — saved".
  const QUESTION = () => {
    const p = setYearsPanel();
    const opened = p.open('done', '*', '?');
    const rowOpts = [...p.document.querySelectorAll('.home-years-table select')].map(s => [...s.options].some(o => o.value === '?'));
    p.tickAll();
    return { opened, ticked: p.state(), rowSelectsWithIt: rowOpts.filter(Boolean).length, p };
  };
  domCheck('Set years\' panel opened on no year (openHomeYears(\'done\', \'*\', \'?\')) shows "Choose a year…" in "Move ticked jobs to", selected and not to be picked again, and Move disabled — with every job ticked too; the year a job is set to in its own row is offered no such option',
    () => {
      const q = QUESTION();
      return q.opened.moveTo === 'Choose a year… (cannot be picked)' && q.opened.move === 'Move disabled'
        && q.ticked.moveTo === 'Choose a year… (cannot be picked)' && q.ticked.move === 'Move disabled'
        && q.ticked.rows === 'yo2 ticked, yo3 ticked, yo4 ticked, yo1 ticked' && q.rowSelectsWithIt === 0;
    },
    () => { const q = QUESTION(); return JSON.stringify({ opened: q.opened, ticked: q.ticked, rowSelectsWithIt: q.rowSelectsWithIt }); });
  const PICKED = () => {
    const q = QUESTION(), p = q.p;
    const was = { sel: p.bulk(), move: p.move(), table: p.document.querySelector('.home-years-table') };
    p.pick('2023');
    const after = { ...p.state(), bulkYear: p.fns.hy().bulkYear, sameNodes: p.bulk() === was.sel && p.move() === was.move
      && p.document.querySelector('.home-years-table') === was.table };
    p.tick('yo1');   // a box ticked: the panel drawn anew
    const p2 = setYearsPanel();
    p2.open('done', '*', '?');
    p2.pick('2023');
    return { before: q.ticked.move, after, redrawn: p.state(), none: p2.state(),
             fromDates: (() => { const p3 = QUESTION().p; p3.pick(''); return p3.state(); })() };
  };
  domCheck('  Move, disabled there with jobs ticked, is enabled by a year picked (_homeYearsBulkPick, the list\'s onchange) where it stands — the list, Move and the table the same nodes, not drawn anew, which would take the focus from the list — the year kept (bulkYear) for the panel\'s next draw; From dates picked enables it too; with no job ticked Move stays disabled',
    () => {
      const r = PICKED();
      return r.before === 'Move disabled' && r.after.move === 'Move enabled' && r.after.moveTo === '2023' && r.after.bulkYear === '2023' && r.after.sameNodes === true
        && r.redrawn.moveTo === '2023' && r.redrawn.move === 'Move enabled'
        && r.none.move === 'Move disabled' && r.none.moveTo === '2023'
        && r.fromDates.move === 'Move enabled' && r.fromDates.moveTo === 'From dates';
    },
    () => JSON.stringify(PICKED()));
  const QUESTION_MOVE = () => {
    const q = QUESTION(), p = q.p;
    p.fire(p.move(), 'onclick');   // as a click would, were it not disabled
    return { said: p.said(), ...p.state(), checked: p.fns.hy().checked.size };
  };
  domCheck('  and Move on no year (_homeYearsBulk, its onclick) moves nothing: no job saved or marked moved, the jobs still ticked, nothing said',
    () => { const r = QUESTION_MOVE(); return r.said === '' && r.status === '' && r.checked === 4 && r.rows === 'yo2 ticked, yo3 ticked, yo4 ticked, yo1 ticked'; },
    () => JSON.stringify(QUESTION_MOVE()));
  // Set years over jobs some of which are set so already: Y1 and Y4 filed
  // under 2023, Y2 and Y3 under none, all completed. A job set so was saved
  // and marked moved, as if filed, where nothing changed.
  const SET_JOBS = [
    { id: 'y1', 'project-name': 'Filed A', status: 'Complete', 'end-date': '2023-06-30', 'home-year': '2023', dailyRows: [] },
    { id: 'y2', 'project-name': 'Open B', status: 'Complete', 'end-date': '2024-06-30', dailyRows: [] },
    { id: 'y3', 'project-name': 'Open C', status: 'Complete', 'end-date': '2025-06-30', 'home-year': '', dailyRows: [] },
    { id: 'y4', 'project-name': 'Filed D', status: 'Complete', 'end-date': '2022-06-30', 'home-year': '2023', dailyRows: [] },
  ];
  const setMoved = () => {
    const p = setYearsPanel(SET_JOBS);
    p.open('done', '*', '2023');
    p.tick('y1'); p.tick('y2');
    p.fire(p.move(), 'onclick');
    const hy = p.fns.hy();
    return { said: p.said(), ...p.state(), years: p.list.map(j => `${j.id} ${j['home-year'] || '-'}`).join(', '),
             moved: [...hy.moved].join(', '), same: sameOf(hy) };
  };
  // hy.same, the jobs counted set so already: a Set of their ids, as
  // hy.moved is (round 8 kept a count, reset at each move).
  const sameOf = hy => (hy.same instanceof Set ? `{${[...hy.same].join(', ')}}` : `not a Set: ${JSON.stringify(hy.same)}`);
  domCheck('Set years leaves a job already set so as it was (_homeYearsSet): moved with another to 2023, Filed A, under 2023 already, is not saved (no saveProject) or marked moved (hy.moved), but counted — in hy.same, a Set of the jobs set so already, as hy.moved is of those moved; the other is moved and saved; the status says each — "1 job moved — saved; 1 job was set so already — not moved"',
    () => {
      const r = setMoved();
      return r.said === 'saved y2, tab drawn' && r.status === '1 job moved — saved; 1 job was set so already — not moved'
        && r.rows === 'y1, y4, y2 moved, y3' && r.years === 'y1 2023, y2 2023, y3 -, y4 2023' && r.moved === 'y2' && r.same === '{y1}';
    },
    () => JSON.stringify(setMoved()));
  // [the jobs set, the year, what is saved, the status]
  const SET_SAID = [
    [['y2', 'y3'], '2023', 'saved y2, saved y3', '2 jobs moved — saved'],
    [['y2'], '2024', 'saved y2', '1 job moved — saved'],
    [['y1'], '2023', '', '1 job was set so already — not moved'],
    [['y1', 'y4'], '2023', '', '2 jobs were set so already — not moved'],
    [['y1', 'y2', 'y3', 'y4'], '2023', 'saved y2, saved y3', '2 jobs moved — saved; 2 jobs were set so already — not moved'],
    [['y2', 'y3'], '', '', '2 jobs were set so already — not moved'],
    [['y1', 'y2'], '', 'saved y1', '1 job moved — saved; 1 job was set so already — not moved'],
  ];
  const setSaid = ([ids, year]) => {
    const p = setYearsPanel(SET_JOBS);
    p.open('done', '*', '2023');
    p.fns._homeYearsSet(ids, year);
    return { saved: p.log.filter(x => x.startsWith('saved')).join(', '), status: p.state().status };
  };
  const setSaidMisses = () => SET_SAID.filter(c => !same(setSaid(c), { saved: c[2], status: c[3] }))
    .map(c => `${c[0].join('+')} to ${c[1] || 'From dates'}: ${JSON.stringify(setSaid(c))}`);
  domCheck('  its status in each case: "N job(s) moved — saved", "K job was / jobs were set so already — not moved", or both joined by "; " — From dates on a job filed under none is set so already too',
    () => setSaidMisses().length === 0, () => setSaidMisses().join(' | '));
  // Counted over the same span as the jobs moved — from the panel's opening
  // to a change of filter — as the status counts those: counted per move, a
  // job moved and moved again to the same year read "1 job moved — saved; 1
  // job was set so already — not moved", the one job both.
  const spanOf = p => ({ same: sameOf(p.fns.hy()), moved: [...p.fns.hy().moved].join(', ') });
  const setThenFilter = () => {
    const p = setYearsPanel(SET_JOBS);
    p.open('done', '*', '2023');
    p.fns._homeYearsSet(['y1'], '2023');
    const before = p.state().status;
    p.fns._homeYearsSet(['y2'], '2023');
    const next = p.state().status, was = spanOf(p);
    p.fire(p.document.querySelector('.home-years-filters select'), 'onchange');   // the stage filter, as it stands
    return { before, next, was, filtered: p.state().status, ...spanOf(p) };
  };
  domCheck('  and says it over the same span as the jobs moved, from the panel\'s opening: the next move, finding none set so, still counts the one before beside the job it moved; a change of filter starts the status afresh, hy.same and hy.moved both cleared',
    () => same(setThenFilter(), { before: '1 job was set so already — not moved', next: '1 job moved — saved; 1 job was set so already — not moved',
      was: { same: '{y1}', moved: 'y2' }, filtered: '', same: '{}', moved: '' }),
    () => JSON.stringify(setThenFilter()));
  // A run of moves on the panel, each [the jobs, the year], through
  // _homeYearsSet as its handlers call it; what was saved, the status, the span.
  const setRun = moves => {
    const p = setYearsPanel(SET_JOBS);
    p.open('done', '*', '2023');
    moves.forEach(([ids, year]) => p.fns._homeYearsSet(ids, year));
    return { saved: p.log.filter(x => x.startsWith('saved')).join(', '), status: p.state().status, ...spanOf(p) };
  };
  // The one job moved, then moved again to that year: through Move, as the
  // office would, ticking it again.
  const movedAgain = () => {
    const p = setYearsPanel(SET_JOBS);
    p.open('done', '*', '2023');
    p.tick('y2'); p.fire(p.move(), 'onclick');
    p.tick('y2'); p.fire(p.move(), 'onclick');
    return { saved: p.log.filter(x => x.startsWith('saved')).join(', '), status: p.state().status, ...spanOf(p) };
  };
  domCheck('  a job moved, then moved again to the same year (Move, ticked again), reads "1 job moved — saved": a job moved is never counted set so already',
    () => same(movedAgain(), { saved: 'saved y2', status: '1 job moved — saved', same: '{}', moved: 'y2' })
      && same(setRun([[['y2'], '2023'], [['y2', 'y3'], '2023']]), { saved: 'saved y2, saved y3', status: '2 jobs moved — saved', same: '{}', moved: 'y2, y3' }),
    () => JSON.stringify([movedAgain(), setRun([[['y2'], '2023'], [['y2', 'y3'], '2023']])]));
  const ONCE = [[['y1'], '2023'], [['y1'], '2023'], [['y2'], '2023']];
  domCheck('  a job set so before the panel opened, set so again and again, is counted once — and still after the next move, of another job: "1 job moved — saved; 1 job was set so already — not moved"',
    () => same(setRun(ONCE), { saved: 'saved y2', status: '1 job moved — saved; 1 job was set so already — not moved', same: '{y1}', moved: 'y2' }),
    () => JSON.stringify(setRun(ONCE)));
  const SAME_THEN_MOVED = [[['y1', 'y4'], '2023'], [['y1'], '2024']];
  domCheck('  a job counted set so already, then moved to another year, is counted moved alone, the other set so still: "1 job moved — saved; 1 job was set so already — not moved"',
    () => same(setRun(SAME_THEN_MOVED), { saved: 'saved y1', status: '1 job moved — saved; 1 job was set so already — not moved', same: '{y4}', moved: 'y1' }),
    () => JSON.stringify(setRun(SAME_THEN_MOVED)));
  const rowSet = () => {
    const p = setYearsPanel(SET_JOBS);
    p.open('done', '*', '2023');
    const sel = p.document.querySelector('.home-years-table select[data-id="y2"]');
    sel.value = '2025';
    p.fire(sel, 'onchange');
    return { said: p.said(), status: p.state().status, year: p.list[1]['home-year'], rows: p.state().rows };
  };
  domCheck('  (control) a job\'s own Set year, changed to another year, is saved and marked moved as before',
    () => same(rowSet(), { said: 'saved y2, tab drawn', status: '1 job moved — saved', year: '2025', rows: 'y1, y4, y2 moved, y3' }),
    () => JSON.stringify(rowSet()));
  // While entries cannot be read: the backfill failed (_drBackfillFailed), or
  // the read of the last 90 days did (_drRecentFailed), and some job in
  // projectsList waits for its rows (loadLeft). A line over the cards says so
  // (loadNoteHTML, below), for the jobs still waiting; Cost Booked, read a
  // screen or more below it, said nothing, its figures short and its every
  // year "No daily entries yet." — so its note starts by pointing to the line.
  const STILL_WAITING = waitFor([{ id: 'w1', dailyRows: [] }]), ALL_IN = inHand([{ id: 'w2', dailyRows: [] }]);
  const POINTER = 'Daily entries that could not be loaded yet are left out: the line over the cards says which.';
  const notLoaded = (failed, list, recent = false) => notesFor(jobsBy(['n3']), whole('2026'), { failed, list, recent });
  check(`Cost Booked's note starts by pointing to the line over the cards while a job's entries could not be loaded — the backfill failed and a job of projectsList still waits for its rows (loadLeft) — "${POINTER}", the rest of the note as without; alone where there is nothing else to say`,
    () => notLoaded(true, ALL_IN.concat(STILL_WAITING)) === `${POINTER} ${notLoaded(false, [])}` && notLoaded(false, []) !== ''
      && notesFor([], whole('2026'), { failed: true, list: STILL_WAITING }) === POINTER,
    () => JSON.stringify([notLoaded(true, ALL_IN.concat(STILL_WAITING)), notesFor([], whole('2026'), { failed: true, list: STILL_WAITING })]));
  check('  (control) and says nothing of it with every job\'s rows in hand — whichever read failed — or with no read failed',
    () => !/more than 90 days old|could not be loaded/.test(notLoaded(false, [])) && notLoaded(true, ALL_IN) === notLoaded(false, [])
      && notLoaded(true, ALL_IN, true) === notLoaded(false, []) && notLoaded(false, ALL_IN, true) === notLoaded(false, [])
      && notLoaded(false, STILL_WAITING) === notLoaded(false, []) && notLoaded(true, []) === notLoaded(false, []),
    () => JSON.stringify([notLoaded(true, ALL_IN), notLoaded(false, ALL_IN, true), notLoaded(false, STILL_WAITING)]));
  // Cost Booked with no entry: its card's empty state and the note under it.
  const emptyCard = (period, opts) => {
    const html = cbLift([], period, opts).card();
    return `${(/<div class="stage-empty">([^<]*)<\/div>/.exec(html) || [, 'no empty state'])[1]}`
      + `${/<div class="stage-note">/.test(html) ? ` | ${(/<div class="stage-note">([\s\S]*?)<\/div>/.exec(html) || [])[1]}` : ''}`;
  };
  const EMPTY_LOADING = [
    ['every year, the backfill failed', ALL, { failed: true, list: STILL_WAITING }, `No daily entries loaded yet. | ${POINTER}`],
    ['  the 90-day read failed', ALL, { recent: true, list: ALL_IN.concat(STILL_WAITING) }, `No daily entries loaded yet. | ${POINTER}`],
    ['2026, either: its own words, and the note points to the line', whole('2026'), { failed: true, recent: true, list: STILL_WAITING },
     `No daily entries dated in 2026. | ${POINTER}`],
  ];
  const emptyMisses = cases => cases.filter(([, p, o, want]) => emptyCard(p, o) !== want).map(([what, p, o]) => `${what.trim()}: ${emptyCard(p, o)}`);
  check('  and with no entry in hand, every year, Cost Booked reads "No daily entries loaded yet." while that is so — the backfill failed, or the read of the last 90 days did, a job still waiting — not "No daily entries yet."; a period keeps its own words, the note under them pointing to the line',
    () => emptyMisses(EMPTY_LOADING).length === 0, () => emptyMisses(EMPTY_LOADING).join(' | '));
  const EMPTY_NONE = [
    ['every year, no read failed', ALL, { list: STILL_WAITING }, 'No daily entries yet.'],
    ['  every job in hand', ALL, { failed: true, recent: true, list: ALL_IN }, 'No daily entries yet.'],
    ['2026, no read failed', whole('2026'), {}, 'No daily entries dated in 2026.'],
  ];
  check('  (control) otherwise it reads "No daily entries yet." every year, and a period\'s own words, as before',
    () => emptyMisses(EMPTY_NONE).length === 0, () => emptyMisses(EMPTY_NONE).join(' | '));
  // The Activity Log's empty state, renderHomeTab's own expression, run over
  // the entries it would list (recent), _drRecentFailed and loadLeft().
  const activityLog = (recent, recentFailed, left) => {
    const home = extractFunction(SRC, 'renderHomeTab');
    const i = home.indexOf('    ${recent.length === 0\n'), j = i < 0 ? -1 : home.indexOf('\n    }\n', i);
    if (j < 0) throw new Error('renderHomeTab has no Activity Log');
    return new Function('recent', 'activityRows', '_drRecentFailed', 'loadLeft', `return \`${home.slice(i + 4, j + 6)}\`;`)(
      recent, '<entries>', recentFailed, () => left);
  };
  const LOG_EMPTY = '<div class="home-empty">No daily entries yet. Open a project in Project Dashboard to add daily records.</div>';
  const LOG_UNREAD = '<div class="home-empty">No daily entries loaded yet: they could not be read from the server, and the page keeps trying.</div>';
  check('  the Activity Log, with no entry to list, says "No daily entries loaded yet: they could not be read from the server, and the page keeps trying." where the read of the last 90 days failed (_drRecentFailed) and a job still waits (loadLeft), not "No daily entries yet. Open a project …"',
    () => activityLog([], true, STILL_WAITING) === LOG_UNREAD,
    () => JSON.stringify(activityLog([], true, STILL_WAITING)));
  // Where only the backfill failed — the read of the last 90 days worked and
  // found none, as in a quiet season — it said "No daily entries yet. Open a
  // project …", while the line over the cards and Cost Booked said the older
  // ones could not be loaded yet.
  const LOG_OLDER = '<div class="home-empty">No daily entries loaded yet: those more than 90 days old could not be read from the server, and the page keeps trying.</div>';
  check('  and where only the older entries could not be read — the backfill failed, the 90-day read worked and found none, a job still waiting (loadLeft) — says "No daily entries loaded yet: those more than 90 days old could not be read from the server, and the page keeps trying.", not "No daily entries yet. Open a project …"',
    () => activityLog([], false, STILL_WAITING) === LOG_OLDER,
    () => JSON.stringify(activityLog([], false, STILL_WAITING)));
  check('  (control) and as before with no job waiting, or with no read failed: "No daily entries yet. …"; its entries where it has some',
    () => activityLog([], true, []) === LOG_EMPTY && activityLog([], false, []) === LOG_EMPTY
      && activityLog([{ date: '2026-11-20' }], true, STILL_WAITING) === '<div class="activity-feed"><entries></div>',
    () => JSON.stringify([activityLog([], true, []), activityLog([], false, []), activityLog([{ date: '2026-11-20' }], true, STILL_WAITING)]));
  // The entries a period leaves out because their job is filed under another
  // year with Set years, the jobs named: a warranty visit logged on a job
  // filed so counts there too, and the count alone did not say on which job.
  const FILED_MANY = inHand(['A <North> Field', 'B & C Field', 'Pond', 'Soccer', 'Tennis']
    .map((name, i) => costJob(`fm${i}`, name, 'Complete', [entry(`2026-0${i + 1}-15`, 100)], { 'home-year': '2024' })).reverse());
  const AWAY_NOTES = [
    ['every year', ['l1', 'l2'], ALL, '4 entries ($2,800) dated in 2025 and 2026 count in 2023 and 2024, the years Filed 2023 and Filed 2024 are filed under with Set years.'],
    ['2026', ['l1', 'l2'], whole('2026'), '3 entries ($2,300) dated in 2026 count in 2023 and 2024, the years Filed 2023 and Filed 2024 are filed under with Set years, with no month.'],
    ['January 2026, one entry', ['l1', 'l2'], partOf('2026', '01'), '1 entry ($300) dated in January 2026 counts in 2024, the year Filed 2024 is filed under with Set years, with no month.'],
    ['March 2026, two entries on one job', ['l1', 'l2'], partOf('2026', '03'), '2 entries ($2,000) dated in March 2026 count in 2023, the year Filed 2023 is filed under with Set years, with no month.'],
  ];
  const awayMisses = () => AWAY_NOTES.filter(([, ids, p, want]) => notesFor(jobsBy(ids), p) !== want)
    .map(([what, ids, p]) => `${what}: ${JSON.stringify(notesFor(jobsBy(ids), p))}`)
    .concat(notesFor(FILED_MANY, whole('2026')) === '5 entries ($500) dated in 2026 count in 2024, the year A &lt;North&gt; Field, B &amp; C Field, Pond and 2 more are filed under with Set years, with no month.'
      ? [] : [`five jobs: ${JSON.stringify(notesFor(FILED_MANY, whole('2026')))}`]);
  check('the note on entries a period leaves out for a job filed under another year names the jobs, one a job, in order and escaped — "the year Filed 2024 is", "the years Filed 2023 and Filed 2024 are", three and "2 more" of five — every year, by year and by month',
    () => awayMisses().length === 0, () => awayMisses().slice(0, 3).join(' | '));
  const NAMELESS = [
    [{ cost: 300, entries: 1, jobs: 1, years: ['2024'], dated: ['2026'] }, 'January 2026', '1 entry ($300) dated in January 2026 counts in 2024, the year its job is filed under with Set years'],
    [{ cost: 2000, entries: 2, jobs: 1, years: ['2023'], dated: ['2026'] }, 'March 2026', '2 entries ($2,000) dated in March 2026 count in 2023, the year their job is filed under with Set years'],
    [{ cost: 2300, entries: 3, jobs: 2, years: ['2023', '2024'], dated: ['2026'] }, '2026', '3 entries ($2,300) dated in 2026 count in 2023 and 2024, the years their 2 jobs are filed under with Set years'],
  ];
  const awayOf = (o, where) => cbLift([], whole('2026')).away(o, where);
  check('  (control) and with no names to give, a tally that carries none, it says "its job", "their job", "their 2 jobs", as before',
    () => NAMELESS.every(([o, where, want]) => awayOf(o, where) === want),
    () => JSON.stringify(NAMELESS.map(([o, where]) => awayOf(o, where))));
  const LEFT_OUT = [
    ['every year, its 2026 row', ['l1', 'l2', 'l4'], ALL, '2026', 'Left out: 3 entries ($2,300) dated in 2026 count in 2023 and 2024, the years Filed 2023 and Filed 2024 are filed under with Set years.'],
    ['2026, its whole', ['l1', 'l2', 'l4'], whole('2026'), '*', 'Left out: 3 entries ($2,300) dated in 2026 count in 2023 and 2024, the years Filed 2023 and Filed 2024 are filed under with Set years.'],
    ['2026, its March row', ['l1', 'l2', 'l5'], whole('2026'), '2026-03', 'Left out: 2 entries ($2,000) dated in Mar 2026 count in 2023, the year Filed 2023 is filed under with Set years.'],
  ];
  const leftOutMisses = () => LEFT_OUT.filter(([, ids, p, yr, want]) => !howOf(jobsBy(ids), p, yr).endsWith(` ${want}`))
    .map(([what, ids, p, yr]) => `${what}: ${JSON.stringify(howOf(jobsBy(ids), p, yr))}`);
  check('  and so does a cost figure\'s breakdown, in its "Left out:" — a year\'s row every year, a year\'s whole, a month\'s row',
    () => leftOutMisses().length === 0, () => leftOutMisses().join(' | '));
  // A name two jobs share is listed once, with how many (cbAway): listed
  // twice, it took the place another job's name was due, and told the two
  // apart no better. A tally of one entry ($100) a job, on jobs filed under
  // 2024, dated in 2026, with these names.
  const tallyOf1 = names => ({ cost: 100 * names.length, entries: names.length, jobs: names.length, years: ['2024'], dated: ['2026'], names });
  const awaySaid = who => `${who.n} entries ($${who.n}00) dated in 2026 count in 2024, the year ${who.as} are filed under with Set years`;
  const SHARED_NAMES = [
    [['A', 'B', 'B', 'C'], 'A, B (2 jobs) and C'],
    [['A', 'B', 'B', 'C', 'D'], 'A, B (2 jobs), C and 1 more'],
    [['A & B', 'A & B', '<C>'], 'A &amp; B (2 jobs) and &lt;C&gt;'],
  ];
  const sharedMisses = cases => cases.filter(([ns, as]) => awayOf(tallyOf1(ns), '2026') !== awaySaid({ n: ns.length, as }))
    .map(([ns]) => `${ns.join(', ')}: ${JSON.stringify(awayOf(tallyOf1(ns), '2026'))}`);
  check('a name two jobs share is listed once on the entries a period leaves out, with how many (cbAway): A, B, B, C is "A, B (2 jobs) and C"; five jobs over four names, past three, "A, B (2 jobs), C and 1 more", the more counting jobs; escaped alike',
    () => sharedMisses(SHARED_NAMES).length === 0, () => sharedMisses(SHARED_NAMES).join(' | '));
  const DISTINCT_NAMES = [
    [['A', 'B', 'C'], 'A, B and C'],
    [['A', 'B', 'C', 'D', 'E'], 'A, B, C and 2 more'],
    [['A', 'B', 'C', 'D', 'D', 'E'], 'A, B, C and 3 more'],
  ];
  check('  (control) names no two jobs share are listed as before, three and "2 more" of five; and six jobs over five names, the shared one past three, are "3 more" for the three jobs left',
    () => sharedMisses(DISTINCT_NAMES).length === 0, () => sharedMisses(DISTINCT_NAMES).join(' | '));
  // Through the note and the breakdown: two jobs named Pond and a Soccer,
  // filed under 2024, their entries dated in 2026, beside a job in progress.
  const FILED_SHARED = inHand([
    costJob('fs1', 'Pond', 'Complete', [entry('2026-03-15', 100)], { 'home-year': '2024' }),
    costJob('fs2', 'Pond', 'Complete', [entry('2026-04-15', 100)], { 'home-year': '2024' }),
    costJob('fs3', 'Soccer', 'Complete', [entry('2026-05-15', 100)], { 'home-year': '2024' }),
    costJob('fs4', 'Tennis', 'In Progress', [entry('2026-06-15', 50)]),
  ]);
  check('  and so do the note and a cost figure\'s breakdown ("Left out:"): two jobs named Pond and a Soccer, filed under 2024, are "Pond (2 jobs) and Soccer"',
    () => notesFor(FILED_SHARED, whole('2026')) === '3 entries ($300) dated in 2026 count in 2024, the year Pond (2 jobs) and Soccer are filed under with Set years, with no month.'
      && howOf(FILED_SHARED, whole('2026'), '*').endsWith(' Left out: 3 entries ($300) dated in 2026 count in 2024, the year Pond (2 jobs) and Soccer are filed under with Set years.'),
    () => JSON.stringify([notesFor(FILED_SHARED, whole('2026')), howOf(FILED_SHARED, whole('2026'), '*')]));
  // The note's shape, by its source: afterIn in two kinds; jobs by id; the
  // remedy naming the one job of a kind; Set years a button for an editor
  // alone, with the bulk year. (The older entries not loaded: no longer
  // here, over the cards — below.)
  const costNotesSrc = () => {
    const h = extractFunction(SRC, 'renderHomeTab'), i = h.indexOf('  const costNotes = () => {'), j = i < 0 ? -1 : h.indexOf("    return notes.join(' ');\n  };", i);
    return j < 0 ? '' : h.slice(i, j);
  };
  const NOTE_SHAPE = [
    ['afterIn in two kinds, the kind with more cost first', '    [aft.jobs.filter(j => j.fileable), aft.jobs.filter(j => !j.fileable)]\n      .map((js, kind) => ({ js, kind, ...sumUp(js) })).filter(k => k.js.length)\n      .sort((a, b) => b.cost - a.cost || a.kind - b.kind)'],
    ['a unit and an "after" for each kind', "        const unit  = !byMonth || k.js.every(j => j.later) ? 'year' : 'month';\n        const after = k.kind === 0 ? 'the year it finished' : 'it';"],
    ['the jobs told apart by id', '      const ids   = new Set(jobs.map(j => String(j.id)));'],
    ['  those Set years can file, by id', '      const filed = new Set(file.map(j => String(j.id)));'],
    ['Set years a button for one who may edit jobs, on the year those finished in, "Move ticked jobs to" on it too, or every year and no year (\'?\')',
     "      const setYears = !perm.canEdit ? 'Set years'\n        : `<button type=\"button\" class=\"stage-note-link\" onclick=\"openHomeYears('done','${years.size === 1 ? [...years][0] : '*'}','${years.size === 1 ? [...years][0] : '?'}')\">Set years</button>`;"],
    ['the jobs beside those Set years can file, by id', '      const rest  = jobs.filter(j => !filed.has(String(j.id)));'],
    ['a job alone in its name among those the note names (alone)', '      const alone = j => !jobs.some(x => x.name === j.name && String(x.id) !== String(j.id));'],
    ['the remedy where none can be filed', "        ? `If that is history keyed in late, ${one ? 'its' : 'their'} entries need the dates the work was done`"],
    ['  the one Set years can file named, where it is one of several and alone in its name', "            : filed.size === 1 && alone(file[0]) ? `${_cbEsc(file[0].name)} under ${file[0].date.slice(0, 4)}, the year it finished,`"],
    ['  and the one beside them named where alone in its name, else "the other"; "the others" for several',
     "              !rest.length ? '' : new Set(rest.map(j => String(j.id))).size > 1 ? '; on the others, the entries need the dates the work was done'\n"
     + "              : alone(rest[0]) ? `; on ${_cbEsc(rest[0].name)}, the entries need the dates the work was done`\n"
     + "              : '; on the other, the entries need the dates the work was done'}`;"],
    ['the sentence', "      notes.push(`${pcNote.join(' ')} ${keyed}; if ${job} ran late, its Projected Completion needs moving; if the entries are warranty or punch-list visits, they already count where they belong.`);"],
  ];
  check('  by its source: afterIn in two kinds; a unit for each; the jobs by id; the remedies, the one job of a kind named where no other job the note names shares its name (alone); Set years a button (stage-note-link) only with perm.canEdit, which costNotes reads nowhere else, with the bulk year, or no year (\'?\') for several; the button\'s own style',
    () => NOTE_SHAPE.every(([, code]) => costNotesSrc().includes(code)) && (costNotesSrc().match(/perm\.canEdit/g) || []).length === 1
      && SRC.includes('    .stage-note-link { background: none; border: 0; padding: 0; font: inherit; color: var(--stage, var(--text));\n      text-decoration: underline; cursor: pointer; }'),
    () => `missing: ${NOTE_SHAPE.filter(([, code]) => !costNotesSrc().includes(code)).map(([what]) => what.trim()).join('; ') || 'none'}; `
      + `${(costNotesSrc().match(/perm\.canEdit/g) || []).length} reads of perm.canEdit; ${SRC.includes('.stage-note-link {') ? 'styled' : 'no .stage-note-link style'}`);

  // The line over the cards (loadNoteHTML), renderHomeTab's own, while a
  // failed read of the daily rows is tried again: their entries are missing
  // from the stages' costs and margins as from Cost Booked — Completed read a
  // finished job at $0 and a 100% margin, and only Cost Booked's note said
  // why — and that note spoke for every job, though one read whole by its own
  // Reload counts all its entries. Run over a projectsList of jobs given as
  // [name, status, home-year, waiting, dates of the entries in hand], each
  // handed over (inHand) or left waiting (waitFor), with _drBackfillFailed
  // (`failed`), _drRecentFailed (`recent`), and what it reads besides:
  // renderHomeTab's loadLeft (on a page that has it), andList and _cbEsc,
  // _drHistoryIn, _homeStageOf and _homeAllAfter.
  console.log('\n[the line over the cards while the daily entries cannot be loaded]');
  const loadLine = (list, { failed = true, recent = false } = {}) => {
    const home = extractFunction(SRC, 'renderHomeTab');
    const i = home.indexOf('  const loadNoteHTML = () => {'), j = i < 0 ? -1 : home.indexOf('\n  };', i);
    if (j < 0) throw new Error('renderHomeTab has no loadNoteHTML: no line over the cards');
    return new Function('_drBackfillFailed', '_drRecentFailed', 'projectsList', '_drHistoryIn', '_homeStageOf', '_homeAllAfter', `
      ${extractConst(SRC, '_cbEsc')}
      ${(/  const andList = [^\n]*\n/.exec(home) || [''])[0]}
      ${(/  const loadLeft = [^\n]*\n/.exec(home) || [''])[0]}
      ${home.slice(i, j + 5)}
      return loadNoteHTML();`)(failed, recent, list, P._drHistoryIn, P._homeStageOf, P._homeAllAfter);
  };
  const lineOf = (spec, opts) => loadLine(spec.map(([name, status, year, waits, dates = []], k) => {
    const p = { id: `ln${k}`, 'project-name': name, status, dailyRows: dates.map(date => ({ date })),
                ...(year === undefined ? {} : { 'home-year': year }) };
    return waits ? waitFor(p) : inHand(p);
  }), opts);
  const LINE = (whose, late = '', recent = false) => `<div class="stage-load-note">${recent ? 'Daily entries' : 'Daily entries more than 90 days old'} `
    + `could not be loaded from the server yet${whose}, so the costs and margins here leave them out${late}; the page keeps trying.</div>`;
  // Jobs waiting (w) or in hand (h), with the dates of the entries in hand.
  const w = (name, status, year, dates) => [name, status, year, true, dates], h = (name, status, year, dates) => [name, status, year, false, dates];
  const RA = ['Rostraver Athletic', 'Complete'], CS = ['California Sod', 'In Progress'], AF = ['Awarded Field', 'Awarded'];
  // Kensington Oval: completed, filed under 2023, its one entry in hand dated in 2026.
  const BD = ['Bidding Job', 'Bidding'], KO = ['Kensington Oval', 'Complete', '2023', ['2026-03-10']];
  const KO_LATE = ', and Kensington Oval, filed under 2023 with Set years, counts its entries on their own dates for now';
  const lineMisses = cases => cases.filter(([, spec, want, opts]) => lineOf(spec, opts) !== want)
    .map(([what, spec, , opts]) => `${what}: ${JSON.stringify(lineOf(spec, opts))}`);
  const NO_LINE = [
    ['no read failed', [w(...RA), w(...CS)], '', { failed: false }],
    ['every job in hand, the backfill failed', [h(...RA), h(...CS), h(...KO)], ''],
    ['  the 90-day read failed too', [h(...RA), h(...CS)], '', { recent: true }],
    ['no jobs', [], ''],
  ];
  check('(control) the line over the cards (loadNoteHTML) is there only while a read of the rows has failed and some job of projectsList still waits for its rows: none with no read failed, none with every job in hand, none with no jobs',
    () => lineMisses(NO_LINE).length === 0, () => lineMisses(NO_LINE).join(' | '));
  // At once where the read of the last 90 days failed (_drRecentFailed), not
  // after the backfill's first try has failed too: against a server timing
  // out, that took as long again, the tab reading "No daily entries yet." and
  // $0 costs meanwhile.
  const RECENT_ONLY = [
    ['one of two waiting', [w(...RA), h(...CS)], LINE(' for Rostraver Athletic', '', true), { failed: false, recent: true }],
    ['every job waiting', [w(...RA), w(...CS)], LINE('', '', true), { failed: false, recent: true }],
  ];
  const pointsAt = () => notesFor(jobsBy(['n3']), whole('2026'), { recent: true, list: ALL_IN.concat(STILL_WAITING) });
  check('  and it is there at once where the read\'s own 90-day read failed (_drRecentFailed), the backfill not (yet) failed — "Daily entries" could not be loaded, for the jobs still waiting — and Cost Booked\'s note points to it at once too',
    () => lineMisses(RECENT_ONLY).length === 0 && pointsAt().startsWith(`${POINTER} `),
    () => `${lineMisses(RECENT_ONLY).join(' | ') || 'the line as it should be'}; Cost Booked: ${JSON.stringify(pointsAt())}`);
  const RECENT_SAID = [
    ['one of two waiting', [w(...RA), h(...CS)], LINE(' for Rostraver Athletic', '', true), { recent: true }],
    ['every job waiting', [w(...RA), w(...CS)], LINE('', '', true), { recent: true }],
  ];
  check('  (control) and where the backfill has failed too it still says "Daily entries", the jobs waiting having none in hand, not those "more than 90 days old"',
    () => lineMisses(RECENT_SAID).length === 0, () => lineMisses(RECENT_SAID).join(' | '));
  const WHOSE = [
    ['every job waiting: no job named', [w(...RA), w(...CS), w(...AF)], LINE('')],
    ['one of three', [h(...RA), w(...CS), h(...AF)], LINE(' for California Sod')],
    ['two of four, by name', [w(...RA), w(...CS), h(...AF), h(...BD)], LINE(' for California Sod and Rostraver Athletic')],
    ['three of four, by name', [w(...RA), w(...CS), w(...AF), h(...BD)], LINE(' for Awarded Field, California Sod and Rostraver Athletic')],
    ['a job with no name', [w('', 'On Hold'), h(...RA)], LINE(' for Untitled Project')],
    ['a name with markup, escaped', [w('A <North> & "South" Field', 'Closed'), h(...RA)], LINE(' for A &lt;North&gt; &amp; &quot;South&quot; Field')],
  ];
  check('  it names the jobs still waiting, sorted by name whatever their order in projectsList: none where every job waits, one, two or three by name — escaped, "Untitled Project" for a job with none',
    () => lineMisses(WHOSE).length === 0, () => lineMisses(WHOSE).slice(0, 3).join(' | '));
  // A name two jobs share, said once with how many, as on Cost Booked (cbAway):
  // said twice, it took a place another job's name was due, and told the two
  // apart no better.
  const OV = ['Oval', 'Complete'], SM = ['Smith', 'In Progress'], PO = ['Pond', 'Awarded'];
  const SHARED_LINE = [
    ['Oval, Oval and Smith waiting', [w(...OV), w(...OV), w(...SM), h(...RA)], LINE(' for Oval (2 jobs) and Smith')],
    ['  in another order', [w(...SM), h(...RA), w(...OV), w(...OV)], LINE(' for Oval (2 jobs) and Smith')],
    ['five jobs over three names: named, past three jobs', [w(...SM), w(...OV), w(...PO), w(...OV), w(...OV), h(...RA)], LINE(' for Oval (3 jobs), Pond and Smith')],
    ['two with no name', [w('', 'On Hold'), w('', 'Bidding'), h(...RA)], LINE(' for Untitled Project (2 jobs)')],
    ['a shared name with markup, escaped', [w('A & B', 'Closed'), w('A & B', 'Closed'), h(...RA)], LINE(' for A &amp; B (2 jobs)')],
  ];
  check('  a name two waiting jobs share is said once, with how many — "Oval (2 jobs) and Smith" — and up to three names are named however many jobs they are',
    () => lineMisses(SHARED_LINE).length === 0, () => lineMisses(SHARED_LINE).join(' | '));
  const COUNTED = [
    ['four of five', [w(...RA), w(...CS), w(...AF), w(...BD), h('Pond', 'Complete')], LINE(' for 4 jobs')],
    ['five jobs over four names: the jobs counted', [w(...OV), w(...OV), w(...SM), w(...PO), w(...RA), h(...CS)], LINE(' for 5 jobs')],
  ];
  check('  (control) and four names or more by the count of jobs: "for 4 jobs" of five, "for 5 jobs" over four names',
    () => lineMisses(COUNTED).length === 0, () => lineMisses(COUNTED).join(' | '));
  // A completed job filed with Set years whose entries in hand are all dated
  // after its year: but for those still to come it would count them there.
  // Said "until they are", the line promised it for a job with no entry in
  // hand, or one with an entry in or before the year, which rules the year
  // out whatever comes; and the entries to come can rule it out too.
  const LATE_SAID = [
    ['every job waiting, a completed one filed under 2023 among them: that job named, with its year', [w(...RA), w(...KO), w(...CS)], LINE('', KO_LATE)],
    ['  it alone waiting', [h(...RA), w(...KO), h(...CS)], LINE(' for Kensington Oval', KO_LATE)],
    ['  an entry whose date cannot be read beside its 2026 one, passed over', [h(...RA), w('Kensington Oval', 'Complete', '2023', ['TBD', '2026-03-10'])],
     LINE(' for Kensington Oval', KO_LATE)],
    ['  its entry the day after its year', [h(...RA), w('Kensington Oval', 'Complete', '2023', ['2024-01-01'])], LINE(' for Kensington Oval', KO_LATE)],
    ['two filed and waiting, one substantially complete: by count', [w(...KO), w('Pond', 'Substantially Complete', '2024', ['2025-05-01']), h(...RA)],
     LINE(' for Kensington Oval and Pond', ', and 2 jobs filed with Set years count their entries on their own dates for now')],
  ];
  check('  and a completed job among them filed under a year with Set years, whose entries in hand are all dated after that year, counts its entries on their own dates "for now": named with its year where it is one, counted where they are several',
    () => lineMisses(LATE_SAID).length === 0, () => lineMisses(LATE_SAID).slice(0, 3).join(' | '));
  const LATE_NOT = [
    ['no entry in hand', [h(...RA), w('Kensington Oval', 'Complete', '2023', [])], LINE(' for Kensington Oval')],
    ['  only one whose date cannot be read', [h(...RA), w('Kensington Oval', 'Complete', '2023', ['TBD'])], LINE(' for Kensington Oval')],
    ['an entry in its year beside one after it', [h(...RA), w('Kensington Oval', 'Complete', '2023', ['2023-06-01', '2026-03-10'])], LINE(' for Kensington Oval')],
    ['  on its December 31', [h(...RA), w('Kensington Oval', 'Complete', '2023', ['2026-03-10', '2023-12-31'])], LINE(' for Kensington Oval')],
    ['  before its year', [h(...RA), w('Kensington Oval', 'Complete', '2023', ['2021-04-01'])], LINE(' for Kensington Oval')],
    ['two filed, one of them with an entry in its year: the other named alone', [w(...KO), w('Pond', 'Complete', '2024', ['2024-05-01', '2025-05-01']), h(...RA)],
     LINE(' for Kensington Oval and Pond', KO_LATE)],
  ];
  check('  but not a filed job with no dated entry in hand, nor one with an entry in or before its year — December 31 included — which rules the year out whatever comes',
    () => lineMisses(LATE_NOT).length === 0, () => lineMisses(LATE_NOT).slice(0, 3).join(' | '));
  const LATE_NONE = [
    ['a job filed under a year that is not completed: nothing of it', [w('Live Filed', 'In Progress', '2024', ['2026-01-05']), h(...RA)], LINE(' for Live Filed')],
    ['a filed job in hand: nothing of it', [h(...KO), w(...CS)], LINE(' for California Sod')],
    ['a year that is not four digits: nothing of it', [w('Short Year', 'Complete', '23', ['2026-01-05']), h(...RA)], LINE(' for Short Year')],
  ];
  check('  (control) and nothing for a filed job not completed, one in hand, or a year not of four digits',
    () => lineMisses(LATE_NONE).length === 0, () => lineMisses(LATE_NONE).join(' | '));
  // The one filed job, named where another job still waiting shares its
  // name, told neither apart: the line names them "Kensington Oval (2
  // jobs)", and "Kensington Oval, filed under 2023" could be either. It is
  // "a job filed under 2023" there.
  const KO_SHARED = ', and a job filed under 2023 with Set years counts its entries on their own dates for now';
  const LATE_SHARED = [
    ['another job waiting is named Kensington Oval, in progress', [w(...KO), w('Kensington Oval', 'In Progress'), h(...RA)],
     LINE(' for Kensington Oval (2 jobs)', KO_SHARED)],
    ['  every job waiting, the other completed and filed under none', [w(...KO), w('Kensington Oval', 'Complete', undefined, ['2025-06-01'])],
     LINE('', KO_SHARED)],
    ['  the other filed under 2024 with an entry in that year, so not one to count apart', [w(...KO), w('Kensington Oval', 'Complete', '2024', ['2024-05-01']), h(...RA)],
     LINE(' for Kensington Oval (2 jobs)', KO_SHARED)],
  ];
  check('  where another job still waiting shares the one filed job\'s name, the line says "a job filed under 2023 with Set years counts its entries … for now", not "Kensington Oval, filed under 2023, …", which told neither apart',
    () => lineMisses(LATE_SHARED).length === 0, () => lineMisses(LATE_SHARED).join(' | '));
  const LATE_OWN = [
    ['its name its own among the jobs waiting', [w(...KO), w(...CS), h(...RA)], LINE(' for California Sod and Kensington Oval', KO_LATE)],
    ['  shared only with a job in hand, which the line does not name', [w(...KO), h('Kensington Oval', 'In Progress'), w(...CS)],
     LINE(' for California Sod and Kensington Oval', KO_LATE)],
  ];
  check('  (control) and names it, with its year, where its name is its own among the jobs waiting — shared only with a job in hand, it is still named',
    () => lineMisses(LATE_OWN).length === 0, () => lineMisses(LATE_OWN).join(' | '));
  // Where it is drawn, by its source.
  const homeOfLine = () => extractFunction(SRC, 'renderHomeTab');
  const LOAD_NOTE_CSS = '    .stage-load-note { padding: 0.55rem 1.25rem; font-size: 0.72rem; color: var(--text); background: var(--surface);\n'
    + '      border: 1px solid var(--border); border-left: 3px solid var(--yellow); border-radius: 6px; }';
  const LINE_PLACES = [
    ['first in the stack in the tab\'s draw', () => homeOfLine().includes('    <div class="stage-stack">${loadNoteHTML()}${STAGES.map(stageCardHTML).join(\'\')}${costCardHTML()}${invoiceCardHTML()}\n')],
    ['first in a change of period\'s (_homePeriodRedraw)', () => /\n    stack\.innerHTML = loadNoteHTML\(\) \+ STAGES\.map\(stageCardHTML\)\.join\(''\) \+ costCardHTML\(\) \+ invoiceCardHTML\(\);\n/.test(homeOfLine())],
    ['its style', () => SRC.includes(LOAD_NOTE_CSS)],
  ];
  check('  (control) by its source: the line is the first thing in the stack, in the tab\'s draw (<div class="stage-stack">${loadNoteHTML()}…) as in a change of period\'s (_homePeriodRedraw); it has its own style (.stage-load-note, a yellow left border)',
    () => LINE_PLACES.every(([, ok]) => ok()),
    () => `not so: ${LINE_PLACES.filter(([, ok]) => !ok()).map(([what]) => what).join('; ')}`);
  // One rule for which jobs could not be loaded, read by the line, Cost
  // Booked's note and empty state, and the Activity Log: loadLeft. The flags
  // are read nowhere else in renderHomeTab but for the line's "Daily
  // entries" and the Activity Log's own words.
  const codeOf = text => text.split('\n').filter(l => !/^\s*\/\//.test(l)).join('\n');
  const LEFT_SRC = [
    ['loadLeft: the jobs not in hand while the backfill or the 90-day read has failed',
     () => homeOfLine().includes('  const loadLeft = () => ((_drBackfillFailed || _drRecentFailed) ? projectsList.filter(p => !_drHistoryIn(p)) : []);\n')],
    ['the line reads it', () => /\n  const loadNoteHTML = \(\) => \{\n    const left = loadLeft\(\);\n    if \(!left\.length\) return '';\n/.test(homeOfLine())],
    ['Cost Booked\'s note points to the line first, by it, and reads neither flag',
     () => /\n  const costNotes = \(\) => \{\n    const cv = costView, notes = \[\];\n(?:    \/\/[^\n]*\n)*    if \(loadLeft\(\)\.length\) notes\.push\('Daily entries that could not be loaded yet are left out: the line over the cards says which\.'\);\n/.test(homeOfLine())
       && costNotesSrc() !== '' && !/_drBackfillFailed|_drRecentFailed/.test(codeOf(costNotesSrc()))],
    ['the flags read nowhere else', () => (codeOf(homeOfLine()).match(/_drBackfillFailed/g) || []).length === 1
       && (codeOf(homeOfLine()).match(/_drRecentFailed/g) || []).length === 3
       // the fifth: Invoiced vs Cost's note, pointing to the line as Cost Booked's does
       && (codeOf(homeOfLine()).match(/\bloadLeft\(\)/g) || []).length === 5],
  ];
  check('  by its source: which jobs could not be loaded is one rule, loadLeft — the jobs not in hand while the backfill or the 90-day read has failed — read by the line, Cost Booked\'s note (its pointer first; neither flag read there) and empty state, and the Activity Log; the flags read nowhere else in renderHomeTab but for the line\'s "Daily entries" and the Activity Log\'s words',
    () => LEFT_SRC.every(([, ok]) => ok()),
    () => `not so: ${LEFT_SRC.filter(([, ok]) => !ok()).map(([what]) => what).join('; ')}`);

  // "Includes N entries dated after today": the page gives its own today.
  console.log('\n[Cost Booked: the entries dated after today]');
  const AHEAD_JOBS = COSTED_DAY_FIRST.concat(LATE);
  const ahead = (period, today = '2026-03-31', jobs = AHEAD_JOBS) => P._homeCostView(jobs, period, r => r.amt, today).ahead;
  // COSTED's $4,360 in six entries after March 31 2026, and LATE's $725 in
  // five: the jobs counted by their Projected Completion count theirs on
  // their dates, ahead of today like any other; the jobs filed under a year
  // with Set years count none.
  const AHEAD = [[ALL, [5085, 11]], [whole('2026'), [5025, 10]], [partOf('2026', 'Q2'), [1325, 7]], [partOf('2026', '10'), [700, 1]],
                 [whole('2027'), [60, 1]], [whole('2025'), [0, 0]]];
  check('with today, ahead is the entries a period counts that are dated after it: every year, a year, a quarter, a month, those of jobs whose every entry comes after their Projected Completion among them',
    () => AHEAD.every(([p, want]) => same(ahead(p), tallyOf(want))),
    () => AHEAD.map(([p]) => `${nameOf(p)}: ${JSON.stringify(ahead(p))}`).join(', '));
  check('  not one dated today: Cost Awarded\'s of March 31 is in Q1 2026 and not ahead of that day, as it is of the day before',
    () => same(ahead(partOf('2026', 'Q1')), NONE) && cost(partOf('2026', 'Q1')).rows['2026-03'].aw === 250
      && same(ahead(partOf('2026', 'Q1'), '2026-03-30'), { cost: 250, entries: 1 }),
    () => JSON.stringify([ahead(partOf('2026', 'Q1')), ahead(partOf('2026', 'Q1'), '2026-03-30')]));
  check('  nor one whose month cannot be read: 25/3/2026, counted in 2026 under "month not set", is ahead of no day, its "2026-25" after "2026-12-31" included',
    () => same(ahead(whole('2026'), '2026-12-31'), NONE) && same(ahead(ALL, '2026-12-31'), { cost: 60, entries: 1 }),
    () => JSON.stringify([ahead(whole('2026'), '2026-12-31'), ahead(ALL, '2026-12-31')]));
  check('  nor one on a job filed under an earlier year with Set years: Filed 2023\'s and Filed 2024\'s $2,300 dated in 2026 is ahead of New Year\'s Day nowhere, every year or in 2026, nor in the year they count in, while the rest of LATE\'s 2026 entries are, on their dates',
    () => same(ahead(ALL, '2026-01-01', LATE), { cost: 2115, entries: 9 }) && same(ahead(whole('2026'), '2026-01-01', LATE), { cost: 2115, entries: 9 })
      && same(ahead(whole('2023'), '2020-01-01', LATE), NONE) && same(ahead(whole('2024'), '2020-01-01', LATE), NONE),
    () => JSON.stringify([ahead(ALL, '2026-01-01', LATE), ahead(whole('2026'), '2026-01-01', LATE), ahead(whole('2023'), '2020-01-01', LATE)]));
  check('  and with no today given, nothing is ahead',
    () => same(P._homeCostView(AHEAD_JOBS, ALL, r => r.amt).ahead, NONE) && same(P._homeCostView(AHEAD_JOBS, whole('2026'), r => r.amt).ahead, NONE),
    () => JSON.stringify(P._homeCostView(AHEAD_JOBS, ALL, r => r.amt).ahead));

  // A job's whole on Cost Booked, every year, is the cost its Actual Cost on
  // the stage cards adds up. Added row by row it came to another sum where
  // the cents do not add alike in every order, and the two cards rounded it to
  // different dollars.
  console.log('\n[Cost Booked: a job\'s whole is its Actual Cost]');
  const STAGED_COST = inHand(PERIODED.concat(FLOAT, LATE_STAGED));
  const SC = aggregateStages(file, STAGED_COST);
  const scView = period => P._homeCostView(STAGED_COST, period, r => r.cost || 0);
  const scRecords = STAGE_KEYS.flatMap(k => SC.stageTotals[k].list);
  const wholeOf = id => scView(ALL).totals.list.find(j => j.id === id);
  check('(control) the totals are the rows added up, to the cent, where costs carry cents',
    () => [ALL, whole('2024'), whole('2025'), whole('2026'), partOf('2026', 'Q1')].every(p => {
      const v = scView(p), rows = Object.values(v.rows), recs = rows.flatMap(c => c.list);
      return ['entries', ...COST_SUMS].every(f => near(rows.reduce((s, c) => s + c[f], 0), v.totals[f]))
        && v.totals.jobs === new Set(recs.map(j => j.id)).size
        && v.totals.list.every(j => near(recs.filter(x => x.id === j.id).reduce((s, x) => s + x.cost, 0), j.cost));
    }),
    () => costText(scView(ALL).totals));
  check('every job\'s whole, every year, is exactly its Actual Cost on the stage cards, added entry by entry as that is: Float Live\'s $1,000.29 + $28.11 + $0.10 too',
    () => scRecords.length > 0 && scRecords.some(r => r.id === 'fl1') && scRecords.every(r => wholeOf(r.id) && wholeOf(r.id).cost === r.actual),
    () => scRecords.filter(r => !wholeOf(r.id) || wholeOf(r.id).cost !== r.actual)
      .map(r => `${r.name}: ${wholeOf(r.id) ? wholeOf(r.id).cost : 'no record'} vs ${r.actual}`).join(', '));
  check('  so the two cards round it alike: Float Live is $1,028 on Cost Booked, as its Actual Cost is',
    () => !!SC.money0 && SC.money0(wholeOf('fl1').cost) === '$1,028' && SC.money0(scRecords.find(r => r.id === 'fl1').actual) === '$1,028',
    () => `${wholeOf('fl1').cost} reads ${SC.money0 && SC.money0(wholeOf('fl1').cost)}`);
  check('  (control) and a job filed under 2024 with Set years is whole in 2024 as on the Completed card, its entry with no date among them: Staged Filed 2024\'s whole there is its Actual Cost',
    () => {
      const r = scRecords.find(x => x.id === 'ls1'), there = scView(whole('2024')).totals.list.find(j => j.id === 'ls1');
      return !!r && !!there && there.cost === r.actual && there.entries === 3 && SC.stageYears.done['2024']?.list.some(j => j.id === 'ls1')
        && sameMap(costWhere(scView(whole('2024')), 'ls1'), { '2024-?': r.actual });
    },
    () => JSON.stringify([scView(whole('2024')).totals.list.find(j => j.id === 'ls1'), scRecords.find(x => x.id === 'ls1')?.actual]));
}

// The gate on a job's older rows (_drHistoryIn), where the page sets it, read
// from `SRC`, the page's text; `P`, its lifted helpers (periodHelpers). Run
// for Turf and Paving in the loop above, and for Kiewit, whose row loader is
// theirs, below.
function historyMarkChecks(file, SRC, P) {
  // The gate on a job's older rows (_drHistoryIn), where the page sets it.
  // The row loader and drGetEvery are run further down (they await); here,
  // the reload and the boot that feed it, and where it is marked.
  console.log('\n[the jobs waiting for their rows older than 90 days: who marks them, and when]');
  check('a job made on the page — by hand or by an import — has no older rows to wait for: _drHistoryIn holds a job nothing marked in hand',
    () => P._drHistoryIn({ id: 'new', dailyRows: [] }) === true && P._drHistoryIn({ id: 'imported', dailyRows: [{ date: '2023-05-01' }] }) === true,
    () => JSON.stringify(P._drHistoryIn({ id: 'new', dailyRows: [] })));
  const count = (re, text = SRC) => (text.match(re) || []).length;
  // A job's own Reload in Daily Tracking (reloadDailyRows) reads every row it
  // has; where the server says there are no more (no hasMore), that read is
  // its history, and the job need not wait on the division's backfill for it.
  // Where it is the last job waiting, nothing is missing: the flags a failed
  // backfill left set go with it.
  const LANDS_ON_RELOAD = /\n(\s*)const rows = Array\.isArray\(body && body\.rows\) \? body\.rows : null;\n(?:\1\/\/[^\n]*\n)*\1if \(rows && !body\.hasMore && _drHistoryWaiting\.has\(p\)\) \{\n\1  _drHistoryWaiting\.delete\(p\); _drHistoryLanded\.add\(p\);\n(?:\1  \/\/[^\n]*\n)*\1  if \(!projectsList\.some\(q => _drHistoryWaiting\.has\(q\)\)\) \{ _drBackfillFailed = false; _drRecentFailed = false; \}\n\1\}\n/;
  // As round 6 had it: the landing alone, the flags left as they were.
  const LANDS_ONLY = /\n(\s*)if \(rows && !body\.hasMore && _drHistoryWaiting\.has\(p\)\) \{ _drHistoryWaiting\.delete\(p\); _drHistoryLanded\.add\(p\); \}\n/;
  const reloadSrc = () => extractFunction(SRC, 'reloadDailyRows');
  // The row loader marks the jobs it reads as it starts, before its 90-day
  // read: a reload's jobs come with none of their rows (the contract split by
  // year, review of 2026-12-02), and that read's answer takes the mark off a
  // job it finds whole, as the job it replaces had it.
  check('  the page marks jobs waiting in two places alone — the row loader, for the jobs it reads, as it starts, and the boot, for this browser\'s copy — and takes them out, into _drHistoryLanded, in three alone: the backfill, the row loader\'s 90-day read for a job a reload brings back whole within those days, and a job\'s own Reload in Daily Tracking that read all its rows (reloadDailyRows: an array of rows, no hasMore), right where it reads them, clearing there _drBackfillFailed and _drRecentFailed once no job in projectsList still waits',
    () => count(/_drHistoryWaiting\.add\(/g) === 2 && count(/_drHistoryWaiting\.add\(/g, extractFunction(SRC, '_loadAndMigrateDailyRows')) === 1
      && /const replaced = \(opts && opts\.replaced\) \|\| null;\n(?:\s*\/\/[^\n]*\n)*\s*projectsList\.forEach\(p => \{ if \(!_drHistoryLanded\.has\(p\)\) _drHistoryWaiting\.add\(p\); \}\);/.test(extractFunction(SRC, '_loadAndMigrateDailyRows'))
      && count(/_drHistoryWaiting\.delete\(/g) === 3 && count(/_drHistoryWaiting\.delete\(/g, extractFunction(SRC, '_loadAndMigrateDailyRows')) === 2
      && /_drHistoryLanded\.add\(p\);\n\s*_drHistoryWaiting\.delete\(p\);\n\s*return false;/.test(extractFunction(SRC, '_loadAndMigrateDailyRows'))
      && /waiting\.forEach\(p => \{ _drHistoryWaiting\.delete\(p\); _drHistoryLanded\.add\(p\); \}\);/.test(extractFunction(SRC, '_loadAndMigrateDailyRows'))
      && count(/_drHistoryWaiting\.delete\(/g, reloadSrc()) === 1 && LANDS_ON_RELOAD.test(reloadSrc())
      && count(/_drHistoryLanded\.add\(/g) === 3 && count(/_drHistoryLanded\.add\(/g, reloadSrc()) === 1,
    () => `${count(/_drHistoryWaiting\.add\(/g)} marks, ${count(/_drHistoryWaiting\.delete\(/g)} unmarks, ${count(/_drHistoryLanded\.add\(/g)} landings; `
      + `reloadDailyRows ${LANDS_ON_RELOAD.test(reloadSrc()) ? 'lands the job where it reads its rows, clearing both flags once none waits'
        : LANDS_ONLY.test(reloadSrc()) ? 'lands the job where it reads its rows, but clears no flag there' : 'does not land the job where it reads its rows'}`);
  const bootBlock = () => {
    const i = SRC.indexOf('  // ── Instant render from localStorage cache'), end = '\n  } catch {}', j = i < 0 ? -1 : SRC.indexOf(end, i);
    if (j < 0) throw new Error('no boot draw from this browser\'s copy');
    return SRC.slice(i, j + end.length);
  };
  // Read from storage, the copy carries no mark of a job's rows read whole
  // (_drFullLoaded, the PO syncs'): saved with the job record by an older
  // page, the mark came back before anything was read, and the PO syncs
  // skipped their read of the job's rows, building a stand-in under a row
  // older than 90 days.
  const BOOT_MARKS = /\n\s*projectsList = cached;\n\s*projectsList\.forEach\(p => \{ if \(!Array\.isArray\(p\.dailyRows\)\) p\.dailyRows = \[\]; delete p\._drFullLoaded; \}\);\n(?:\s*\/\/[^\n]*\n)*\s*projectsList\.forEach\(p => _drHistoryWaiting\.add\(p\)\);\n\s*if \(!perm\.visibleTabs \|\| perm\.visibleTabs\.has\('home'\)\) renderHomeTab\(\);/;
  const BOOT_WAITS = /\n\s*projectsList = cached;\n\s*projectsList\.forEach\(p => \{ if \(!Array\.isArray\(p\.dailyRows\)\) p\.dailyRows = \[\];[^\n]*\}\);\n(?:\s*\/\/[^\n]*\n)*\s*projectsList\.forEach\(p => _drHistoryWaiting\.add\(p\)\);\n\s*if \(!perm\.visibleTabs \|\| perm\.visibleTabs\.has\('home'\)\) renderHomeTab\(\);/;
  check('  boot marks this browser\'s copy of the jobs waiting before it draws them, and takes the mark of a job\'s rows read whole off them (delete p._drFullLoaded): none of their rows is in hand, old or new',
    () => BOOT_MARKS.test(bootBlock()),
    () => (BOOT_WAITS.test(bootBlock()) ? 'boot marks the copy waiting, but leaves _drFullLoaded on its jobs' : bootBlock().slice(0, 600)));
  // The boot's draw from that copy, run: whether its jobs are in hand as the
  // tab is drawn, and how many carry the mark of their rows read whole.
  const bootDraw = (cached = [{ id: 'A' }, { id: 'B', dailyRows: [{ date: '2026-11-02' }] }]) => {
    const log = [];
    new Function('localStorage', 'PROJECTS_KEY', 'perm', 'log', `
      let projectsList = [];
      const _drHistoryWaiting = new WeakSet(), _drHistoryLanded = new WeakSet(), _drHistoryJobs = new WeakSet();
      ${extractFunction(SRC, '_drHistoryIn')}
      const renderHomeTab = () => log.push('drawn, ' + projectsList.filter(p => _drHistoryIn(p)).length + ' of ' + projectsList.length + ' in hand'
        + (projectsList.some(p => p._drFullLoaded) ? ', ' + projectsList.filter(p => p._drFullLoaded).length + ' marked read whole' : ''));
      ${bootBlock()}`)({ getItem: () => JSON.stringify(cached) }, 'jobs', { visibleTabs: null }, log);
    return log.join(', ');
  };
  check('  (control) drawn from that copy, none of its jobs is in hand: a job filed under a year with Set years keeps its entries on their dates until the rows are read',
    () => bootDraw() === 'drawn, 0 of 2 in hand', bootDraw);
  const MARKED_COPY = [{ id: 'A', _drFullLoaded: true }, { id: 'B', dailyRows: [{ date: '2026-11-02' }], _drFullLoaded: true }, { id: 'C' }];
  check('  drawn from a copy an older page saved with the mark of their rows read whole (_drFullLoaded), boot draws none of its jobs so marked',
    () => bootDraw(MARKED_COPY) === 'drawn, 0 of 3 in hand', () => bootDraw(MARKED_COPY));
  // The mark is this page's own state, never the job record's: the record
  // saved (_projBlob, to the server and this browser alike) leaves it out,
  // as it does the rows, and every place a job list is read from storage
  // takes it off — loadProjects' server read (results), the legacy list
  // (saved), the rescued blobs (rescued) and boot's copy (cached) — as does
  // each job loadProjects' recovery passes push: the legacy list's, the
  // orphan rows' and the missing blobs'.
  const projBlobRun = () => {
    const job = { id: 'j1', 'project-name': 'Oval', 'home-year': '2023', dailyRows: [{ id: 'r1' }], _drFullLoaded: true };
    const blob = new Function(`${extractFunction(SRC, '_projBlob')}\n    return _projBlob;`)()(job);
    return `${Object.keys(blob).sort().join(', ')}; the job ${job._drFullLoaded === true && job.dailyRows.length === 1 ? 'as it was' : 'changed'}`;
  };
  check('_projBlob, the job record saved to the server and to this browser, leaves out the rows and the mark of the job\'s rows read whole (_drFullLoaded), the rest kept and the job in hand as it was',
    () => projBlobRun() === 'home-year, id, project-name; the job as it was', projBlobRun);
  const LIST_READS = ['results', 'saved', 'rescued', 'cached'];
  const listReadOf = v => new RegExp(`\\n(\\s*)projectsList = ${v};\\n(?:\\1[^\\n]*\\n)?\\1projectsList\\.forEach\\(p => \\{ if \\(!Array\\.isArray\\(p\\.dailyRows\\)\\) p\\.dailyRows = \\[\\]; delete p\\._drFullLoaded; \\}\\);\\n`);
  const PUSHED = /\n([ \t]*)if \(!Array\.isArray\(p\.dailyRows\)\) p\.dailyRows = \[\];\n\1delete p\._drFullLoaded;[^\n]*\n\1projectsList\.push\(p\);\n/g;
  const loadPoints = () => {
    const lp = extractFunction(SRC, 'loadProjects');
    return { reads: LIST_READS.filter(v => !listReadOf(v).test(v === 'cached' ? bootBlock() : lp)),
             pushes: (lp.match(/projectsList\.push\(p\);/g) || []).length, cleared: (lp.match(PUSHED) || []).length,
             bare: (SRC.match(/projectsList\.forEach\(p => \{ if \(!Array\.isArray\(p\.dailyRows\)\) p\.dailyRows = \[\]; \}\);/g) || []).length };
  };
  check('  and every place a job list is read from storage takes the mark off each job (delete p._drFullLoaded) — loadProjects\' server read, the legacy list and the rescued blobs, and boot\'s copy — as does each job loadProjects\' recovery passes push: the legacy list\'s, the orphan rows\', the missing blobs\'',
    () => { const r = loadPoints(); return r.reads.length === 0 && r.pushes === 3 && r.cleared === 3 && r.bare === 0; },
    () => { const r = loadPoints(); return `the mark left on: ${r.reads.join(', ') || 'none of the reads'}; ${r.cleared} of ${r.pushes} recovery pushes take it off; ${r.bare} list reads leave it`; });
  const reloadLines = () => extractFunction(SRC, 'loadProjects').split('\n').filter(l => /_replaced/.test(l)).map(l => l.trim());
  check('  a reload (loadProjects) keeps the jobs it replaces, by id, before it takes the new ones, and hands them to the row loader ({ replaced: _replaced })',
    () => {
      const lp = extractFunction(SRC, 'loadProjects');
      const i = lp.indexOf('const _replaced = new Map(projectsList.map(p => [p.id, p]));'), j = lp.indexOf('projectsList = results;');
      return i >= 0 && j > i && /const _replaced = new Map\(projectsList\.map\(p => \[p\.id, p\]\)\);\n\s*projectsList = results;/.test(lp)
        && lp.indexOf('await _loadAndMigrateDailyRows({ replaced: _replaced });') > j && same(reloadLines(), [
          'const _replaced = new Map(projectsList.map(p => [p.id, p]));', 'await _loadAndMigrateDailyRows({ replaced: _replaced });']);
    },
    () => JSON.stringify(reloadLines()));
}

// Turf and Paving carry this code by copy: a fix made on one page alone would
// have the two draw different figures for the same jobs.
console.log('\n══════════ the period code, Turf and Paving alike ══════════');
const pageSrc = f => fs.readFileSync(path.resolve(__dirname, '..', f), 'utf8');
// The helpers, the gate on a job's older rows among them (its two sets and
// _drHistoryIn), the reader of every page of the rows (drGetEvery), the
// delivery rule, and the redraws for new data, the write around the pickers
// among them, and Set years' panel; _retryLoadProjects is left out, as Turf's
// also reads the schedules' completion (each page's form is checked above).
const PERIOD_EXTRA_FNS = ['_homePartPickerHTML', 'setHomePeriod', '_homePickerFocused', '_homeWriteAround', '_homeRedrawData',
                          '_redrawJobFigures', '_stageTipAfterRender', 'drGetEvery', '_homeYearsRender'];
const periodCode = src => ({
  ...Object.fromEntries(PERIOD_CONSTS.map(n => [n, extractConst(src, n)])),
  ...Object.fromEntries([...COST_DEPS, ...PERIOD_FNS, ...PERIOD_EXTRA_FNS].map(n => [n, extractFunction(src, n)])),
});
// And the code around them, by the text it starts and ends with (null: to
// the end of the function), or by its lines: in renderHomeTab the stages
// added up (where Paving reads projectContract(p)), the cards, their notes
// and breakdowns with Cost Booked's — its Projected Completion note named
// apart — and the picker kept and the tab's write; the gate's declarations;
// the row loader from its 90-day read, its marking and its backfill; the
// reload's _replaced lines; the boot's draw of this browser's copy.
const PAGE_SPANS = [
  ['the stages added up', 'renderHomeTab', '  const homeStageOf = _homeStageOf;', '  const allDaily'],
  ['the cards, their notes and breakdowns', 'renderHomeTab', '  // ── Jobs by stage & year: markup ──', '  // ── Status bar widths ──'],
  ['Cost Booked\'s Projected Completion note', 'renderHomeTab', '    // Completed jobs whose every entry is dated after their Projected', '    const out = cv.undatedOut;'],
  ['the picker kept and the tab\'s write', 'renderHomeTab', '  // A period picker in use (_homePickerFocused) stays where it stands', null],
  ['the gate\'s declarations', null, '// The jobs whose daily rows older than 90 days are still to come', 'function _drHistoryIn(p) {'],
  ['the row loader from its 90-day read: the jobs marked waiting, and the backfill', '_loadAndMigrateDailyRows', '  // Step 2 — load recent rows first', null],
  ['the reload\'s _replaced lines', src => {
    const ls = extractFunction(src, 'loadProjects').split('\n').filter(l => /_replaced/.test(l));
    if (ls.length !== 2) throw new Error(`the reload's _replaced lines not found (${ls.length})`);
    return ls.join('\n');
  }],
  ['the boot\'s draw of this browser\'s copy, marked waiting', null, '  // ── Instant render from localStorage cache', '\n  } catch {}'],
];
const CONTRACT_LINE = /const projContract = [^\n]*\n/;
const pageSpan = (src, [what, fn, from, to]) => {
  if (typeof fn === 'function') return fn(src);
  const code = fn ? extractFunction(src, fn) : src;
  const i = code.indexOf(from), j = i < 0 ? -1 : to === null ? code.length : code.indexOf(to, i);
  if (j < 0) throw new Error(`${what} not found`);
  return code.slice(i, j).replace(CONTRACT_LINE, '');
};
// From the period's heading comment to the next section's.
const periodBlock = src => {
  const from = src.indexOf('/* ── Jobs by stage & year: the period');
  const to   = src.indexOf('/* ── Jobs by stage & year: how a figure was compiled');
  if (from < 0 || to < from) throw new Error('the period block not found');
  return src.slice(from, to);
};
const PERIOD_KEY = /const HOME_PERIOD_KEY = '([^']*)';/;
check('every period helper is word for word the same on both pages: the month rule, Cost Booked and what they read (the delivery rule, _homeDeliveryRow, among them), the gate on a job\'s older rows (_drHistoryWaiting, _drHistoryLanded, _drHistoryIn), drGetEvery, _homeAllAfter, _homeAfterFinish, the redraws for new data (_homeWriteAround among them) and Set years\' panel', () => {
  const [a, b] = STAGE_FILES.map(f => periodCode(pageSrc(f)));
  return Object.keys(a).every(n => a[n] === b[n]);
}, () => {
  const [a, b] = STAGE_FILES.map(f => periodCode(pageSrc(f)));
  return `differ: ${Object.keys(a).filter(n => a[n] !== b[n]).join(', ')}`;
});
check('  and so are renderHomeTab\'s stages, cards, notes — Cost Booked\'s Projected Completion note among them — breakdowns, the picker kept and the tab\'s write, the gate\'s declarations, the row loader\'s marking and backfill, the reload\'s _replaced lines and the boot\'s marking of this browser\'s copy, but for the line where Paving reads projectContract(p)', () => {
  const [a, b] = STAGE_FILES.map(f => PAGE_SPANS.map(sp => pageSpan(pageSrc(f), sp)));
  return a.every((x, i) => x === b[i]);
}, () => {
  const [a, b] = STAGE_FILES.map(f => PAGE_SPANS.map(sp => pageSpan(pageSrc(f), sp)));
  return `differ: ${PAGE_SPANS.filter((sp, i) => a[i] !== b[i]).map(([what]) => what).join(', ')}`;
});
// The words the rules are told in, on both pages: the stages' tooltips, the
// breakdown's, the year picker's title, Set years' panel and Cost Booked's
// note on the jobs whose every entry is after their Projected Completion.
const NEW_WORDS = [
  ['Completed\'s month tooltip', 'A job filed under a year by hand takes the month of its Projected Completion in that year, or has none; so has a job dated by its Start Date alone'],
  ['In Progress\'s month tooltip', "monthTip: 'The month the job started: its Start Date, else its first daily entry of work — a material delivery logged ahead of the crew is passed over"],
  ['  and on, as Awarded\'s', 'A job filed under a year by hand takes the month of its Start Date in that year, or has none; so has a job dated by its Projected Completion alone '],
  ['Awarded\'s month tooltip', 'A job filed under a year by hand takes the month of its Start Date in that year, or has none; so has a job dated by its Projected Completion alone — an entry logged ahead of the start'],
  ['In Progress\'s year tooltip', "yearTip: 'The year the job started: its Start Date, else its Projected Completion, else its first daily entry of work"],
  ['the jobs breakdown\'s', 'with the rest of ${period.year}\'s, those with no month, in the "month not set" row'],
  ['the year picker\'s title', 'title="Narrow the stages to the jobs whose date falls in this period, with the cost and invoices dated in it, and Cost Booked to the entries dated in it, except a completed job filed under an earlier year with Set years whose every entry is dated after that year: its entries count in that year"'],
  ['Set years\' intro', 'and it keeps\n      the month of its own date — a completed job\'s Projected Completion, another\'s Start Date — where that falls in the year.\n      A completed job filed under a year that every one of its daily entries is dated after — history keyed in late —\n      counts them in that year, with the job on Completed and with no month on Cost Booked'],
  ['Cost Booked\'s note\'s last words', 'if the entries are warranty or punch-list visits, they already count where they belong.'],
];
check('  (control) and both carry the words the rules are told in: the stages\' month and year tooltips, the breakdown\'s, the year picker\'s title, Set years\' intro and the last words of Cost Booked\'s note on a job whose every entry is after its Projected Completion',
  () => STAGE_FILES.every(f => NEW_WORDS.every(([, w]) => pageSrc(f).includes(w))),
  () => STAGE_FILES.map(f => `${f}: ${NEW_WORDS.filter(([, w]) => !pageSrc(f).includes(w)).map(([what]) => what.trim()).join(', ') || 'all'}`).join('; '));
// Round 6's words, on both pages, as far as round 7 kept them: it moved the
// note on the older entries not loaded over the cards (loadNoteHTML), named
// a shared name once (cbAway), the one job of a kind in the remedy, and gave
// the note's Set years its bulk year — each of them in round 7's lists below.
const ROUND6_WORDS = [
  ['In Progress\'s month tooltip: a job dated by its Projected Completion alone, its first daily entry of work in another year', 'so has a job dated by its Projected Completion alone whose first daily entry of work'],
  ['  "is not in that year"', ' is not in that year, and one with a month that cannot be read'],
  ['Set years\' intro: an entry added later to a job filed so', 'counts them in that year, with the job on Completed and with no month on Cost Booked, and so any entry added to it later'],
  ['"the year … is filed under"', "the ${o.years.length === 1 ? 'year' : 'years'} ${who} ${o.jobs === 1 ? 'is' : 'are'} filed under with Set years"],
  ['the Projected Completion note on one job of a kind', 'dated in a later ${unit} than its ${pc(k.js[0].date)}: every entry on that completed job is dated after ${after}.'],
  ['  on several', 'completed jobs dated in a later ${unit} than their Projected Completion, every entry on each dated after ${after}: ${named(k.js)}.'],
  ['  "after the year it finished" for the kind Set years can file', "const after = k.kind === 0 ? 'the year it finished' : 'it';"],
  ['the remedy where none can be filed', "If that is history keyed in late, ${one ? 'its' : 'their'} entries need the dates the work was done"],
];
check('  (control) and both carry what round 7 kept of round 6\'s words: In Progress\'s month tooltip on a first entry of work in another year, Set years\' intro on an entry added later, "the year … is filed under", the Projected Completion note in two kinds and the remedy where none can be filed',
  () => STAGE_FILES.every(f => ROUND6_WORDS.every(([, w]) => pageSrc(f).includes(w))),
  () => STAGE_FILES.map(f => `${f}: ${ROUND6_WORDS.filter(([, w]) => !pageSrc(f).includes(w)).map(([what]) => what.trim()).join('; ') || 'all'}`).join(' | '));
// Round 6's blocks that the lists above do not hold, word for word on both
// pages: the rest of its code is in the helpers and spans compared above
// (_homeJobYear, HOME_OWN_DATES, _homeCostView, _homeYearsRender, the cards,
// their notes and breakdowns with syncYearOptions, and the row loader from
// its 90-day read on).
const between = (src, what, from, to) => {
  const i = src.indexOf(from), j = i < 0 ? -1 : src.indexOf(to, i);
  if (j < 0) throw new Error(`${what} not found`);
  return src.slice(i, j + to.length);
};
const blockOf = (f, get) => { try { return get(pageSrc(f)); } catch (e) { return null; } };
const ROUND6_BLOCKS = [
  ['_homeJobYear\'s comment, on In Progress\'s first daily entry of work', src => between(src, 'its comment', '/* The year a job counts under in the Home tab', 'function _homeJobYear(p, stage) {')],
  ['the backfill\'s tries again: their delays, and whose they are (_DR_BACKFILL_RETRY_MS, _drBackfillGen, _drBackfillFailed)',
   src => between(src, 'their declarations', 'function _drHistoryIn(p) {', 'let _drBackfillFailed = false;\n')],
  ['a job\'s own Reload: its history in hand, as far as its landing', src => between(extractFunction(src, 'reloadDailyRows'), 'its landing',
    '      // Every row the job has, read whole: its history is in hand, and the', '_drHistoryWaiting.delete(p); _drHistoryLanded.add(p);')],
  ['_homeCostView\'s comment: ids, names, the order', src => between(src, 'its comment', '/** Cost booked by entry date:', 'function _homeCostView(projects, period, rowCost, today) {')],
  ['the year options held for a list to close: _homeYearOptsLater and what it keeps', src => between(src, 'its declarations',
    '// The year picker\'s options, held back while its list is open, are written', 'function _homeYearOptsLater() {') + extractFunction(src, '_homeYearOptsLater')],
  ['the note\'s Set years: its style', src => between(src, 'its style', '    .stage-note-link {', 'cursor: pointer; }\n')],
];
check('  (control) and both carry round 6\'s blocks word for word: _homeJobYear\'s comment, the backfill\'s tries again, a job\'s own Reload landing it, _homeCostView\'s comment, the year options held for a list to close (_homeYearOptsLater), the note\'s Set years\' style',
  () => { const [a, b] = STAGE_FILES.map(f => ROUND6_BLOCKS.map(([, get]) => blockOf(f, get))); return a.every((x, i) => x !== null && x === b[i]); },
  () => {
    const [a, b] = STAGE_FILES.map(f => ROUND6_BLOCKS.map(([, get]) => blockOf(f, get)));
    const missing = ROUND6_BLOCKS.filter((x, i) => a[i] === null || b[i] === null).map(([what]) => what);
    const differ = ROUND6_BLOCKS.filter((x, i) => a[i] !== null && b[i] !== null && a[i] !== b[i]).map(([what]) => what);
    return `missing: ${missing.join('; ') || 'none'}; differ: ${differ.join('; ') || 'none'}`;
  });
// Round 7's words, on both pages, as far as round 8 kept them: In Progress's
// tooltips on a job with nothing but deliveries, Set years' intro on an entry
// added later, the line over the cards, a name shared on the entries left
// out, the one job named beside those Set years can file, and drGetAll's
// failed. Round 8 said "for now" where the line said "until they are", named
// the one job Set years can file only where its name is its own, and gave the
// note's Set years no year for several: those are in round 8's lists below.
const ROUND7_WORDS = [
  ['In Progress\'s month tooltip: a job with nothing but deliveries goes by its first entry', 'a material delivery logged ahead of the crew is passed over, unless the job has nothing else yet.'],
  ['  and one dated by its Projected Completion alone', 'whose first daily entry of work (with none yet, its first daily entry) is not in that year'],
  ['In Progress\'s year tooltip', "yearTip: 'The year the job started: its Start Date, else its Projected Completion, else its first daily entry of work (with none yet, its first daily entry) — unless a year is set for it with Set years.',"],
  ['Set years\' intro: an entry added later counts in the year if dated after it, and one in or before it puts them all back',
   'counts them in that year, with the job on Completed and with no month on Cost Booked, and so any entry added to it later that is dated after\n      that year, a warranty visit too; one dated in or before that year puts them all back on their own dates.'],
  ['the line over the cards', "${_drRecentFailed ? 'Daily entries' : 'Daily entries more than 90 days old'} could not be loaded from the server yet${whose}, `\n      + `so the costs and margins here leave them out${late}; the page keeps trying.</div>`"],
  ['the jobs named on the entries a period leaves out: a name shared once, with how many', "_cbEsc(n) + (k > 1 ? ` (${k} jobs)` : '')"],
  ['  three, and "N more" jobs', 'andList(ns.length > 3 ? [...ns.slice(0, 3), `${[...by.values()].slice(3).reduce((s, k) => s + k, 0)} more`] : ns)'],
  ['the remedy: the one job beside those Set years can file, named', '`; on ${_cbEsc(rest[0].name)}, the entries need the dates the work was done`'],
  ['drGetAll: a read that fails, for a paginated caller', 'return opts ? { rows: [], hasMore: false, failed: true } : [];'],
];
check('  (control) and both carry what round 8 kept of round 7\'s words: In Progress\'s tooltips on a job with nothing but deliveries, Set years\' intro on an entry added later, the line over the cards, a shared name on the entries left out, the one job named beside those Set years can file, drGetAll\'s failed',
  () => STAGE_FILES.every(f => ROUND7_WORDS.every(([, w]) => pageSrc(f).includes(w))),
  () => STAGE_FILES.map(f => `${f}: ${ROUND7_WORDS.filter(([, w]) => !pageSrc(f).includes(w)).map(([what]) => what.trim()).join('; ') || 'all'}`).join(' | '));
// Round 7's blocks (fix7.py), word for word on both pages, each with the
// comment that gives its reason, as far as round 8 kept their bounds: several
// also lie in the spans compared above, and are named here so that one a
// span stops holding is still held. Round 8 set _drRecentFailed otherwise as
// a read starts, gave Cost Booked's note its pointer to the line, and the
// remedy "the other": those are among round 8's blocks below.
const loaderOf = src => extractFunction(src, '_loadAndMigrateDailyRows');
const homeOf = src => extractFunction(src, 'renderHomeTab');
const ROUND7_BLOCKS = [
  // drGetAll asks for its rows in another order on each page; its comment
  // and its answers to a read that fails are the same.
  ['drGetAll\'s comment: failed, for a paginated caller', src => between(src, 'it', ' *  @returns {{ rows: Array, hasMore: boolean, failed?: true }}', 'async function drGetAll(opts) {')],
  ['  its answers to a 401 and to an answer that is not OK', src => between(extractFunction(src, 'drGetAll'), 'they',
    '    if (r.status === 401) { logout(); return opts ? { rows: [], hasMore: false, failed: true } : []; }', '    const data = await r.json();\n')],
  ['  and to a request that fails', src => between(extractFunction(src, 'drGetAll'), 'it', '  } catch (err) {',
    "    return opts ? { rows: [], hasMore: false, failed: true } : [];\n  }\n}")],
  ['the flags\' declarations, _drRecentFailed among them', src => between(src, 'they', 'function _drHistoryIn(p) {', 'let _drRecentFailed = false;\n')],
  ['the row loader: a 90-day read that failed (recentFailed)', src => between(loaderOf(src), 'it',
    '  // A read that failed is not one that found no rows:', '  const recentFailed = Boolean(dbRows && dbRows.failed);\n')],
  ['  no job carried in hand from it', src => between(loaderOf(src), 'the carry',
    '  // reload\'s backfill had answered. Not when this read failed:', '!recentFailed && _drHistoryIn(was) && !dbRows.hasMore && (was.dailyRows || []).every(inWindow)) {\n')],
  ['  the full read merged whatever its length; both flags cleared by the try that works', src => between(loaderOf(src), 'the backfill',
    '  const backfill = async () => {', 'if (gen === _drBackfillGen) { _drBackfillFailed = false; _drRecentFailed = false; }\n')],
  ['  a try again with no job left waiting clearing both', src => between(loaderOf(src), 'the try again',
    '  const retry = i => setTimeout(async () => {', '{ _drBackfillFailed = false; _drRecentFailed = false; return; }\n')],
  ['a job\'s own Reload landing the last job waiting, clearing both', src => between(extractFunction(src, 'reloadDailyRows'), 'its landing',
    '      // Every row the job has, read whole:', '_drRecentFailed = false; }\n      }\n')],
  ['the line over the cards (loadNoteHTML) and its comment', src => between(homeOf(src), 'it',
    '  // While a failed read of the daily rows is tried again (_drBackfillFailed):', '; the page keeps trying.</div>`;\n  };\n')],
  ['  first in the stack, in the tab\'s draw', src => between(homeOf(src), 'it', '    <div class="stage-stack">${loadNoteHTML()}', '${costCardHTML()}${invoiceCardHTML()}\n')],
  ['  and in a change of period\'s', src => between(homeOf(src), 'it', '    stack.innerHTML = loadNoteHTML()', ' + costCardHTML() + invoiceCardHTML();\n')],
  ['  its style', src => between(src, 'it', '    .stage-load-note {', 'border-radius: 6px; }\n')],
  ['cbAway: a shared name once, with how many', src => between(homeOf(src), 'it', '  // A name two jobs share is listed once, with how many:', ' more`] : ns);\n')],
  ['In Progress\'s month and year tooltips', src => between(homeOf(src), 'them',
    'passed over, unless the job has nothing else yet.', "(with none yet, its first daily entry) — unless a year is set for it with Set years.',\n")],
  ['openHomeYears and its bulk year, its comment with it', src => between(src, 'it', '// `bulk`: the year "Move ticked jobs to" starts on.',
    'bulkYear: bulk === undefined ? null : bulk };') + extractFunction(src, 'openHomeYears')],
  ['Set years\' intro', src => between(extractFunction(src, '_homeYearsRender'), 'it',
    'counts them in that year, with the job on Completed and with no month on Cost Booked, and so any entry added to it later that is dated after', 'puts them all back on their own dates.\n')],
];
check('  (control) and both carry round 7\'s blocks word for word, as far as round 8 kept them: drGetAll\'s failed, the flags\' declarations, the row loader\'s failed 90-day read, its carry, its merge and its tries again, a job\'s own Reload clearing the flags, the line over the cards with its place and style, cbAway, In Progress\'s tooltips, openHomeYears\' bulk year, Set years\' intro',
  () => { const [a, b] = STAGE_FILES.map(f => ROUND7_BLOCKS.map(([, get]) => blockOf(f, get))); return a.every((x, i) => x !== null && x === b[i]); },
  () => {
    const [a, b] = STAGE_FILES.map(f => ROUND7_BLOCKS.map(([, get]) => blockOf(f, get)));
    const missing = ROUND7_BLOCKS.filter((x, i) => a[i] === null || b[i] === null).map(([what]) => what.trim());
    const differ = ROUND7_BLOCKS.filter((x, i) => a[i] !== null && b[i] !== null && a[i] !== b[i]).map(([what]) => what.trim());
    return `missing: ${missing.join('; ') || 'none'}; differ: ${differ.join('; ') || 'none'}`;
  });
// Round 8's words (fix8.py), on both pages, as far as round 9 kept them: the
// line's names grouped and sorted and its "for now" for a filed job whose
// entries in hand are all after its year; Cost Booked's pointer to the line
// and its empty state; the remedy naming a job only where its name is its
// own; Set years with no year for several and Move waiting for one; the PO
// line sync building no stand-in for a row not read. Round 9 gave the
// Activity Log "those more than 90 days old", Set years' status hy.same.size
// and the PO syncs hasMore: those are in round 9's lists below.
const ROUND8_WORDS = [
  ['the line: the names sorted', "left.map(p => p['project-name'] || 'Untitled Project').sort((a, b) => a.localeCompare(b))"],
  ['  a name two jobs share once, with how many; up to three names, else the jobs counted',
   "by.size <= 3 ? ` for ${andList([...by].map(([n, k]) => _cbEsc(n) + (k > 1 ? ` (${k} jobs)` : '')))}` : ` for ${left.length} jobs`"],
  ['  a filed job whose entries in hand are all dated after its year', "&& _homeAllAfter(p, p['home-year'] + '-12-31'));"],
  ['  on one filed job, "for now"', ', and ${nm(filed[0])}, filed under ${filed[0][\'home-year\']} with Set years, counts its entries on their own dates for now'],
  ['  on several', ', and ${filed.length} jobs filed with Set years count their entries on their own dates for now'],
  ['loadLeft: the jobs not in hand while either read failed', 'const loadLeft = () => ((_drBackfillFailed || _drRecentFailed) ? projectsList.filter(p => !_drHistoryIn(p)) : []);'],
  ['Cost Booked\'s note pointing to the line', "if (loadLeft().length) notes.push('Daily entries that could not be loaded yet are left out: the line over the cards says which.');"],
  ['  its every-year empty state', "(loadLeft().length ? 'No daily entries loaded yet.' : 'No daily entries yet.')"],
  ['the remedy: a job alone in its name', 'const alone = j => !jobs.some(x => x.name === j.name && String(x.id) !== String(j.id));'],
  ['  the one Set years can file, named where alone', ': filed.size === 1 && alone(file[0]) ? `${_cbEsc(file[0].name)} under ${file[0].date.slice(0, 4)}, the year it finished,`'],
  ['  the one beside them sharing a name: "the other"', ": '; on the other, the entries need the dates the work was done'}`;"],
  ['the note\'s Set years for several years: no year', `onclick="openHomeYears('done','\${years.size === 1 ? [...years][0] : '*'}','\${years.size === 1 ? [...years][0] : '?'}')">Set years</button>`],
  ['Set years\' "Choose a year…"', `(sel === '?' ? '<option value="?" selected disabled>Choose a year…</option>' : '')`],
  ['  Move waiting for a year', `<button type="button" id="home-years-move" class="btn btn-green"\${n && bulk !== '?' ? '' : ' disabled'} onclick="_homeYearsBulk()">Move</button>`],
  ['the PO line sync: no stand-in built for a row not read', '      if (!r && !read) return;'],
];
check('  (control) and both carry what round 9 kept of round 8\'s words: the line\'s names sorted and grouped and its "for now"; Cost Booked\'s pointer to the line and its empty state; the remedy naming a job only where its name is its own; Set years\' "Choose a year…" and Move waiting for it; the PO line sync building no stand-in for a row not read',
  () => STAGE_FILES.every(f => ROUND8_WORDS.every(([, w]) => pageSrc(f).includes(w))),
  () => STAGE_FILES.map(f => `${f}: ${ROUND8_WORDS.filter(([, w]) => !pageSrc(f).includes(w)).map(([what]) => what.trim()).join('; ') || 'all'}`).join(' | '));
// Round 8's blocks (fix8.py), word for word on both pages, each with the
// comment that gives its reason, as far as round 9 kept their bounds. Round
// 9 rewrote the cards kept where they stand (renderHomeTab's keep): that is
// among round 9's blocks below. Since b7302ba's follow-up (2026-12-01)
// _homeScrollKeep only scrolls, and the mark of the page's own scroll is
// _homeScrollMark's (its blocks follow round 9's); _homeScrollKeep is taken
// to the end of its body, and the scroll listener from its first line.
const ROUND8_BLOCKS = [
  ['_drRecentIn, the jobs a read of their last 90 days has served', src => between(src, 'it', '// The jobs a read of the last 90 days has served.', 'const _drRecentIn = new WeakSet();\n')],
  ['  the flags\' comment on _drRecentFailed', src => between(src, 'it', '// line over the Home cards says so). _drRecentFailed:', 'and $0 costs.\n')],
  ['  the row loader adding to it the jobs a 90-day read that worked served', src => between(loaderOf(src), 'it',
    '  _distributeRows(recentRows);\n  if (!recentFailed)', 'projectsList.forEach(p => _drRecentIn.add(p));\n')],
  ['  _drRecentFailed set only where a job waiting has no such read behind it', src => between(loaderOf(src), 'it',
    '  const gen = ++_drBackfillGen;\n', '_drRecentFailed = recentFailed && waiting.some(p => !_drRecentIn.has(p));\n')],
  ['loadLeft and Cost Booked\'s pointer to the line', src => between(homeOf(src), 'them',
    '  // The jobs whose entries could not all be loaded, while the page knows it:', 'the line over the cards says which.\');\n')],
  ['  Cost Booked\'s every-year empty state', src => between(homeOf(src), 'it',
    '${t.jobs === 0 ? `<div class="stage-empty">${!byMonth ? (loadLeft().length', "'No daily entries yet.')")],
  ['the line: loadLeft, the names grouped and sorted, the filed job whose entries in hand are all after its year', src => between(homeOf(src), 'it',
    '    const left = loadLeft();', 'own dates for now`;\n')],
  ['the Activity Log\'s empty state', src => between(homeOf(src), 'it', '    ${recent.length === 0\n', '\n    }\n')],
  ['_homeScrollKeep and its comment', src => between(src, 'it', '/* Scrolls the page by `by` px to keep what is on screen where it stood', '\n}\n')],
  ['  the scroll listener letting the page\'s own scroll pass', src => between(src, 'it',
    "  document.addEventListener('scroll', e => {\n", '      if (own) return;\n    }\n')],
  ['the note\'s Set years with no year for several, and the remedy naming a job only where its name is its own', src => between(homeOf(src), 'them',
    "      const setYears = !perm.canEdit ? 'Set years'", "              : '; on the other, the entries need the dates the work was done'}`;\n")],
  ['openHomeYears\' comment on no year', src => between(src, 'it', '// `bulk`: the year "Move ticked jobs to" starts on.', 'said "moved — saved".\n')],
  ['Set years\' "Choose a year…"', src => between(extractFunction(src, '_homeYearsRender'), 'it', "  const yearOpts = sel => (sel === '?'", ".join('');\n")],
  ['  its list and Move', src => between(extractFunction(src, '_homeYearsRender'), 'them',
    '      <select id="home-years-bulk-year" onchange="_homeYearsBulkPick(this)">', '>Move</button>\n')],
  ['  its status', src => between(extractFunction(src, '_homeYearsRender'), 'it', '  if (status) status.textContent = [', ".filter(Boolean).join('; ');\n")],
  ['_homeYearsSet, leaving a job set so as it was', src => extractFunction(src, '_homeYearsSet')],
  ['_homeYearsBulkPick and its comment', src => between(src, 'its comment', '// The year to move to, picked:', 'function _homeYearsBulkPick(sel) {')
    + extractFunction(src, '_homeYearsBulkPick')],
  ['_homeYearsBulk, moving nothing on no year', src => extractFunction(src, '_homeYearsBulk')],
  ['_homeYearsFilter, starting the status afresh', src => extractFunction(src, '_homeYearsFilter')],
  ['_syncPOHeaderToLines: a failed read not taken for the job\'s history', src => between(extractFunction(src, '_syncPOHeaderToLines'), 'it',
    "        // Not on a read that failed (drGetAll's `failed`)", 'proj._drFullLoaded = true;\n')],
  ['_syncPOLineToRow: no stand-in for a row a failed read could not bring', src => between(extractFunction(src, '_syncPOLineToRow'), 'it',
    "      // A read that failed is not the job's whole history:", '      if (!r && !read) return;\n')],
];
check('  (control) and both carry round 8\'s blocks word for word, as far as round 9 kept them: _drRecentIn and the loader\'s use of it, loadLeft and Cost Booked\'s pointer and empty state, the line\'s names and "for now", the Activity Log\'s empty state, _homeScrollKeep and the scroll listener, the note\'s Set years and remedy, Set years\' "Choose a year…", Move, status, _homeYearsSet, _homeYearsBulkPick, _homeYearsBulk and _homeYearsFilter, the PO syncs',
  () => { const [a, b] = STAGE_FILES.map(f => ROUND8_BLOCKS.map(([, get]) => blockOf(f, get))); return a.every((x, i) => x !== null && x === b[i]); },
  () => {
    const [a, b] = STAGE_FILES.map(f => ROUND8_BLOCKS.map(([, get]) => blockOf(f, get)));
    const missing = ROUND8_BLOCKS.filter((x, i) => a[i] === null || b[i] === null).map(([what]) => what.trim());
    const differ = ROUND8_BLOCKS.filter((x, i) => a[i] !== null && b[i] !== null && a[i] !== b[i]).map(([what]) => what.trim());
    return `missing: ${missing.join('; ') || 'none'}; differ: ${differ.join('; ') || 'none'}`;
  });
// Round 9's words (fix9.py), on both pages: the card the reader is on kept
// against what the reader can see; the deadlines carried across the write;
// Set years' hy.same over the span of the jobs moved; the Activity Log's
// "those more than 90 days old"; the line's "a job filed under" for a name a
// job waiting shares; the mark of a job's rows read whole (_drFullLoaded)
// left out of the job record saved and taken off a list read from storage;
// and the PO syncs taking no read that stopped at a page for a job's history.
const ROUND9_WORDS = [
  // Since 2026-12-01 (later) where it stands is read on the screen, less how
  // far down the window the screen is (vo), before the write and after it.
  ['the keep: the top of what the reader can see', "  const vo = window.visualViewport ? window.visualViewport.offsetTop : 0;\n  const seen = Math.max(0, vo, ...[...document.querySelectorAll('header, .tab-bar')].map(b => b.getBoundingClientRect().bottom));"],
  ['  the card held: the first whose bottom is below it, else the last by its bottom', "  let held = cards.findIndex(c => c.getBoundingClientRect().bottom > seen), edge = 'top';\n  if (held < 0) { held = cards.length - 1; edge = 'bottom'; }"],
  // Since 2026-12-01 within the card the first part the reader can see is
  // held (_homeKeepParts), the card's edge where the card drawn anew has none.
  ['  the window scrolled by that edge\'s change', '                  : Math.round(now.getBoundingClientRect()[k.edge] - vo - k.at);'],
  ['the deadlines as last drawn', "  const dlPosts  = (document.getElementById('deadline-posts') || {}).innerHTML\n    || '<div class=\"home-empty\" style=\"font-size:0.78rem\">Loading…</div>';"],
  ['  drawn in their place', '        <div id="deadline-posts">${dlPosts}</div>'],
  ['Set years: hy.same a Set from the panel\'s opening', 'checked: new Set(), moved: new Set(), same: new Set(), bulkYear: bulk === undefined ? null : bulk };'],
  ['  a job set so counted once, and never one moved', "if (String(p['home-year'] || '') === y) { if (!hy.moved.has(k)) hy.same.add(k); return; }"],
  ['  a job moved taken out of it', '    hy.moved.add(k);\n    hy.same.delete(k);'],
  ['  its status', "hy.same.size ? `${hy.same.size} job${hy.same.size === 1 ? ' was' : 's were'} set so already — not moved` : ''].filter(Boolean).join('; ');"],
  ['  cleared with the filters', '  hy.checked.clear();\n  hy.same.clear();'],
  ['the Activity Log\'s: "they", or "those more than 90 days old"', "(loadLeft().length ? `<div class=\"home-empty\">No daily entries loaded yet: ${_drRecentFailed ? 'they' : 'those more than 90 days old'} could not be read from the server, and the page keeps trying.</div>`"],
  ['the line: a name a job waiting shares', "const shared = p => left.some(q => q !== p && (q['project-name'] || 'Untitled Project') === (p['project-name'] || 'Untitled Project'));"],
  ['  "a job filed under"', ": filed.length === 1 && shared(filed[0]) ? `, and a job filed under ${filed[0]['home-year']} with Set years counts its entries on their own dates for now`"],
  ['_projBlob leaving out the mark of a job\'s rows read whole', 'const { dailyRows: _dr, _drFullLoaded: _full, ...blob } = p;'],
  ['  a list read from storage taking it off', 'projectsList.forEach(p => { if (!Array.isArray(p.dailyRows)) p.dailyRows = []; delete p._drFullLoaded; });'],
  ['  as does each job a recovery pass pushes', 'delete p._drFullLoaded;   // read from storage: none of its rows is read here yet'],
  ['the PO syncs: a read that failed or stopped at a page not taken for the job\'s history', 'if (!(answer && (answer.failed || answer.hasMore))) proj._drFullLoaded = true;'],
  ['  the line sync\'s', 'read = !(answer && (answer.failed || answer.hasMore));'],
];
check('  and both carry round 9\'s words: the card the reader is on kept against the top of what the reader can see; the deadlines carried across the write; Set years\' hy.same over the span of the jobs moved; the Activity Log\'s "those more than 90 days old"; the line\'s "a job filed under"; _drFullLoaded left out of the job record and taken off a list read from storage; the PO syncs taking no read that stopped at a page for a job\'s history',
  () => STAGE_FILES.every(f => ROUND9_WORDS.every(([, w]) => pageSrc(f).includes(w))),
  () => STAGE_FILES.map(f => `${f}: ${ROUND9_WORDS.filter(([, w]) => !pageSrc(f).includes(w)).map(([what]) => what.trim()).join('; ') || 'all'}`).join(' | '));
// Round 9's blocks (fix9.py's Home parts, and the job record saved), word for
// word on both pages, each with the comment that gives its reason.
const ROUND9_BLOCKS = [
  ['the card the reader is on kept where it stands: seen, the card held, the window scrolled by its change', src => between(src, 'it',
    '/* Scrolled past the top of the stage cards, the card the reader is on stays', '  if (by) _homeScrollKeep(by);\n}\n')],
  ['the deadlines as last drawn, read before the write', src => between(homeOf(src), 'them',
    '  // The deadlines as last drawn, kept until loadDeadlines answers:', "Loading…</div>';\n")],
  ['  drawn in their place', src => between(homeOf(src), 'it', '        <div id="deadline-posts">', '</div>\n')],
  ['Set years\' state: hy.same a Set from the panel\'s opening', src => between(extractFunction(src, 'openHomeYears'), 'it',
    '  _homeYears = {', 'bulkYear: bulk === undefined ? null : bulk };')],
  ['  _homeYearsSet counting it over the span of the jobs moved, never one of them', src => between(extractFunction(src, '_homeYearsSet'), 'it',
    '  // A job already set so is left as it was:', '    hy.same.delete(k);\n  });\n')],
  ['  its status', src => between(extractFunction(src, '_homeYearsRender'), 'it', '  if (status) status.textContent = [', ".filter(Boolean).join('; ');\n")],
  ['  _homeYearsFilter clearing it', src => extractFunction(src, '_homeYearsFilter')],
  ['the Activity Log\'s empty state', src => between(homeOf(src), 'it', '    ${recent.length === 0\n', '\n    }\n')],
  ['the line: the one filed job named only where no job waiting shares its name', src => between(homeOf(src), 'it',
    '    const shared = p => left.some(', 'own dates for now`;\n')],
  ['_projBlob and its comment', src => extractFunction(src, '_projBlob')],
  ['loadProjects\' list reads and recovery pushes taking the mark off', src => {
    const ls = extractFunction(src, 'loadProjects').split('\n').filter(l => /_drFullLoaded/.test(l));
    if (ls.length !== 6) throw new Error(`loadProjects' lines on _drFullLoaded not found (${ls.length})`);
    return ls.join('\n');
  }],
];
check('  and both carry round 9\'s blocks word for word: the card the reader is on kept where it stands, the deadlines as last drawn and their place, Set years\' hy.same (openHomeYears, _homeYearsSet, the status, _homeYearsFilter), the Activity Log\'s empty state, the line\'s one filed job, _projBlob, loadProjects\' list reads and recovery pushes',
  () => { const [a, b] = STAGE_FILES.map(f => ROUND9_BLOCKS.map(([, get]) => blockOf(f, get))); return a.every((x, i) => x !== null && x === b[i]); },
  () => {
    const [a, b] = STAGE_FILES.map(f => ROUND9_BLOCKS.map(([, get]) => blockOf(f, get)));
    const missing = ROUND9_BLOCKS.filter((x, i) => a[i] === null || b[i] === null).map(([what]) => what.trim());
    const differ = ROUND9_BLOCKS.filter((x, i) => a[i] !== null && b[i] !== null && a[i] !== b[i]).map(([what]) => what.trim());
    return `missing: ${missing.join('; ') || 'none'}; differ: ${differ.join('; ') || 'none'}`;
  });
// b7302ba's follow-up (2026-12-01), word for word on both pages: wherever a
// draw moved the window — the keep, or the browser pulling it up to the foot
// of a page drawn shorter — marked as the page's own scroll once the keep
// has run (_homeScrollMark, with the comment that gives its reason),
// against the window's scroll renderHomeTab reads before the draw.
const SCROLL_MARK_BLOCKS = [
  ['_homeScrollMark and its comment', src => between(src, 'it', '/* A breakdown pinned open stays through a draw of the Home tab: the scroll',
    '  if (window.scrollY !== y) _homeScrolledTo = window.scrollY;\n}\n')],
  ['  renderHomeTab\'s read of the window\'s scroll before the draw, with its comment', src => between(homeOf(src), 'it',
    "  // Read before the phone's project cards above the tab are drawn anew: their", '  const keepAt = _homeKeepRead(), scrollWas = window.scrollY;\n')],
  ['  and its mark once the keep has run', src => between(homeOf(src), 'it', '  _homeKeepApply(keepAt);\n', '  _homeScrollMark(scrollWas);\n')],
  ['  the scroll listener\'s comment naming it', src => between(src, 'it', "  document.addEventListener('scroll', e => {\n",
    "    // The page's own scroll, as a draw moved the window (_homeScrollMark).\n")],
];
check('  and both carry the mark of the page\'s own scroll word for word: _homeScrollMark and its comment, renderHomeTab\'s read of the window\'s scroll before the draw and its mark once the keep has run, the scroll listener\'s comment',
  () => { const [a, b] = STAGE_FILES.map(f => SCROLL_MARK_BLOCKS.map(([, get]) => blockOf(f, get))); return a.every((x, i) => x !== null && x === b[i]); },
  () => {
    const [a, b] = STAGE_FILES.map(f => SCROLL_MARK_BLOCKS.map(([, get]) => blockOf(f, get)));
    const missing = SCROLL_MARK_BLOCKS.filter((x, i) => a[i] === null || b[i] === null).map(([what]) => what.trim());
    const differ = SCROLL_MARK_BLOCKS.filter((x, i) => a[i] !== null && b[i] !== null && a[i] !== b[i]).map(([what]) => what.trim());
    return `missing: ${missing.join('; ') || 'none'}; differ: ${differ.join('; ') || 'none'}`;
  });
check('  and so is the whole block, the stored choice it starts from included, but for the key it is kept under', () => {
  const [a, b] = STAGE_FILES.map(f => periodBlock(pageSrc(f)));
  return PERIOD_KEY.test(a) && PERIOD_KEY.test(b) && a.includes('let _homePeriod = ')
    && a.replace(PERIOD_KEY, '') === b.replace(PERIOD_KEY, '');
});
check('  which is each page\'s own: fct_home_period_turf on Turf, fct_home_period_paving on Paving',
  () => PERIOD_KEY.exec(periodBlock(pageSrc('tracker.html')))[1] === 'fct_home_period_turf'
    && PERIOD_KEY.exec(periodBlock(pageSrc('paving.html')))[1] === 'fct_home_period_paving');

// Kiewit opens on the eight-figure strip, with no stage cards, but its
// figures — Actual Spend, Variance, Projected Profit, GP Earned — its job
// cards and its reports are added up from the same daily rows, and it reads
// them as Turf and Paving do: the last 90 days at once, then every page of
// the rest (drGetEvery), each job waiting for them (_drHistoryWaiting) until
// they land, and a backfill that fails tried again (_drBackfillFailed), with
// a line over the strip while one has failed. Its backfill read one page
// with drGetAll(): past 10,000 rows the jobs after that page never had their
// older rows, while every job was marked as having them all (_drFullLoaded,
// which the PO syncs trust), and a read that failed was taken for no older
// rows and never tried again, nothing on the page saying so.
const KIEWIT = 'kiewit-pinetree.html';
console.log(`\n══════════ ${KIEWIT} — its daily rows, read as Turf's and Paving's are ══════════`);
{
  const SRC = pageSrc(KIEWIT);
  let P;
  try { P = periodHelpers(KIEWIT); } catch (e) { P = unlifted(e.message); }
  historyMarkChecks(KIEWIT, SRC, P);

  console.log('\n[the row loader and what feeds it, word for word Turf\'s and Paving\'s]');
  // The key each page keeps its jobs under is its own: fct_project_ on Turf,
  // fct_paving_project_ on Paving, fct_kiewit_project_ on Kiewit.
  const JOB_KEY = /fct_(?:paving_|kiewit_)?project_/g;
  const LOADER_SPANS = PAGE_SPANS.filter(([what]) => /gate's declarations|row loader|_replaced|boot's draw/.test(what));
  const loaderParts = f => {
    const s = pageSrc(f), out = {};
    const take = (what, get) => { try { out[what] = get().replace(JOB_KEY, 'fct_<division>project_'); } catch (e) { out[what] = `missing: ${e.message}`; } };
    take('_loadAndMigrateDailyRows', () => declaredFunction(s, '_loadAndMigrateDailyRows'));
    take('drGetEvery', () => declaredFunction(s, 'drGetEvery'));
    take('_drHistoryIn', () => extractFunction(s, '_drHistoryIn'));
    take('_DR_BACKFILL_RETRY_MS', () => extractConst(s, '_DR_BACKFILL_RETRY_MS'));
    LOADER_SPANS.forEach(sp => take(sp[0], () => pageSpan(s, sp)));
    return out;
  };
  const loaderDiffers = () => {
    const [t, p, k] = FILES.map(loaderParts);
    return Object.keys(t).filter(n => k[n] !== t[n] || k[n] !== p[n] || /^missing: /.test(k[n]));
  };
  check('Kiewit\'s row loader (_loadAndMigrateDailyRows), drGetEvery, _drHistoryIn and its tries again (_DR_BACKFILL_RETRY_MS) are word for word Turf\'s and Paving\'s but for the key each page keeps its jobs under, and so are the gate\'s declarations, the reload\'s _replaced lines and the boot\'s marking of this browser\'s copy',
    () => loaderDiffers().length === 0,
    () => `differ: ${loaderDiffers().join(', ')}`);

  // The line over the strip (loadNoteHTML), renderHomeTab's own, over a
  // projectsList of jobs given as [name, waiting], with _drBackfillFailed
  // (`failed`) and _drRecentFailed (`recent`): the same words as the line
  // over Turf's and Paving's cards, less what it says of Set years, which
  // Kiewit has not.
  console.log('\n[the line over the strip while the daily entries cannot be loaded]');
  const homeSrc = () => extractFunction(SRC, 'renderHomeTab');
  const stripLine = (spec, { failed = true, recent = false } = {}) => {
    const home = homeSrc();
    const i = home.indexOf('  const loadNoteHTML = () => {'), j = i < 0 ? -1 : home.indexOf('\n  };', i);
    if (j < 0) throw new Error('renderHomeTab has no loadNoteHTML: no line over the strip');
    const waiting = new WeakSet();
    const list = spec.map(([name, waits], k) => {
      const p = { id: `kl${k}`, 'project-name': name };
      if (waits) waiting.add(p);
      return p;
    });
    return new Function('_drBackfillFailed', '_drRecentFailed', 'projectsList', '_drHistoryIn', `
      ${extractConst(SRC, '_cbEsc')}
      ${(/\n  const loadLeft = [^\n]*\n/.exec(home) || [''])[0]}
      ${home.slice(i, j + 5)}
      return loadNoteHTML();`)(failed, recent, list, p => !waiting.has(p));
  };
  const STRIP_LINE = (whose, recent = false) => `<div class="stage-load-note">${recent ? 'Daily entries' : 'Daily entries more than 90 days old'} `
    + `could not be loaded from the server yet${whose}, so the costs and margins here leave them out; the page keeps trying.</div>`;
  const stripMisses = cases => cases.filter(([, spec, want, opts]) => stripLine(spec, opts) !== want)
    .map(([what, spec, , opts]) => `${what}: ${JSON.stringify(stripLine(spec, opts))}`);
  const kw = name => [name, true], kh = name => [name, false];
  check('(control) the line over the strip is there only while a read of the rows has failed and some job still waits for its rows: none with no read failed, none with every job in hand, none with no jobs',
    () => stripMisses([
      ['no read failed', [kw('Pine Tree'), kw('Kiewit Yard')], '', { failed: false }],
      ['every job in hand, the backfill failed', [kh('Pine Tree'), kh('Kiewit Yard')], ''],
      ['  the 90-day read failed too', [kh('Pine Tree'), kh('Kiewit Yard')], '', { recent: true }],
      ['no jobs', [], ''],
    ]).length === 0,
    () => stripMisses([['no read failed', [kw('Pine Tree')], '', { failed: false }], ['every job in hand', [kh('Pine Tree')], ''], ['no jobs', [], '']]).join(' | '));
  const STRIP_CASES = [
    ['the backfill failed, every job waiting: no job named', [kw('Pine Tree'), kw('Kiewit Yard')], STRIP_LINE('')],
    ['one of three', [kh('Pine Tree'), kw('Kiewit Yard'), kh('Haul Road')], STRIP_LINE(' for Kiewit Yard')],
    ['three of four, by name, sorted', [kw('Pine Tree'), kw('Kiewit Yard'), kw('Haul Road'), kh('Shop')], STRIP_LINE(' for Haul Road, Kiewit Yard and Pine Tree')],
    ['four of five, by count', [kw('A'), kw('B'), kw('C'), kw('D'), kh('E')], STRIP_LINE(' for 4 jobs')],
    ['a name two jobs share, once with how many', [kw('Pond'), kw('Pond'), kh('Shop')], STRIP_LINE(' for Pond (2 jobs)')],
    ['a job with no name', [kw(''), kh('Shop')], STRIP_LINE(' for Untitled Project')],
    ['a name with markup, escaped', [kw('A <North> & "South" Lot'), kh('Shop')], STRIP_LINE(' for A &lt;North&gt; &amp; &quot;South&quot; Lot')],
    ['the 90-day read failed: "Daily entries", at once', [kw('Pine Tree'), kh('Kiewit Yard')], STRIP_LINE(' for Pine Tree', true), { failed: false, recent: true }],
  ];
  check('  and it says which jobs\' entries are missing from the figures, as Turf\'s and Paving\'s line does: every job, or up to three names (sorted, escaped, a shared name once with how many), else how many jobs; "Daily entries" where the read of the last 90 days failed, "Daily entries more than 90 days old" where only the backfill did',
    () => stripMisses(STRIP_CASES).length === 0, () => stripMisses(STRIP_CASES).join(' | '));
  const STRIP_AT = /\$\{tickerHTML\}\s*\$\{loadNoteHTML\(\)\}\s*<div class="home-metric-strip">/;
  check('  it is drawn over the strip, between the ticker and the figures, and styled (.stage-load-note)',
    () => STRIP_AT.test(homeSrc()) && SRC.includes('    .stage-load-note {'),
    () => `${STRIP_AT.test(homeSrc()) ? 'over the strip' : 'not over the strip'}; ${SRC.includes('    .stage-load-note {') ? 'styled' : 'not styled'}`);
  // The Activity Log's empty state, renderHomeTab's own expression, run over
  // the entries it would list (recent), _drRecentFailed and loadLeft().
  const kiewitLog = (recent, recentFailed, left) => {
    const home = homeSrc();
    const i = home.indexOf('    ${recent.length === 0\n'), j = i < 0 ? -1 : home.indexOf('\n    }\n', i);
    if (j < 0) throw new Error('renderHomeTab has no Activity Log');
    return new Function('recent', 'activityRows', '_drRecentFailed', 'loadLeft', `return \`${home.slice(i + 4, j + 6)}\`;`)(
      recent, '<entries>', recentFailed, () => left);
  };
  const LOG = {
    empty:  '<div class="home-empty">No daily entries yet. Open a project in Project Dashboard to add daily records.</div>',
    unread: '<div class="home-empty">No daily entries loaded yet: they could not be read from the server, and the page keeps trying.</div>',
    older:  '<div class="home-empty">No daily entries loaded yet: those more than 90 days old could not be read from the server, and the page keeps trying.</div>',
  };
  const ONE_WAITING = [{ id: 'kw', 'project-name': 'Pine Tree' }];
  check('  the Activity Log, with no entry to list while a job still waits, says its entries could not be read — "they" where the read of the last 90 days failed, "those more than 90 days old" where only the backfill did — not "No daily entries yet. Open a project …"; as before otherwise',
    () => kiewitLog([], true, ONE_WAITING) === LOG.unread && kiewitLog([], false, ONE_WAITING) === LOG.older
      && kiewitLog([], true, []) === LOG.empty && kiewitLog([], false, []) === LOG.empty
      && kiewitLog([{ date: '2026-11-20' }], true, ONE_WAITING) === '<div class="activity-feed"><entries></div>',
    () => JSON.stringify([kiewitLog([], true, ONE_WAITING), kiewitLog([], false, ONE_WAITING), kiewitLog([], true, [])]));
}
// What awaits — drGetEvery, the row loader, its tries again, a job's own
// Reload, and the backfill over more rows than a page holds — run with the rest.
laterChecks(KIEWIT, rowLoaderChecks(KIEWIT));
laterChecks(KIEWIT, retryChecks(KIEWIT), 'a backfill that fails, tried again');
laterChecks(KIEWIT, reloadChecks(KIEWIT), 'a job\'s own Reload in Daily Tracking: its history in hand');
laterChecks(KIEWIT, pagedChecks(KIEWIT), PAGED_ABOUT);
if (TZ_WAS === undefined) delete process.env.TZ; else process.env.TZ = TZ_WAS;

runLater().catch(e => assert('the checks that wait on the page\'s code ran to the end', false, e.message)).then(() => {
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
});
