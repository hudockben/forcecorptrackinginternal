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
 * year is when the work began (_homeJobYear's own). It stands for nothing
 * else: a completed job counted by its Start Date has no month, since its
 * last entry may be a warranty visit, a punch list or the day history was
 * keyed in, and neither has an awarded job counted by its Projected
 * Completion, whose entries are logged ahead of a start still to come. Nor
 * has a job filed under a year by hand with Set years, nor one whose date has
 * a month that is not 01-12 (a day-first entry read month-first, where a
 * month 25 once dropped the job from its year). A job's first and last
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
 * entries keep their dates, and Cost Booked names it where they count
 * (afterIn) and in the period it finished in (afterOut). Neither is decided
 * before the job's daily rows older than 90 days are in hand (_drHistoryIn):
 * until the backfill has answered, an entry dated in or before the year may
 * be on its way. A period counts the late entries it leaves out, those
 * counted in its year (lateOut) and those dated in it that count in another
 * (lateAway, and row by row awayBy, each with the years the jobs are filed
 * under and the years the entries are dated in), and the entries it holds
 * dated after today, each for its note.
 *
 * New data — the older rows landing, a poll's reload, a boot read tried
 * again, boot's last draw — reaches the tab through _homeRedrawData: with a
 * period picker in use it draws the figures alone, where they stand, so an
 * open list, the letters typed to find a year and a pinned breakdown survive,
 * and the rest of the tab once the focus leaves the pickers. A change of
 * period fired while the tab is written is nobody's choice (_homeWriting),
 * and an unsent deadline note is carried across the write. The backfill marks
 * every job's history in hand, and redraws, whether or not older rows came.
 * These run the pages' own code over stand-ins for what it calls.
 *
 * Each of these checks fails on a page without the helper it runs rather
 * than stopping the run, and each helper is lifted on its own, so a page that
 * lacks one fails only the checks that use it.
 */

const fs   = require('fs');
const path = require('path');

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

// paving.html routes every contract read through projectContract(), which
// folds in contract change orders; the other division files still inline the
// fallback chain. Pull the real helpers in where they exist so this exercises
// production code either way.
const CONTRACT_HELPERS = ['contractCOs', 'contractCOTotal', 'originalContract', 'revisedContract', 'projectContract'];
function contractHelperCode(src) {
  if (!src.includes('function projectContract(')) {
    return `function projectContract(p) { return parseFloat(p['revised-amount']) || parseFloat(p['contract-amount']) || parseFloat(p['contract-value']) || 0; }`;
  }
  return CONTRACT_HELPERS.map(n => extractFunction(src, n)).join('\n');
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
     ${extractFunction(src, '_homeDeliveryRow')}
     ${extractFunction(src, '_homeJobYear')}
     ${extractFunction(src, '_homeStageOf')}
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
    ${extractFunction(src, '_homeDeliveryRow')}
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
    const posNeg = () => '', signed = v => money0(v), marginOf = () => 0, marginSub = () => '';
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
  const MONEY_F = ['contract', 'bid', 'actual'];
  const moneyAt = v => ({ jobs: 1, contract: v, bid: v, actual: v, profit: 0, profitBase: 0, gp: 0, gpJobs: 0 });
  const moneyTiles = v => (SM ? SM.STAGES.flatMap(st => st.tiles(moneyAt(v)).filter(x => MONEY_F.includes(x.f)).map(x => [`${st.key} ${x.label}`, x.value])) : []);
  assert('the stage tables\' Contract, Bid Budget and Actual cells draw through money0: a credit of $4,000 is -$4,000, not $-4,000, and -$0.30 is $0, not $-0',
    !!SM && MONEY_F.every(k => SM.CELL[k]({ [k]: -4000 }) === '-$4,000' && SM.CELL[k]({ [k]: -0.3 }) === '$0'
      && SM.CELL[k]({ [k]: 1028.5 }) === '$1,029'),
    SM ? JSON.stringify(MONEY_F.map(k => [k, SM.CELL[k]({ [k]: -4000 }), SM.CELL[k]({ [k]: -0.3 })])) : smWhy);
  assert('  so does every stage tile of contract, bid budget or cost: Completed\'s three, In Progress\'s three, Awarded\'s backlog and bid budget',
    moneyTiles(-4000).length === 8 && moneyTiles(-4000).every(([, v]) => v === '-$4,000')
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
  done: ['Completed Jobs', 'Contract Value', 'Bid Budget', 'Actual Cost', 'Variance', 'Gross Profit'],
  ip:   ['Jobs In Progress', 'Contract Value', 'Bid Budget', 'Actual Spend', 'Variance', 'Projected Profit',
         'GP Earned to Date'],
  aw:   ['Awarded Jobs', 'Awarded Backlog', 'Bid Budget', 'Projected Profit'],
};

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
      && (stageDefs.match(/\{ f: '(jobs|contract|bid|actual|variance|profit|gp)',/g) || []).length === 17,
      `${(stageDefs.match(/\{ f: '(jobs|contract|bid|actual|variance|profit|gp)',/g) || []).length} stage tiles`);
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
    // The tab is written from homeHTML with _homeWriting set (below), then
    // the unsent deadline note put back, then the pinned breakdown found
    // again on the new markup.
    const WRITE = /\n  _homeWriting = true;\n  try \{ document\.getElementById\('home-content'\)\.innerHTML = homeHTML; \}\n  finally \{ _homeWriting = false; \}\n  DL_DRAFT\.forEach\([^\n]*\);\n  _stageTipAfterRender\(\);\n  loadDeadlines\(\);/;
    assert('  the breakdown is rebuilt on every draw, and a pinned one follows its figure once the tab is written',
      home.includes('_homeStageTipBuild = (key, full) =>') && WRITE.test(home),
      'renderHomeTab does not write homeHTML, put back the deadline note, then call _stageTipAfterRender() and loadDeadlines()');
    // Writing the tab takes the period pickers away, and a list open on one
    // commits the option it has highlighted as it goes: a change nobody
    // chose. So does writing the year picker's options anew. Each write is
    // made with _homeWriting set, which setHomePeriod ignores calls under
    // (checked on the function itself, below), and the tab is written there
    // alone.
    const yearsWrite = home.slice(home.indexOf('_homePeriodRedraw = p => {'), home.indexOf('_homeStageTipBuild = (key, full) =>'));
    assert('  the tab is written with _homeWriting set, so a period list closed by the write commits nothing, and so are the year picker\'s options written anew around a picker in use',
      (home.match(/getElementById\('home-content'\)\.innerHTML\s*=/g) || []).length === 1
      && /const homeHTML = `\n  <div class="home-wrap">/.test(home) && WRITE.test(home)
      && /_homeWriting = true;\s*\n\s*try \{ ys\.innerHTML = periodYearOptions\(\); ys\.value = p\.year; \}\s*\n\s*finally \{ _homeWriting = false; \}/.test(yearsWrite),
      `${(home.match(/getElementById\('home-content'\)\.innerHTML\s*=/g) || []).length} writes of the tab; the year options ${/_homeWriting = true;/.test(yearsWrite) ? 'are' : 'are not'} written with _homeWriting set`);
    // A redraw for new data used to wipe a deadline note being written: its
    // words, its date and the job picked for it.
    assert('  an unsent deadline note — its words, its date and its job — is read before the write and put back after it',
      /const DL_DRAFT = \['dl-input', 'dl-date', 'dl-proj'\];\n  const dlDraft  = DL_DRAFT\.map\(id => \{ const el = document\.getElementById\(id\); return el \? el\.value : ''; \}\);[\s\S]*?\n  const homeHTML = `/.test(home)
      && /\n  DL_DRAFT\.forEach\(\(id, i\) => \{ const el = document\.getElementById\(id\); if \(el && dlDraft\[i\]\) el\.value = dlDraft\[i\]; \}\);\n  _stageTipAfterRender\(\);/.test(home)
      && ['dl-input', 'dl-date', 'dl-proj'].every(id => home.includes(`id="${id}"`)),
      'renderHomeTab does not carry #dl-input, #dl-date and #dl-proj across its write');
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
// _drHistoryJobs holds the jobs whose daily rows older than 90 days are in
// hand, as the backfill adds them; lifted, a check can hand a job over or
// leave it waiting.
const PERIOD_CONSTS = ['HOME_MONTH_NAMES', '_homePeriodPart', 'HOME_OWN_DATES', '_drHistoryJobs'];
const PERIOD_FNS = ['_homePeriodMonths', '_homeMonthDate', '_homeMonthOf', '_homeNoMonthWhy', '_homePeriodRow',
                    '_homePeriodOrder', '_homePeriodLabel', '_homePeriodName', '_homePeriodView', '_homeLateYear',
                    '_homeAfterFinish', '_homeCostView'];
// What _homeCostView, _homeLateYear and _homeAfterFinish read besides: an
// entry's date, the stage a job is in now, the date its year comes from, how
// the breakdown names that date, whether a job's every dated entry falls
// after a day, and whether its older rows are in hand.
const COST_DEPS = ['projIsDone', '_dailySortDate', '_homeStageOf', '_homeDeliveryRow', '_homeJobYear', '_homeBasisText', '_homeAllAfter',
                   '_drHistoryIn'];

// A top-level const as the page writes it: from its name to the ';' that ends
// its last line.
function extractConst(src, name) {
  const start = src.indexOf(`const ${name} =`);
  if (start < 0) throw new Error(`${name} not found`);
  const end = src.slice(start).search(/;[ \t]*\r?\n/);
  if (end < 0) throw new Error(`${name} is not closed`);
  return src.slice(start, start + end + 1);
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
  for (const n of PERIOD_CONSTS) {
    try { code.push(extractConst(src, n)); } catch (e) { missing[n] = e.message; }
  }
  for (const n of [...COST_DEPS, ...PERIOD_FNS]) {
    try { code.push(extractFunction(src, n)); } catch (e) {
      missing[n] = e.message;
      code.push(`function ${n}() { throw new Error(${JSON.stringify(`not lifted: ${e.message}`)}); }`);
    }
  }
  const names = [...PERIOD_CONSTS, ...COST_DEPS, ...PERIOD_FNS].filter(n => !(n in missing));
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

// Checks whose code awaits something — the backfill awaits its read — run
// once every other check has, page by page: [file, [{ label, run, detail }]].
const LATER = [];
const laterChecks = (file, checks) => LATER.push([file, checks]);
async function runLater() {
  for (const [file, checks] of LATER) {
    console.log(`\n══════════ ${file} — the backfill of daily rows older than 90 days ══════════`);
    for (const { label, run, detail } of checks) {
      let ok = false, why, got;
      try { got = await run(); ok = Boolean(got && got.ok); } catch (e) { why = `threw: ${e.message}`; }
      if (!ok && why === undefined) why = detail(got);
      assert(label, ok, why);
    }
  }
}

// The backfill in loadProjects' row loader (_loadAndMigrateDailyRows): about
// two seconds after the jobs and their last 90 days of rows are in, it reads
// every daily row, takes in the older ones and redraws the job figures. Its
// own code, run over stand-ins: `older` is what the read answers, or an
// Error it throws; `cached`, a load of this browser's copy of the jobs;
// `loadedDuring`, the server's jobs loading while the read is out.
async function runBackfill(file, { older, cached = false, loadedDuring = false }) {
  const src  = fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');
  const from = '  _drBackfillDone = new Promise(resolve => setTimeout(async () => {';
  const i = src.indexOf(from), j = i < 0 ? -1 : src.indexOf('\n  }, 2000));', i);
  if (j < 0) throw new Error('no backfill in the page');
  const jobs = [{ id: 'a' }, { id: 'b' }], marked = new WeakSet(), calls = [];
  const env = {
    cached, recentRows: [{ id: 'r1' }], projectsList: jobs, _drHistoryJobs: marked,
    drGetAll: async () => { if (loadedDuring) env.loadNow(); if (older instanceof Error) throw older; return older; },
    _distributeRows: (rows, o) => calls.push(`took in ${rows.length} rows${o && o.merge ? ', merged' : ''}`),
    // How many jobs are marked when the figures are drawn: the draw must see them.
    _redrawJobFigures: () => calls.push(`redrew with ${jobs.filter(p => marked.has(p)).length} jobs in hand`),
    console: { warn: () => calls.push('warned') },
    resolve: () => calls.push('settled'),
  };
  await new Function('env', `
    const { cached, recentRows, projectsList, _drHistoryJobs, drGetAll, _distributeRows, _redrawJobFigures, console, resolve } = env;
    let _projectsLoaded = false;
    env.loadNow = () => { _projectsLoaded = true; };
    return (async () => {${src.slice(i + from.length, j)}
    })();`)(env);
  return { inHand: jobs.filter(p => marked.has(p)).length, full: jobs.filter(p => p._drFullLoaded).length, calls: calls.join(', ') };
}
function backfillChecks(file) {
  const is = (o, want) => ({ ok: same(o, want), o });
  const said = got => (got ? JSON.stringify(got.o) : 'no result');
  return [
    { label: 'the backfill, its read answered with no rows older than 90 days, marks every job\'s history in hand (_drHistoryJobs), then redraws the figures: a job filed under a year with Set years may count there now',
      run: async () => is(await runBackfill(file, { older: [{ id: 'r1' }] }), { inHand: 2, full: 0, calls: 'redrew with 2 jobs in hand, settled' }),
      detail: said },
    { label: '  with older rows, it takes them in, then marks every job and redraws, once',
      run: async () => is(await runBackfill(file, { older: [{ id: 'r1' }, { id: 'r0' }, { id: 'r-1' }] }),
        { inHand: 2, full: 2, calls: 'took in 3 rows, merged, redrew with 2 jobs in hand, settled' }),
      detail: said },
    { label: '  (control) a read that fails takes nothing in and marks no job: their entries keep their dates',
      run: async () => is(await runBackfill(file, { older: new Error('offline') }), { inHand: 0, full: 0, calls: 'warned, settled' }),
      detail: said },
    { label: '  a backfill of this browser\'s copy of the jobs marks and redraws them alike',
      run: async () => is(await runBackfill(file, { older: [], cached: true }), { inHand: 2, full: 0, calls: 'redrew with 2 jobs in hand, settled' }),
      detail: said },
    { label: '  (control) but takes in, marks and redraws nothing once the server\'s jobs have loaded during its read: their own backfill will',
      run: async () => {
        const none = await runBackfill(file, { older: [], cached: true, loadedDuring: true });
        const more = await runBackfill(file, { older: [{ id: 'r1' }, { id: 'r0' }], cached: true, loadedDuring: true });
        return { ok: same(none, { inHand: 0, full: 0, calls: 'settled' }) && same(more, none), o: [none, more] };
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
const BUCKET_FIELDS = ['jobs', 'contract', 'bid', 'actual', 'profit', 'profitBase', 'gp', 'gpJobs', 'subst', 'noContract'];
const COUNTS = new Set(['jobs', 'gpJobs', 'subst', 'noContract']);
const ALL = { year: '', part: '' };
const whole = year => ({ year, part: '' });
const partOf = (year, part) => ({ year, part });
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
// The same job records, each once: the order is the breakdown's to choose.
const sameJobs = (a, b) => a.length === b.length && new Set(a).size === a.length && a.every(j => b.includes(j));
// The view sums the same records in the same order as the year aggregation,
// so where it stands for a year bucket its figures must match exactly.
const sameBucket = (a, b) => !!a && !!b && BUCKET_FIELDS.every(f => a[f] === b[f]) && sameJobs(a.list, b.list);
const bucketDiff = (a, b) => (!a || !b ? `no ${a ? 'year' : 'period'} bucket`
  : BUCKET_FIELDS.filter(f => a[f] !== b[f]).map(f => `${f} ${a[f]} vs ${b[f]}`)
      .concat(sameJobs(a.list, b.list) ? [] : ['not the same jobs']).join(', ') || 'same');
// Rows added together sum in another order than the bucket did: money to the cent.
const addsUpTo = (cs, b) => BUCKET_FIELDS.every(f => {
  const sum = cs.reduce((s, c) => s + c[f], 0);
  return COUNTS.has(f) ? sum === b[f] : near(sum, b[f]);
}) && sameJobs(cs.flatMap(c => c.list), b.list);
const rowsText = rows => Object.keys(rows).sort()
  .map(k => `${k} ${rows[k].list.map(j => j.name).sort().join(' + ')}`).join('; ') || '(none)';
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
// HOME_OWN_DATES is held to them.
const OWN   = { done: ['Projected Completion', 'last daily entry'], ip: ['Start Date', 'first daily entry'],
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
  // Substantially complete by its Projected Completion of February 10, 2026,
  // every entry after it: May, June, a day-first 25/3/2026 whose month cannot
  // be read, and one with no date.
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
// Each job's record: [the year Set years counts it in, the Projected
// Completion its every entry comes after, its status now].
const LATE_RECORDS = { l1: ['2024', '', 'Complete'], l2: ['2023', '', 'Complete'], l3: ['', '2026-02-10', 'Substantially Complete'],
                       l4: ['', '2026-02-20', 'Closed'], l5: ['', '2023-09-30', 'Complete'], l6: ['', '', 'Complete'],
                       l7: ['', '', 'Complete'], l8: ['', '', 'In Progress'] };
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
// years they are filed under, the years the entries are dated in], entries
// dated in the period that count in another year. lateOut: [cost, entries,
// jobs], those of jobs filed under its year, which a quarter or a month has
// no month for. afterIn: [cost, entries, [job, its Projected Completion,
// cost], most cost first], the entries it counts on jobs whose every entry
// comes after their Projected Completion; afterOut, alike, the dated entries
// of such a job that finished in the period, left out of it. undatedOut and
// unreadOut: [cost, entries], which keep their own tallies.
const AWAY = (cost, entries, jobs, years, dated) => ({ cost, entries, jobs, years, dated });
const AFTER = (cost, entries, jobs) => ({ cost, entries, jobs: jobs.map(([name, date, c]) => ({ name, date, cost: c })) });
const NO_AWAY = AWAY(0, 0, 0, [], []), NO_AFTER = AFTER(0, 0, []);
const LATE_TOLD = [
  [ALL, { lateAway: AWAY(2800, 4, 2, ['2023', '2024'], ['2025', '2026']),
          awayBy: { '2025': AWAY(500, 1, 1, ['2024'], ['2025']), '2026': AWAY(2300, 3, 2, ['2023', '2024'], ['2026']) },
          lateOut: [0, 0, 0], afterOut: NO_AFTER, undatedOut: [0, 0], unreadOut: [0, 0],
          afterIn: AFTER(1612, 7, [['After PC 2023', '2023-09-30', 1000], ['Closed After PC', '2026-02-20', 500], ['After PC Feb', '2026-02-10', 112]]) }],
  [whole('2023'), { lateAway: NO_AWAY, awayBy: {}, lateOut: [0, 0, 0], afterIn: NO_AFTER,
                    afterOut: AFTER(1000, 2, [['After PC 2023', '2023-09-30', 1000]]), undatedOut: [5, 1], unreadOut: [0, 0] }],
  [partOf('2023', 'Q3'), { lateAway: NO_AWAY, awayBy: {}, lateOut: [2050, 3, 1], afterIn: NO_AFTER,
                           afterOut: AFTER(1000, 2, [['After PC 2023', '2023-09-30', 1000]]), undatedOut: [5, 1], unreadOut: [0, 0] }],
  [partOf('2023', '09'), { lateAway: NO_AWAY, awayBy: {}, lateOut: [2050, 3, 1], afterIn: NO_AFTER,
                           afterOut: AFTER(1000, 2, [['After PC 2023', '2023-09-30', 1000]]), undatedOut: [5, 1], unreadOut: [0, 0] }],
  [partOf('2023', 'Q1'), { lateAway: NO_AWAY, awayBy: {}, lateOut: [2050, 3, 1], afterIn: NO_AFTER, afterOut: NO_AFTER,
                           undatedOut: [5, 1], unreadOut: [0, 0] }],
  [whole('2024'), { lateAway: NO_AWAY, awayBy: {}, lateOut: [0, 0, 0], afterIn: NO_AFTER, afterOut: NO_AFTER,
                    undatedOut: [5, 1], unreadOut: [0, 0] }],
  [partOf('2024', 'Q1'), { lateAway: NO_AWAY, awayBy: {}, lateOut: [820, 3, 1], afterIn: NO_AFTER, afterOut: NO_AFTER,
                           undatedOut: [5, 1], unreadOut: [0, 0] }],
  [whole('2025'), { lateAway: AWAY(500, 1, 1, ['2024'], ['2025']), awayBy: { '2025-02': AWAY(500, 1, 1, ['2024'], ['2025']) },
                    lateOut: [0, 0, 0], afterIn: NO_AFTER, afterOut: NO_AFTER, undatedOut: [5, 1], unreadOut: [0, 0] }],
  [partOf('2025', 'Q1'), { lateAway: AWAY(500, 1, 1, ['2024'], ['2025']), awayBy: { '2025-02': AWAY(500, 1, 1, ['2024'], ['2025']) },
                           lateOut: [0, 0, 0], afterIn: NO_AFTER, afterOut: NO_AFTER, undatedOut: [5, 1], unreadOut: [0, 0] }],
  [whole('2026'), { lateAway: AWAY(2300, 3, 2, ['2023', '2024'], ['2026']),
                    awayBy: { '2026-01': AWAY(300, 1, 1, ['2024'], ['2026']), '2026-03': AWAY(2000, 2, 1, ['2023'], ['2026']) },
                    lateOut: [0, 0, 0], afterOut: NO_AFTER, undatedOut: [5, 1], unreadOut: [0, 0],
                    afterIn: AFTER(1607, 6, [['After PC 2023', '2023-09-30', 1000], ['Closed After PC', '2026-02-20', 500], ['After PC Feb', '2026-02-10', 107]]) }],
  [partOf('2026', 'Q1'), { lateAway: AWAY(2300, 3, 2, ['2023', '2024'], ['2026']),
                           awayBy: { '2026-01': AWAY(300, 1, 1, ['2024'], ['2026']), '2026-03': AWAY(2000, 2, 1, ['2023'], ['2026']) },
                           lateOut: [0, 0, 0], afterIn: AFTER(900, 1, [['After PC 2023', '2023-09-30', 900]]),
                           afterOut: AFTER(600, 3, [['Closed After PC', '2026-02-20', 500], ['After PC Feb', '2026-02-10', 100]]),
                           undatedOut: [5, 1], unreadOut: [7, 1] }],
  [partOf('2026', '01'), { lateAway: AWAY(300, 1, 1, ['2024'], ['2026']), awayBy: { '2026-01': AWAY(300, 1, 1, ['2024'], ['2026']) },
                           lateOut: [0, 0, 0], afterIn: NO_AFTER, afterOut: NO_AFTER, undatedOut: [5, 1], unreadOut: [7, 1] }],
  [partOf('2026', '02'), { lateAway: NO_AWAY, awayBy: {}, lateOut: [0, 0, 0], afterIn: NO_AFTER,
                           afterOut: AFTER(600, 3, [['Closed After PC', '2026-02-20', 500], ['After PC Feb', '2026-02-10', 100]]),
                           undatedOut: [5, 1], unreadOut: [7, 1] }],
  [partOf('2026', '03'), { lateAway: AWAY(2000, 2, 1, ['2023'], ['2026']), awayBy: { '2026-03': AWAY(2000, 2, 1, ['2023'], ['2026']) },
                           lateOut: [0, 0, 0], afterIn: AFTER(900, 1, [['After PC 2023', '2023-09-30', 900]]), afterOut: NO_AFTER,
                           undatedOut: [5, 1], unreadOut: [7, 1] }],
  [partOf('2026', 'Q2'), { lateAway: NO_AWAY, awayBy: {}, lateOut: [0, 0, 0], afterOut: NO_AFTER, undatedOut: [5, 1], unreadOut: [7, 1],
                           afterIn: AFTER(200, 3, [['After PC 2023', '2023-09-30', 100], ['After PC Feb', '2026-02-10', 100]]) }],
  [partOf('2026', '05'), { lateAway: NO_AWAY, awayBy: {}, lateOut: [0, 0, 0], afterIn: AFTER(70, 1, [['After PC Feb', '2026-02-10', 70]]),
                           afterOut: NO_AFTER, undatedOut: [5, 1], unreadOut: [7, 1] }],
  [partOf('2026', 'Q3'), { lateAway: NO_AWAY, awayBy: {}, lateOut: [0, 0, 0], afterIn: AFTER(500, 1, [['Closed After PC', '2026-02-20', 500]]),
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
  check('a stage\'s own kind of date gives its month: Completed a Projected Completion or its last daily entry, In Progress and Awarded a Start Date or their first daily entry',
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
  check('the page names the same own dates for each stage (HOME_OWN_DATES)', () => same(P.HOME_OWN_DATES, OWN),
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
  check('  and a year set by hand is own: null, whatever dates the job carries',
    () => STAGE_KEYS.every(k => {
      const b = basisOf({ 'home-year': '2024', 'start-date': MAR, 'end-date': D, dailyRows: ENTRIES }, k);
      return b.from === 'year set by hand' && b.own === null;
    }),
    () => STAGE_KEYS.map(k => basesText([{ 'home-year': '2024', 'start-date': MAR, 'end-date': D, dailyRows: ENTRIES }], k)).join(', '));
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
                      ['Done Start Only', null], ['Live Due Only', null], ['Awarded Due Only', null], ['Done Filed 2026', null]];
  check('  and the year aggregation keeps it on each job\'s record, where the breakdown reads it',
    () => RECORD_OWN.every(([name, own]) => same(recNamed(name).basis.own, own)),
    () => RECORD_OWN.map(([name]) => `${name}: ${JSON.stringify(recNamed(name).basis.own)}`).join(', '));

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
  check('_homeMonthDate reads the date the year came from when it is of the stage\'s own kind, whatever own holds, and with no stage any date; nothing for a year set by hand, no date, or an own date of the other kind',
    () => STAGE_KEYS.every(k => OWN[k].every(from => monthDate({ ...by(from, D), own: { from: OWN[k][0], date: '2026-01-05' } }, k) === D)
        && monthDate(byHand('2026'), k) === '' && monthDate(NO_DATE, k) === '' && monthDate(undefined, k) === ''
        && OTHER[k].every(from => monthDate({ ...by(from, D), own: { from, date: '2026-01-05' } }, k) === ''))
      && [...OWN.done, ...OWN.ip].every(from => monthDate(by(from, D)) === D) && monthDate({ date: '2026-25-03' }) === '2026-25-03',
    () => JSON.stringify([monthDate({ ...due(D), own: { from: 'Projected Completion', date: '2026-01-05' } }, 'done'),
      monthDate({ ...on(D), own: { from: 'Start Date', date: '2026-01-05' } }, 'done'), monthDate(byHand('2026'), 'ip'), monthDate(on(D))]));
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
  check('_homeNoMonthWhy: "hand" for a year set by hand, whatever dates the job carries',
    () => STAGE_KEYS.every(k => whyNone(byHand('2026'), k) === 'hand'
      && whyNone(basisOf({ 'home-year': '2026', 'start-date': MAR, 'end-date': D, dailyRows: ENTRIES }, k), k) === 'hand'),
    () => JSON.stringify(STAGE_KEYS.map(k => whyNone(byHand('2026'), k))));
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
  check('  (control) and "" for a job with a month: by its own kind of date, or a job in progress by its first entry in the year of its Projected Completion',
    () => STAGE_KEYS.every(k => OWN[k].every(from => whyNone(by(from, D), k) === ''))
      && whyNone(dueFirstJune('ip'), 'ip') === '' && whyNone({ year: '2026', date: '2026-03-05' }) === '',
    () => JSON.stringify([whyNone(due(D), 'done'), whyNone(dueFirstJune('ip'), 'ip'), whyNone({ year: '2026', date: '2026-03-05' })]));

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
  check('(control) a whole year files a job under the month of its stage\'s own kind of date: Completed a Projected Completion or its last daily entry, In Progress and Awarded a Start Date or their first daily entry',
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
  check('  filed under 2026 by hand, the same job has no month in any stage, whatever its dates say',
    () => STAGE_KEYS.every(k => {
      const b = basisOf({ ...span, 'home-year': '2026' }, k);
      return rowOf(b, ALL, k) === '2026' && rowOf(b, whole('2026'), k) === '2026-?'
        && PARTS.every(p => rowOf(b, partOf('2026', p), k) === null);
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
    check(`  ${k}: a row for each of its years (${Object.keys(Y[k]).map(y => y || '""').join(', ')}), each that year's figures exactly, over the same jobs`,
      () => {
        const v = view(ALL)[k];
        return same(Object.keys(v.rows).sort(), Object.keys(Y[k]).sort()) && Object.keys(Y[k]).every(y => sameBucket(v.rows[y], Y[k][y]));
      },
      () => `rows ${JSON.stringify(Object.keys(view(ALL)[k].rows))}; `
        + Object.keys(Y[k]).map(y => `${y || '""'}: ${bucketDiff(view(ALL)[k].rows[y], Y[k][y])}`).join(' | '));
    check(`  ${k}: and the stage's totals exactly`, () => sameBucket(view(ALL)[k].totals, T[k]),
      () => bucketDiff(view(ALL)[k].totals, T[k]));
  }
  check('  each period bucket carries every figure a year bucket does, and no other',
    () => STAGE_KEYS.every(k => [view(ALL)[k].totals, ...Object.values(view(ALL)[k].rows)]
      .every(c => same(Object.keys(c).sort(), Object.keys(T[k]).sort()))),
    () => `${Object.keys(view(ALL).done.totals).sort()} vs ${Object.keys(T.done).sort()}`);
  check('  listed as the table lists them: Awarded 2027, 2026, then No date',
    () => Object.keys(view(ALL).aw.rows).sort(order).map(k => label(k)).join(', ') === '2027, 2026, No date',
    () => Object.keys(view(ALL).aw.rows).sort(order).map(k => label(k)).join(', '));

  console.log('\n[a whole year: its months add up to it]');
  for (const k of STAGE_KEYS) {
    const years = Object.keys(Y[k]).filter(Boolean);   // a job with no date has no year to choose
    check(`${k}: each of its years chosen whole (${years.join(', ')}) totals that year exactly`,
      () => years.every(y => sameBucket(view(whole(y))[k].totals, Y[k][y])),
      () => years.map(y => `${y}: ${bucketDiff(view(whole(y))[k].totals, Y[k][y])}`).join(' | '));
    check('  and its month rows add up to it, each of its jobs in one row',
      () => years.every(y => addsUpTo(Object.values(view(whole(y))[k].rows), Y[k][y])),
      () => years.map(y => `${y}: ${rowsText(view(whole(y))[k].rows)}`).join(' | '));
    check('  each row a month of the year holding the jobs its stage\'s own date puts there, or "month not set" holding those with none',
      () => years.every(y => Object.entries(view(whole(y))[k].rows).every(([key, c]) => (key === `${y}-?`
        ? c.list.every(j => j.basis.year === y && !ownMonth(j.basis, k))
        : new RegExp(`^${y}-(0[1-9]|1[0-2])$`).test(key) && c.list.every(j => `${j.basis.year}-${ownMonth(j.basis, k)}` === key)))),
      () => years.map(y => `${y}: ${rowsText(view(whole(y))[k].rows)}`).join(' | '));
    check(`  ${k} in 2026, month by month: ${wantText(ROWS_2026[k])}`,
      () => rowsText(view(whole('2026'))[k].rows) === wantText(ROWS_2026[k]),
      () => `got ${rowsText(view(whole('2026'))[k].rows)}`);
  }
  check('listed as the table lists them: Completed in 2026 runs Dec 2026 back to Jan 2026, then "month not set"',
    () => Object.keys(view(whole('2026')).done.rows).sort(order).map(k => label(k)).join(', ')
      === 'Dec 2026, Oct 2026, Jul 2026, Jun 2026, Feb 2026, Jan 2026, 2026, month not set',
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
        return same(Object.keys(v.rows).sort(), want) && want.every(r => sameBucket(v.rows[r], rows[r]))
          && addsUpTo(Object.values(v.rows), v.totals);
      }),
      () => Object.keys(QUARTERS).map(q => `${q}: ${rowsText(view(partOf('2026', q))[k].rows)}`).join(' | '));
    check('  each month of 2026 is the year\'s row for it, or nothing', () => MM.every(m => {
      const v = view(partOf('2026', m))[k], r = year().rows[`2026-${m}`];
      return r ? same(Object.keys(v.rows), [`2026-${m}`]) && sameBucket(v.rows[`2026-${m}`], r) && sameBucket(v.totals, r)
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
    .filter(([, c]) => c.list.some(j => j.name === name)).map(([key]) => key);
  const inNoPart = (k, name) => PARTS.every(p => !view(partOf('2026', p))[k].totals.list.some(j => j.name === name));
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
        .every(p => STAGE_KEYS.every(k => !view(p)[k].totals.list.some(j => !j.basis.year)))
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

  console.log('\n[a job counts whole, where its date puts it]');
  check('all of Live B\'s spend is in Sep 2025, its start, the entries dated 2026 too', () => {
    const v = view(partOf('2025', '09')).ip;
    return v.totals.jobs === 1 && v.totals.list[0].name === 'Live B' && near(v.totals.actual, 100000)
      && near(v.rows['2025-09'].actual, 100000) && !view(whole('2026')).ip.totals.list.some(j => j.name === 'Live B');
  });
  check('  and all of Live Spread\'s, entries through Jul, Aug and Sep, is in Jul 2026, the month it started', () => {
    const q3 = view(partOf('2026', 'Q3')).ip;
    return same(Object.keys(q3.rows), ['2026-07']) && near(q3.rows['2026-07'].actual, 60000)
      && near(view(partOf('2026', '07')).ip.totals.actual, 60000)
      && view(partOf('2026', '08')).ip.totals.jobs === 0 && view(partOf('2026', '09')).ip.totals.jobs === 0;
  }, () => rowsText(view(partOf('2026', 'Q3')).ip.rows));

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
      return firstIp === '2,3000' && [first.ip.jobs, first.ip.actual].join() === firstIp
        && again.ip.jobs === 1 && again.ip.actual === 6000 && againYears.ip['2026']?.actual === 6000
        && again.done.jobs === 1 && again.done.list[0].id === 'u2' && again.done.actual === 2000
        && v.ip.rows['2026-04']?.actual === 6000 && v.ip.totals.jobs === 1 && v.done.rows['2026-06']?.jobs === 1;
    });

  // New data — the older rows landing, a poll's reload, a boot read tried
  // again, boot's last draw — used to draw the whole tab anew, which took a
  // period picker in use away: a list open on it closed, committing the
  // option it had highlighted, and the letters typed to find a year started
  // over. Each now goes through _homeRedrawData, which around a picker in use
  // draws the figures alone, where they stand, keeps a pinned breakdown on its
  // figure, and leaves the rest of the tab for a second after the focus
  // leaves the pickers. These run the page's own functions over stand-ins.
  console.log('\n[new data drawn around a period picker in use]');
  const SRC = fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');
  const PICKER = { tagName: 'SELECT', picker: true }, PICKER2 = { tagName: 'SELECT', picker: true };
  const BOX = { tagName: 'INPUT' };
  const isPicker = el => Boolean(el && el.picker);
  // _homeRedrawData, with a picker focused or not, and a figures-only redraw
  // that draws (true), finds no cards to draw into (false) or was never set (null).
  const redrawData = (focused, figures) => {
    const calls = [];
    const run = new Function('document', '_homePickerFocused', '_homePeriodRedraw', '_homePeriod', '_stageTipAfterRender', 'renderHomeTab',
      `let _homeRestDue = false;\n${extractFunction(SRC, '_homeRedrawData')}\n    return () => { _homeRedrawData(); return _homeRestDue; };`)(
      { activeElement: focused ? PICKER : null }, isPicker,
      figures === null ? null : p => { calls.push(p === PERIOD_NOW ? 'figures' : 'figures for another period'); return figures; },
      PERIOD_NOW, () => calls.push('pinned breakdown found again'), () => calls.push('whole tab'));
    const restDue = run();
    return { calls: calls.join(', '), restDue };
  };
  const PERIOD_NOW = { year: '2026', part: 'Q2' };
  const redrawText = () => JSON.stringify([[true, true], [true, false], [true, null], [false, true]].map(([f, g]) => redrawData(f, g)));
  check('_homeRedrawData, with a period picker in use, draws the figures alone for the period chosen, finds a pinned breakdown again on them, and leaves the rest of the tab due',
    () => same(redrawData(true, true), { calls: 'figures, pinned breakdown found again', restDue: true }), redrawText);
  check('  and draws the whole tab with no picker in use, or with no cards drawn yet to draw the figures into',
    () => same(redrawData(false, true), { calls: 'whole tab', restDue: false })
      && same(redrawData(true, false), { calls: 'figures, whole tab', restDue: false })
      && same(redrawData(true, null), { calls: 'whole tab', restDue: false }),
    redrawText);
  // The listener that draws the rest of the tab once the focus leaves the pickers.
  const focusOut = restDue => {
    const at = "document.addEventListener('focusout', e => {", i = SRC.indexOf(at), j = i < 0 ? -1 : SRC.indexOf('\n});', i);
    if (j < 0) throw new Error('no focusout listener for the period pickers');
    const timers = [], handlers = {};
    new Function('document', '_homePickerFocused', 'clearTimeout', 'setTimeout', '_redrawJobFigures', 'restDue',
      `let _homeRestDue = restDue, _jobFiguresTimer = null;\n${SRC.slice(i, j + 4)}`)(
      { addEventListener: (type, fn) => { handlers[type] = fn; } }, isPicker, () => timers.push('cleared'),
      (fn, ms) => { timers.push(`${fn.name || 'a function'} in ${ms} ms`); return timers.length; }, function _redrawJobFigures() {}, restDue);
    return (target, relatedTarget) => { handlers.focusout({ target, relatedTarget }); return timers.join(', '); };
  };
  const focusText = () => { try { return JSON.stringify([focusOut(true)(PICKER, null), focusOut(true)(PICKER, PICKER2), focusOut(false)(PICKER, null)]); } catch (e) { return `threw: ${e.message}`; } };
  check('  the focus leaving the pickers, for the page or another box, has the rest of the tab drawn a second later (_redrawJobFigures in 1000 ms); moving between the pickers, or with nothing due, draws nothing',
    () => focusOut(true)(PICKER, null) === 'cleared, _redrawJobFigures in 1000 ms' && focusOut(true)(PICKER, BOX) === 'cleared, _redrawJobFigures in 1000 ms'
      && focusOut(true)(PICKER, PICKER2) === '' && focusOut(false)(PICKER, null) === '' && focusOut(true)(BOX, null) === '',
    focusText);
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
  // The backfill awaits its read, so its checks run once the rest have.
  laterChecks(file, backfillChecks(file));

  // The jobs whose daily rows older than 90 days are in hand (_drHistoryIn):
  // the page adds each job once the backfill's read has answered, and only
  // then may Set years move a job's entries, or Cost Booked name a job by its
  // Projected Completion. Each check hands over its jobs as the backfill
  // would, unless it says they are still waiting. A page that keeps no such
  // set waits for nothing, and nothing is added.
  const historySet = () => { try { return P._drHistoryJobs; } catch (e) { return null; } };
  const inHand = jobs => {
    const set = historySet();
    [].concat(jobs).forEach(p => { if (set && p && typeof p === 'object') set.add(p); });
    return jobs;
  };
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
  check('  and nothing left out, late, named or ahead of today: every tally empty, in the shape its note reads — lateOut with its jobs, lateAway with its jobs, years and dated, awayBy with no row, afterIn and afterOut with no job',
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
    return waiting ? p : inHand(p);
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
  const LATE_WAITING = LATE.map(j => ({ ...j }));   // the same jobs, not handed over
  const lateText = v => `${costRows(v.rows)}; lateAway ${JSON.stringify(v.lateAway)}, awayBy ${JSON.stringify(v.awayBy)}, `
    + `lateOut ${JSON.stringify(v.lateOut)}, afterIn ${JSON.stringify(v.afterIn)}, afterOut ${JSON.stringify(v.afterOut)}, `
    + `undatedOut ${JSON.stringify(v.undatedOut)}, unreadOut ${JSON.stringify(v.unreadOut)}`;
  const costWhere = (v, id) => Object.fromEntries(Object.entries(v.rows).flatMap(([k, c]) => c.list.filter(j => j.id === id).map(j => [k, j.cost])));
  const tallyOf = ([c, e, jobs]) => (jobs === undefined ? { cost: c, entries: e } : { cost: c, entries: e, jobs });
  // awayBy's rows are compared by key, in any order.
  const told = (v, w, keys) => keys.every(k => (k === 'awayBy' ? sameMap(v[k], w[k]) : same(v[k], Array.isArray(w[k]) ? tallyOf(w[k]) : w[k])));
  const toldDiff = keys => LATE_TOLD.filter(([p, w]) => !told(late(p), w, keys)).slice(0, 3)
    .map(([p, w]) => `${nameOf(p)}: ${keys.map(k => `${k} ${JSON.stringify(late(p)[k])} not ${JSON.stringify(Array.isArray(w[k]) ? tallyOf(w[k]) : w[k])}`).join('; ')}`).join(' | ') || 'none differ';
  console.log('\n[Cost Booked: before a job\'s rows older than 90 days are in hand, every entry on its own date]');
  const nothingMoved = v => same(v.lateAway, NO_AWAY) && same(v.awayBy, {}) && same(v.lateOut, { ...NONE, jobs: 0 })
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
  check('the periods its entries are dated in hold none of them, and count them in lateAway, and awayBy row by row, with the jobs they are on, the years those jobs are filed under and the years the entries are dated in, each in order: every year, 2026, Q1 2026, January and March 2026, 2025, Q1 2025',
    () => LATE_TOLD.every(([p, w]) => told(late(p), w, ['lateAway', 'awayBy']))
      && ['l1', 'l2'].every(id => sameMap(costWhere(late(whole('2026')), id), {}) && sameMap(costWhere(late(whole('2025')), id), {})),
    () => toldDiff(['lateAway', 'awayBy']));
  check('each record says why its entries count where they do: late, the year Set years counts it in; after, the Projected Completion its every entry comes after; the status it is in now; and no record carries finished',
    () => [ALL, whole('2023'), whole('2024'), whole('2026'), partOf('2026', 'Q1'), partOf('2026', 'Q2')].every(p => allRecs(late(p)).every(j => {
      const [y, after, status] = LATE_RECORDS[j.id];
      return j.late === y && j.after === after && j.status === status && !('finished' in j);
    })) && late(ALL).totals.list.length === LATE.length,
    () => JSON.stringify(late(ALL).totals.list.map(j => [j.id, j.late, j.after, j.status, j.finished])));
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
  check('  and each period that counts their entries names those jobs in afterIn, with their Projected Completion and the cost it counts on each, most cost first and alike by name: every year, 2026, its quarters and months',
    () => LATE_TOLD.every(([p, w]) => told(late(p), w, ['afterIn'])),
    () => toldDiff(['afterIn']));
  check('  the period a job finished in by its Projected Completion counts in afterOut its dated entries that fall outside it — 2023, Q3 and September 2023 After PC 2023\'s $1,000; Q1 and February 2026 both of February\'s jobs, $600, Closed After PC first — while its entries with no date or no month keep their own tallies',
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

// Turf and Paving carry this code by copy: a fix made on one page alone would
// have the two draw different figures for the same jobs.
console.log('\n══════════ the period code, Turf and Paving alike ══════════');
const pageSrc = f => fs.readFileSync(path.resolve(__dirname, '..', f), 'utf8');
// The helpers, the gate on a job's older rows among them, and the redraws for
// new data; _retryLoadProjects is left out, as Turf's also reads the
// schedules' completion (each page's form is checked above).
const PERIOD_EXTRA_FNS = ['_homePartPickerHTML', 'setHomePeriod', '_homePickerFocused', '_homeRedrawData', '_redrawJobFigures',
                          '_stageTipAfterRender'];
const periodCode = src => ({
  ...Object.fromEntries(PERIOD_CONSTS.map(n => [n, extractConst(src, n)])),
  ...Object.fromEntries([...COST_DEPS, ...PERIOD_FNS, ...PERIOD_EXTRA_FNS].map(n => [n, extractFunction(src, n)])),
});
// And the code around them, by the text it starts and ends with: in
// renderHomeTab the stages added up (where Paving reads projectContract(p)),
// the cards, their notes and breakdowns with Cost Booked's, and the tab's
// write; the backfill; the listener that draws the rest of the tab.
const PAGE_SPANS = [
  ['the stages added up', 'renderHomeTab', '  const homeStageOf = _homeStageOf;', '  const allDaily'],
  ['the cards, their notes and breakdowns', 'renderHomeTab', '  // ── Jobs by stage & year: markup ──', '  // ── Status bar widths ──'],
  ['the tab\'s write', 'renderHomeTab', '  // The tab is drawn anew around a period picker in use', null],
  ['the backfill', null, '  _drBackfillDone = new Promise(resolve => setTimeout(async () => {', '\n  }, 2000));'],
  ['the focusout listener', null, "document.addEventListener('focusout', e => {", '\n});'],
];
const CONTRACT_LINE = /const projContract = [^\n]*\n/;
const pageSpan = (src, [what, fn, from, to]) => {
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
check('every period helper is word for word the same on both pages: the month rule, Cost Booked and what they read, the gate on a job\'s older rows (_drHistoryJobs, _drHistoryIn), _homeAllAfter, _homeAfterFinish, and the redraws for new data', () => {
  const [a, b] = STAGE_FILES.map(f => periodCode(pageSrc(f)));
  return Object.keys(a).every(n => a[n] === b[n]);
}, () => {
  const [a, b] = STAGE_FILES.map(f => periodCode(pageSrc(f)));
  return `differ: ${Object.keys(a).filter(n => a[n] !== b[n]).join(', ')}`;
});
check('  and so are renderHomeTab\'s stages, cards, notes, breakdowns and write, the backfill and the focusout listener, but for the line where Paving reads projectContract(p)', () => {
  const [a, b] = STAGE_FILES.map(f => PAGE_SPANS.map(sp => pageSpan(pageSrc(f), sp)));
  return a.every((x, i) => x === b[i]);
}, () => {
  const [a, b] = STAGE_FILES.map(f => PAGE_SPANS.map(sp => pageSpan(pageSrc(f), sp)));
  return `differ: ${PAGE_SPANS.filter((sp, i) => a[i] !== b[i]).map(([what]) => what).join(', ')}`;
});
check('  and so is the whole block, the stored choice it starts from included, but for the key it is kept under', () => {
  const [a, b] = STAGE_FILES.map(f => periodBlock(pageSrc(f)));
  return PERIOD_KEY.test(a) && PERIOD_KEY.test(b) && a.includes('let _homePeriod = ')
    && a.replace(PERIOD_KEY, '') === b.replace(PERIOD_KEY, '');
});
check('  which is each page\'s own: fct_home_period_turf on Turf, fct_home_period_paving on Paving',
  () => PERIOD_KEY.exec(periodBlock(pageSrc('tracker.html')))[1] === 'fct_home_period_turf'
    && PERIOD_KEY.exec(periodBlock(pageSrc('paving.html')))[1] === 'fct_home_period_paving');
if (TZ_WAS === undefined) delete process.env.TZ; else process.env.TZ = TZ_WAS;

runLater().catch(e => assert('the checks that wait on the page\'s code ran to the end', false, e.message)).then(() => {
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
});
