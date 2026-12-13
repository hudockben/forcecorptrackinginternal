/* ═══════════════════════════════════════════
   EXECUTIVE REPORT — THE TIERS
   Completed, In Progress, Awarded, Cost Booked and Invoiced vs Cost, as the
   Turf and Paving Home tabs count them, for every job division at once: the
   figures for all of them on the strip, and each division on a row of its
   own under it, so where each one stands reads at a glance. Every figure
   opens the Home tab's breakdown on a hover or a tap — the jobs it adds up,
   a division's own on its row, every division's on the strip and the All
   divisions row (execTierTipHTML; executive.html opens it).

   The Executive runs the Home tab's own code. Everything under "Word for
   word" below is copied unchanged from tracker.html and paving.html, which
   keep it the same on both pages, and scripts/test-executive-tiers.js fails
   the build if either page changes it without this file following. What the
   Home tab works out from what the page has loaded and the Executive does
   not — an entry's cost, a job's contract and its projected final cost, and
   whether an entry is a material delivery — the server works out the same
   way and sends (api/executive/report.js, buildExecutiveTiers); the five
   functions under "What the server worked out" hand those figures to the
   copied code under the names it calls them by.
═══════════════════════════════════════════ */

/* ── What the server worked out ─────────────────────────────────────────────
   Every daily entry is in hand at once: no job waits on its older rows, as
   one can on a division page while they load (_drHistoryIn there). */
function _drHistoryIn() { return true; }
// An entry's cost, as the job's Actual Cost reads it (dailyRowCost on the
// pages: its imported total where it has one, else its labor, equipment and
// material). Each entry the server sends carries it.
function dailyRowCost(row) { return Number(row && row.cost) || 0; }
// A material delivery, by the page's rule (_homeDeliveryRow there): material
// alone, with no labor or equipment hours.
function _homeDeliveryRow(r) { return Boolean(r && r.delivery); }
// The job's contract as its own page reads it: on Paving, with the contract
// change orders folded in (projectContract there); on Turf and Kiewit, the
// revised amount, else the contract amount, else the contract value.
function projectContract(p) { return Number(p && p.contract) || 0; }
// The job's projected final cost, as its page projects it bid line by bid
// line (projectedCostForProject there).
function projectedCostForProject(p) { return Number(p && p.projected) || 0; }

/* ── Word for word from tracker.html and paving.html ─────────────────────── */
function fmt(n, decimals = 2) {
  if (n === '' || n === null || n === undefined || isNaN(n)) return '—';
  return Number(n).toLocaleString('en-US', {
    minimumFractionDigits: decimals, maximumFractionDigits: decimals
  });
}

function fmtPct(n) { return fmt(n, 1) + '%'; }

// Foreground colour for a project status, matching the .badge-* palette that
// statusBadgeClass() uses. For places that render status as plain text rather
// than a badge — the Home projects table and the mobile project card — so both
// spellings of "what colour is this status" stay in step.
function statusTextColor(s) {
  return ({ 'Bidding':'var(--blue)', 'Awarded':'#86efac', 'In Progress':'var(--green)',
    'Substantially Complete':'#34d399', 'Complete':'#60a5fa', 'On Hold':'var(--yellow)' })[s] || 'var(--muted)';
}

// A finished project's projected cost is simply what it cost — nothing is left
// to extrapolate. Shared so the rows, the group totals and the footer agree.
function projIsDone(p) {
  return ['complete','closed'].includes((p && p['status'] || '').toLowerCase());
}

/* Gross profit earned to date — the figure a WIP schedule carries. The
   contract is earned as the work is done, measured cost-to-cost: cost to date
   over projected final cost is the share of the job in place, and that share
   of the contract less the cost to date is what the work has made so far. On
   a finished job the projected cost IS the actual, so it settles at contract
   minus final cost. Setting the whole contract against part of the cost — what
   this figure used to be — read 99.9% on a job $5k in.
   null without a contract (no revenue to earn) or without spend (nothing
   earned yet). { gp, earned, pct }: pct is the share complete, 0 to 1. */
function gpEarnedToDate(contract, actual, projected) {
  if (!(contract > 0) || !(actual > 0)) return null;
  // Projected never undercuts actual — projectedCostForProject floors it — but
  // the cap keeps earned revenue from ever passing the contract regardless.
  const pct    = projected > actual ? actual / projected : 1;
  const earned = contract * pct;
  return { gp: earned - actual, earned, pct };
}

/** Return 'YYYY-MM-DD' in the browser's local timezone (avoids UTC off-by-one at night). */
function _localDateStr(d) {
  if (!d) d = new Date();
  return d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0');
}

/* A daily entry's date, YYYY-MM-DD: an ISO date or an imported M/D/YYYY;
   `today` for one with none, or one that cannot be read. */
function _dailySortDate(d, today) {
  const s = String(d || '').trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) return m[1] + '-' + m[2] + '-' + m[3];
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(s);   // an imported M/D/YYYY
  if (m) return (m[3].length === 2 ? '20' + m[3] : m[3]) + '-' + m[1].padStart(2, '0') + '-' + m[2].padStart(2, '0');
  // Blank — the server saves a row with no date as today — or unreadable.
  return today;
}

/* ── Invoices: what a job billed, and when ──────────────────────────────────
   A job is billed in pieces — progress invoices, the final, the retention —
   and a job that runs over the new year bills in both. Each invoice is a line
   on the job, p.invoices: [{ id, date: 'YYYY-MM-DD' or '', amount, number,
   note }], so what was billed counts in the year, quarter or month its
   invoice is dated in — against the cost booked there on Home, where Home
   has Cost Booked, and in Financials over a date range — and not all in the
   year the job finished.
   A job keyed in before there were lines carries one figure, p['invoiced']
   (Invoiced to Date). Until its invoices are changed it reads as one line
   with no date: its total stands, and it counts in no year, quarter or month
   until the office dates it. No date is guessed for it, as Cost Booked
   guesses none for an entry it cannot date. The first change to the job's
   invoices writes that line out as a real one (_invOwn), with the same id.
   p['invoiced'] is kept equal to the lines' total on every change (_invSync),
   so whatever reads the old figure — Net Profit and Bonus Amount in
   Financials, the custom reports — still reads what was billed. */
const INV_LEGACY_ID = 'invoiced-to-date';

/** An amount as the boxes keep it, '12500.5', as a number: parseFloat, as
 *  every reader of Invoiced to Date takes it; 0 for none. */
function _invAmount(v) {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : 0;
}

/** To the cent, so a total of many lines is what they add up to on paper. */
function _invCents(v) { return Math.round(v * 100) / 100 + 0; }

/** A line's date, YYYY-MM-DD, or '' for none, or for one that is not a date.
 *  A year before 1900 is no date: 12/15/25 typed into a date box is year 0025
 *  there, and it put the invoice in a year 0025 — out of 2025, and not under
 *  No date either, where it is flagged to be dated. */
function _invDate(line) {
  const d = String((line && line.date) || '').trim().slice(0, 10);
  return /^(19|2\d)\d{2}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(d) ? d : '';
}

/** The job's invoices, each a copy: its lines, or for a job with none yet,
 *  its Invoiced to Date figure as one line with no date (`legacy`). */
function _invLines(p) {
  if (!p) return [];
  if (Array.isArray(p.invoices)) return p.invoices.filter(l => l && typeof l === 'object').map(l => ({ ...l }));
  const v = String(p['invoiced'] == null ? '' : p['invoiced']).trim();
  return _invAmount(v) ? [{ id: INV_LEGACY_ID, date: '', amount: v, number: '', note: '', legacy: true }] : [];
}

/** What the job has billed: its invoices added up, to the cent. */
function _invTotal(p) {
  return _invCents(_invLines(p).reduce((s, l) => s + _invAmount(l.amount), 0));
}

/* The stage a job counts in on the Home tab: Completed (finished, or
   substantially complete), In Progress or Awarded; null for the rest. */
function _homeStageOf(p) {
  const s = p['status'] || '';
  return (projIsDone(p) || s === 'Substantially Complete') ? 'done'
       : s === 'In Progress' ? 'ip'
       : s === 'Awarded'     ? 'aw' : null;
}

/* What _homeJobYear read, as the breakdown and Set years show it:
   "Projected Completion 09/30/2025", "year set by hand", "no dates set". */
function _homeBasisText(b) {
  if (!b || !b.from) return 'no dates set';
  return b.date ? `${b.from} ${b.date.slice(5, 7)}/${b.date.slice(8, 10)}/${b.date.slice(0, 4)}` : b.from;
}

/* The year a job counts under in the Home tab's stage-by-year breakdown, and
   the date that put it there. The job's own dates come first — the Start Date
   and Projected Completion set on the Project Dashboard — and its daily
   entries only where it has neither. Entries are a poor witness to the year:
   one saved without a date is stamped by the server with the day it was
   saved, so a job imported or keyed in late reads as that year's, whenever it
   was built. The dates on the job are how the office says when it was.
     done — the year it finished: Projected Completion, else Start Date, else
            its last daily entry.
     ip   — the year it started: Start Date, else Projected Completion, else
            its first daily entry of work (a material delivery logged ahead
            of the crew is passed over, _homeDeliveryRow).
     aw   — the year it is set to start: Start Date, else Projected
            Completion, else a daily entry logged ahead of the start.
   A year set by hand with Set years (p['home-year']) comes before all of
   these: it is how the office files a job whose dates were never put right.
   { year, from, date, own }: `from` names the date that was read and `date`
   is it, YYYY-MM-DD ('' for a year set by hand). All three are '' when the
   job carries no date at all. `own` is the stage's own kind of date, { from,
   date }: for done the finish (Projected Completion, else the last daily
   entry), for ip and aw the start (Start Date, else the first daily entry —
   for ip, of work: 'first daily entry of work' where a delivery came first);
   null when it has none. The month a stage happened in is read from it when
   the year came from the other kind, or was set by hand (_homeMonthDate). */
function _homeJobYear(p, stage) {
  // The first and last of `rows`. One whose month cannot be read ('2026-25-03',
  // a day-first import) is taken only for a year no other entry reaches:
  // within a year the stage's month is read from an entry that has one.
  const ends = rows => {
    let first = '', last = '', firstAny = '', lastAny = '';
    rows.forEach(r => {
      const d = _dailySortDate(r.date, '');
      if (!d) return;
      if (!firstAny || d < firstAny) firstAny = d;
      if (!lastAny  || d > lastAny)  lastAny  = d;
      if (!/^\d{4}-(0[1-9]|1[0-2])-/.test(d)) return;
      if (!first || d < first) first = d;
      if (!last  || d > last)  last  = d;
    });
    if (!first || firstAny.slice(0, 4) < first.slice(0, 4)) first = firstAny;
    if (!last  || lastAny.slice(0, 4)  > last.slice(0, 4))  last  = lastAny;
    return [first, last];
  };
  const rows = (p && p.dailyRows) || [];
  const [first, last] = ends(rows);
  // A job in progress began with its first entry of work: a material delivery
  // logged ahead of the crew does not say when. One with nothing else goes by
  // its first entry. Where a delivery was passed over, the date read is named
  // for what it is: the breakdown and Set years called a later entry the
  // job's first daily entry, which its log does not show it to be.
  const begun = stage === 'ip' ? (ends(rows.filter(r => !_homeDeliveryRow(r)))[0] || first) : first;
  const FIRST = [begun, begun === first ? 'first daily entry' : 'first daily entry of work'];
  const LAST  = [last, 'last daily entry'];
  const START = [p && p['start-date'], 'Start Date'], END = [p && p['end-date'], 'Projected Completion'];
  const iso   = d => /^(\d{4})-\d{2}-\d{2}/.exec(String(d || '').trim());
  const mine  = (stage === 'done' ? [END, LAST] : [START, FIRST]).find(([d]) => iso(d));
  const own   = mine ? { from: mine[1], date: iso(mine[0])[0] } : null;
  const set   = String((p && p['home-year']) || '').trim();
  if (/^\d{4}$/.test(set)) return { year: set, from: 'year set by hand', date: '', own };
  const picks = stage === 'done' ? [END, START, LAST] : [START, END, FIRST];
  for (const [d, from] of picks) {
    const m = iso(d);
    if (m) return { year: m[1], from, date: m[0], own };
  }
  return { year: '', from: '', date: '', own: null };
}

/* ── Jobs by stage & year: the period ────────────────────────────────────────
   The sections can be narrowed to one year, a quarter of it or a month. A job
   is in the period when its stage happened in it — the year _homeJobYear
   reads, and the month of the stage's own kind of date (_homeMonthDate: the
   day it finished, started or is set to start) — and it counts there as it
   does in its year: its count, contract and bid budget, while its cost
   counts where each daily entry is dated, and what it invoiced where each
   invoice is dated (_homePeriodView). Narrowed to a year or less, the rows
   go month by month.
   A job with no month — filed under a year by hand with Set years and with
   no date of its stage's own on the job in that year, dated by the other kind
   of date alone, or with a month that cannot be read — shows under its year
   in a "month not set" row, and is in no quarter or month.
   The choice is kept on this device for the next visit.
   { year: 'YYYY' or '' for every year, part: '' for the whole year, 'Q1'-'Q4',
   or a month '01'-'12' }. */

const HOME_MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
  'August', 'September', 'October', 'November', 'December'];
const _homePeriodPart = p => (/^(Q[1-4]|0[1-9]|1[0-2])$/.test(String(p || '')) ? String(p) : '');

/** The months a part of the year covers, as 'MM': all twelve for the whole year. */
function _homePeriodMonths(part) {
  if (/^Q[1-4]$/.test(part)) { const q = Number(part[1]); return [1, 2, 3].map(i => String((q - 1) * 3 + i).padStart(2, '0')); }
  if (/^(0[1-9]|1[0-2])$/.test(part)) return [part];
  return Array.from({ length: 12 }, (_, i) => String(i + 1).padStart(2, '0'));
}

/* The dates that say when a stage happened, as _homeJobYear names them. A
   month comes only from one of these: filing a job by the other kind's month
   put it in the wrong one (a job in progress under the month it is due to
   finish). A daily entry stands for its stage's date where the job has no
   date of either kind, and for a job in progress counted by its Projected
   Completion, whose first entry of work in that year is when it began. It
   stands for nothing else: a completed job's last entry may be a warranty
   visit, a punch list or the day history was keyed in, and an awarded job's
   entries are logged ahead of a start still to come. A year set by hand takes
   the month of the stage's own date on the job — its Projected Completion, or
   its Start Date — where that falls in the year. A job with none — filed by
   hand otherwise, a completed job with only a Start Date, an awarded job with
   only a Projected Completion — has a year in its stage but no month. */
const HOME_OWN_DATES = { done: ['Projected Completion', 'last daily entry'],
                         ip:   ['Start Date', 'first daily entry', 'first daily entry of work'],
                         aw:   ['Start Date', 'first daily entry'] };

/** The date a job's month in its stage is read from: the date its year came
 *  from when that is of the stage's own kind; for a job in progress counted
 *  by its Projected Completion, its own kind of date (basis.own) when that
 *  falls in the same year; for a year set by hand, the stage's own date on
 *  the job — Projected Completion, or Start Date — when that falls in it: the
 *  office filed the job under the year its date already gave. '' for none:
 *  no date of the stage's own kind that says when it happened. With no
 *  stage, the date read, whatever its kind. */
function _homeMonthDate(basis, stage) {
  const b = basis || {};
  const kinds = stage && HOME_OWN_DATES[stage];
  const o = b.own;
  const inYear = Boolean(kinds && o && o.date && String(o.date).slice(0, 4) === b.year);
  if (b.from === 'year set by hand') return inYear && o.from === kinds[0] ? String(o.date) : '';
  if (!b.date) return '';
  if (!kinds || kinds.includes(b.from)) return String(b.date);
  return stage === 'ip' && inYear && kinds.includes(o.from) ? String(o.date) : '';
}

/** The month, 'MM', a job's stage happened in (_homeMonthDate), or '' when it
 *  has none — or when the month is not 01-12, as a day-first date read
 *  month-first gives. With no stage, any date's month. */
function _homeMonthOf(basis, stage) {
  const m = _homeMonthDate(basis, stage).slice(5, 7);
  return /^(0[1-9]|1[0-2])$/.test(m) ? m : '';
}

/** Why a job counted under a year has no month in its stage: 'hand', a year
 *  set by hand; 'unread', a date whose month cannot be read; 'none', no date
 *  of the stage's own kind in the year. '' when it has a month. */
function _homeNoMonthWhy(basis, stage) {
  const b = basis || {};
  if (_homeMonthOf(b, stage)) return '';
  if (!b.date) return 'hand';
  return _homeMonthDate(b, stage) ? 'unread' : 'none';
}

/** The row a job's figures go in under the period, or null when the job is
 *  not in it. Every year: the job's year ('' for a job with no date). A year
 *  or less: its month, 'YYYY-MM', or 'YYYY-?' for a job with a year but no
 *  month in its stage (_homeMonthOf), which no quarter or month holds.
 *  `basis` is _homeJobYear's; `stage` the one it was read for. */
function _homePeriodRow(basis, period, stage) {
  const b = basis || { year: '', date: '' };
  if (!period || !period.year) return b.year || '';
  if (b.year !== period.year) return null;
  const m = _homeMonthOf(b, stage);
  if (!m) return period.part ? null : period.year + '-?';
  return _homePeriodMonths(period.part).includes(m) ? period.year + '-' + m : null;
}

/** Newest first; a row with no date, or no month, last. */
function _homePeriodOrder(a, b) {
  const loose = k => k === '' || /\?$/.test(k);
  if (loose(a) !== loose(b)) return loose(a) ? 1 : -1;
  return a < b ? 1 : a > b ? -1 : 0;
}

/** A row's label: "2026", "Mar 2026", "2026, month not set", "No date". */
function _homePeriodLabel(key) {
  const k = String(key == null ? '' : key);
  if (k === '') return 'No date';
  if (/^\d{4}$/.test(k)) return k;
  if (/^\d{4}-\?$/.test(k)) return k.slice(0, 4) + ', month not set';
  const m = /^(\d{4})-(\d{2})$/.exec(k);
  return m ? HOME_MONTH_NAMES[Number(m[2]) - 1].slice(0, 3) + ' ' + m[1] : k;
}

/** The period's own name: "all years", "2026", "Q1 2026", "March 2026". */
function _homePeriodName(period) {
  if (!period || !period.year) return 'all years';
  const p = period.part || '';
  if (!p) return period.year;
  return /^Q[1-4]$/.test(p) ? p + ' ' + period.year : HOME_MONTH_NAMES[Number(p) - 1] + ' ' + period.year;
}

/** A job's contract, and its bid budget, split by year by hand on the job's
 *  card (p['contract-years'], { rest: 'YYYY', years: [{ year: 'YYYY', amount,
 *  bid }] }): each year listed takes its amount, and its bid budget as fixed
 *  when the amount was set — else the same share of the budget — and the rest
 *  year what is left of each, so a change to the contract or the budget lands
 *  there and a year gone by keeps what it was given. `contract` and `bid` are
 *  the job's whole figures, as the stages read them. null where there is no
 *  split, it cannot be read, or there is no contract to split. Else { rest,
 *  parts: { 'YYYY': { contract, bid } }, over }, to the cent, the parts adding
 *  up to the whole; `over`: the years before the rest add up to more than the
 *  contract, which leaves the rest below zero. */
function _homeContractYears(p, contract, bid) {
  const s = p && p['contract-years'];
  const c = Math.round((Number(contract) || 0) * 100);
  if (!s || typeof s !== 'object' || Array.isArray(s) || !c || !Array.isArray(s.years)) return null;
  const rest = String(s.rest == null ? '' : s.rest).trim();
  if (!/^\d{4}$/.test(rest)) return null;
  const b = Math.round((Number(bid) || 0) * 100);
  const cents = v => { const n = parseFloat(v); return Number.isFinite(n) ? Math.round(n * 100) : null; };
  const parts = {};
  let left = c, leftBid = b;
  for (const y of s.years) {
    const year = y && typeof y === 'object' ? String(y.year == null ? '' : y.year).trim() : '';
    if (!/^\d{4}$/.test(year) || year === rest || parts[year]) return null;
    const a = cents(y.amount) || 0;
    const kept = cents(y.bid);
    const yb = kept !== null ? kept : Math.round(b * a / c);
    parts[year] = { contract: a / 100, bid: yb / 100 };
    left -= a;
    leftBid -= yb;
  }
  parts[rest] = { contract: left / 100, bid: leftBid / 100 };
  return { rest, parts, over: c > 0 ? left < 0 : left > 0 };
}

/** The stage sections' figures for the period: each stage's rows and its
 *  totals, added up again from the job records the year aggregation kept
 *  (stageTotals[stage].list). A job counts in the one row its stage's date
 *  puts it in (_homePeriodRow): its count, contract and bid budget. What it
 *  invoiced does not go with it, on any stage: each invoice (j.invLines,
 *  [date, amount]) counts in the row its own date puts it in, as Invoiced vs
 *  Cost places it, so a job billed over the new year has each year's
 *  invoices in that year; one with no date (the Invoiced to Date figure of a
 *  job keyed in before invoices were dated) has nothing to place it by and
 *  counts with its job, as `invNoDate`.
 *  On Completed and In Progress its cost does not go with it either: each daily
 *  entry (j.entries, [date, cost] in the order its Actual Cost adds them)
 *  counts in the row its own date puts it in, where Cost Booked places it —
 *  one whose month cannot be read in its year's "month not set" row and in
 *  no quarter or month — so a job that ran over the new year has each
 *  year's cost in that year. An entry with no date that can be read (the
 *  server dates every saved one) has nothing to place it by and counts with
 *  its job. A completed job filed under an earlier year with Set years, its
 *  every entry dated after that year (j.late, _homeLateYear), is history
 *  keyed in late: its entries count with it.
 *  What is worked from cost follows the cost. On a row, profit is the
 *  contract of each job counted there — less, on a live or substantially
 *  complete job, its cost still to come — less the cost counted there of the
 *  jobs with a contract; GP earned to date is the share of its contract each
 *  job counted there has earned, less the cost counted there of the jobs
 *  earning one. Awarded carries no cost: a job counts there whole, but for
 *  its invoices.
 *  Each row and the totals keep a line per job, whose figures add up to
 *  theirs: the job where it counts (jobs 1) and, `away` (jobs 0), its cost
 *  or its invoices counted in another row — `costLine` and `invLine` say
 *  which a line carries, and only one carrying cost carries a profit or a
 *  GP earned. A line carries `here`, its row ('*' for the
 *  totals', one a job); `at`, the job's own row, or null where the period
 *  leaves the job out; `pieces`, [row, cost] for each row of the view its
 *  cost counts in, oldest first; `out`, its cost the period leaves out;
 *  `invPieces`, [row, amount] for the rows its dated invoices count in,
 *  `invOut`, what it invoiced that the period leaves out — those with no
 *  date too, where it leaves out the job — and `invTotal`, all it has
 *  billed to date, for what is left to bill.
 *  `withContract` and `gpLines` count the lines that carry a profit and a
 *  GP earned. On the view: `split`, the jobs counted in it whose cost counts
 *  apart from them — in another row, or outside the period — and `outCost`,
 *  theirs left out; `awayJobs`, the jobs it leaves out whose cost dated in
 *  it counts there, and `awayCost`, that cost — `awayNoMonth` of those jobs
 *  in its year, with no month there, `awayNoDate` those with no date at
 *  all; `lateIn`, the jobs of history
 *  keyed in late counted in it, their entries dated outside where they
 *  count, and `lateInCost`, those entries' cost; `lateAway`, those it leaves
 *  out with entries dated in it, and `lateAwayCost`, theirs. Of invoices,
 *  the same as of cost: `invSplit` and `invOutCost`, `invAwayJobs`,
 *  `invAwayCost`, `invAwayNoMonth` and `invAwayNoDate`; and `invSplitNoDate`,
 *  of the jobs every year counts with no date, those with invoices dated in
 *  a year — a dated invoice gives no job a year, as a dated entry does.
 *  Of the jobs in the chosen year with no month in their stage
 *  (_homeNoMonthWhy), a quarter or a month leaves out handSetOut filed by
 *  hand and otherOut dated otherwise: unreadOut of those by a date whose
 *  month cannot be read, the rest with no date of the stage's kind in it.
 *  A contract split by year by hand on its job's card (j.split,
 *  _homeContractYears) does not go with the job either, on Completed and In
 *  Progress: each year's part of it, and of the bid budget, counts in that
 *  year's row — the job's own year's where the job counts; another year's,
 *  which has no month, in its year's "month not set" row and in no quarter
 *  or month — on a line of its own (`contractLine`) where the job counts in
 *  another row. The year that takes the rest takes the cost still to come
 *  with it, and of what the job has earned to date, what is beyond the other
 *  years' parts, each of which it earned in its year. A line carries
 *  `sharePieces`, [row, part] for the rows of the view its contract counts
 *  in — the rest's whatever its part; `shareOut`, what of it the period
 *  leaves out; `restAt`, the row the rest counts in, null where the period
 *  leaves it out, and `restCarries`, whether the rest takes something beside
 *  its part; `contractWhole`, the whole contract, what is left to bill
 *  is worked from. On the view: `contractSplit`, the jobs counted in it
 *  whose contract counts apart from them, and `contractOut`, theirs left
 *  out; `contractAwayJobs`, the jobs it leaves out a part of whose contract
 *  counts in it, `contractAway`, those parts, and `contractAwayRest`, those
 *  of the jobs whose rest counts in it. */
function _homePeriodView(stageTotals, period) {
  const SUMS = ['jobs', 'contract', 'bid', 'actual', 'profit', 'profitBase', 'withContract', 'gp', 'gpJobs', 'gpLines', 'invoiced'];
  const bucket = () => ({ jobs: 0, contract: 0, bid: 0, actual: 0, profit: 0, profitBase: 0, withContract: 0,
                          gp: 0, gpJobs: 0, gpLines: 0, subst: 0, noContract: 0, invoiced: 0, list: [] });
  const add = (c, line) => {
    SUMS.forEach(k => { c[k] += line[k] || 0; });
    if (line.jobs && !('contractWhole' in line ? line.contractWhole : line.contract)) c.noContract++;
    if (line.jobs && line.subst) c.subst++;
    c.list.push(line);
  };
  // Oldest first, a row with no month or no date after the rest.
  const loose = k => k === '' || /\?$/.test(k);
  const oldest = (a, b) => (loose(a) - loose(b)) || (a < b ? -1 : a > b ? 1 : 0);
  const y = (period && period.year) || '';
  const view = {};
  Object.keys(stageTotals).forEach(stage => {
    const v = { rows: {}, totals: bucket(), handSetOut: 0, otherOut: 0, unreadOut: 0,
                split: 0, outCost: 0, awayJobs: 0, awayCost: 0, awayNoMonth: 0, awayNoDate: 0,
                lateIn: 0, lateInCost: 0, lateAway: 0, lateAwayCost: 0,
                invSplit: 0, invOutCost: 0, invAwayJobs: 0, invAwayCost: 0, invAwayNoMonth: 0, invAwayNoDate: 0, invSplitNoDate: 0,
                contractSplit: 0, contractOut: 0, contractAwayJobs: 0, contractAway: 0, contractAwayRest: 0 };
    const dated = stage === 'done' || stage === 'ip';
    stageTotals[stage].list.forEach(j => {
      const at = _homePeriodRow(j.basis, period, stage);
      // Why the period leaves out a job of its year: it has no month there.
      const why = at === null && y && j.basis && j.basis.year === y ? _homeNoMonthWhy(j.basis, stage) : '';
      // A job with no date at all: no period holds it.
      const noDate = !(j.basis && j.basis.year);
      if (why === 'hand') v.handSetOut++;
      else if (why) { v.otherOut++; if (why === 'unread') v.unreadOut++; }
      // Its cost by the row it counts in, entry by entry; `out`, what the
      // period leaves out.
      const cost = {};
      let out = 0;
      if (dated && !j.late && Array.isArray(j.entries)) {
        j.entries.forEach(([d, c]) => {
          if (!c) return;   // $0 adds nothing, and makes no row of its own
          const key = d ? _homePeriodRow({ year: d.slice(0, 4), date: d }, period) : at;
          if (key === null) out += c;
          else cost[key] = (cost[key] || 0) + c;
        });
      } else if (at !== null) cost[at] = j.actual || 0;
      else out = j.actual || 0;
      // What it invoiced by the row each invoice counts in, on every stage: a
      // dated one by its own date, as Invoiced vs Cost counts it; one with no
      // date with its job, wherever the job counts. `invOut`, what the period
      // leaves out: those dated outside it, and with the job, its undated ones.
      const inv = {};
      let invOut = 0, invNoDate = 0;
      if (Array.isArray(j.invLines)) {
        j.invLines.forEach(([d, a]) => {
          if (!a) return;
          if (!d) { invNoDate += a; return; }
          const key = _homePeriodRow({ year: d.slice(0, 4), date: d }, period);
          if (key === null) invOut += a;
          else inv[key] = (inv[key] || 0) + a;
        });
      } else invNoDate = j.invoiced || 0;
      if (at !== null && invNoDate) inv[at] = (inv[at] || 0) + invNoDate;
      else if (at === null) invOut += invNoDate;
      // History keyed in late counts with its job, whatever its entries'
      // dates. What of it counts away from them is said in the card's note:
      // dated elsewhere, the job counted here; dated here, the job elsewhere.
      if (dated && j.late && Array.isArray(j.entries)) {
        let moved = 0;
        j.entries.forEach(([d, c]) => {
          if (!c || !d) return;
          const key = _homePeriodRow({ year: d.slice(0, 4), date: d }, period);
          if (at !== null ? key !== at : key !== null) moved += c;
        });
        if (Math.abs(moved) >= 0.5) {
          if (at !== null) { v.lateIn++; v.lateInCost += moved; } else { v.lateAway++; v.lateAwayCost += moved; }
        }
      }
      // A row's cost that nets to nothing — a return against its charge —
      // makes no row of its own, and splits nothing from the job; nor do
      // invoices that net to nothing, a credit against a bill.
      const keep     = m => Object.keys(m).filter(k => k === at || Math.abs(m[k]) >= 0.005).sort(oldest);
      const costKeys = keep(cost), invKeys = keep(inv);
      if (Math.abs(out) < 0.005) out = 0;
      if (Math.abs(invOut) < 0.005) invOut = 0;
      // A contract split by year (j.split): each year's part, by the row it
      // counts in — the job's own year's where the job counts — and what of
      // it the period leaves out; the row the rest counts in. Each year
      // before the rest has earned its part in its year; the rest year, what
      // the job has earned to date beyond them.
      const parts = dated && j.split ? j.split.parts : null;
      const share = {};
      let shareOut = 0, restAt = at, restCarries = false;
      // Projected cost not yet spent: on a live or substantially complete job
      // with a contract, it counts with the job, as the contract does — of a
      // contract split by year, with the rest.
      const toCome = j.cost == null ? 0 : j.cost - (j.actual || 0);
      if (parts) {
        const rowOf  = yr => (j.basis && yr === j.basis.year ? at : _homePeriodRow({ year: yr, date: '' }, period));
        const before = Object.keys(parts).reduce((s, yr) => s + (yr === j.split.rest ? 0 : parts[yr].contract), 0);
        restAt = rowOf(j.split.rest);
        Object.keys(parts).forEach(yr => {
          const k = rowOf(yr), pt = parts[yr];
          if (k === null) { shareOut += pt.contract; return; }
          const s = share[k] || (share[k] = { contract: 0, bid: 0, earned: 0 });
          s.contract += pt.contract;
          s.bid += pt.bid;
          if (j.earned) s.earned += yr === j.split.rest ? j.earned.earned - before : pt.contract;
        });
        if (Math.abs(shareOut) < 0.005) shareOut = 0;
        // What the rest takes besides its part: the cost still to come and,
        // of what the job has earned, what is beyond the other years' parts.
        restCarries = Math.abs(toCome) >= 0.005 || (!!j.earned && Math.abs(j.earned.earned - before) >= 0.005);
      }
      // The rest's row stays, whatever its part, where it takes something
      // else — even where the years before it took all the contract.
      const shareKeys = Object.keys(share).filter(k => k === at || (k === restAt && restCarries) || Math.abs(share[k].contract) >= 0.005 || Math.abs(share[k].bid) >= 0.005);
      const pieces = costKeys.map(k => [k, cost[k]]);
      // Its dated invoices by row: those with no date are `invNoDate`.
      const invPieces = invKeys.map(k => [k, inv[k] - (k === at ? invNoDate : 0)]).filter(([, a]) => Math.abs(a) >= 0.005);
      const keys = [...new Set([...costKeys, ...invKeys, ...shareKeys])].sort(oldest);
      const sharePieces = parts ? shareKeys.slice().sort(oldest).map(k => [k, share[k].contract]) : null;
      const its  = { pieces, out, invPieces, invNoDate: at !== null ? invNoDate : 0, invOut, invTotal: j.invoiced || 0,
                     ...(parts ? { sharePieces, shareOut, restAt, restCarries } : {}) };
      const withContract = j.profitBase ? 1 : 0, gpLines = j.gpJobs ? 1 : 0;
      // A split job's figures on row k: its part there, its bid budget (its
      // bid lines the same share of theirs), the cost still to come where the
      // rest counts, and its earned share.
      const partOn = k => {
        const s = share[k] || { contract: 0, bid: 0, earned: 0 };
        return { contract: s.contract, bid: s.bid, bidLines: j.bid ? j.bidLines * s.bid / j.bid : 0,
                 profitBase: j.profitBase ? s.contract : 0, toCome: k === restAt ? toCome : 0,
                 earned: j.earned ? { ...j.earned, earned: s.earned } : null };
      };
      const lines = [];
      if (at !== null && !parts) {
        const c = cost[at] || 0;
        lines.push({ ...j, ...its, jobs: 1, here: at, at, away: false, costLine: true, invLine: true, actual: c,
                     invoiced: inv[at] || 0,
                     profit: j.profitBase ? j.contract - toCome - c : 0,
                     cost: j.cost == null ? null : toCome + c, withContract,
                     gp: j.gpJobs ? j.earned.earned - c : 0, gpLines });
      } else if (at !== null) {
        const c = cost[at] || 0, pt = partOn(at);
        lines.push({ ...j, ...its, jobs: 1, here: at, at, away: false, costLine: true, invLine: true, contractLine: true, actual: c,
                     invoiced: inv[at] || 0, contract: pt.contract, bid: pt.bid, bidLines: pt.bidLines, profitBase: pt.profitBase,
                     earned: pt.earned,
                     profit: j.profitBase ? pt.contract - pt.toCome - c : 0,
                     cost: j.cost == null ? null : pt.toCome + c, withContract,
                     gp: j.gpJobs ? pt.earned.earned - c : 0, gpLines });
      }
      keys.forEach(k => {
        if (k === at) return;
        // Its cost, its invoices, or both, dated in another row: only a line
        // that carries cost carries a profit and a GP earned.
        const costLine = costKeys.includes(k), invLine = invKeys.includes(k);
        const c = costLine ? cost[k] : 0;
        if (!shareKeys.includes(k)) {
          lines.push({ ...j, ...its, jobs: 0, here: k, at, away: true, costLine, invLine, actual: c,
                       contract: 0, bid: 0, bidLines: 0, invoiced: invLine ? inv[k] : 0, profitBase: 0, subst: false, earned: null,
                       profit: costLine && j.profitBase ? 0 - c : 0, cost: j.cost == null || !costLine ? null : c,
                       withContract: costLine ? withContract : 0,
                       gp: costLine && j.gpJobs ? 0 - c : 0, gpJobs: 0, gpLines: costLine ? gpLines : 0 });
          return;
        }
        // A year's part of its split contract, the job counted in another
        // row: the part and its bid budget, with a profit and a GP earned on it.
        const pt = partOn(k);
        lines.push({ ...j, ...its, jobs: 0, here: k, at, away: true, costLine, invLine, contractLine: true, actual: c,
                     contract: pt.contract, bid: pt.bid, bidLines: pt.bidLines, invoiced: invLine ? inv[k] : 0,
                     profitBase: pt.profitBase, subst: false, earned: pt.earned,
                     profit: j.profitBase ? pt.contract - pt.toCome - c : 0,
                     cost: j.cost == null ? null : pt.toCome + c, withContract,
                     gp: j.gpJobs ? pt.earned.earned - c : 0, gpJobs: 0, gpLines });
      });
      if (!lines.length) return;
      lines.forEach(l => add(v.rows[l.here] || (v.rows[l.here] = bucket()), l));
      // The totals' one line for the job: all of it, where the period leaves
      // none of it out, to the cent the job's own figures carry — of a split
      // contract, the parts the period holds, a part line (contractLine) only
      // where it holds one. A split contract's rest left out takes its cost
      // still to come, and its earned share, out with it, whatever its part.
      const sum  = k => lines.reduce((s, l) => s + (l[k] || 0), 0);
      const whole = at !== null && !out && !shareOut && (!parts || restAt !== null || !restCarries), wholeInv = at !== null && !invOut;
      const any  = k => (lines.some(l => l[k]) ? 1 : 0);
      const parted = !parts ? {} : { contractLine: shareKeys.length > 0, contract: sum('contract'), bid: sum('bid'), bidLines: sum('bidLines'),
                                     profitBase: sum('profitBase'),
                                     earned: j.earned ? { ...j.earned, earned: lines.reduce((s, l) => s + (l.earned ? l.earned.earned : 0), 0) } : null };
      add(v.totals, { ...lines[0], ...parted, here: '*',
                      costLine: Boolean(any('costLine')), invLine: Boolean(any('invLine')),
                      withContract: any('withContract'), gpLines: any('gpLines'),
                      actual: whole ? (j.actual || 0) : sum('actual'),
                      profit: whole ? (j.profit || 0) : sum('profit'),
                      cost:   j.cost == null ? null : whole ? j.cost : sum('cost'),
                      gp:     whole ? (j.gp || 0) : sum('gp'),
                      invoiced: wholeInv ? (j.invoiced || 0) : sum('invoiced') });
      if (at !== null && (costKeys.length > 1 || (costKeys.length === 1 && costKeys[0] !== at) || out)) { v.split++; v.outCost += out; }
      if (at === null && costKeys.length) { v.awayJobs++; v.awayCost += sum('actual'); if (why) v.awayNoMonth++; else if (noDate) v.awayNoDate++; }
      if (at !== null && (invKeys.some(k => k !== at) || invOut)) { v.invSplit++; v.invOutCost += invOut; if (at === '') v.invSplitNoDate++; }
      if (at === null && invKeys.length) { v.invAwayJobs++; v.invAwayCost += sum('invoiced'); if (why) v.invAwayNoMonth++; else if (noDate) v.invAwayNoDate++; }
      if (parts && at !== null && (shareKeys.some(k => k !== at) || shareOut || (restAt === null && restCarries))) { v.contractSplit++; v.contractOut += shareOut; }
      if (parts && at === null && shareKeys.length) { v.contractAwayJobs++; v.contractAway += sum('contract'); if (shareKeys.includes(restAt)) v.contractAwayRest++; }
    });
    view[stage] = v;
  });
  return view;
}

/* History keyed in late. A job brought into the system after it was done
   carries daily entries dated the day they were keyed in — the server dates
   an undated entry the day it is saved — not the days the money went out.
   Counted by those dates, a job finished in 2023 put its whole cost into the
   month it was keyed in. The office files such a job under the year it
   belongs to with Set years. When every dated entry of a completed job so
   filed falls after that year, Cost Booked counts its entries in that year,
   with no month, as the Completed card counts the job; its entries with no
   date that can be read go with them. A job with an entry dated in or before
   its year keeps every entry on its date, as do jobs in any other stage. The
   year, or '' when the job's entries keep their dates.
   Only a year set by hand moves money. A completed job whose entries all
   fall after its Projected Completion may be history keyed in late, or a job
   pushed to a later season whose Projected Completion was never moved, and
   that job's money was spent when its entries say. Its entries keep their
   dates, and Cost Booked names the job (_homeAfterFinish).
   Neither is decided before the job's rows older than 90 days are in hand
   (_drHistoryIn, once the backfill has read them all): an entry dated in or
   before the year may still be on its way, and if that read fails, or stops
   short, the entries keep their dates. */
function _homeLateYear(p) {
  if (!p || !_drHistoryIn(p) || _homeStageOf(p) !== 'done') return '';
  const b = _homeJobYear(p, 'done');
  return b.from === 'year set by hand' && _homeAllAfter(p, b.year + '-12-31') ? b.year : '';
}

/* A completed job counted in its year by its Projected Completion, whose every
   dated entry falls after that day: the day, YYYY-MM-DD, else ''. Its entries
   count on their own dates, and Cost Booked names the job where they count in
   a later month or year than it finished (_homeCostView), so the office can
   file it under its year with Set years if they are history keyed in late,
   move its Projected Completion if the job ran late, or leave warranty and
   punch-list visits where they are. */
function _homeAfterFinish(p) {
  if (!p || !_drHistoryIn(p) || _homeStageOf(p) !== 'done') return '';
  const b = _homeJobYear(p, 'done');
  return b.from === 'Projected Completion' && _homeAllAfter(p, b.date) ? b.date : '';
}

// Whether a job has an entry with a date that can be read, and every such
// entry is dated after `end`, YYYY-MM-DD. A date whose month cannot be read
// ('2024-25-03', a day-first import, sorts after '2024-12-31') is after it
// only when its year is: within the year it cannot be placed.
function _homeAllAfter(p, end) {
  let dated = false;
  for (const r of (p.dailyRows || [])) {
    const d = _dailySortDate(r.date, '');
    if (!d) continue;
    const after = /^\d{4}-(0[1-9]|1[0-2])-/.test(d) ? d > end : d.slice(0, 4) > end.slice(0, 4);
    if (!after) return false;
    dated = true;
  }
  return dated;
}

/** Cost booked by entry date: every job's daily entries, each counted in the
 *  period its own date falls in, whatever the job's status or dates — the
 *  money spent in the period — save a completed job's filed under an earlier
 *  year with Set years (_homeLateYear), which count in that year, with no
 *  month. Rows go as the stages' do: years for every year, months for a year
 *  or less, and the year's entries with no month in 'YYYY-?'. An entry whose
 *  date cannot be read is in the every-year view's '' row and in no year's,
 *  save on a job so filed, where it goes with the job's others. Each row and
 *  the totals split the cost by the stage the job is in now ('other' for one
 *  in none: bidding, on hold or no status), and keep a record per job for the
 *  breakdown. `rowCost` costs an entry as the job's Actual Cost does
 *  (dailyRowCost). Left out of the period, each { cost, entries }:
 *  undatedOut, entries whose date cannot be read; unreadOut, the chosen
 *  year's whose month cannot be read, out of a quarter or a month; lateOut,
 *  the entries of jobs filed under the chosen year, out of a quarter or a
 *  month; lateAway, entries dated in the period that count in another year,
 *  and awayBy the same by the row each entry's date puts it in.
 *  Counted in it: afterIn, the entries on completed jobs whose every entry is
 *  dated after their Projected Completion (_homeAfterFinish) that count in
 *  another row than the one the job finished in — a later year, every year;
 *  a later month, by month — with those jobs, { id, name, date, cost,
 *  entries, later, fileable }, most cost first: `later` where some are dated
 *  in a later year; `fileable` where every entry on the job falls after the
 *  year it finished. A record's `after` is the day where its
 *  entries are named so. afterOut, the dated entries of such jobs that
 *  finished in the period, left out of it, with the jobs alike, `rest` where
 *  a job has entries besides those, most cost first. lateOut and lateAway carry
 *  the number of `jobs` they are on; lateAway the `years` those jobs are
 *  filed under, the years its entries are `dated` in and the jobs' `names`,
 *  each in order. With
 *  `today`, YYYY-MM-DD, `ahead` is the
 *  entries counted that are dated after it. `years` is every year an entry
 *  is dated in, for the year picker. */
function _homeCostView(projects, period, rowCost, today) {
  const bucket = () => ({ jobs: 0, entries: 0, done: 0, ip: 0, aw: 0, other: 0, total: 0, list: [] });
  const tally  = () => ({ cost: 0, entries: 0 });
  const add    = (t, v) => { t.cost += v; t.entries++; };
  const rows = {}, totals = bucket(), years = new Set();
  const undatedOut = tally(), unreadOut = tally(), ahead = tally();
  const lateOut = { cost: 0, entries: 0, jobs: 0 };
  const away = () => ({ cost: 0, entries: 0, jobs: 0, years: [], dated: [], names: [] });
  const lateAway = away(), awayBy = {};
  const afterIn = { cost: 0, entries: 0, jobs: [] }, afterOut = { cost: 0, entries: 0, jobs: [] };
  const y = (period && period.year) || '';
  (projects || []).forEach(p => {
    const stage  = _homeStageOf(p) || 'other';
    const name   = p['project-name'] || 'Untitled Project';
    const status = p['status'] || '';
    const late   = _homeLateYear(p);
    const after  = late ? '' : _homeAfterFinish(p);
    // Whether every entry on it falls after the year it finished: filed under
    // that year with Set years, its entries would count there (_homeLateYear).
    const fileable = Boolean(after) && _homeAllAfter(p, after.slice(0, 4) + '-12-31');
    const mine   = {};
    // The job's whole, added entry by entry in the order its Actual Cost is,
    // so the two round to the same dollar.
    let cost = 0, n = 0, out = false;
    const awayHere = new Set();   // the rows its entries moved away are dated in
    const afterHere = tally(), afterGone = tally();
    // The row the job finished in by its Projected Completion, as Completed
    // counts it, or null when that is outside the period. Its entries are
    // named where they count in another row: in that one they say no more
    // than Completed does — a job finished 04/24 and worked 04/27, after rain.
    const finRow  = after ? _homePeriodRow({ year: after.slice(0, 4), date: after }, period) : null;
    const finHere = Boolean(after) && finRow !== null;
    (p.dailyRows || []).forEach(r => {
      const d = _dailySortDate(r.date, '');
      if (d) years.add(d.slice(0, 4));
      const v = rowCost(r) || 0;
      // The row the entry's own date puts it in, and the one it counts in.
      const own = d ? _homePeriodRow({ year: d.slice(0, 4), date: d }, period) : (y ? null : '');
      const key = late ? _homePeriodRow({ year: late, date: '' }, period) : own;
      if (late && d && own !== null && (y ? key === null : own !== key)) {
        for (const t of [lateAway, awayBy[own] || (awayBy[own] = away())]) {
          add(t, v);
          if (!t.years.includes(late)) t.years.push(late);
          if (!t.dated.includes(d.slice(0, 4))) t.dated.push(d.slice(0, 4));
        }
        awayHere.add(own);
      }
      if (key === null) {
        if (late) { if (late === y && own === null) { add(lateOut, v); out = true; } }
        else if (!d) add(undatedOut, v);
        else if (d.slice(0, 4) === y && !_homeMonthOf({ date: d })) add(unreadOut, v);
        else if (finHere) add(afterGone, v);
        return;
      }
      const x = mine[key] || (mine[key] = { cost: 0, entries: 0, unread: tally(),
                                            named: Boolean(after) && key !== '' && key !== finRow });
      x.cost += v;
      x.entries++;
      if (!late && /\?$/.test(key)) add(x.unread, v);
      cost += v;
      n++;
      if (after && d && key !== finRow) {
        add(afterHere, v);
        if (d.slice(0, 4) > after.slice(0, 4)) afterHere.later = true;
      }
      if (today && !late && d > today && _homeMonthOf({ date: d })) add(ahead, v);
    });
    if (awayHere.size) {
      lateAway.jobs++; lateAway.names.push(name);
      awayHere.forEach(k => { awayBy[k].jobs++; awayBy[k].names.push(name); });
    }
    if (out) lateOut.jobs++;
    if (afterHere.entries) {
      afterIn.cost += afterHere.cost;
      afterIn.entries += afterHere.entries;
      afterIn.jobs.push({ id: p.id, name, date: after, cost: afterHere.cost, entries: afterHere.entries,
                          later: Boolean(afterHere.later), fileable });
    }
    if (afterGone.entries) {
      afterOut.cost += afterGone.cost;
      afterOut.entries += afterGone.entries;
      afterOut.jobs.push({ id: p.id, name, date: after, cost: afterGone.cost, entries: afterGone.entries,
                           rest: (p.dailyRows || []).length > afterGone.entries, fileable });
    }
    const keys = Object.keys(mine);
    if (!keys.length) return;
    // `after` where the record's entries are named (finRow above).
    const rec = x => ({ id: p.id, name, stage, status, cost: x.cost, entries: x.entries, late,
                        after: x.named ? after : '', unread: x.unread });
    const whole = { cost, entries: n, unread: tally(), named: afterHere.entries > 0 };
    keys.forEach(key => {
      const x = mine[key];
      const row = rows[key] || (rows[key] = bucket());
      row.jobs++; row.entries += x.entries; row[stage] += x.cost; row.total += x.cost;
      row.list.push(rec(x));
      whole.unread.cost += x.unread.cost;
      whole.unread.entries += x.unread.entries;
    });
    totals.jobs++; totals.entries += n; totals[stage] += cost; totals.total += cost;
    totals.list.push(rec(whole));
  });
  // Most cost first; the note names them in two kinds (costNotes).
  afterIn.jobs.sort((a, b) => b.cost - a.cost || a.name.localeCompare(b.name));
  afterOut.jobs.sort((a, b) => b.cost - a.cost || a.name.localeCompare(b.name));
  [lateAway, ...Object.values(awayBy)].forEach(t => { t.years.sort(); t.dated.sort(); t.names.sort((a, b) => a.localeCompare(b)); });
  return { rows, totals, undatedOut, unreadOut, lateOut, lateAway, awayBy, afterIn, afterOut, ahead, years: [...years] };
}

/** What was invoiced in the period: every job's invoices (_invLines), each
 *  counted in the period its own date falls in, as Cost Booked counts daily
 *  entries, whatever the job's stage or dates. Rows go as Cost Booked's do:
 *  years for every year, months for a year or less. An invoice with no date —
 *  the Invoiced to Date figure of a job keyed in before invoices were dated,
 *  or a line whose date is still to be set — is in the every-year view's ''
 *  row (No date) and in no year's: there it is noDateOut, { amount,
 *  invoices, jobs: [{ id, name, amount }] }, most first. A line with no
 *  amount carries nothing and is passed over. Each row and the totals keep
 *  { jobs, invoices, amount, list }, a record per job — { id, name, stage,
 *  status, amount, invoices, keys } — for the breakdown. `years` is every year
 *  an invoice is dated in, for the year picker.
 *  Each invoice is counted once wherever it counts. A combined invoice — one
 *  bill shared out over several jobs, each job carrying its share as a line
 *  of its own (`combo`, Turf) — is one invoice in a row's count and the
 *  totals', however many jobs share it, and one on each job's record. A
 *  record's `keys` are what its count counts, for the breakdown's: the
 *  combined invoice's id, or the job's own line. */
function _homeInvoiceView(projects, period) {
  const bucket = () => ({ jobs: 0, invoices: 0, amount: 0, list: [] });
  const rows = {}, totals = bucket(), years = new Set();
  const noDateOut = { amount: 0, invoices: 0, jobs: [] };
  const y = (period && period.year) || '';
  // The invoices each count has counted, by row, over all and with no date:
  // how many of `keys` it has not counted yet, which it then has.
  const seen = {}, seenAll = new Set(), seenNoDate = new Set();
  const fresh = (set, keys) => keys.filter(k => !set.has(k) && set.add(k)).length;
  (projects || []).forEach(p => {
    const name   = p['project-name'] || 'Untitled Project';
    const stage  = _homeStageOf(p) || 'other';
    const status = p['status'] || '';
    const mine = {}, away = { amount: 0, keys: [] };
    let amount = 0;
    const all = [];
    _invLines(p).forEach((l, i) => {
      const v = _invAmount(l.amount);
      if (Math.abs(v) < 0.005) return;
      const d = _invDate(l);
      if (d) years.add(d.slice(0, 4));
      const k = l.combo && typeof l.combo === 'object' && l.combo.id != null ? 'c:' + l.combo.id : 'l:' + p.id + ':' + i;
      const key = d ? _homePeriodRow({ year: d.slice(0, 4), date: d }, period) : (y ? null : '');
      if (key === null) {
        if (!d) { away.amount += v; away.keys.push(k); }
        return;
      }
      const x = mine[key] || (mine[key] = { amount: 0, keys: [] });
      x.amount += v;
      x.keys.push(k);
      amount += v;
      all.push(k);
    });
    if (away.keys.length) {
      noDateOut.amount += away.amount;
      noDateOut.invoices += fresh(seenNoDate, away.keys);
      noDateOut.jobs.push({ id: p.id, name, amount: _invCents(away.amount) });
    }
    const keys = Object.keys(mine);
    if (!keys.length) return;
    const rec = x => { const ks = [...new Set(x.keys)]; return { id: p.id, name, stage, status, amount: _invCents(x.amount), invoices: ks.length, keys: ks }; };
    keys.forEach(key => {
      const x = mine[key];
      const row = rows[key] || (rows[key] = bucket());
      row.jobs++; row.invoices += fresh(seen[key] || (seen[key] = new Set()), x.keys); row.amount += x.amount;
      row.list.push(rec(x));
    });
    totals.jobs++; totals.invoices += fresh(seenAll, all); totals.amount += amount;
    totals.list.push(rec({ amount, keys: all }));
  });
  [totals, ...Object.values(rows)].forEach(b => { b.amount = _invCents(b.amount); });
  noDateOut.amount = _invCents(noDateOut.amount);
  noDateOut.jobs.sort((a, b) => b.amount - a.amount || a.name.localeCompare(b.name));
  return { rows, totals, noDateOut, years: [...years] };
}

/** The part-of-the-year picker, shown once a year is chosen. */
function _homePartPickerHTML(part) {
  const parts = [['', 'Whole year'], ['Q1', 'Q1 · Jan–Mar'], ['Q2', 'Q2 · Apr–Jun'], ['Q3', 'Q3 · Jul–Sep'], ['Q4', 'Q4 · Oct–Dec']]
    .concat(HOME_MONTH_NAMES.map((m, i) => [String(i + 1).padStart(2, '0'), m]));
  return `<select aria-label="Period: part of the year" onchange="setHomePeriod(_homePeriod.year, this.value)">${parts.map(([v, l]) => `
        <option value="${v}"${v === part ? ' selected' : ''}>${l}</option>`).join('')}
      </select>`;
}

/* ── The Home tab's stages, word for word from renderHomeTab ───────────────
   The jobs added up by stage and by the year each counts in, with a record
   per job that the period's views read. */
function _execStages(projectsList) {
  // ── Jobs by stage & year ──
  // Every job that has been won counts in one of three stages, and within its
  // stage under one year (_homeJobYear says which date each stage reads). Each
  // stage carries the figures that mean something for it:
  //   Completed   — contract, bid budget, actual cost, variance, and the GP the
  //                 job closed at. Substantially Complete sits here — the field
  //                 work is done — though its last costs may still be landing,
  //                 so its GP reads off projected cost like a live job's.
  //   In Progress — contract, bid budget, actual spend, variance, projected
  //                 profit, and the GP earned to date on the work in place.
  //   Awarded     — contract (the backlog), bid budget, and projected profit,
  //                 which with nothing spent is the margin it was bid at. Spend
  //                 and variance stay off it: an untouched budget would read as
  //                 money saved on work nobody has started, and spend booked
  //                 early against an awarded job is not swept into live burn.
  // Bidding and On Hold are in none of the three. This replaced one strip that
  // totalled in progress plus awarded; those totals are the two sections added.
  // A job counts in its one year — its count, contract and bid budget — and
  // here it adds up whole: stageYears and stageTotals keep every daily entry
  // and invoice with it. The cards draw from _homePeriodView, which counts
  // each entry's cost, and each invoice, in the year (or month) it is dated,
  // so a job that ran over the new year has each year's cost and billing in
  // that year.
  // Each bucket also keeps a record per job it summed, which the hover
  // breakdown lists, so a figure can always show what it added up.
  const homeStageOf = _homeStageOf;
  const stageBucket = () => ({ jobs: 0, contract: 0, bid: 0, actual: 0, profit: 0, profitBase: 0,
                               gp: 0, gpJobs: 0, subst: 0, noContract: 0, invoiced: 0, list: [] });
  // Added up from the jobs as they are when it runs: for the tab, and again
  // for each change of period (_homePeriodRedraw), which draws the cards
  // alone — rows that land after the tab is drawn, the history older than 90
  // days among them, reach those cards too.
  let stageYears, stageTotals, statusCounts;
  const addUpStages = () => {
    stageYears   = { done: {}, ip: {}, aw: {} };
    stageTotals  = { done: stageBucket(), ip: stageBucket(), aw: stageBucket() };
    statusCounts = { Active: 0, Complete: 0, 'On Hold': 0, 'At Risk': 0 };

    projectsList.forEach(p => {
      // status counts from bid items
      (p.bidItems||[]).forEach(b => {
        if (b.status) statusCounts[b.status] = (statusCounts[b.status] || 0) + 1;
      });
      const stage = homeStageOf(p);
      if (!stage) return;
      const _effBidQty = b => (parseFloat(b.quantity)||0) + (b.change_orders||[]).reduce((s,co)=>s+(parseFloat(co.qty_delta)||0),0);
      const projBid    = (p.bidItems||[]).reduce((s,b) => s + _effBidQty(b) * (parseFloat(b.unit_cost)||0), 0);
      // The bid lines as bid; the rest of the bid budget is what change orders added.
      const projBidLines = (p.bidItems||[]).reduce((s,b) => s + (parseFloat(b.quantity)||0) * (parseFloat(b.unit_cost)||0), 0);
      // Cost to date, how it splits across the years its entries are dated in,
      // and each entry's date and cost, by which a period counts it where it
      // is dated (_homePeriodView).
      let projActual = 0;
      const actualByYear = {}, entries = [];
      (p.dailyRows||[]).forEach(r => {
        const v = dailyRowCost(r);
        const d = _dailySortDate(r.date, '');
        projActual += v;
        actualByYear[d.slice(0, 4)] = (actualByYear[d.slice(0, 4)] || 0) + v;
        entries.push([d, v]);
      });
      const projContract = projectContract(p);
      // Projecting a cost is the expensive part of this loop, so it runs at most
      // once per job and only where a figure reads it.
      let _proj;
      const projCost = () => (_proj === undefined ? (_proj = projectedCostForProject(p)) : _proj);
      // What it has billed to date: its invoices added up, whatever their
      // dates (_invTotal) — whole, as every figure here counts the job; the
      // cards count each invoice by its date, from invLines.
      const job = { contract: projContract, bid: projBid, actual: projActual,
                    profit: 0, profitBase: 0, gp: 0, gpJobs: 0, invoiced: _invTotal(p) };
      // Only a job carrying a contract can contribute a profit figure; without
      // one there is no revenue to subtract the cost from. A finished job's
      // projected cost is its final cost, so there this is the GP it closed at.
      let cost = null, earned = null;
      if (projContract) { cost = projCost(); job.profit = projContract - cost; job.profitBase = projContract; }
      // Earned profit needs both a contract and real spend behind it. Each job
      // earns its contract in proportion to cost to date over projected cost.
      if (stage === 'ip' && projContract > 0 && projActual > 0) {
        earned = gpEarnedToDate(projContract, projActual, projCost());
        job.gp = earned.gp;
        job.gpJobs = 1;
      }
      const subst  = (p['status'] || '') === 'Substantially Complete';
      const basis  = _homeJobYear(p, stage);
      // A contract split by year by hand on the job's card: each year's part
      // of it, and of the bid budget, counts in that year (_homePeriodView) —
      // where cost counts by date, so not on Awarded, which counts a job
      // whole. `contractWhole`, all of it, which the job is billed against.
      const split  = stage === 'aw' ? null : _homeContractYears(p, projContract, projBid);
      // `late`: history keyed in late, filed under its year with Set years —
      // its entries count with it there, as on Cost Booked (_homeLateYear).
      const detail = { ...job, id: p.id, name: p['project-name'] || 'Untitled Project', subst, basis, stage,
                       bidLines: projBidLines, cost, earned, actualByYear, contractWhole: projContract, split,
                       invLines: _invLines(p).map(l => [_invDate(l), _invAmount(l.amount)]),
                       entries, late: _homeLateYear(p) };
      const byYr   = stageYears[stage][basis.year] || (stageYears[stage][basis.year] = stageBucket());
      for (const c of [byYr, stageTotals[stage]]) {
        c.jobs++;
        for (const k in job) c[k] += job[k];
        if (!projContract) c.noContract++;
        if (subst) c.subst++;
        c.list.push(detail);
      }
    });
  };
  addUpStages();
  return { stageYears, stageTotals };
}

/* ── How a figure was compiled: the breakdown a hover opens ────────────────
   The most jobs a hover preview lists, as on the pages; a click lists them
   all (executive.html). */
const STAGE_TIP_MAX = 12;

/* ── The Home tab's figures, word for word from renderHomeTab ──────────────
   The cells, the tiles and their words, for one set of jobs and the period's
   views of them: the stages', Cost Booked's and Invoiced vs Cost's — and the
   breakdown each figure opens, listed from the very records it was summed
   from (stageTipHTML, by the figure's data-sb key). */
function _execFigures(stageYears, stageTotals, period, homeView, costView, invView) {
  // What the breakdowns below call the pages' own escapes, and the user's
  // permission by: the report escapes every text it writes in full, and sets
  // no years — Set years is on each division's Home tab.
  const esc = _execEsc, _cbEsc = _execEsc;
  const perm = { canEdit: false };
  const thisYear   = String(new Date().getFullYear());
  const byMonth    = Boolean(period && period.year);
  const periodName = _homePeriodName(period);
  // Rounded before its sign is read: -$0.30 of returns is $0, not -$0.
  const money0 = v => { const r = Math.sign(v) * Math.round(Math.abs(v)); return (r < 0 ? '-$' : '$') + fmt(Math.abs(r), 0); };
  const posNeg = v => 'color:var(--' + (v >= 0 ? 'green' : 'red') + ')';
  const pctOf    = (a, b) => (b ? a / b * 100 : 0);
  const burnClr  = pct => 'color:var(--' + (pct >= 100 ? 'red' : pct >= 85 ? 'yellow' : 'green') + ')';
  const marginOf = c => (c.profitBase ? c.profit / c.profitBase * 100 : null);
  const signed   = v => `<span style="${posNeg(v)}">${money0(v)}</span>`;
  const plural   = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  // Table cells, by figure. A dash where the figure has nothing to stand on.
  // They read a year's bucket or a single job's record alike.
  const CELL = {
    jobs:     c => c.jobs,
    contract: c => money0(c.contract),
    bid:      c => money0(c.bid),
    actual:   c => money0(c.actual),
    pct:      c => c.bid ? `<span style="${burnClr(pctOf(c.actual, c.bid))}">${fmtPct(pctOf(c.actual, c.bid))}</span>` : '—',
    variance: c => c.bid ? signed(c.bid - c.actual) : '—',
    // A profit or a GP earned stands where a line of a job that carries one
    // is counted — on a row with no contract, the cost dated there of a job
    // counted in another (withContract, gpLines). A margin needs a contract.
    profit:   c => (c.profitBase || c.withContract) ? signed(c.profit) : '—',
    margin:   c => c.profitBase ? `<span style="${posNeg(c.profit)}">${fmtPct(marginOf(c))}</span>` : '—',
    gp:       c => (c.gpJobs || c.gpLines) ? signed(c.gp) : '—',
    invoiced: c => money0(c.invoiced),
  };
  const TIP = {
    contract: 'Contract value — the revised amount where there is one.',
    bid:      'Bid budget, change orders included.',
    actual:   'Cost from daily entries, each counted in the year — by month, the month — it is dated, whatever year its job is counted in. '
            + 'History keyed in late — a completed job filed under a year with Set years, every entry dated after that year — counts them with the job.',
    variance: 'Bid budget of the jobs counted here less the cost counted here. Positive is under budget.',
    profit:   'Contract less cost: a job\'s contract counts where the job does, each daily entry\'s cost where it is dated — '
            + 'a substantially complete job\'s cost still to land with the job.',
    liveProfit: 'Contract less projected final cost: a job\'s contract and its cost still to come count where the job does, '
            + 'its spend to date where each daily entry is dated.',
    wholeProfit: 'Contract less projected cost — with nothing spent yet, its bid budget — each job counted whole.',
    margin:   'Profit as a share of contract value, over the jobs that carry a contract.',
    invoiced: 'Billed: each invoice counted in the year — by month, the month — it is dated, whatever year its job is counted in; '
            + 'one with no date counts with its job.',
  };
  const yearsSpan = st => {
    if (byMonth) return `${({ done: 'finished', ip: 'started', aw: 'set to start' })[st]} in ${periodName}`;
    const ys = Object.keys(stageYears[st]).filter(Boolean).sort();
    return !ys.length ? 'no dates set' : ys.length === 1 ? ys[0] : `${ys[0]} – ${ys[ys.length - 1]}`;
  };
  // A period can hold cost alone, dated in it on jobs counted in another
  // (_homePeriodView): no budget or contract here to set it against.
  // A job counted here whose contract, split by year, has no part here
  // has a contract all the same.
  const marginSub = (t, what) => t.profitBase ? `${fmtPct(marginOf(t))} ${what}`
    : t.withContract ? (t.list.some(j => j.jobs && j.split) ? 'cost of jobs with no part of their contract here' : 'cost of jobs counted elsewhere')
    : 'no contract values';
  // GP earned on lines of jobs counted elsewhere alone: their spend dated
  // here, or a part of a contract split by year (contractLine), which has
  // earned its share in its year.
  const gpSub = t => {
    if (t.gpJobs || !t.gpLines) return `${plural(t.gpJobs, 'job')} with spend`;
    const parts = t.list.some(j => !j.jobs && j.contractLine && j.gpLines);
    const spend = t.list.some(j => !j.jobs && !j.contractLine && j.gpLines);
    return parts ? `parts of contracts${spend ? ', and spend,' : ''} of jobs counted elsewhere` : 'spend of jobs counted elsewhere';
  };
  const burnSub = t => (t.bid ? `${fmtPct(pctOf(t.actual, t.bid))} of bid budget` : 'no bid budget here');
  // A tile reads as its breakdown's head does (CELL): a dash where the figure
  // has nothing to stand on — a variance with no bid budget, a profit or a
  // GP earned that no line of a job with a contract carries.
  const varTile    = t => (t.bid ? money0(t.bid - t.actual) : '—');
  const varSub     = t => (t.bid ? `${t.bid - t.actual >= 0 ? 'under' : 'over'} budget` : 'no bid budget here');
  const profitTile = t => ((t.profitBase || t.withContract) ? money0(t.profit) : '—');
  const gpTile     = t => ((t.gpJobs || t.gpLines) ? money0(t.gp) : '—');
  // What is left to bill: each contract less all its job has invoiced to
  // date (invTotal), whatever the dates, job by job, over the jobs counted
  // here that carry a contract. A job billed past its contract (a change
  // order billed and never keyed into the revised amount) takes nothing off
  // another's balance — added up as one figure, it hid the retention still
  // to bill on the next job — and is counted apart; nor does a job billed
  // with no contract.
  // Of a contract split by year (_homeContractYears), each year's part counts
  // where it falls: what is left to bill is worked from the whole of it.
  const wholeOf = j => ('contractWhole' in j ? j.contractWhole : j.contract);
  // A contract to bill against: a job counted in a year that holds no part
  // of its contract split by year still has one.
  const billsFrom = c => c.profitBase || c.list.some(j => j.jobs && j.split && wholeOf(j));
  const leftToBill = c => c.list.reduce((s, j) => s + (j.jobs && wholeOf(j) ? Math.max(0, wholeOf(j) - (j.invTotal || 0)) : 0), 0);
  const overBilled = c => c.list.reduce((s, j) => s + (j.jobs && wholeOf(j) ? Math.max(0, (j.invTotal || 0) - wholeOf(j)) : 0), 0);
  const billSub = t => {
    // Only parts of contracts split by year, of jobs counted in another
    // period: what is left to bill is worked with the jobs.
    if (!t.jobs && t.profitBase) return Math.abs(t.invoiced) >= 0.5 ? 'invoices of jobs counted elsewhere' : 'parts of contracts of jobs counted elsewhere';
    if (!billsFrom(t)) return !t.jobs && Math.abs(t.invoiced) >= 0.5 ? 'invoices of jobs counted elsewhere' : 'no contract values';
    const left = leftToBill(t), over = overBilled(t);
    const said = [];
    if (left >= 0.5) said.push(`${money0(left)} left to bill`);
    if (over >= 0.5) said.push(`${money0(over)} over contract`);
    return said.length ? said.join(' · ') : 'contracts fully billed';
  };
  // A Left to Bill cell: what is left, what was billed over the contract (in
  // red), or both on a total over jobs of each kind.
  const leftText = (left, over) => [left >= 0.5 || over < 0.5 ? money0(left) : '',
    over >= 0.5 ? `<span style="color:var(--red)">${money0(over)} over</span>` : ''].filter(Boolean).join(' · ');
  // An awarded job billed before its work starts — a school paying ahead:
  // those with invoices counted here. With none here, a job counted here may
  // still have been billed: its invoices count where they are dated.
  const billedAheadSub = t => {
    const n = t.list.filter(j => Math.abs(j.invoiced) >= 0.5).length;
    if (n) return `${plural(n, 'job')} billed ahead of the work`;
    const elsewhere = t.list.filter(j => j.jobs && Math.abs(j.invTotal || 0) >= 0.5).length;
    return elsewhere ? `${plural(elsewhere, 'job')} billed outside ${periodName}` : 'nothing billed yet';
  };
  // f names the figure a tile shows, which is what its breakdown lists.
  const STAGES = [
    { key: 'done', label: 'Completed', color: statusTextColor('Complete'),
      basis: 'by year finished', basisMonth: 'by month finished', own: 'finish date',
      monthTip: 'The month the job finished: its Projected Completion, or for a job with no dates, its last daily entry. A job filed under a year by hand takes the month of its Projected Completion in that year, or has none; so has a job dated by its Start Date alone — its last entry may be a warranty visit, a punch list or the day history was keyed in — and one with a month that cannot be read: it is in its year\'s "month not set" row, and in no quarter or month.',
      // A job's cost counts apart from it, where each entry is dated (costNote).
      verb: 'finished', spend: 'cost', when: 'finished',
      noneIn: n => `No job finished in ${n}.`,
      yearTip: 'The year the job finished: its Projected Completion, else its Start Date, else its last daily entry — unless a year is set for it with Set years.',
      none: 'No completed jobs yet.',
      cols: [['jobs', 'Jobs'], ['contract', 'Contract'], ['invoiced', 'Invoiced Revenue'], ['bid', 'Bid Budget'], ['actual', 'Actual Cost'],
             ['pct', '% of Budget'], ['variance', 'Bid to Actual Variance'], ['profit', 'GP'], ['margin', 'Gross Margin']],
      tiles: t => [
        { f: 'jobs',     label: 'Completed Jobs', value: t.jobs, style: `color:${statusTextColor('Complete')}`, sub: yearsSpan('done') },
        { f: 'contract', label: 'Contract Value', value: money0(t.contract), style: 'color:var(--blue)', sub: 'completed work' },
        { f: 'invoiced', label: 'Invoiced Revenue', value: money0(t.invoiced), style: 'color:#38bdf8', sub: billSub(t) },
        { f: 'bid',      label: 'Bid Budget',     value: money0(t.bid), style: 'color:var(--green)', sub: 'with change orders' },
        { f: 'actual',   label: 'Actual Cost',    value: money0(t.actual), style: burnClr(pctOf(t.actual, t.bid)),
          sub: burnSub(t) },
        { f: 'variance', label: 'Bid to Actual Variance', value: varTile(t), style: posNeg(t.bid - t.actual), sub: varSub(t) },
        { f: 'profit',   label: 'Gross Profit',   value: profitTile(t), style: posNeg(t.profit), sub: marginSub(t, 'margin') },
      ] },
    { key: 'ip', label: 'In Progress', color: statusTextColor('In Progress'),
      basis: 'by year started', basisMonth: 'by month started', own: 'start date',
      monthTip: 'The month the job started: its Start Date, else its first daily entry of work — a material delivery logged ahead of the crew is passed over, unless the job has nothing else yet. A job filed under a year by hand takes the month of its Start Date in that year, or has none; so has a job dated by its Projected Completion alone whose first daily entry of work (with none yet, its first daily entry) is not in that year, and one with a month that cannot be read: it is in its year\'s "month not set" row, and in no quarter or month.',
      verb: 'started', spend: 'spend', when: 'started',
      noneIn: n => `No job in progress started in ${n}.`,
      yearTip: 'The year the job started: its Start Date, else its Projected Completion, else its first daily entry of work (with none yet, its first daily entry) — unless a year is set for it with Set years.',
      none: 'Nothing in progress.',
      cols: [['jobs', 'Jobs'], ['contract', 'Contract'], ['invoiced', 'Invoiced Revenue'], ['bid', 'Bid Budget'], ['actual', 'Actual Spend'],
             ['pct', '% Spent'], ['variance', 'Bid to Actual Variance'], ['profit', 'Proj. Profit'], ['margin', 'Gross Margin'],
             ['gp', 'GP Earned']],
      tiles: t => [
        { f: 'jobs',     label: 'Jobs In Progress', value: t.jobs, style: `color:${statusTextColor('In Progress')}`, sub: yearsSpan('ip') },
        { f: 'contract', label: 'Contract Value',   value: money0(t.contract), style: 'color:var(--blue)', sub: 'in progress jobs' },
        { f: 'invoiced', label: 'Invoiced Revenue', value: money0(t.invoiced), style: 'color:#38bdf8', sub: billSub(t) },
        { f: 'bid',      label: 'Bid Budget',       value: money0(t.bid), style: 'color:var(--green)', sub: 'with change orders' },
        { f: 'actual',   label: 'Actual Spend',     value: money0(t.actual), style: burnClr(pctOf(t.actual, t.bid)),
          sub: burnSub(t) },
        { f: 'variance', label: 'Bid to Actual Variance', value: varTile(t), style: posNeg(t.bid - t.actual), sub: varSub(t) },
        { f: 'profit',   label: 'Projected Profit', value: profitTile(t), style: posNeg(t.profit), sub: marginSub(t, 'margin') },
        { f: 'gp',       label: 'GP Earned to Date', value: gpTile(t), style: posNeg(t.gp),
          sub: gpSub(t) },
      ] },
    { key: 'aw', label: 'Awarded', color: statusTextColor('Awarded'),
      basis: 'by scheduled start', basisMonth: 'by month set to start', own: 'start date',
      monthTip: 'The month the job is set to start: its Start Date, or for a job with no dates, a daily entry logged ahead of the start. A job filed under a year by hand takes the month of its Start Date in that year, or has none; so has a job dated by its Projected Completion alone — an entry logged ahead of the start says nothing of when it starts — and one with a month that cannot be read: it is in its year\'s "month not set" row, and in no quarter or month.',
      verb: null,   // no cost on it: a job counts here whole, but for its invoices
      when: 'set to start',
      noneIn: n => `No awarded job is set to start in ${n}.`,
      yearTip: 'The year the job is set to start: its Start Date, else its Projected Completion, else a daily entry logged ahead of the start — unless a year is set for it with Set years.',
      none: 'Nothing awarded and waiting.',
      // Invoiced: a school can pay for a job before the work starts.
      cols: [['jobs', 'Jobs'], ['contract', 'Contract'], ['invoiced', 'Invoiced Revenue'], ['bid', 'Bid Budget'], ['profit', 'Proj. Profit'], ['margin', 'Gross Margin']],
      tiles: t => [
        { f: 'jobs',     label: 'Awarded Jobs',     value: t.jobs, style: `color:${statusTextColor('Awarded')}`, sub: yearsSpan('aw') },
        { f: 'contract', label: 'Awarded Backlog',  value: money0(t.contract), style: `color:${statusTextColor('Awarded')}`,
          sub: 'won, not started' },
        { f: 'invoiced', label: 'Invoiced Revenue', value: money0(t.invoiced), style: 'color:#38bdf8', sub: billedAheadSub(t) },
        { f: 'bid',      label: 'Bid Budget',       value: money0(t.bid), style: 'color:var(--green)', sub: 'with change orders' },
        { f: 'profit',   label: 'Projected Profit', value: profitTile(t), style: posNeg(t.profit), sub: marginSub(t, 'bid margin') },
      ] },
  ];
  // "a, b and c"
  const andList = xs => (xs.length > 1 ? `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}` : xs[0] || '');
  // The period pickers: a year (every year with a job in one of the stages or
  // an entry, and this one), then — once a year is chosen — a part of it.
  const periodYears = () => {
    const ys = new Set([thisYear]);
    Object.keys(stageYears).forEach(s => Object.keys(stageYears[s]).forEach(y => { if (y) ys.add(y); }));
    // The years a contract split by year counts a part in (_homeContractYears).
    Object.keys(stageTotals).forEach(s => stageTotals[s].list.forEach(j => { if (j.split) Object.keys(j.split.parts).forEach(y => ys.add(y)); }));
    costView.years.forEach(y => ys.add(y));
    invView.years.forEach(y => ys.add(y));
    if (period.year) ys.add(period.year);
    return [...ys].sort((a, b) => b.localeCompare(a));
  };
  // ── Cost booked: the money spent in the period ──
  // The stages count a job whole, in the period of the one date its stage
  // reads. This card counts money where it was spent: every daily entry in
  // the period its own date falls in, on any job, split by the stage the job
  // is in now. Its figures carry data-sb="cost|row|field" like the stages'.
  const CB_STAGE = { done: 'Completed', ip: 'In Progress', aw: 'Awarded', other: 'Other' };
  // Each figure's name, on its tile and at the head of its breakdown.
  const CB_LABEL = { total: 'Cost Booked', done: 'On Completed Jobs', ip: 'On Jobs In Progress', aw: 'On Awarded Jobs',
                     other: 'On Other Jobs', jobs: 'Jobs With Entries' };
  const CB_NOW   = { done: 'completed', ip: 'in progress', aw: 'awarded', other: 'bidding, on hold or with no status' };
  const cbCell   = (k, c) => (k === 'jobs' ? c.jobs : money0(c[k]));
  const entries  = n => `${n} ${n === 1 ? 'entry' : 'entries'}`;
  const cbSome   = o => `${entries(o.entries)} (${money0(o.cost)})`;
  // Entries dated in `where` that count in the year their job is filed under,
  // the job named: a warranty visit logged on a job filed so counts there
  // too, and the count alone did not say on which job.
  // A name two jobs share is listed once, with how many: listed twice, it took
  // the place another job's name was due, and told the two apart no better.
  const cbAway   = (o, where) => {
    const by  = new Map();
    (o.names || []).forEach(n => by.set(n, (by.get(n) || 0) + 1));
    const ns  = [...by].map(([n, k]) => _cbEsc(n) + (k > 1 ? ` (${k} jobs)` : ''));
    const who = !ns.length ? (o.jobs === 1 ? (o.entries === 1 ? 'its job' : 'their job') : `their ${o.jobs} jobs`)
              : andList(ns.length > 3 ? [...ns.slice(0, 3), `${[...by.values()].slice(3).reduce((s, k) => s + k, 0)} more`] : ns);
    return `${cbSome(o)} dated in ${where} ${o.entries === 1 ? 'counts' : 'count'} in ${andList(o.years)}, `
      + `the ${o.years.length === 1 ? 'year' : 'years'} ${who} ${o.jobs === 1 ? 'is' : 'are'} filed under with Set years`;
  };
  const CB_TIP   = 'Each daily entry counts in the period its own date falls in, on any job and whatever its status or dates: the money spent in it. '
                 + 'A completed job filed under a year with Set years, every entry dated after that year — history keyed in late — counts them in that year, with no month. '
                 + 'Costed as each job\'s Actual Cost is — the entry\'s imported total where it has one, else its labor, equipment and material — and split by the stage each job is in now.';
  const costTiles = () => {
    const cbOther = costView.totals.list.some(j => j.stage === 'other');
    const CB_COLS = [['jobs', 'Jobs'], ['done', 'Completed'], ['ip', 'In Progress'], ['aw', 'Awarded']]
      .concat(cbOther ? [['other', 'Other']] : []).concat([['total', 'Total']]);
    const t    = costView.totals;
    const keys = Object.keys(costView.rows).sort(_homePeriodOrder);
    const ys   = keys.filter(k => /^\d{4}$/.test(k)).sort();
    const span = byMonth ? periodName : !ys.length ? 'no dates set' : ys.length === 1 ? ys[0] : `${ys[0]} – ${ys[ys.length - 1]}`;
    // A share means something only of a total above nothing, with no part
    // below nothing: returns can make either untrue.
    const shares = t.total >= 0.5 && ['done', 'ip', 'aw', 'other'].every(k => t[k] > -0.005);
    const share = v => (shares ? `${fmtPct(v / t.total * 100)} of the cost` : '');
    const tiles = [
      { f: 'total', label: CB_LABEL.total, value: money0(t.total), style: 'color:var(--stage)', sub: span },
      { f: 'done',  label: CB_LABEL.done,  value: money0(t.done), style: '', sub: share(t.done) },
      { f: 'ip',    label: CB_LABEL.ip,    value: money0(t.ip),   style: '', sub: share(t.ip) },
      { f: 'aw',    label: CB_LABEL.aw,    value: money0(t.aw),   style: '', sub: share(t.aw) },
    ].concat(cbOther ? [{ f: 'other', label: CB_LABEL.other, value: money0(t.other), style: '', sub: 'bidding, on hold or no status' }] : [])
     .concat([{ f: 'jobs', label: CB_LABEL.jobs, value: t.jobs, style: '', sub: entries(t.entries) }]);
    return { t, tiles, CB_COLS, cbOther };
  };
  // A cost figure's breakdown: the jobs whose entries make it, each with its
  // cost and entries, high to low, and the total that is the figure. A row's
  // own cell, like its Jobs, lists every job on the row. The stage a job is
  // in now goes under its name, so the cost stays in view on a phone.
  const costTipHTML = (yr, field, full) => {
    const all = yr === '*';
    const c   = all ? costView.totals : costView.rows[yr];
    const f   = field === 'year' ? 'jobs' : field;
    if (!c || !CB_LABEL[f]) return '';
    const only  = CB_STAGE[f] ? f : null;
    const list  = c.list.filter(j => !only || j.stage === only).slice()
      .sort((a, b) => b.cost - a.cost || a.name.localeCompare(b.name));
    const shown = full ? list : list.slice(0, STAGE_TIP_MAX);
    const where = all ? periodName : _homePeriodLabel(yr);
    const lateHere = list.some(j => j.late);
    // The entries dated in the figure's period that count in another year:
    // a year chosen, all of them; every year, those of the row's year.
    const gone = all ? (byMonth ? costView.lateAway : null) : (/^\d{4}(-\d{2})?$/.test(yr) ? costView.awayBy[yr] : null);
    const which = yr === '' ? 'each daily entry whose date cannot be read'
                : all && !byMonth ? 'every daily entry'
                : /\?$/.test(yr) ? `each daily entry counted in ${yr.slice(0, 4)} with no month`
                : `each daily entry dated in ${where}${lateHere ? ' or counted in it by Set years' : ''}`;
    const how   = (f === 'jobs'
      ? `The jobs with ${which.replace(/^(every|each) /, 'a ')}, whatever their status or dates.`
      : `${which.charAt(0).toUpperCase() + which.slice(1)}${only ? ` on a job now ${CB_NOW[only]}` : ''}, costed as the job's Actual Cost is — its imported total where it has one, else its labor, equipment and material — added up by job.`)
      + (lateHere ? ' A completed job filed under a year with Set years, every entry dated after that year, counts them in that year, with no month.' : '')
      + (gone && gone.entries && (!only || only === 'done') ? ` Left out: ${cbAway(gone, where)}.` : '');
    const sum   = k => list.reduce((s, j) => s + j[k], 0);
    const jobCell = j => _cbEsc(j.name) + [`now ${esc(j.status || 'with no status')}`,
        j.late ? `filed under ${j.late} with Set years, every entry dated after it: counted in ${j.late}, with no month` : '',
        j.after ? `every entry dated after its ${_homeBasisText({ from: 'Projected Completion', date: j.after })}` : '',
        j.unread.entries ? `${entries(j.unread.entries)} whose month cannot be read` : '']
      .filter(Boolean).map(s => `<div class="stage-tip-sub">${s}</div>`).join('');
    return `
      <div class="stage-tip-head"><span>Cost booked · ${esc(where)}</span>${full ? '<button type="button" class="stage-tip-close" aria-label="Close">&#10005;</button>' : ''}</div>
      <div class="stage-tip-fig"><span>${CB_LABEL[f]}</span><strong>${cbCell(f, c)}</strong></div>
      <div class="stage-tip-how">${how}</div>
      <table class="stage-tip-table">
        <thead><tr><th>Job</th><th class="hl">Cost Booked</th><th>Entries</th></tr></thead>
        <tbody>${shown.map(j => `<tr><td>${jobCell(j)}</td><td class="hl">${money0(j.cost)}</td><td>${j.entries}</td></tr>`).join('')}</tbody>
        ${list.length > 1 ? `<tfoot><tr><td>Total · ${plural(list.length, 'job')}</td><td class="hl">${money0(sum('cost'))}</td><td>${sum('entries')}</td></tr></tfoot>` : ''}
      </table>
      ${list.length > shown.length ? `<div class="stage-tip-more">…and ${list.length - shown.length} more. Click the figure to see them all.</div>` : ''}`;
  };
  // ── Invoiced against cost: what was billed in the period, and spent ──
  // Cost Booked counts money where it was spent. This counts the bills where
  // they were sent — every invoice in the period its own date falls in, on
  // any job — and sets them against the cost booked in the same period, row
  // for row, so a job billed over two years shows in each what it billed and
  // spent there. Its figures carry data-sb="inv|row|field" like the stages'.
  const IV_LABEL = { amount: 'Invoiced', cost: 'Cost Booked', diff: 'Invoiced Less Cost', margin: 'Margin', jobs: 'Jobs Invoiced' };
  const IV_TIP   = 'Each invoice counts in the period its own date falls in, on any job and whatever its stage or dates: the money billed in it. '
                 + 'Invoices are keyed on each job\'s project card, under Contract & Financials. One with no date — the Invoiced to Date of a job keyed in before invoices were dated — counts in no year until it is dated. '
                 + 'Cost Booked is the card above, row for row, and Invoiced Less Cost is what was billed in the period less what was spent in it.';
  // A row's figures, '*' for the period's: invoiced, the cost booked in it,
  // and the one less the other.
  const ivFig = k => {
    const i = k === '*' ? invView.totals : invView.rows[k];
    const c = k === '*' ? costView.totals : costView.rows[k];
    const amount = i ? i.amount : 0, cost = c ? c.total : 0;
    return { amount, cost, diff: amount - cost, jobs: i ? i.jobs : 0, invoices: i ? i.invoices : 0 };
  };
  // Invoices with no date and entries whose date cannot be read are each in
  // the No date row, and nothing says the one was for the other: that row sets
  // neither against the other. Nor does a "month not set" row, which holds
  // entries alone: an invoice always has its month.
  const IV_SETS = { diff: true, margin: true };
  const ivMargin = r => (r.amount >= 0.5 ? `<span style="${posNeg(r.diff)}">${fmtPct(r.diff / r.amount * 100)}</span>` : '—');
  const ivCell = (k, r) => (k === 'amount' ? money0(r.amount) : k === 'cost' ? money0(r.cost)
                          : k === 'diff' ? signed(r.diff) : k === 'margin' ? ivMargin(r) : r.jobs);
  const invoiceTiles = () => {
    const keys = [...new Set([...Object.keys(invView.rows), ...Object.keys(costView.rows)])].sort(_homePeriodOrder);
    const t    = ivFig('*');
    // Any invoice at all, in this period or another (years): a period with
    // cost and no invoice of its own is the comparison the card is for —
    // work done and not yet billed — not "No invoices yet".
    const any  = invView.years.length > 0 || invView.totals.invoices > 0 || invView.noDateOut.invoices > 0;
    const IV_COLS = [['amount', 'Invoiced'], ['cost', 'Cost Booked'], ['diff', 'Invoiced Less Cost'], ['margin', 'Margin']];
    const tiles = [
      { f: 'amount', label: IV_LABEL.amount, value: money0(t.amount), style: 'color:var(--stage)',
        sub: t.invoices ? `${plural(t.invoices, 'invoice')} on ${plural(t.jobs, 'job')}` : `none dated in ${periodName}` },
      { f: 'cost',   label: IV_LABEL.cost,   value: money0(t.cost), style: '', sub: 'as the card above' },
      { f: 'diff',   label: IV_LABEL.diff,   value: money0(t.diff), style: posNeg(t.diff),
        // Credits over what was billed (a credit memo, keyed as a negative
        // amount): no margin, and not "nothing invoiced" beside the invoices.
        sub: (t.amount >= 0.5 ? `${fmtPct(t.diff / t.amount * 100)} of what was invoiced`
          : t.amount <= -0.5 ? 'more credited than invoiced' : 'nothing invoiced')
          + (!byMonth && invView.rows[''] ? `, ${money0(invView.rows[''].amount)} with no date in it` : '') },
    ];
    return { t, tiles, IV_COLS, keys, any };
  };
  // A figure's breakdown: the jobs it is made of, each with what was invoiced
  // and the cost booked in the row, high to low. Cost Booked's own figure
  // lists its jobs as the card above does.
  const ivJobs = yr => {
    const i = yr === '*' ? invView.totals : invView.rows[yr];
    const c = yr === '*' ? costView.totals : costView.rows[yr];
    const by = new Map();
    const at = j => by.get(String(j.id)) || by.set(String(j.id), { id: j.id, name: j.name, stage: j.stage, status: j.status,
                                                                   amount: 0, invoices: 0, keys: [], cost: 0 }).get(String(j.id));
    (i ? i.list : []).forEach(j => { const r = at(j); r.amount += j.amount; r.invoices += j.invoices; r.keys.push(...(j.keys || [])); });
    (c ? c.list : []).forEach(j => { at(j).cost += j.cost; });
    return [...by.values()];
  };
  const invTipHTML = (yr, field, full) => {
    if (field === 'cost') return costTipHTML(yr, 'total', full);
    const f    = field === 'year' ? 'amount' : field;
    if (!IV_LABEL[f]) return '';
    const all  = yr === '*';
    const r    = ivFig(yr);
    const billedOnly = f === 'amount' || f === 'jobs';
    const list = ivJobs(yr).filter(j => !billedOnly || Math.abs(j.amount) >= 0.005)
      .sort((a, b) => (billedOnly ? b.amount - a.amount : (b.amount - b.cost) - (a.amount - a.cost)) || a.name.localeCompare(b.name));
    const shown = full ? list : list.slice(0, STAGE_TIP_MAX);
    const where = all ? periodName : _homePeriodLabel(yr);
    const which = yr === '' ? 'with no date' : all && !byMonth ? 'in every year' : `dated in ${where}`;
    // A combined invoice among them: on each job it is shared over, counted once.
    const shared = list.some(j => (j.keys || []).some(k => k.startsWith('c:')));
    const how = billedOnly
      ? `Each invoice ${which}, on any job, added up by job.${yr === '' ? ' It counts in no year until it is dated on the job\'s project card.' : ''}`
        + (shared ? ' A combined invoice, one bill shared out over several jobs, is on each job at its share and counts once in the total.' : '')
      : `What each job invoiced ${which}, less the cost booked ${yr === '' ? 'on its daily entries whose date cannot be read' : `in ${all && !byMonth ? 'every year' : where}`}, as Cost Booked counts it. `
        + (f === 'margin' ? 'The margin is the total less the cost, over the total invoiced.' : 'Added up by job.');
    const cols = billedOnly ? [['amount', 'Invoiced'], ['invoices', 'Invoices']]
                            : [['amount', 'Invoiced'], ['cost', 'Cost Booked'], ['diff', 'Difference']];
    const cell = (k, j) => (k === 'amount' ? money0(j.amount) : k === 'cost' ? money0(j.cost)
                          : k === 'diff' ? signed(j.amount - j.cost) : j.invoices);
    const sum  = k => list.reduce((s, j) => s + (k === 'diff' ? j.amount - j.cost : j[k]), 0);
    const foot = k => (k === 'amount' ? money0(sum('amount')) : k === 'cost' ? money0(sum('cost'))
                     : k === 'diff' ? signed(sum('diff')) : new Set(list.flatMap(j => j.keys || [])).size);
    const nameCell = j => _cbEsc(j.name) + `<div class="stage-tip-sub">now ${esc(j.status || 'with no status')}</div>`;
    return `
      <div class="stage-tip-head"><span>Invoiced vs cost · ${esc(where)}</span>${full ? '<button type="button" class="stage-tip-close" aria-label="Close">&#10005;</button>' : ''}</div>
      <div class="stage-tip-fig"><span>${IV_LABEL[f]}</span><strong>${ivCell(f, r)}</strong></div>
      <div class="stage-tip-how">${how}</div>
      ${list.length ? `<table class="stage-tip-table">
        <thead><tr><th>Job</th>${cols.map(([k, h]) => `<th${k === (billedOnly ? 'amount' : 'diff') ? ' class="hl"' : ''}>${h}</th>`).join('')}</tr></thead>
        <tbody>${shown.map(j => `<tr><td>${nameCell(j)}</td>${cols.map(([k]) => `<td${k === (billedOnly ? 'amount' : 'diff') ? ' class="hl"' : ''}>${cell(k, j)}</td>`).join('')}</tr>`).join('')}</tbody>
        ${list.length > 1 ? `<tfoot><tr><td>Total · ${plural(list.length, 'job')}</td>${cols.map(([k]) => `<td${k === (billedOnly ? 'amount' : 'diff') ? ' class="hl"' : ''}>${foot(k)}</td>`).join('')}</tr></tfoot>` : ''}
      </table>` : `<div class="stage-tip-note">No invoice ${which}.</div>`}
      ${list.length > shown.length ? `<div class="stage-tip-more">…and ${list.length - shown.length} more. Click the figure to see them all.</div>` : ''}`;
  };
  // ── How each figure was compiled: the hover breakdown ──
  // Lists the job records a figure was summed from, one row a job, with the
  // columns that make the figure and a total that IS the figure. The column
  // the figure itself is drawn from is highlighted.
  const $0     = money0;
  const nz     = v => Math.abs(v) >= 0.5;     // shows as something other than $0
  const sumOf  = (list, f) => list.reduce((s, j) => s + (f(j) || 0), 0);
  const byYearDesc = (a, b) => (a === '' ? 1 : b === '' ? -1 : b.localeCompare(a));
  const headOf = (st, k, fallback) => (st.cols.find(([c]) => c === k) || [])[1] || fallback;
  // By month, the date a job's month came from when its year came from the
  // other kind (_homeMonthDate): a Start Date's year, a last entry's month.
  const monthFrom = j => {
    if (!byMonth || !j.basis.own || !_homeMonthOf(j.basis, j.stage)) return '';
    const d = _homeMonthDate(j.basis, j.stage);
    return d && d !== j.basis.date ? `<div class="stage-tip-sub">month from its ${_homeBasisText(j.basis.own)}</div>` : '';
  };
  const TIP_COL = {
    year:     { h: () => (byMonth ? 'Month' : 'Year'), cell: j => _homePeriodLabel(_homePeriodRow(j.basis, period, j.stage)), tot: () => '' },
    basis:    { h: () => 'Counted by', cell: j => _homeBasisText(j.basis) + monthFrom(j), tot: () => '' },
    contract: { h: st => headOf(st, 'contract', 'Contract'), cell: j => j.profitBase ? $0(j.contract) : '—', tot: c => $0(c.contract) },
    bidLines: { h: () => 'Bid Lines',  cell: j => $0(j.bidLines), tot: c => $0(sumOf(c.list, j => j.bidLines)) },
    bidCOs:   { h: () => 'Change Orders',
                cell: j => nz(j.bid - j.bidLines) ? signed(j.bid - j.bidLines) : '—',
                tot:  c => { const v = c.bid - sumOf(c.list, j => j.bidLines); return nz(v) ? signed(v) : '—'; } },
    bid:      { h: st => headOf(st, 'bid', 'Bid Budget'), cell: j => (j.away && !j.contractLine ? '—' : $0(j.bid)), tot: c => $0(c.bid) },
    actual:   { h: st => headOf(st, 'actual', 'Actual'), cell: j => $0(j.actual), tot: c => $0(c.actual) },
    pct:      { h: st => headOf(st, 'pct', '% Spent'), cell: j => CELL.pct(j), tot: c => CELL.pct(c) },
    // With no bid budget in the figure there is no variance to split: "—" on
    // every line, as on its head and total; with one, each line's share.
    variance: { h: () => 'Bid to Actual Variance', cell: (j, c) => (c && !c.bid ? '—' : signed(j.bid - j.actual)), tot: c => CELL.variance(c) },
    // The cost a profit is worked from: on a row, the cost counted there —
    // a live job's cost still to come with it — over every year, all of it.
    cost:     { h: st => st.key === 'done' ? 'Cost' : 'Proj. Cost',
                cell: j => j.cost == null ? '—' : $0(j.cost),
                tot:  c => (c.profitBase || c.withContract) ? $0(c.profitBase - c.profit) : '—' },
    profit:   { h: st => headOf(st, 'profit', 'Profit'), cell: j => CELL.profit(j), tot: c => CELL.profit(c) },
    margin:   { h: () => 'Gross Margin', cell: j => CELL.margin(j), tot: c => CELL.margin(c) },
    gpPct:    { h: () => '% Complete', cell: j => j.earned ? fmtPct(j.earned.pct * 100) : '—', tot: () => '' },
    earned:   { h: () => 'Earned', cell: j => j.earned ? $0(j.earned.earned) : '—',
                tot: c => $0(sumOf(c.list, j => j.earned && j.earned.earned)) },
    spent:    { h: () => 'Cost to Date', cell: j => (j.earned || j.gpLines) ? $0(j.actual) : '—',
                tot: c => $0(sumOf(c.list, j => (j.earned || j.gpLines) && j.actual)) },
    gp:       { h: () => 'GP Earned', cell: j => CELL.gp(j), tot: c => CELL.gp(c) },
    invoiced: { h: () => 'Invoiced Revenue', cell: j => $0(j.invoiced), tot: c => $0(c.invoiced) },
    // Under Invoiced, the contract Left to Bill is worked from: a job's whole
    // contract — one split by year whole too (wholeOf) — on its line; a job
    // counted elsewhere adds only its invoices dated here.
    wholeContract: { h: st => headOf(st, 'contract', 'Contract'), cell: j => (j.jobs && wholeOf(j) ? $0(wholeOf(j)) : '—'),
                     tot: c => $0(sumOf(c.list, j => j.jobs && wholeOf(j))) },
    left:     { h: () => 'Left to Bill',
                cell: j => (j.jobs && wholeOf(j)) ? leftText(Math.max(0, wholeOf(j) - (j.invTotal || 0)), Math.max(0, (j.invTotal || 0) - wholeOf(j))) : '—',
                tot:  c => billsFrom(c) ? leftText(leftToBill(c), overBilled(c)) : '—' },
  };
  // Which columns explain which figure, and how the jobs are ordered: by the
  // figure, high to low, with any job the figure leaves out at the bottom.
  const COST_COLS = ['bid', 'actual', 'pct', 'variance'];
  const PROFIT_COLS = ['contract', 'cost', 'profit', 'margin'];
  // `own`: a figure of the jobs counted in the row alone, which a job whose
  // cost alone counts there (an away line, _homePeriodView) adds nothing to.
  const TIP_FIG = {
    jobs:     { own: true, cols: all => all ? ['year', 'basis'] : ['basis'], hl: 'basis' },
    contract: { own: true, cols: () => ['contract'], key: j => j.profitBase ? j.contract : -Infinity },
    bid:      { own: true, cols: () => ['bidLines', 'bidCOs', 'bid'], key: j => j.bid },
    actual:   { cols: () => COST_COLS, key: j => j.actual },
    pct:      { cols: () => COST_COLS, key: j => j.bid ? j.actual / j.bid : -Infinity },
    variance: { cols: () => COST_COLS, key: j => j.bid - j.actual },
    profit:   { cols: () => PROFIT_COLS, key: j => (j.profitBase || j.withContract) ? j.profit : -Infinity },
    margin:   { cols: () => PROFIT_COLS, key: j => j.profitBase ? j.profit / j.profitBase : -Infinity },
    gp:       { cols: () => ['contract', 'gpPct', 'earned', 'spent', 'gp'], key: j => (j.gpJobs || j.gpLines) ? j.gp : -Infinity },
    // Invoiced lists too each job counted elsewhere whose invoices dated
    // here count here (invLine), as a figure of cost lists those whose cost
    // does (costLine); each job's contract whole, as Left to Bill is worked.
    invoiced: { inv: true, cols: () => ['wholeContract', 'invoiced', 'left'], key: j => j.invoiced },
  };
  // How a figure is worked, for its breakdown; `all` for the totals. Over
  // every year the totals are each job whole; a row, and the totals of a
  // year or less, count each daily entry's cost, and each invoice, where it
  // is dated (_homePeriodView), and the rest of a job where the job is counted.
  const unitOf = () => (byMonth ? 'month' : 'year');
  const costOf = st => (st.key === 'done' ? 'cost' : 'spend to date');
  const wholeJobs = all => all && !byMonth;
  const ranOver = st => (byMonth ? `a job worked over several months has each month's ${st.spend} in that month`
                                 : `a job that ran over two years has each year's ${st.spend} in that year`);
  const HOW = {
    jobs:     (st, all) => all ? `${byMonth ? st.monthTip : st.yearTip} Each job counts in its one ${unitOf()}${st.verb ? `: its contract and bid budget with it, while its ${st.spend} counts in the ${unitOf()} each daily entry is dated, and its invoices in the ${unitOf()} each is dated` : `: its contract, bid budget and projected profit with it, while its invoices count in the ${unitOf()} each is dated`}.${byMonth ? ` Only the jobs whose ${st.own} falls in ${periodName} are here${period.part ? '' : `, with the rest of ${period.year}'s, those with no month, in the "month not set" row`}.` : ''}`
                               : `${byMonth ? st.monthTip : st.yearTip} ${st.verb ? `The contract and bid budget on this row are these jobs'; ${st.spend} counts in the ${unitOf()} each daily entry is dated, and invoices in the ${unitOf()} each is dated, whatever job they are on.` : `The contract, bid budget and projected profit on this row are these jobs'; invoices count in the ${unitOf()} each is dated, whatever job they are on.`}`,
    contract: () => "Each job's contract value — the revised amount where there is one — added up.",
    bid:      () => "Each job's bid lines (quantity × unit cost) plus what its change orders added, added up.",
    actual:   (st, all) => (wholeJobs(all)
      ? `Each job's ${costOf(st)} from its daily entries, added up. In the rows, each entry counts in the year it is dated, whatever year its job ${st.verb} in.`
      : `Each daily entry's ${st.spend} counts in the ${unitOf()} it is dated, whatever ${unitOf()} its job ${st.verb} in — so ${ranOver(st)}, while its contract and bid budget stay in the ${unitOf()} it ${st.verb}. Where a job's ${st.spend} is split, the split is under its name.`),
    pct:      (st, all) => (wholeJobs(all) ? 'Total actual ÷ total bid budget — worked on the totals, so a bigger job weighs more.'
      : `The ${costOf(st)} counted here ÷ the bid budget of the jobs counted here — worked on the totals, so a bigger job weighs more. A job's ${st.spend} dated in another ${unitOf()} counts there, with none of its budget.`),
    variance: (st, all) => (wholeJobs(all) ? 'Each job\'s bid budget less its actual cost, added up. Positive is under budget.'
      : `The bid budget of the jobs counted here less the ${costOf(st)} counted here. Positive is under budget. A job's ${st.spend} dated in another ${unitOf()} counts there, with none of its budget.`),
    profit:   (st, all) => {
      if (st.key === 'aw') return 'Contract value less projected cost — with nothing spent yet, its bid budget — for each job with a contract, added up.';
      if (wholeJobs(all)) {
        return ({ done: 'Contract value less final cost, for each job with a contract, added up. A substantially complete job uses its projected cost while its last costs land.',
                  ip:   'Contract value less projected final cost, for each job with a contract, added up.' })[st.key]
          + ' In the rows, each daily entry\'s cost counts in the year it is dated.';
      }
      return ({ done: `Contract value less cost, over the jobs with a contract: a job's contract counts in the ${unitOf()} it finished, each daily entry's cost in the ${unitOf()} it is dated — so a ${unitOf()} can carry cost of a job that finished in another. A substantially complete job's cost still to land counts with the job.`,
                ip:   `Contract value less projected final cost, over the jobs with a contract: a job's contract and its cost still to come count in the ${unitOf()} it started, its spend to date in the ${unitOf()} each daily entry is dated.` })[st.key];
    },
    margin:   (st, all) => (wholeJobs(all) || !st.verb ? 'Total profit ÷ total contract value, over the jobs with a contract — worked on the totals, so a bigger job weighs more.'
      : 'The profit counted here ÷ the contract value counted here, over the jobs with a contract — worked on the totals, so a bigger job weighs more.'),
    gp:       (st, all) => 'Each job earns its contract in proportion to cost to date over projected cost (its % complete). GP earned is that earned share of the contract less cost to date, added up.'
      + (wholeJobs(all) ? ' In the rows, each daily entry\'s cost counts in the year it is dated.'
                        : ` The earned share counts in the ${unitOf()} the job started, its cost to date in the ${unitOf()} each daily entry is dated.`),
    invoiced: (st, all) => (wholeJobs(all)
      ? "Each job's invoices added up: what it has billed to date. In the rows, each invoice counts in the year it is dated, one with no date with its job."
      : `Each invoice counts in the ${unitOf()} it is dated, whatever ${unitOf()} its job ${st.verb ? st.when : `is ${st.when}`} in — one with no date with its job — so a job billed over several ${unitOf()}s has each one's invoices in it. Where a job's invoices are split, the split is under its name. Invoiced vs Cost, below, has what was billed in each period.`)
      + " Left to Bill is a job's contract value less all it has billed to date, on a job with a contract; a job billed past its contract shows by how much, and takes nothing off another's."
      + (st.key === 'aw' ? ' On an awarded job, Invoiced Revenue is what was billed before the work started — a school paying ahead.' : ''),
  };
  const COST_FIGS = ['actual', 'pct', 'variance', 'profit', 'margin', 'gp'];
  // The figures a part of a contract split by year adds to: its contract and
  // bid budget, and what is worked from them — and Actual, whose breakdown
  // gives the bid budget beside it.
  const SPLIT_FIGS = ['contract', 'bid', 'actual', 'pct', 'variance', 'profit', 'margin', 'gp'];
  // A job's row over its own year — "Jan 2026", "2026, month not set", or ''
  // with no date — where the period leaves it out; else the row it counts in.
  const ownRow = j => (j.at !== null ? j.at : _homePeriodRow(j.basis, { year: (j.basis && j.basis.year) || '', part: '' }, j.stage));
  const nameCell = (j, f) => {
    const subs = [];
    if (j.subst) subs.push('substantially complete');
    if (!j.profitBase && !j.withContract && ['contract', 'profit', 'margin', 'gp'].includes(f)) subs.push('no contract value — adds nothing here');
    // Nothing earned: no line of its job carries a GP earned (gpLines) — a
    // part of its contract split by year, counted apart from it, does.
    if (j.profitBase && !j.gpJobs && !j.gpLines && f === 'gp') subs.push('no spend yet — nothing earned');
    // A job's cost counts where each daily entry is dated, and what it
    // invoiced where each invoice is (_homePeriodView). Where it is not all
    // on this line: a job counted elsewhere is named for where it is, and
    // every line says how its cost or its invoices split, this row's part in
    // bold, with what the period leaves out — the totals' line too, where all
    // of it is left out.
    const st   = STAGES.find(x => x.key === j.stage);
    const what = f === 'invoiced' ? 'invoices' : COST_FIGS.includes(f) && st && st.verb ? st.spend : '';
    // A job the period leaves out is named for its row over its own year —
    // "Jan 2026", "2026, month not set" — not for the year alone. A part of
    // its contract split by year (contractLine) counts here apart from it.
    if (j.away && j.contractLine && SPLIT_FIGS.includes(f)) {
      const at  = ownRow(j);
      const yrs = [...new Set((j.here === '*' ? (j.sharePieces || []).map(([k]) => k) : [j.here]).map(k => String(k).slice(0, 4)))];
      const rest = j.restAt != null && (j.here === '*' ? (j.sharePieces || []).some(([k]) => k === j.restAt) : j.here === j.restAt);
      subs.push(`${st.when} ${at === '' ? 'with no date' : `in ${_homePeriodLabel(at)}`} — its contract is split by year on its card: its ${andList(yrs)} part${rest ? ', the rest,' : ''} counts here`
        + (what && j.costLine ? `, with its ${what} dated here` : ''));
    } else if (what && j.away) {
      const at = ownRow(j);
      subs.push(`${st.when} ${at === '' ? 'with no date' : `in ${_homePeriodLabel(at)}`} — only its ${what} dated here ${what === 'invoices' ? 'count' : 'counts'} here`);
    }
    if (COST_FIGS.includes(f) && j.pieces) {
      if (j.late) subs.push(`filed under ${j.late} with Set years, every entry dated after it: counted with the job`);
      const ps  = j.pieces.filter(([, c]) => nz(c));
      const out = nz(j.out || 0);
      const split = j.here === '*' ? ps.length + (out ? 1 : 0) > 1 || out : (ps.some(([k]) => k !== j.here) || out);
      if (split) {
        const part = ([k, c]) => `${k === '' ? 'no date' : _homePeriodLabel(k)} ${$0(c)}`;
        subs.push('entries: ' + ps.map(x => (x[0] === j.here ? `<strong>${part(x)}</strong>` : part(x)))
          .concat(out ? [`outside ${periodName} ${$0(j.out)}`] : []).join(' · '));
      }
    }
    // A contract split by year: its parts, this row's in bold — the rest's
    // whatever it is — with what the period leaves out.
    if (SPLIT_FIGS.includes(f) && j.sharePieces) {
      const ps  = j.sharePieces.filter(([k, a]) => nz(a) || k === j.restAt);
      const out = nz(j.shareOut || 0);
      // A rest of $0 the period leaves out — after "+ Later year" — that
      // still takes the cost still to come, or what is earned beyond the
      // other years' parts (restCarries): named, as nothing else says so.
      const restOut = j.restAt === null && j.restCarries && j.split && !nz(j.split.parts[j.split.rest].contract);
      if (ps.length > 1 || out || restOut) {
        const part = ([k, a]) => `${_homePeriodLabel(k)} ${$0(a)}`;
        subs.push('contract by year: ' + ps.map(x => (x[0] === j.here ? `<strong>${part(x)}</strong>` : part(x)))
          .concat(out ? [`outside ${periodName} ${$0(j.shareOut)}`] : [])
          .concat(restOut ? [`${j.split.rest} $0, the rest`] : []).join(' · '));
      }
    }
    // Under Invoiced, a job's contract is the whole of it, as it is billed:
    // one split by year says so, with its parts.
    if (f === 'invoiced' && j.jobs && j.split) {
      subs.push('contract split by year on its card, billed whole: '
        + Object.keys(j.split.parts).sort().map(y => `${y} ${$0(j.split.parts[y].contract)}`).join(' · '));
    }
    // A job billed over several periods, or with an invoice that has no
    // date — counted with the job: how its invoices split, this row's part
    // in bold, with what the period leaves out.
    if (f === 'invoiced' && j.invPieces) {
      const ps    = j.invPieces.filter(([, a]) => nz(a));
      const none  = nz(j.invNoDate || 0), out = nz(j.invOut || 0);
      const split = j.here === '*' ? ps.length + (none ? 1 : 0) + (out ? 1 : 0) > 1 || out
        : (ps.some(([k]) => k !== j.here) || out || (none && ps.length > 0));
      if (split || none) {
        const part  = ([k, a]) => `${_homePeriodLabel(k)} ${$0(a)}`;
        const undat = `no date ${$0(j.invNoDate)}`;
        subs.push('invoices: ' + ps.map(x => (x[0] === j.here ? `<strong>${part(x)}</strong>` : part(x)))
          .concat(none ? [j.jobs && j.here !== '*' ? `<strong>${undat}</strong>` : undat] : [])
          .concat(out ? [`outside ${periodName} ${$0(j.invOut)}`] : []).join(' · '));
      }
    }
    return _cbEsc(j.name) + subs.map(s => `<div class="stage-tip-sub">${s}</div>`).join('');
  };
  // A figure's breakdown, by its data-sb key: the Home tab's
  // _homeStageTipBuild, whose body this is word for word.
  const stageTipHTML = (key, full) => {
    const [sk, yr, field] = String(key).split('|');
    if (sk === 'cost') return costTipHTML(yr, field, full);
    if (sk === 'inv')  return invTipHTML(yr, field, full);
    const f   = field === 'year' ? 'jobs' : field;   // a year lists its jobs, as its Jobs count does
    const st  = STAGES.find(s => s.key === sk);
    const v   = homeView[sk];
    const c   = st && v && (yr === '*' ? v.totals : v.rows[yr]);
    const fig = TIP_FIG[f];
    if (!c || !fig) return '';
    const all  = yr === '*';
    const cols = fig.cols(all);
    const hl   = fig.hl || f;
    const rowOf = j => _homePeriodRow(j.basis, period, sk) || '';
    // A figure of the jobs counted here lists them alone; one of cost lists
    // too each job counted elsewhere whose cost dated here counts here.
    // A part of a contract split by year counts in its year apart from its
    // job (contractLine): listed under the figures it adds to, not the jobs.
    const list = c.list.filter(j => (fig.own ? j.jobs || (f !== 'jobs' && j.contractLine) : fig.inv ? j.jobs || j.invLine
      : j.jobs || j.costLine || j.contractLine)).sort(f === 'jobs'
      ? (a, b) => _homePeriodOrder(rowOf(a), rowOf(b)) || a.name.localeCompare(b.name)
      : (a, b) => fig.key(b) - fig.key(a) || a.name.localeCompare(b.name));
    const shown = full ? list : list.slice(0, STAGE_TIP_MAX);
    const tile  = st.tiles(v.totals).find(x => x.f === f);
    // Set years files whole years: offered on a year's row, and on the totals
    // of every year or of one whole year — not on a month, which it cannot set.
    const setFor = all ? (period.part ? null : (period.year || '*'))
                 : /^(\d{4})?$/.test(yr) ? yr : /^\d{4}-\?$/.test(yr) ? yr.slice(0, 4) : null;
    // A "month not set" row's jobs are part of its year's in the panel.
    const setWhat = /\?$/.test(yr) ? `${setFor}'s ${({ done: 'completed jobs', ip: 'jobs in progress', aw: 'awarded jobs' })[sk]}`
                  : c.jobs === 1 ? 'this job' : `these ${c.jobs} jobs`;
    const name  = tile ? tile.label : headOf(st, f, f);
    const td    = (k, html) => {
      const cls = [k === hl ? 'hl' : '', k === 'basis' ? 'stage-tip-wrap' : ''].filter(Boolean).join(' ');
      return `<td${cls ? ` class="${cls}"` : ''}>${html}</td>`;
    };
    const notes = [];
    if (c.noContract && ['contract', 'profit', 'margin', 'gp'].includes(f)) {
      notes.push(`${plural(c.noContract, 'job')} with no contract value ${c.noContract === 1 ? 'adds' : 'add'} nothing to this figure.`);
    }
    if (f === 'gp' && c.jobs - c.noContract - c.gpJobs > 0) {
      const n = c.jobs - c.noContract - c.gpJobs;
      notes.push(`${plural(n, 'job')} with no spend yet ${n === 1 ? 'has' : 'have'} earned nothing.`);
    }
    // Of the jobs counted elsewhere it lists: those a part of whose contract
    // split by year counts here (contractLine) — but for Invoiced, which
    // gives each job's contract whole, where they add only their invoices —
    // and those that add only their cost, or their invoices, dated here.
    const partOf    = j => !j.jobs && j.contractLine && !fig.inv;
    const partLines = list.filter(partOf);
    const awayLines = list.filter(j => !j.jobs && !partOf(j));
    const away = awayLines.length;
    // History keyed in late counts with its job, not where its entries are
    // dated: said under any figure whose text gives the rule.
    const lateHere = st.verb && !['contract', 'bid', 'invoiced'].includes(f) && list.some(j => j.late);
    const splitHere = SPLIT_FIGS.includes(f) && list.some(j => j.sharePieces);
    const awayWhat = fig.inv ? 'invoices' : st.spend;
    // One with no month, or no date, of its own was in no other month: it is
    // said not to be counted here, its line saying where it is.
    const elsewhere = ls => (ls.some(j => /^$|\?$/.test(ownRow(j))) ? `${plural(ls.length, 'job')} not counted in ${all ? periodName : _homePeriodLabel(yr)}`
      : `${plural(ls.length, 'job')} ${st.when} ${all ? 'outside' : 'in another'} ${all ? periodName : (byMonth ? 'month' : 'year')}`);
    if (away && (st.verb || fig.inv)) {
      notes.push(`${elsewhere(awayLines)} ${away === 1 ? 'adds' : 'add'} only ${away === 1 ? 'its' : 'their'} ${awayWhat} dated here.`);
    }
    if (partLines.length) {
      const one = partLines.length === 1;
      notes.push(`${elsewhere(partLines)} ${one ? 'adds its' : 'add their'} part of a contract split by year on ${one ? 'its card' : 'their cards'}`
        + `${COST_FIGS.includes(f) && st.verb ? `, with any ${st.spend} dated here` : ''}.`);
    }
    return `
      <div class="stage-tip-head"><span>${st.label} · ${all ? periodName : _homePeriodLabel(yr)}</span>${full ? '<button type="button" class="stage-tip-close" aria-label="Close">&#10005;</button>' : ''}</div>
      <div class="stage-tip-fig"><span>${name}</span><strong>${CELL[f](c)}</strong></div>
      <div class="stage-tip-how">${HOW[f](st, all)}${lateHere ? ' A completed job filed under a year with Set years, every entry dated after that year — history keyed in late — counts them with the job.' : ''}${splitHere ? ` A job whose contract is split by year on its card counts each year's part of it, and of its bid budget, in that year${byMonth ? ' — a part has no month: it is in its year\'s "month not set" row' : ''}${['profit', 'margin'].includes(f) ? ' — and its cost still to come with the year that takes the rest' : f === 'gp' ? ' — each year before the one that takes the rest having earned its part there, and that year what the job has earned to date beyond them' : ''}.` : ''}</div>
      ${f === 'jobs' && full && perm.canEdit && setFor !== null && c.jobs > 0 ? `<div class="stage-tip-act"><button type="button" class="btn btn-green" onclick="openHomeYears('${sk}','${setFor}')">Set years for ${setWhat}</button></div>` : ''}
      <table class="stage-tip-table">
        <thead><tr><th>Job</th>${cols.map(k => `<th${k === hl ? ' class="hl"' : ''}>${TIP_COL[k].h(st)}</th>`).join('')}</tr></thead>
        <tbody>${shown.map(j => `<tr><td>${nameCell(j, f)}</td>${cols.map(k => td(k, TIP_COL[k].cell(j, c))).join('')}</tr>`).join('')}</tbody>
        ${list.length > 1 ? `<tfoot><tr><td>Total · ${andList([plural(c.jobs, 'job'),
          ...(partLines.length ? [`part of ${partLines.length === 1 ? 'the contract of 1 other' : `the contracts of ${partLines.length} others`}`] : []),
          ...(away ? [`${awayWhat} of ${plural(away, 'other')}`] : [])])}</td>${cols.map(k => td(k, TIP_COL[k].tot(c))).join('')}</tr></tfoot>` : ''}
      </table>
      ${notes.length ? `<div class="stage-tip-note">${notes.join(' ')}</div>` : ''}
      ${list.length > shown.length ? `<div class="stage-tip-more">…and ${list.length - shown.length} more. Click the figure to see them all.</div>` : ''}`;
  };
  return { byMonth, periodName, money0, posNeg, signed, plural, CELL, TIP, STAGES, periodYears,
           CB_LABEL, CB_TIP, cbCell, entries, costTiles, IV_LABEL, IV_TIP, ivFig, ivCell, invoiceTiles, stageTipHTML };
}

/* ── The tiers, every division at once and each on its own row ───────────── */

// The report's sections, in the order it reads them. `key` is what a
// scheduled email picks a section by (api/lib/report-catalog.js,
// EXEC_SECTIONS), `stage` the Home tab's stage for the first three.
const EXEC_TIERS = [
  { key: 'completed',        stage: 'done', name: 'Completed'        },
  { key: 'in_progress',      stage: 'ip',   name: 'In Progress'      },
  { key: 'awarded',          stage: 'aw',   name: 'Awarded'          },
  { key: 'cost_booked',      stage: null,   name: 'Cost Booked'      },
  { key: 'invoiced_vs_cost', stage: null,   name: 'Invoiced vs Cost' },
];

// A division's jobs as the copied code reads a page's projectsList. Each
// day's entries come as [date, cost, entries, delivery]: so many entries on
// that day, of that kind, their cost added up. They are laid out again one
// entry a record — the day's cost on the first, nothing on the rest — so
// Cost Booked counts the entries the division page counts, and every period
// holds the cost it would. A job's id takes its division's key: two
// divisions can number a job alike, and Cost Booked counts jobs, and
// Invoiced vs Cost invoices, by id.
function execTierJobs(division) {
  const key = String((division && division.key) || '');
  return ((division && division.jobs) || []).map(j => {
    const dailyRows = [];
    (Array.isArray(j.rows) ? j.rows : []).forEach(r => {
      const n = Math.max(1, Math.floor(Number(r && r[2]) || 1));
      for (let i = 0; i < n; i++) {
        dailyRows.push({ date: String((r && r[0]) || ''), cost: i ? 0 : Number(r && r[1]) || 0, delivery: Boolean(r && r[3]) });
      }
    });
    // A combined invoice is one bill shared over several jobs of a division:
    // its id is kept apart from another division's the same way.
    const invoices = Array.isArray(j.invoices)
      ? j.invoices.map(l => (l && typeof l === 'object' && l.combo && typeof l.combo === 'object' && l.combo.id != null
          ? { ...l, combo: { ...l.combo, id: key + ':' + l.combo.id } } : l))
      : j.invoices;
    return { ...j, id: key + ':' + j.id, invoices, dailyRows };
  });
}

// The copied code's views of a set of jobs over the period, and its figures.
function execTierViews(projects, period, today) {
  const { stageYears, stageTotals } = _execStages(projects);
  const homeView = _homePeriodView(stageTotals, period);
  const costView = _homeCostView(projects, period, dailyRowCost, today);
  const invView  = _homeInvoiceView(projects, period);
  const fig      = _execFigures(stageYears, stageTotals, period, homeView, costView, invView);
  return { stageYears, stageTotals, homeView, costView, invView, fig };
}

// Text into markup, and a colour only as a literal (#rgb to #rrggbbaa).
function _execEsc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
const _execColor = c => (/^#[0-9a-fA-F]{3,8}$/.test(String(c || '')) ? String(c) : '#666');

// Everything the report draws for the period: the divisions as read, every
// job together (`all`) and each division's own (`each`). A division the
// server could not read is listed with its reason and counted in nothing.
// Every division's jobs together carry their division after their name, as
// the breakdowns of the strip and the All divisions row list them: two
// divisions can name a job alike, and a list of them all is read for whose
// each one is. A division's own row lists its own, under their own names.
function execTierModel(divisions, period, today) {
  const divs = (Array.isArray(divisions) ? divisions : []).map(d => ({
    key: String(d.key || ''), name: String(d.name || d.key || ''), color: _execColor(d.color),
    failed: d.failed ? String(d.failed) : '', left: d.left || null, projects: d.failed ? [] : execTierJobs(d),
  }));
  const named = divs.length > 1
    ? divs.flatMap(d => d.projects.map(p => ({ ...p, 'project-name': `${p['project-name'] || 'Untitled Project'} · ${d.name}` })))
    : divs.flatMap(d => d.projects);
  const all  = execTierViews(named, period, today);
  const each = divs.map(d => ({ d, v: d.failed ? null : execTierViews(d.projects, period, today) }));
  return { divs, all, each, period, today };
}

// A tile, as the Home tab draws one (tileHTML there): data-sb names the
// breakdown a hover or a tap opens (execTierTipHTML), data-f the figure the
// email's headlines read.
const _execTile = sb => x => `
        <div class="home-metric-item" data-sb="${sb}|*|${x.f}" data-f="${x.f}">
          <span class="home-metric-label">${x.label}</span>
          <span class="home-metric-value" style="${x.style}">${x.value}</span>
          <span class="home-metric-sub">${x.sub}</span>
        </div>`;

// A division's row: its colour on the left edge and on a chip by its name.
// Its name lists its jobs, as a year's does on the Home tab (`sb`, the card's
// key: data-sb="sb|*|year"). One the server could not read says so across
// the row, and opens nothing.
function _execDivRow(d, cells, cols, sb) {
  const c = d.color;
  const name = `<td class="tier-div" style="border-left:3px solid ${c}"${d.failed ? '' : ` data-sb="${sb}|*|year"`}><span class="tier-chip" style="background:${c}"></span>${_execEsc(d.name)}</td>`;
  if (d.failed) return `<tr class="tier-row tier-row-failed">${name}<td colspan="${cols}" class="tier-failed">Could not be read: ${_execEsc(d.failed)}</td></tr>`;
  return `<tr class="tier-row" data-division="${_execEsc(d.key)}">${name}${cells}</tr>`;
}

// A tier's card: its head, the strip of figures for every division, then a
// row a division and the total under them — and the PDF button that prints
// it alone.
// Its top stripe is its colour, as the Home tab's stage card's: .tier-card
// draws it from --stage. A literal colour is set on the stripe as well, for
// the mail clients that read no CSS variables. A theme colour (In Progress
// is var(--green)) is left to the rule, which follows the palette on screen,
// on paper and in the email.
function _execCard(o) {
  const color = o.color;
  return `
    <section class="section tier-card" id="tier-${o.key}" data-section-name="${_execEsc(o.name)}" data-tier="${o.key}"
             style="--stage:${color};${/^#/.test(color) ? ` border-top-color:${color}` : ''}">
      <div class="stage-card-head">
        <span class="stage-dot" style="background:${color}"></span>
        <span class="stage-name">${_execEsc(o.name)}</span>
        <span class="tier-period">${_execEsc(o.periodLabel)}</span>
        <span class="stage-basis" title="${_execEsc(o.tip)}">${_execEsc(o.basis)}</span>
        <button type="button" class="btn section-action-btn" onclick="printSection('tier-${o.key}')" title="Print just this section">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
            <polyline points="7 10 12 15 17 10"/>
            <line x1="12" y1="15" x2="12" y2="3"/>
          </svg>
          PDF
        </button>
      </div>
      ${o.empty ? `<div class="stage-empty">${o.empty}</div>` : `
      <div class="home-metric-strip stage-strip">${o.tiles.map(_execTile(o.sb)).join('')}
      </div>
      <div class="stage-table-wrap">
        <table class="stage-table tier-table">
          <thead><tr>
            <th>Division</th>${o.head}
          </tr></thead>
          <tbody>${o.rows}</tbody>
          <tfoot>${o.total}</tfoot>
        </table>
      </div>`}
      ${o.notes ? `<div class="stage-note">${o.notes}</div>` : ''}
    </section>`;
}

// The period, as each card's head names it.
const _execPeriodLabel = period => {
  const n = _homePeriodName(period);
  return n === 'all years' ? 'All years' : n;
};

// The five tiers' cards for the period, in order.
function execTierCards(m) {
  const F = m.all.fig;
  const periodLabel = _execPeriodLabel(m.period);
  // Every figure carries data-sb="card|*|field", as the Home tab's totals do
  // (card: done, ip, aw, cost or inv); a division's row says whose it is
  // (data-division), and the strip and the All divisions row are every
  // division's (execTierTipHTML).
  const total = (sb, cells) => `<tr class="tier-total"><td data-sb="${sb}|*|year">All divisions</td>${cells}</tr>`;
  // A card with nothing to show still names a division that could not be
  // read: its "nothing" is only the other divisions'.
  const unread = m.divs.filter(d => d.failed)
    .map(d => ` <span class="tier-unread">${_execEsc(d.name)} could not be read: ${_execEsc(d.failed)}.</span>`).join('');
  const emptyOr = msg => (msg ? msg + unread : '');
  const cards = [];
  // Completed, In Progress, Awarded: the Home tab's stage cards, a division a row.
  F.STAGES.forEach(st => {
    const tier = EXEC_TIERS.find(x => x.stage === st.key);
    const v = m.all.homeView[st.key], t = v.totals;
    const cells = c => st.cols.map(([k]) => `<td data-sb="${st.key}|*|${k}">${F.CELL[k](c)}</td>`).join('');
    const head = st.cols.map(([k, h]) => {
      const tip = k !== 'profit' ? F.TIP[k] : !st.verb ? F.TIP.wholeProfit : st.key === 'ip' ? F.TIP.liveProfit : F.TIP.profit;
      return `<th${tip ? ` title="${_execEsc(tip)}"` : ''}>${h}</th>`;
    }).join('');
    const notes = [
      t.subst      ? `Includes ${F.plural(t.subst, 'substantially complete job')}.` : '',
      t.noContract ? `${F.plural(t.noContract, 'job')} with no contract value ${t.noContract === 1 ? 'is' : 'are'} counted but left out of contract and profit.` : '',
    ].filter(Boolean).join(' ');
    cards.push(_execCard({
      key: tier.key, sb: st.key, name: st.label, color: st.color, periodLabel,
      basis: F.byMonth ? st.basisMonth : st.basis, tip: F.byMonth ? st.monthTip : st.yearTip,
      empty: emptyOr(!t.list.length ? (F.byMonth && m.all.stageTotals[st.key].jobs ? st.noneIn(F.periodName) : st.none) : ''),
      tiles: st.tiles(t), head,
      rows: m.each.map(({ d, v: dv }) => _execDivRow(d, dv ? cells(dv.homeView[st.key].totals) : '', st.cols.length, st.key)).join(''),
      total: total(st.key, cells(t)), notes,
    }));
  });
  // Cost Booked: the money spent in the period, by the stage each job is in now.
  {
    const ct = F.costTiles();
    const cells = c => ct.CB_COLS.map(([k]) => `<td data-sb="cost|*|${k}">${F.cbCell(k, c)}</td>`).join('');
    const cv = m.all.costView;
    cards.push(_execCard({
      key: 'cost_booked', sb: 'cost', name: 'Cost Booked', color: '#a78bfa', periodLabel,
      basis: F.byMonth ? 'by month of entry' : 'by year of entry', tip: F.CB_TIP,
      empty: emptyOr(ct.t.jobs === 0 ? (!F.byMonth ? 'No daily entries yet.' : cv.lateAway.entries ? `No cost counts in ${F.periodName}.` : `No daily entries dated in ${F.periodName}.`) : ''),
      tiles: ct.tiles, head: ct.CB_COLS.map(([, h]) => `<th>${h}</th>`).join(''),
      rows: m.each.map(({ d, v: dv }) => _execDivRow(d, dv ? cells(dv.costView.totals) : '', ct.CB_COLS.length, 'cost')).join(''),
      total: total('cost', cells(ct.t)), notes: '',
    }));
  }
  // Invoiced vs Cost: what was billed in the period against what was spent in it.
  {
    const it = F.invoiceTiles();
    const cells = fig => it.IV_COLS.map(([k]) => `<td data-sb="inv|*|${k}">${F.ivCell(k, fig)}</td>`).join('');
    cards.push(_execCard({
      key: 'invoiced_vs_cost', sb: 'inv', name: 'Invoiced vs Cost', color: '#38bdf8', periodLabel,
      basis: F.byMonth ? 'by month of invoice' : 'by year of invoice', tip: F.IV_TIP,
      empty: emptyOr(!it.any ? 'No invoices yet. Add them on each job\'s project card, under Contract &amp; Financials: each counts in the period it is dated, against the cost booked there.'
        : !it.keys.length ? (F.byMonth && m.all.costView.lateAway.entries ? `No invoice dated in ${F.periodName}, and no cost counts in it.` : `No invoice or daily entry dated in ${F.periodName}.`) : ''),
      tiles: it.tiles, head: it.IV_COLS.map(([, h]) => `<th>${h}</th>`).join(''),
      rows: m.each.map(({ d, v: dv }) => _execDivRow(d, dv ? cells(dv.fig.ivFig('*')) : '', it.IV_COLS.length, 'inv')).join(''),
      total: total('inv', cells(F.ivFig('*'))), notes: '',
    }));
  }
  return cards;
}

// The breakdown a figure opens, as the Home tab's (stageTipHTML): `division`
// is the key of the division whose row the figure is on, or null for the
// strip and the All divisions row, which are every division's. `full` lists
// every job, where a hover preview lists STAGE_TIP_MAX. Its head names whose
// figure it is. '' for a key no figure carries, a division that could not be
// read, or a stage or Cost Booked with nothing in it for the division: a
// table of no jobs would explain its $0 no better than the $0 does.
// On the Home tab "the rows" of a figure over every year are its year rows;
// here the rows are divisions, and a year is had by picking one above.
const _EXEC_TIP_HEAD = '<div class="stage-tip-head"><span>';
function execTierTipHTML(m, division, key, full) {
  if (!m) return '';
  const e = division == null ? null : m.each.find(x => x.d.key === String(division));
  if (division != null && !(e && e.v)) return '';
  const v = e ? e.v : m.all;
  const sk = String(key || '').split('|')[0];
  const held = sk === 'cost' ? v.costView.totals : v.homeView[sk] ? v.homeView[sk].totals : null;
  if (held && !held.list.length) return '';
  const html = v.fig.stageTipHTML(String(key || ''), Boolean(full));
  if (!html) return '';
  const whose = e ? e.d.name : 'All divisions';
  // Functions, not replacement strings: a name may hold a "$".
  return html.replace(_EXEC_TIP_HEAD, h => `${h}${_execEsc(whose)} · `)
    .replace(/ In the rows, /g, () => ' With a year picked above, ');
}
