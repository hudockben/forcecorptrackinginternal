'use strict';
/**
 * "This morning": what is waiting for this login, at its own level, built
 * with no model call (GET /api/ai/mathis-module?briefing=1[&division=]).
 *
 * Two kinds of line, each behind the gate the chat already uses for it.
 * Neither gate is new.
 *
 *   Engine lines (the job divisions, and a few department counts) are
 *   data.runQuery reads made with THIS login's authz, through the pulse's own
 *   bounded runner (./mathis-pulse.js). A line is attempted only where
 *   readable() says this login reads every field it touches; otherwise it is
 *   left out and never named.
 *
 *   Digest lines (the departments' own figures, and the person's own rows)
 *   cannot be judged by readable(), which knows only engine fields, and the
 *   digest builders check nothing themselves (buildDigest expects "exactly
 *   one division, already resolved and authorised by the caller"). So no
 *   builder is ever called directly here: a department goes the way
 *   get_division_figures goes, ctx.resolveDivision (which runs mayAskAbout,
 *   and so turns a payroll coder away) and then digests.buildDigest; a
 *   personal area the way get_my_records goes (the timesheet for everyone,
 *   any other area only where resolveDivision passes). Both are called on
 *   their modules, never destructured, so a test can watch them.
 *
 * Rules, in the order they bite:
 *   - a figure this login cannot read is left out and not named; one that
 *     failed to read, timed out or came back part-read is named under
 *     `unreadable` ("Could not be read just now: ..."), never 0;
 *   - a line at zero is not drawn;
 *   - no money for level 1, level 2 or sales: the one money line (cost booked
 *     on the previous weekday) and the over-budget count are level 3 and
 *     admin only, and still judged by readable();
 *   - no intercompany line below level 3 in Intercompany (its counts turn on
 *     money and are held there); no Executive line at all (the owner's call);
 *   - the previous weekday is the working day before the office's today on
 *     the job pages' calendar (api/lib/work-calendar.js: weekends and the
 *     Schedule tab's ten holidays passed over), so Monday reads Friday, and
 *     a Monday after Christmas on a Friday reads the Thursday; every line
 *     names the day it covers ("No daily entry for Thu Dec 24"), never
 *     "missing";
 *   - the office's day, never the server's UTC one, for every "today";
 *   - bounds: every held division (the Mathis page) 40 engine calls in 20 s
 *     (28 for the lines, 12 for production against the bid's Plan / Day), one
 *     division (the floating window) 12 calls for the lines and 6 for Plan /
 *     Day in 10 s, each call 8 s, and each digest or own-records read 8 s;
 *     Plan / Day has calls of its own so the simple counts never starve it,
 *     and its bid read asks only for the jobs and cost codes that produced;
 *     one that still runs out is "too much to read here at once" (`tooMuch`),
 *     never "could not be read just now": asking again would not help.
 *     buildFinancials at most once per division per briefing (one jobs read
 *     carries the money), L3/admin only;
 *   - kept in memory, never stored: the engine part keyed like the pulse
 *     (company, office day, every input of the engine's reach) plus the day it
 *     covers and what was asked, so it is shared only by logins that would
 *     read exactly the same figures; the digest part (every digest line) by
 *     company, user, office day, share.accessMark and what was asked, never
 *     shared, so a level or grant change since misses it. Both 5 minutes. A
 *     part with anything unreadable is never kept (one only too big to read
 *     here is: it would read the same again).
 */

const ctx     = require('./mathis-context');
const digests = require('./mathis-digests');
const data    = require('./mathis-data');
const pulse   = require('./mathis-pulse');
const workCalendar = require('./work-calendar');
const tools_  = require('./mathis-tools');
const share   = require('./mathis-share');
const { withDeadline } = require('./deadline');

const BRIEF = {
  TTL_MS: 5 * 60 * 1000,
  FRESH_MS: 60 * 1000,          // Refresh reads again only once a kept part is this old
  CACHE_MAX: 300,
  // MAX_CALLS for the lines, PACE_CALLS for production against the bid's
  // Plan / Day (two grouped reads that split where they pass 200 rows).
  WHOLE: { MAX_CALLS: 28, PACE_CALLS: 12, DEADLINE_MS: 20000 },   // the Mathis page: every held division (40 in all)
  ONE:   { MAX_CALLS: 12, PACE_CALLS: 6, DEADLINE_MS: 10000 },    // the floating window: one division
  DIGEST_MS: 8000,
  WINDOW_DAYS: 14,              // pace against the bid, and the daily entries looked over
  DEADLINE_DAYS: 7,
  PROCUREMENT_DAYS: 14,
  REPORT_DAYS: 14,              // driver reports not submitted
  GROUP_LIMIT: 200,
};
// The instant the briefing counts by. Tests replace now; nothing else should.
const clock = { now: () => Date.now() };

const NAMES = Object.assign({}, tools_.HUMAN, { safety: 'Safety' });
// The departments whose lines come from their own digest (personal part).
const DIGEST_DEPARTMENTS = ['scheduler', 'payroll', 'trucking', 'dust', 'intercompany', 'fuel_admin'];
// The departments with an engine line (engine part).
const ENGINE_DEPARTMENTS = ['purchase_orders', 'trucking', 'quarry', 'safety'];

// The order lines are drawn in, within a division.
const ORDER = ['noDaily', 'deadlines', 'tasksLate', 'posAwaiting', 'ticketsPending', 'procurementDue', 'behindBid',
  'boardPosts', 'overBudget', 'costBooked', 'profitMoved', 'activeJobs',
  'crewedToday', 'doubleBooked', 'offToday', 'pendingHours', 'pendingOff', 'deliveriesPrev', 'haulsUninvoiced',
  'driverReports', 'dustToSend', 'dustOverdue', 'icNotInvoiced', 'icAged', 'loadsPrev', 'fillsUnbalanced',
  'signaturesOutstanding'];
const OWN_ORDER = ['timesheetDrafts', 'fuelDrafts', 'haulsToday', 'safetyToSign', 'loadDrafts', 'sharedNew', 'taggedNew'];

const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "Fri Dec 26" for 2026-12-26. */
function dayLabel(iso) {
  const [y, m, d] = String(iso).split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return `${WD[t.getUTCDay()]} ${MON[m - 1]} ${d}`;
}

/** The office's day, the previous working day, and the fortnight that ends on it. */
function daysAt(now) {
  const at = new Date(now);
  const today = data.engine.officeToday(at);
  // Weekends and the job pages' holidays passed over: a holiday is no day
  // to have missed a daily entry on.
  const prev = workCalendar.prevWorkday(today);
  return { today, prev, prevLabel: dayLabel(prev), from: pulse.addDays(prev, -(BRIEF.WINDOW_DAYS - 1)) };
}

const n1 = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const usd = v => `$${Math.round(Number(v)).toLocaleString('en-US')}`;

/** One division's (or the person's own) lines, and what became of each one tried. */
function part(division) {
  const s = { division, lines: [], unreadable: [], tooMuch: [], failed: 0 };
  // A line at zero is counted as read and not drawn.
  s.add = (key, n, text, ask) => { if (Number(n) > 0 && text) s.lines.push(Object.assign({ key, text }, ask ? { ask } : {})); };
  s.fail = label => { s.failed++; if (!s.unreadable.includes(label)) s.unreadable.push(label); };
  // Ran out of calls: the same next time, so not a failure, and still kept.
  s.tooBig = label => { if (!s.tooMuch.includes(label)) s.tooMuch.push(label); };
  return s;
}

/** A run bounded to `max` calls on top of the pulse's own runner; past it, `capped`. */
function capped(run, max) {
  let n = 0;
  return input => (n++ >= max ? Promise.resolve({ failed: true, capped: true }) : run(input));
}

const countOf = g => Number(g && g.totals && g.totals.count) || 0;
const partial = g => Boolean(g && ((Array.isArray(g.heldFigures) && g.heldFigures.length)
  || (Array.isArray(g.unreadFigures) && g.unreadFigures.length)));

/**
 * One count, if this login reads every field it touches (else not attempted
 * and not named). d null: a department's own records, no division filter.
 */
async function countLine(run, authz, s, d, spec) {
  if (!readable(authz, spec.dataset, d, spec.fields)) return;
  const input = { dataset: spec.dataset, filters: spec.filters || [], metrics: [{ fn: 'count' }] };
  if (spec.from) { input.date_from = spec.from; input.date_to = spec.to; }
  const r = await run(input);
  if (r.digest && (d == null || pulse.covered(r.digest, spec.dataset, d)) && !partial(r.digest)) {
    const n = countOf(r.digest);
    s.add(spec.key, n, spec.text(n), spec.ask);
  } else if (!r.refused) s.fail(spec.label);
}
const readable = (...a) => pulse.readable(...a);

/* ── Engine lines: a job division ─────────────────────────────────────── */
async function jobPart(run, pace, authz, d, level, days, s) {
  const name = NAMES[d] || d;
  const div = { field: 'division', op: 'eq', value: d };
  const full = level === 'full', sales = level === 'sales';
  const can = {
    jobs:  readable(authz, 'jobs', d, ['division', 'status', 'job', 'job_number']),
    money: full && readable(authz, 'jobs', d, ['division', 'status', 'job', 'job_number', 'projected_final_cost', 'bid_budget']),
    daily: !sales && readable(authz, 'daily_entries', d, ['division', 'date', 'job', 'job_number']),
    pace:  !sales && readable(authz, 'daily_entries', d, ['division', 'date', 'job', 'cost_code', 'sub_code', 'quantity'])
      && readable(authz, 'bid_lines', d, ['division', 'job', 'cost_code', 'sub_code', 'planned_rate', 'complete']),
    cost:  full && readable(authz, 'daily_entries', d, ['division', 'date', 'total_cost']),
  };
  const wantJobs = can.jobs && (can.daily || can.money || sales);
  // One jobs read, carrying the money where this level reads it: the engine's
  // buildFinancials runs once for the division, never once per line.
  const jobsP = wantJobs
    ? run({ dataset: 'jobs', filters: [div, { field: 'status', op: 'in', value: pulse.ACTIVE_STATUSES }],
      group_by: ['job_number', 'job', 'status'],
      metrics: [{ fn: 'count' }].concat(can.money ? [{ fn: 'sum', field: 'projected_final_cost' }, { fn: 'sum', field: 'bid_budget' }] : []),
      limit: BRIEF.GROUP_LIMIT })
    : null;
  // The fortnight to the previous weekday, by job, with each job's newest
  // entry: who booked that day, and which jobs to set against the bid.
  const dailyP = (can.daily || can.pace)
    ? run({ dataset: 'daily_entries', filters: [div], date_from: days.from, date_to: days.prev,
      group_by: ['job_number', 'job'], metrics: [{ fn: 'count' }, { fn: 'max', field: 'date' }],
      sort: { by: 'max_date', dir: 'desc' }, limit: BRIEF.GROUP_LIMIT })
    : null;
  // The simple counts (deadlines, tasks, POs, tickets, procurement, board
  // posts) are read for every job division at once (jobCounts, below).
  const counts = Promise.all([
    can.cost ? (async () => {
      const r = await run({ dataset: 'daily_entries', filters: [div], date_from: days.prev, date_to: days.prev,
        metrics: [{ fn: 'sum', field: 'total_cost' }] });
      const g = r.digest;
      if (g && pulse.covered(g, 'daily_entries', d) && !partial(g)) {
        const v = Number(g.totals && g.totals.sum_total_cost);
        if (Number.isFinite(v) && Math.round(v) > 0) {
          s.add('costBooked', 1, `Cost booked ${days.prevLabel}: ${usd(v)}`, `What cost was booked on ${name} jobs on ${days.prevLabel}, by job?`);
        }
      } else if (!r.refused) s.fail(`cost booked ${days.prevLabel}`);
    })() : null,
  ]);

  const [J, D] = await Promise.all([jobsP, dailyP]);
  const jAll = J && J.digest && pulse.covered(J.digest, 'jobs', d) ? J.digest : null;
  const jOk = jAll && !jAll.truncated ? jAll : null;
  const dOk = D && D.digest && pulse.covered(D.digest, 'daily_entries', d) && !D.digest.truncated ? D.digest : null;
  const jFailed = J && !jOk && !J.refused;   // cut at its row ceiling counts as failed: a part-list is not the list
  const dFailed = D && !dOk && !D.refused;
  const jobKey = r => `${pulse.lcv(r.job_number)}\u0001${pulse.lcv(r.job)}`;

  if (can.jobs && can.daily) {
    if (jOk && dOk) {
      const booked = new Set(dOk.rows.filter(r => r.max_date === days.prev).map(jobKey));
      let of = 0, missing = 0;
      for (const g of jOk.rows) {
        if (pulse.lcv(g.status) !== 'in progress') continue;
        const n = Number(g.count) || 1;
        of += n;
        if (!booked.has(jobKey(g))) missing += n;
      }
      s.add('noDaily', missing, `No daily entry for ${days.prevLabel} on ${missing} of ${n1(of, 'job', 'jobs')} in progress`,
        `Which ${name} jobs in progress have no daily entry for ${days.prevLabel}?`);
    } else if (jFailed || dFailed) s.fail(`daily entries for ${days.prevLabel}`);
  }
  if (can.money) {
    if (jOk) {
      let n = 0;
      for (const g of jOk.rows) {
        const bid = g.sum_bid_budget, proj = g.sum_projected_final_cost;
        if (bid != null && bid > 0 && proj != null && proj > bid) n += Number(g.count) || 1;
      }
      s.add('overBudget', n, `Jobs trending over budget: ${n}`,
        `Which ${name} jobs in progress or awarded are projected to finish over their bid budget?`);
    } else if (jFailed) s.fail('jobs over budget');
  }
  if (sales && can.jobs) {
    // matchedRows counts every matched job, whatever the groups shown.
    if (jAll) s.add('activeJobs', jAll.matchedRows, `Active jobs: ${jAll.matchedRows}`, `List the ${name} jobs that are in progress or awarded.`);
    else if (J && !J.refused) s.fail('active jobs');
  }

  // Below the bid's Plan / Day over the fortnight to the previous weekday:
  // per job, cost code and sub code, as Cost Tracking sets them side by side.
  // On calls of its own (`pace`). What was produced first, then the bid's
  // Plan / Day for only the jobs and cost codes that produced: a bid line
  // nobody worked cannot be below anything, and on a division of any size
  // the whole bid is several reads where these are one.
  if (can.pace) {
    const label = 'production against the bid';
    if (!dOk) { if (dFailed) s.fail(label); }
    else {
      const jobs = [...new Set(dOk.rows.map(r => r.job).filter(Boolean))];
      if (jobs.length) {
        const line = { group_by: ['job', 'cost_code', 'sub_code'], limit: BRIEF.GROUP_LIMIT };
        const paceR = await pulse.groupedOverJobs(pace, Object.assign({ dataset: 'daily_entries', filters: [div], date_from: days.from, date_to: days.prev,
          metrics: [{ fn: 'per_day', field: 'quantity' }] }, line), jobs);
        let planR = paceR;
        if (paceR.rows) {
          const worked = [...new Set(paceR.rows.map(r => r.job).filter(Boolean))];
          // The engine matches text as the key below does (trimmed, any case).
          const codes = [...new Map(paceR.rows.map(r => [pulse.lcv(r.cost_code), r.cost_code])).values()];
          const byCode = codes.length <= pulse.PULSE.IN_VALUES && codes.every(v => pulse.lcv(v) !== '');
          planR = !worked.length ? { rows: [] } : await pulse.groupedOverJobs(pace, Object.assign({ dataset: 'bid_lines',
            filters: [div, { field: 'complete', op: 'eq', value: false }, { field: 'planned_rate', op: 'gt', value: 0 }]
              .concat(byCode ? [{ field: 'cost_code', op: 'in', value: codes }] : []),
            metrics: [{ fn: 'min', field: 'planned_rate' }] }, line), worked);
        }
        if (paceR.rows && planR.rows) {
          const k = r => [r.job, r.cost_code, r.sub_code].map(pulse.lcv).join('\u0001');
          const planned = new Map(planR.rows.filter(r => r.min_planned_rate > 0).map(r => [k(r), r.min_planned_rate]));
          let lines = 0;
          const late = new Set();
          for (const r of paceR.rows) {
            const p = planned.get(k(r));
            if (p != null && r.quantity_per_day != null && r.quantity_per_day < p) { lines++; late.add(pulse.lcv(r.job)); }
          }
          s.add('behindBid', lines, `Cost codes below bid Plan / Day over 14 days: ${lines} on ${n1(late.size, 'job', 'jobs')}`,
            `Which ${name} cost codes produced below their bid's Plan / Day over the 14 days to ${days.prevLabel}?`);
        } else if (paceR.capped || planR.capped) s.tooBig(label);
        else if (!(paceR.refused || planR.refused)) s.fail(label);
      }
    }
  }
  await counts;
  return s;
}

/* ── Engine lines: a department's own records (no division filter) ────── */
async function departmentPart(run, authz, d, level, days, s) {
  const sales = level === 'sales';
  if (d === 'purchase_orders') {
    await Promise.all([
      countLine(run, authz, s, null, { key: 'posAwaiting', dataset: 'purchase_orders', fields: ['status', 'deliveries'],
        filters: [{ field: 'status', op: 'ne', value: 'closed' }, { field: 'deliveries', op: 'eq', value: 0 }],
        label: 'purchase orders', text: n => `POs with no delivery logged: ${n}`,
        ask: 'Which purchase orders have no delivery logged yet?' }),
      sales ? null : countLine(run, authz, s, null, { key: 'deliveriesPrev', dataset: 'po_deliveries', fields: ['date'],
        from: days.prev, to: days.prev, label: `deliveries ${days.prevLabel}`,
        text: n => `Deliveries logged ${days.prevLabel}: ${n}`, ask: `What deliveries were logged on purchase orders on ${days.prevLabel}?` }),
    ]);
  } else if (d === 'trucking' && !sales) {
    await countLine(run, authz, s, null, { key: 'driverReports', dataset: 'driver_reports', fields: ['date', 'submitted'],
      filters: [{ field: 'submitted', op: 'eq', value: false }],
      from: pulse.addDays(days.today, -(BRIEF.REPORT_DAYS - 1)), to: days.today, label: 'driver reports',
      text: n => `Driver reports not submitted, last 14 days: ${n}`, ask: 'Which driver reports from the last 14 days are not submitted yet?' });
  } else if (d === 'quarry' && !sales) {
    if (readable(authz, 'quarry_sales', null, ['date', 'tons'])) {
      const r = await run({ dataset: 'quarry_sales', date_from: days.prev, date_to: days.prev,
        metrics: [{ fn: 'count' }, { fn: 'sum', field: 'tons' }] });
      if (r.digest && !partial(r.digest)) {
        const n = countOf(r.digest);
        const tons = Number(r.digest.totals && r.digest.totals.sum_tons);
        s.add('loadsPrev', n, `Loads sold ${days.prevLabel}: ${n}${Number.isFinite(tons) && tons > 0 ? ` (${Math.round(tons).toLocaleString('en-US')} tons)` : ''}`,
          `What did the quarry sell on ${days.prevLabel}, by product?`);
      } else if (!r.refused) s.fail(`quarry loads ${days.prevLabel}`);
    }
  } else if (d === 'safety') {
    await countLine(run, authz, s, 'safety', { key: 'signaturesOutstanding', dataset: 'safety_documents', fields: ['archived', 'outstanding'],
      filters: [{ field: 'archived', op: 'ne', value: true }, { field: 'outstanding', op: 'gt', value: 0 }],
      label: 'safety sign-offs', text: n => `Safety documents with signatures outstanding: ${n}`,
      ask: 'Which safety documents still have signatures outstanding?' });
  }
  return s;
}

/*
 * The job divisions' simple counts, one engine read per line for every job
 * division it applies to (grouped by division), not one per division: every
 * division a login holds fits in the page's 40 calls. A division is in a
 * line's read only where this login reads every field it touches there
 * (readable), at a level the line is for; each division's count is used only
 * where the read covered that division, else it is named unreadable there.
 */
const JOB_COUNTS = [
  { key: 'deadlines', dataset: 'deadlines', fields: ['division', 'deadline_date'], label: 'deadlines',
    range: days => [days.today, pulse.addDays(days.today, BRIEF.DEADLINE_DAYS - 1)],
    text: n => `Deadlines in the next 7 days: ${n}`, ask: name => `What ${name} deadlines are due in the next 7 days?` },
  { key: 'tasksLate', dataset: 'schedule_tasks', fields: ['division', 'row_type', 'complete', 'end_date', 'job_status'],
    filters: days => [{ field: 'row_type', op: 'eq', value: 'task' }, { field: 'complete', op: 'eq', value: false },
      { field: 'end_date', op: 'lt', value: days.today }, { field: 'job_status', op: 'in', value: pulse.ACTIVE_STATUSES }],
    label: 'Construction Schedule tasks', text: n => `Construction Schedule tasks past their end: ${n}`,
    ask: name => `Which ${name} Construction Schedule tasks on jobs in progress are past their end date and not complete?` },
  { key: 'posAwaiting', dataset: 'purchase_orders', fields: ['division', 'status', 'deliveries'],
    filters: () => [{ field: 'status', op: 'ne', value: 'closed' }, { field: 'deliveries', op: 'eq', value: 0 }],
    label: 'purchase orders', text: n => `POs with no delivery logged: ${n}`, ask: name => `Which ${name} purchase orders have no delivery logged yet?` },
  { key: 'ticketsPending', dataset: 'job_trucks', fields: ['division', 'status'],
    filters: () => [{ field: 'status', op: 'eq', value: 'pending' }],
    label: 'truck tickets', text: n => `Truck tickets pending: ${n}`, ask: name => `Which ${name} truck tickets are still pending?` },
  { key: 'procurementDue', dataset: 'procurement', fields: ['division', 'date_needed', 'date_ordered'], noSales: true,
    filters: () => [{ field: 'date_ordered', op: 'is_empty' }],
    range: days => [days.today, pulse.addDays(days.today, BRIEF.PROCUREMENT_DAYS - 1)],
    label: 'procurement', text: n => `Procurement lines needed within 14 days, not ordered: ${n}`,
    ask: name => `Which ${name} procurement lines are needed in the next 14 days and not ordered yet?` },
  { key: 'boardPosts', dataset: 'company_board', fields: ['division', 'completed'], noSales: true,
    filters: () => [{ field: 'completed', op: 'ne', value: true }],
    label: 'Home board posts', text: n => `Home board posts not marked done: ${n}`, ask: name => `Which ${name} Home board posts are not marked done?` },
];
function jobCounts(run, authz, jobs, days, parts) {
  return Promise.all(JOB_COUNTS.map(async spec => {
    const list = jobs.filter(j => !(spec.noSales && j.level === 'sales') && readable(authz, spec.dataset, j.d, spec.fields)).map(j => j.d);
    if (!list.length) return;
    const input = { dataset: spec.dataset,
      filters: [{ field: 'division', op: 'in', value: list }].concat(spec.filters ? spec.filters(days) : []),
      group_by: ['division'], metrics: [{ fn: 'count' }], limit: BRIEF.GROUP_LIMIT };
    if (spec.range) [input.date_from, input.date_to] = spec.range(days);
    const r = await run(input);
    const g = r.digest;
    for (const d of list) {
      const s = parts.get(d);
      if (g && !g.truncated && !partial(g) && pulse.covered(g, spec.dataset, d)) {
        const n = g.rows.filter(row => pulse.lcv(row.division) === d).reduce((t, row) => t + (Number(row.count) || 0), 0);
        s.add(spec.key, n, spec.text(n), spec.ask(NAMES[d] || d));
      } else if (!r.refused) s.fail(spec.label);
    }
  }));
}

/** The engine part: every asked division this login holds, bounded. */
async function buildEnginePart(c, authz, divisions, days, limits) {
  // Two pools under one deadline: the lines, and Plan / Day (jobPart).
  const deadline = Date.now() + limits.DEADLINE_MS;
  const run = capped(pulse.pulseRunner(c, deadline), limits.MAX_CALLS);
  const pace = capped(pulse.pulseRunner(c, deadline), limits.PACE_CALLS);
  const parts = new Map(divisions.map(d => [d, part(d)]));
  const jobs = [];
  const reads = divisions.map(d => {
    const level = data.engine.tierIn(authz, d);
    if (!level) return null;
    if (ctx.isJobPage(d)) { jobs.push({ d, level }); return jobPart(run, pace, authz, d, level, days, parts.get(d)); }
    if (ENGINE_DEPARTMENTS.includes(d)) return departmentPart(run, authz, d, level, days, parts.get(d));
    return null;
  });
  reads.push(jobCounts(run, authz, jobs, days, parts));
  await Promise.all(reads);
  const list = [...parts.values()];
  return { at: clock.now(), parts: list.map(strip), failed: list.some(p => p.failed > 0) };
}

const strip = s => ({ division: s.division, lines: s.lines, unreadable: s.unreadable, tooMuch: s.tooMuch || [] });

/* ── Digest lines: departments and the person's own rows ──────────────── */

/** A digest read, bounded; null for a read that threw or ran out of time. */
async function bounded(p, what) {
  try {
    return await withDeadline(Promise.resolve().then(p), BRIEF.DIGEST_MS);
  } catch (err) {
    console.error(`[mathis-briefing] ${what} could not be read:`, err && err.message);
    return null;
  }
}
const isErr = g => !g || g.error === true;
/**
 * A count off a digest's capped list (capList: the first 15 rows). Where the
 * list was cut, rows past the 15 may still match whenever the last row shown
 * could be followed by one that does (`tail`, by the list's own order), so the
 * count is then a floor: `more`, drawn as "or more". A floor of 0 is unknown,
 * not none (`unknown`), and is named unreadable rather than left out.
 */
const capCount = (list, pred, tail) => {
  const rows = (list && Array.isArray(list.rows)) ? list.rows : [];
  const n = rows.filter(pred).length;
  const last = rows[rows.length - 1];
  const more = Boolean(list && list.truncated) && rows.length > 0 && (tail ? Boolean(tail(last)) : true);
  return { n, more: more && n > 0, unknown: more && n === 0 };
};

/** One department's digest lines, read the way get_division_figures reads it. */
async function departmentDigest(c, authz, d, days) {
  const s = part(d);
  // Intercompany below level 3: its not-invoiced and aged counts turn on
  // money and are held there, so there is no line to read at all.
  if (d === 'intercompany' && data.engine.tierIn(authz, 'intercompany') !== 'full') return s;
  const resolved = ctx.resolveDivision(d, authz);
  if (!resolved) return s;                 // the chat's own gate: a coder, a removed grant
  const g = await bounded(() => digests.buildDigest(c, resolved, resolved === 'scheduler' ? { today: days.today } : {}), d);
  if (resolved === 'scheduler') {
    if (isErr(g)) { s.fail('the Scheduler board'); return s; }
    if (g.bookedToday == null) s.fail('jobs crewed today');
    else s.add('crewedToday', g.bookedToday, `Jobs crewed today: ${g.bookedToday}`, 'Who is booked on which job today?');
    if (g.conflicts == null) s.fail('double-bookings');
    else {
      const n = Number(g.conflicts.total) || 0;
      s.add('doubleBooked', n, `Double-bookings from today on: ${n}`, 'Which people or machines are double-booked from today on?');
    }
    // offToday is counted over every row, not the 15 listed (a holiday week
    // has more); from the list only if a digest without it ever answers.
    if (g.timeOff == null || g.offToday === null) s.fail('time off today');
    else if (Number.isFinite(g.offToday)) {
      s.add('offToday', g.offToday, `People off today, approved: ${g.offToday}`, 'Who is off today, with the time off approved?');
    } else {
      // Sorted by date, then name: rows past the 15 can still be today's
      // while the last one shown is dated today or before.
      const c2 = capCount(g.timeOff, r => r.date === days.today && r.status === 'approved' && !r.partial,
        last => String(last && last.date) <= days.today);
      if (c2.unknown) s.fail('time off today');
      else s.add('offToday', c2.n, `People off today, approved: ${c2.n}${c2.more ? ' or more' : ''}`, 'Who is off today, with the time off approved?');
    }
  } else if (resolved === 'payroll') {
    if (isErr(g) || !g.totals) { s.fail('timesheets awaiting approval'); return s; }
    const h = Math.round((Number(g.totals.pendingHours) || 0) * 10) / 10;
    s.add('pendingHours', h, `Hours awaiting approval this pay period: ${h.toLocaleString('en-US')} h`,
      'Whose timesheet hours are waiting for approval this pay period?');
    // pendingOff is a count of days off asked for and not yet approved.
    const off = Number(g.totals.pendingOff) || 0;
    s.add('pendingOff', off, `${n1(off, 'day', 'days')} off awaiting approval this pay period`,
      'Which days off are waiting for approval this pay period?');
  } else if (resolved === 'trucking') {
    const u = g && g.invoices && g.invoices.uninvoiced;
    if (isErr(g) || !u || u.count == null) s.fail('hauls not invoiced');
    else s.add('haulsUninvoiced', u.count, `Hauls not invoiced this year: ${u.count}`, 'Which hauls this year are not invoiced yet, by customer?');
  } else if (resolved === 'dust') {
    if (isErr(g) || !g.invoices) { s.fail('Dust Control invoices'); return s; }
    // Held below level 3 where lines go through Intercompany: left out, not named.
    const held = Boolean(g.heldForIntercompany);
    for (const [key, b, words, ask] of [
      ['dustToSend', g.invoices.needsSent, 'Dust invoices to send', 'Which Dust Control invoices still need to be sent?'],
      ['dustOverdue', g.invoices.overdue, 'Dust invoices overdue', 'Which Dust Control invoices are overdue?'],
    ]) {
      if (b && b.count != null) s.add(key, b.count, `${words}: ${b.count}`, ask);
      else if (!held) s.fail(words.toLowerCase());
    }
  } else if (resolved === 'intercompany') {
    if (isErr(g)) { s.fail('intercompany billing'); return s; }
    if (g.heldFigures) return s;           // the held view: no line, nothing named
    for (const [key, b, words, ask] of [
      ['icNotInvoiced', g.notInvoiced, 'Intercompany billing not invoiced', 'Which intercompany billing is not invoiced yet?'],
      ['icAged', g.aged, 'Intercompany invoices unpaid over 30 days', 'Which intercompany invoices are unpaid over 30 days?'],
    ]) {
      if (b && b.count != null) s.add(key, b.count, `${words}: ${b.count}`, ask);
      else s.fail(words.toLowerCase());
    }
  } else if (resolved === 'fuel_admin') {
    if (isErr(g) || g.unbalanced == null) s.fail('fill-ups to balance');
    else s.add('fillsUnbalanced', g.unbalanced, `Fill-ups not balanced, last 90 days: ${g.unbalanced}`, 'Which fill-ups from the last 90 days are not balanced yet?');
  }
  return s;
}

/** The person's own rows, through get_my_records' gate. */
async function ownPart(c, authz, days, whole) {
  const s = part(null);
  const areas = tools_.PERSONAL_AREAS.filter(a => a === 'timesheet' || ctx.resolveDivision(a, authz));
  const reads = areas.map(async area => {
    // get_my_records: the timesheet for everyone, any other area only where
    // resolveDivision passes (checked again here, at the read).
    if (area !== 'timesheet' && !ctx.resolveDivision(area, authz)) return;
    const g = await bounded(() => digests.buildDigest(c, area, {}), `own ${area}`);
    const drafts = x => (x && x.byStatus && x.byStatus.draft) || null;
    if (area === 'timesheet') {
      if (isErr(g)) return s.fail('your timesheet entries');
      const n = Number((drafts(g) || {}).entries) || 0;
      s.add('timesheetDrafts', n, `${n1(n, 'timesheet draft', 'timesheet drafts')} not sent`, 'Which of my timesheet entries are still drafts?');
    } else if (area === 'fuel') {
      if (isErr(g)) return s.fail('your fill-ups');
      const n = Number(drafts(g)) || 0;
      s.add('fuelDrafts', n, `${n1(n, 'fill-up', 'fill-ups')} still in draft`, 'Which of my fill-ups are still drafts?');
    } else if (area === 'driver') {
      if (isErr(g)) return s.fail('your hauls');
      if (g.unlinked) return;
      // Sorted by date from today: past the 15, more of today's only while
      // the last one shown is still today's.
      const c2 = capCount(g.assignments, r => r.date === days.today, last => String(last && last.date) <= days.today);
      if (c2.unknown) return s.fail('your hauls');
      s.add('haulsToday', c2.n, `${n1(c2.n, 'haul', 'hauls')}${c2.more ? ' or more' : ''} on the board for you today`, 'What hauls am I on today?');
    } else if (area === 'safety') {
      if (isErr(g)) return s.fail('your safety sign-offs');
      const n = Number(g.outstanding) || 0;
      s.add('safetyToSign', n, `${n1(n, 'safety document', 'safety documents')} to sign`, 'Which safety documents do I still need to sign?');
    } else if (area === 'quarry_sales') {
      if (isErr(g)) return s.fail('your scale-house loads');
      const n = Number(drafts(g)) || 0;
      s.add('loadDrafts', n, `${n1(n, 'scale-house load', 'scale-house loads')} still in draft`, 'Which of my scale-house loads are still drafts?');
    }
  });
  // The Mathis page's own lists (Shared with me, the Library): only there.
  if (whole) {
    if (share.sharingHere()) {
      reads.push((async () => {
        const n = await bounded(() => share.sharedCount(c.sql, authz), 'shared count');
        if (n == null || !Number.isFinite(Number(n))) return s.fail('conversations shared with you');
        s.add('sharedNew', Number(n), `${n1(Number(n), 'conversation', 'conversations')} newly shared with you`);
      })());
    }
    if (require('./mathis-library').hasLibrary(authz)) {
      reads.push((async () => {
        const n = await bounded(() => require('./mathis-tags').taggedCount(c.sql, authz), 'tagged count');
        if (n == null || !Number.isFinite(Number(n))) return s.fail('files tagged to you');
        s.add('taggedNew', Number(n), `${n1(Number(n), 'file', 'files')} tagged to you, not opened yet`);
      })());
    }
  }
  await Promise.all(reads);
  return s;
}

/** The digest part: departments' digest lines, job divisions' history, own rows. */
async function buildDigestPart(c, authz, divisions, days, whole) {
  const tasks = [];
  for (const d of divisions) {
    if (DIGEST_DEPARTMENTS.includes(d)) tasks.push(departmentDigest(c, authz, d, days));
    else if (ctx.isJobPage(d) && data.engine.tierIn(authz, d) === 'full'
      && readable(authz, 'jobs', d, ['projected_profit'])) {
      // Projected profit moved overnight, from the nightly snapshot: the way
      // get_job_history reads it (resolveDivision, then jobHistory).
      tasks.push((async () => {
        const s = part(d);
        const resolved = ctx.resolveDivision(d, authz);
        if (!resolved) return s;
        const g = await bounded(() => digests.jobHistory(c, resolved, { days: 1 }), `${d} history`);
        if (!g) { s.fail('projected profit since yesterday'); return s; }
        if (g.kind !== 'job_history' || !g.enough || !g.rows) return s;
        // By size of the move, biggest first: past the 15, more moves only
        // while the last one shown still moved.
        const movedBy = r => r && r.change && r.change.projectedProfit != null && Math.abs(Number(r.change.projectedProfit)) >= 1;
        const moved = capCount(g.rows, r => !r.partialWindow && movedBy(r), movedBy);
        if (moved.unknown) { s.fail('projected profit since yesterday'); return s; }
        s.add('profitMoved', moved.n, `Projected profit moved overnight on ${n1(moved.n, 'job', 'jobs')}${moved.more ? ' or more' : ''}`,
          `Which ${NAMES[d] || d} jobs' projected profit moved since yesterday?`);
        return s;
      })());
    }
  }
  const [own, ...parts] = await Promise.all([ownPart(c, authz, days, whole)].concat(tasks));
  return { at: clock.now(), own: strip(own), parts: parts.map(strip), failed: own.failed > 0 || parts.some(p => p.failed > 0) };
}

/* ── What was asked, and the two caches ───────────────────────────────── */

/**
 * The divisions to read for this request. `division` is a request, never a
 * permission: resolved against this login's scope, and one it does not hold
 * gives an empty card (its own rows only), never a refusal that names it.
 */
function askedFor(authz, scope, raw) {
  const fieldOnly = !scope.length || ctx.isFieldOnly(scope);
  const held = fieldOnly ? [] : tools_.reachableDivisions(scope).concat(scope.includes('safety') ? ['safety'] : []);
  if (raw == null || raw === '' || raw === 'all') return { key: 'all', whole: true, division: null, divisions: held };
  const d = ctx.resolveDivision(String(raw).slice(0, 40), authz);
  if (!d || !held.includes(d)) return { key: d ? `one:${d}` : 'none', whole: false, division: d || null, divisions: [] };
  return { key: `one:${d}`, whole: false, division: d, divisions: [d] };
}

const engineCache = new Map();
const digestCache = new Map();

function engineKey(authz, days, asked) {
  return JSON.stringify([pulse.pulseKey(authz, days.today), days.prev, asked.key]);
}
function digestKey(authz, days, asked) {
  return JSON.stringify([String(authz.companyCode), String(authz.userId), days.today, share.accessMark(authz), asked.key]);
}

function prune(cache, now) {
  for (const [k, v] of cache) if (v.body && now - v.at >= BRIEF.TTL_MS) cache.delete(k);
  while (cache.size > BRIEF.CACHE_MAX) cache.delete(cache.keys().next().value);
}

/** A kept part while it is fresh, else read now (one read per key at a time). Partial parts are never kept. */
function kept(cache, key, build, fresh) {
  const now = clock.now();
  const hit = cache.get(key);
  const young = hit && hit.body && now - hit.at < BRIEF.TTL_MS;
  if (young && !(fresh && now - hit.at >= BRIEF.FRESH_MS)) return Promise.resolve(hit.body);
  if (hit && hit.pending) return hit.pending;
  const pending = build().then(body => {
    if (body.failed) cache.delete(key);
    else { cache.set(key, { at: body.at, body }); prune(cache, clock.now()); }
    return body;
  }, err => { cache.delete(key); throw err; });
  cache.set(key, { pending });
  return pending;
}

/** This login's morning list. → the `briefing` field of the reply. */
async function briefingFor(c, authz, scope, opts = {}) {
  const days = daysAt(clock.now());
  const asked = askedFor(authz, scope, opts.division);
  const limits = asked.whole ? BRIEF.WHOLE : BRIEF.ONE;
  const fresh = opts.fresh === true;
  const [eng, dig] = await Promise.all([
    asked.divisions.length
      ? kept(engineCache, engineKey(authz, days, asked), () => buildEnginePart(c, authz, asked.divisions, days, limits), fresh)
      : Promise.resolve({ at: clock.now(), parts: [], failed: false }),
    kept(digestCache, digestKey(authz, days, asked), () => buildDigestPart(c, authz, asked.divisions, days, asked.whole), fresh),
  ]);
  const order = (list, keys) => list.slice().sort((a, b) => keys.indexOf(a.key) - keys.indexOf(b.key));
  const sections = asked.divisions.map(d => {
    const parts = eng.parts.filter(p => p.division === d).concat(dig.parts.filter(p => p.division === d));
    const lines = order([].concat(...parts.map(p => p.lines)), ORDER);
    const unreadable = [...new Set([].concat(...parts.map(p => p.unreadable)))];
    const tooMuch = [...new Set([].concat(...parts.map(p => p.tooMuch || [])))];
    return { division: d, name: NAMES[d] || d, lines, unreadable, tooMuch };
  }).filter(s => s.lines.length || s.unreadable.length || s.tooMuch.length);
  const own = { lines: order(dig.own.lines, OWN_ORDER), unreadable: dig.own.unreadable };
  return {
    asOf: new Date(Math.min(eng.at, dig.at)).toISOString(),
    today: days.today,
    prev: days.prev,
    prevLabel: days.prevLabel,
    division: asked.whole ? null : asked.division,
    sections,
    own,
    empty: !sections.length && !own.lines.length && !own.unreadable.length,
  };
}

module.exports = {
  BRIEF,
  clock,
  briefingFor,
  daysAt,
  dayLabel,
  askedFor,
  engineCache,
  digestCache,
  engineKey,
  digestKey,
  DIGEST_DEPARTMENTS,
  ENGINE_DEPARTMENTS,
};
