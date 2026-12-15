'use strict';
/* Mathis — one digest builder per division.
 *
 * Each of these is a thin wrapper over a metrics library that already exists
 * and is already tested. Nothing here recomputes a figure: quarry margin comes
 * from quarry-metrics.js, dust revenue from dust-metrics.js, job profit from
 * job-financials.js. Those libraries were ported line-for-line out of the
 * division pages and are pinned by port-equivalence tests, so an answer Mathis
 * gives and the number on the page behind it come from the same arithmetic.
 * A digest that did its own sums would be a second opinion, and a second
 * opinion about money is a support ticket.
 *
 * Two rules every builder here follows.
 *
 *   Read only through readBlob. It prefixes the company code and derives the
 *   division check from the key. Never the UNPREFIXED 'fct_truck_division' as
 *   a fallback when a company's own blob is empty: app_data has no
 *   company_code column, so that row is shared by every tenant. See
 *   truckingDigest.
 *
 *   Say what you cannot answer. Every digest carries a `limits` array, and for
 *   several divisions the most important thing in it is that a figure the user
 *   is about to ask for does not exist. Trucking captures no cost anywhere, so
 *   trucking profit is not a number that can be computed — and revenue offered
 *   in its place would be a wrong answer delivered confidently.
 */

const report   = require('../executive/report');
const jobFin   = require('./job-financials');
const auth     = require('./auth');
const ctx      = require('./mathis-context');
const quarryM  = require('./quarry-metrics');
const { numericOrZero } = require('./numeric');
const poSync   = require('./po-sync');
const dustM    = require('./dust-metrics');
const dustCost = require('./dust-cost-metrics');
const dailyM   = require('./daily-cost-metrics');
const truckM   = require('./trucking-metrics');
const icM      = require('./ic-metrics');
const officeTime = require('./report-schedule-time');
const payrollM = require('./payroll-metrics');
const schedBoard = require('../scheduler/board');
const driverSched = require('../driver/schedule');

const { readBlob, safeText, money } = ctx;

const DEFAULT_JOB_ROWS = 12;
const MAX_JOB_ROWS     = 40;
// How many rows of any per-thing breakdown (customers, pits, employees) travel
// with a digest. Enough to answer "who is the biggest", small enough that one
// noisy division cannot fill the whole request.
const LIST_CAP = 15;

/**
 * Truncate a list and say so. A digest that quietly drops the tail invites an
 * answer about "all our customers" built from fifteen of them.
 */
function capList(list, cap = LIST_CAP) {
  const all = Array.isArray(list) ? list : [];
  return {
    rows: all.slice(0, cap),
    total: all.length,
    truncated: all.length > cap,
  };
}

/* What a digest is ABOUT, in plain words.
 *
 * `limits` says how the figures inside could be misread. This says whether the
 * question is even in the building. They are different failures and only one
 * of them was guarded: asked about rubber inventory on turf, Mathis returned
 * projected profit — it described what it had, because nothing told it what it
 * did not have, and a blob of job rows next to any question invites a summary
 * of the blob.
 *
 * A closed list of everything a division does NOT hold is impossible to keep
 * true. A short list of what it DOES hold is easy to keep true, and the prompt
 * turns anything outside it into "I don't have that".
 */
const COVERS = {
  jobs: ['per-job contract value, bid budget, actual cost to date, projected final cost, percent complete, projected profit, gross profit earned to date, and variance'],
  job_history: ['how each job\'s contract, cost and projected profit have MOVED over a window of days, from a nightly snapshot — the only history in this system'],
  quarry: ['sales, tons sold and crushed, cost per pit, tons on hand, and per-ton contribution against break-even'],
  dust: ['revenue across the three billing books, gallons, invoice ageing, and the product margin on a sprayed gallon'],
  trucking: ['haul revenue, hours, active units and drivers, and invoice state'],
  intercompany: ['what each division billed another, hours, and what is uninvoiced or aged'],
  payroll: ['hours for the current pay period, by employee and by status'],
  scheduler: ['sub-code pace and status, extra laborers implied, double-bookings and time off'],
  fuel_admin: ['fill-ups, gallons, fleet and per-truck economy, balancing state, and statement variance'],
  executive: ['one headline figure per division the user can reach'],
  personal: ['the asking user\'s own timesheet entries and hours'],
  own_fuel: ['the asking user\'s own fuel fill-ups'],
  own_driver: ['the hauls assigned to the asking user'],
  own_quarry_sales: ['the asking user\'s own scale-house loads'],
  own_safety: ['the safety documents the asking user has been asked to sign, and which of them they have signed'],
  purchasing: ['purchase orders across every division the user can reach and the general non-job list — order value, status, vendor and where each is filed'],
};

const asArray = v => (Array.isArray(v) ? v : []);
const round2  = v => (Number.isFinite(Number(v)) ? Math.round(Number(v) * 100) / 100 : null);

/**
 * Read a company-scoped blob whose key does NOT carry its division.
 *
 * readBlob derives the division check from the key, which is the right default
 * and is what stops a caller naming a resource they cannot have. Purchase
 * orders break the pattern: their key is
 * `{company}:fct_purchase_orders:{division}`, and divisionForKey sees no known
 * prefix and answers 'turf' — so a paving foreman asking for paving's own
 * purchase orders would be refused for lacking turf.
 *
 * So the check is made here instead, against the division — and the KEY is
 * built from the division that check returned, not from anything the caller
 * held separately. Passing the two independently is how a read ends up
 * authorised for one division and pointed at another's row; `keyFor` makes
 * that combination impossible to write rather than merely wrong.
 */
async function readScopedBlob(c, keyFor, requested) {
  const division = ctx.resolveDivision(requested, c.authz);
  if (!division) return { status: 'denied', value: null, division: null };
  const key = keyFor(division);
  try {
    const rows = await c.sql`SELECT value FROM app_data WHERE key = ${`${c.companyCode}:${key}`}`;
    if (!rows.length || rows[0].value == null) return { status: 'empty', value: null, division };
    return { status: 'ok', value: rows[0].value, division };
  } catch (err) {
    console.error(`[mathis] scoped blob read failed for ${key}:`, err.message);
    return { status: 'error', value: null, division };
  }
}

/** Read a blob, mapping readBlob's status onto what the metrics libs expect. */
async function blobValue(c, key) {
  const r = await readBlob(c, key);
  return r.status === 'ok' ? r.value : null;
}

/**
 * Read a blob that holds a list, keeping "could not be read" apart from
 * "nothing there".
 *
 * [] when the company has no such record: nothing has been entered, and no
 * activity is the true answer. null when it could not be read: the query
 * failed, the read was refused, or what is stored is not a list. blobValue
 * returns null for both, and asArray(null) is [], so a database error used to
 * reach the model as a confident year of nothing: no hauls, $0 billed. The
 * only trace was a line in the server log.
 */
async function listOrNull(c, key) {
  const r = await readBlob(c, key);
  if (r.status === 'empty') return [];
  if (r.status === 'ok' && Array.isArray(r.value)) return r.value;
  return null;
}

// ── Job divisions: turf, paving, kiewit, mansio ────────────────────────────

const JOB_LIMITS = ctx.JOB_LIMITS.concat([
  'A purchase order\'s value is what was ordered — quantity times unit cost, plus tax, across its lines. It is not what has been spent and not what has been invoiced, and it must never be added to a job\'s actual cost, which already counts the delivered material.',
  'Purchase orders are listed for the whole division. A PO\'s `job` is filled in only when that job is among the rows in this digest; `job: null` means the job is outside the window shown, NOT that the PO is unassigned.',
  'Equipment cost is hours times the unit cost the daily row was written with — or the imported total when the row carries one. It is ALREADY part of that job\'s actualCost: it breaks that number down by machine and must never be added to it.',
  'The equipment roster\'s unit cost is the rate the list carries TODAY. A row costed last year kept the rate it was written with, so the two can differ and the row is the one that was paid.',
  'Equipment assigned to a job is a plan, not a record. A machine can be assigned and never turn up, or turn up without being assigned; `hours` is what actually ran and `assigned` is what somebody intended.',
  'Equipment hours cover only the jobs in this digest. A machine showing no hours may well have run on an older job — say the window rather than calling it idle.',
  'Labor cost is the rate stored ON EACH DAILY ROW times its hours — not the roster rate today, because a prevailing-wage job is costed at a different rate and a closed job keeps what it was written with. Like equipment, it is ALREADY part of that job\'s actualCost and must never be added to it.',
  'Employees assigned to a job are a plan, not a record, exactly as with equipment. `byJob.assigned` is who somebody put on the job; `worked` is who actually logged hours.',
  'When `employees.payVisible` is false there are no pay rates and no worked hours in this digest, because the asking user\'s access level does not include them — the division page hides them too. Say they are not available at this access level. Do NOT estimate a rate, do not derive one from any other figure, and do not describe the absence as "no rates on file".',
  'The document vault is counted, never read. There is no file content here of any kind: a question about what a contract, permit or change order SAYS cannot be answered from this, only how many such files exist and when they were uploaded.',
  'Deleted documents are excluded, including any still inside the 30-day trash window. "No documents" for a job means none on file now.',
  'The document read stops at 500 files. When `documents.truncated` is true the counts are a floor, not a total — say so rather than reporting them as the whole vault.',
  'The cost-code catalogue is the list of codes this division uses with the quantity and unit cost carried against each. It is a catalogue, not spend: actual spend per job is each job\'s actualCost.',
]);

const countIds = v => {
  if (Array.isArray(v)) return v.length;
  if (v && Array.isArray(v.ids)) return v.ids.length;
  return 0;
};

// What a sales-level caller gets for each job: which job it is and where it
// stands, and none of the money. Their own screen carries no Cost Tracking or
// Project Dashboard, and an assistant that answered "what's our margin on it"
// would be those two tabs back again through a chat window.
function pickJobIdentity(r) {
  return {
    name:       safeText(r.name),
    jobNumber:  safeText(r.jobNumber, 40),
    status:     safeText(r.status, 40),
    complete:   !!r.complete,
    inProgress: !!r.inProgress,
  };
}

const SALES_JOB_COVERS = ['each job by name, number and status — its contract value, bid budget, cost and profit are NOT here, because this user\'s access level (sales) does not include them'];
const SALES_JOB_LIMITS = [
  'This user holds the SALES level in this division. Contract values, bid budgets, costs to date, projected cost, profit, variance, unit costs and equipment hours are deliberately absent from this digest. If asked for any of them, say their access level does not include job cost figures and that an administrator can change it. Never estimate one, and never describe the absence as the job having no cost or no contract on file.',
];

function pickJobRow(r) {
  return {
    name:       safeText(r.name),
    jobNumber:  safeText(r.jobNumber, 40),
    status:     safeText(r.status, 40),
    complete:   !!r.complete,
    inProgress: !!r.inProgress,
    contract:   money(r.contract),
    bid:        money(r.bid),
    actualCost: money(r.actual),
    projectedFinalCost: money(r.projected),
    variance:   money(r.variance),
    projectedProfit: r.profit    === null ? null : money(r.profit),
    // What the pages label GP Earned to Date; percentComplete is the share of
    // the projected cost spent, which is how much of the contract it has earned.
    gpEarnedToDate:  r.gpEarned == null ? null : money(r.gpEarned),
    percentComplete: r.pctDone  == null ? null : Math.round(r.pctDone * 1000) / 10,
  };
}

// Where each job division keeps its cost-code catalogue. Turf's is unprefixed,
// which divisionForKey correctly reads as turf.
const COST_ROW_KEYS = {
  turf:   'fct_cost_rows',
  paving: 'fct_paving_cost_rows',
  kiewit: 'fct_kiewit_cost_rows',
  mansio: 'fct_mansio_cost_rows',
};

// ./numeric, not Number(): these are strings somebody typed, and Number('360,82')
// is NaN, so a line priced on a decimal-comma keyboard was worth NOTHING here.
// The figure feeds what Mathis answers about purchasing, and quietly dropping a
// delivery from a total is worse than not having the total at all.
const poValue = po => (Array.isArray(po && po.lines) ? po.lines : []).reduce((sum, l) => {
  const qty  = numericOrZero(l && l.qty);
  const cost = numericOrZero(l && l.unit_cost);
  const tax  = numericOrZero(l && l.tax);
  return sum + qty * cost + tax;
}, 0);
// One delivery's worth, the way poValue counts it.
const lineValue = l => poValue({ lines: [l] });

/**
 * A split order's jobs, each with its codes and what its deliveries come to —
 * the order's own first (see "One order, several jobs" in api/lib/po-sync.js).
 * null for an order that is not split. `nameOf` turns a job id into what the
 * digest calls it.
 */
function poJobBreakdown(po, nameOf) {
  const splits = poSync.poSplits(po).filter(s => s.project_id);
  if (!splits.length) return null;
  const jobs = [{ split: '', projectId: String(po.project_id || ''), costCode: po.cost_code, subCode: po.sub_code }]
    .concat(splits.map(s => ({ split: s.id, projectId: s.project_id, costCode: s.cost_code, subCode: s.sub_code })));
  const value = new Map(jobs.map(j => [j.split, 0]));
  for (const l of (Array.isArray(po.lines) ? po.lines : [])) {
    const k = poSync.lineJob(po, l).split;
    value.set(k, (value.get(k) || 0) + lineValue(l));
  }
  return jobs.map(j => ({
    job:      nameOf(j.projectId),
    costCode: safeText(j.costCode, 20),
    subCode:  safeText(j.subCode, 20),
    value:    round2(value.get(j.split) || 0),
  }));
}

/**
 * Purchase orders for one job division.
 *
 * `notes` is deliberately dropped. It is free text any colleague can write, it
 * answers no question anybody asks about a PO, and every field like it that
 * reaches the model is surface for no benefit.
 */
async function purchaseOrders(c, division, projectNames) {
  // 'empty' is a fact, not an absence: every job division raises purchase
  // orders, so a missing blob means none have been raised yet. Returning null
  // for it would drop the subject out of `covers`, and "I don't have purchase
  // orders" is a different — and wrong — answer from "none on file".
  const r = await readScopedBlob(c, d => `fct_purchase_orders:${d}`, division);
  if (r.status === 'denied' || r.status === 'error') return null;
  const list = asArray(r.value);
  if (!list.length) return { count: 0, totalValue: 0, byStatus: {}, bySupplier: capList([]), rows: capList([]) };

  const byStatus = {}, bySupplier = new Map();
  let total = 0;
  const rows = [];
  for (const po of list) {
    if (!po || typeof po !== 'object') continue;
    const value = round2(poValue(po));
    total += value;
    const st = safeText(po.status, 30) || 'Open';
    byStatus[st] = (byStatus[st] || 0) + 1;
    const sup = safeText(po.supplier, 60) || '(none)';
    bySupplier.set(sup, round2((bySupplier.get(sup) || 0) + value));
    rows.push({
      poNumber: safeText(po.po_number, 40),
      title:    safeText(po.title),
      supplier: sup,
      status:   st,
      // Only the jobs in this digest's window have names here; a PO against an
      // older job gets null rather than an id nobody can read.
      job:      projectNames.get(String(po.project_id || '')) || null,
      costCode: safeText(po.cost_code, 20),
      subCode:  safeText(po.sub_code, 20),
      dated:    safeText(po.date_created, 20),
      value,
      lines:    Array.isArray(po.lines) ? po.lines.length : 0,
      // One order split between several jobs: each job's codes and share.
      ...(() => {
        const jobs = poJobBreakdown(po, id => projectNames.get(String(id || '')) || null);
        return jobs ? { jobs } : {};
      })(),
    });
  }
  rows.sort((a, b) => b.value - a.value);

  return {
    count: rows.length,
    totalValue: round2(total),
    byStatus,
    bySupplier: capList([...bySupplier.entries()]
      .map(([supplier, value]) => ({ supplier, value }))
      .sort((a, b) => b.value - a.value)),
    rows: capList(rows),
  };
}

/**
 * The cost-code catalogue: which codes this division uses, what quantity is
 * carried against each and what it is costed at. Not daily spend — that is in
 * daily_tracking and reaches the digest as each job's `actualCost`.
 */
async function costCodes(c, division) {
  const key = COST_ROW_KEYS[division];
  if (!key) return null;
  // readBlob, not blobValue: blobValue folds 'denied' and 'empty' into the
  // same null, and those are the two cases that have to be told apart here.
  const r = await readBlob(c, key);
  if (r.status === 'denied' || r.status === 'error') return null;
  const list = asArray(r.value);
  if (!list.length) return { count: 0, rows: capList([]) };
  const rows = list.filter(r => r && typeof r === 'object').map(r => ({
    costCode:    safeText(r.cost_code || r.costCode, 20),
    subCode:     safeText(r.sub_code  || r.subCode, 20),
    description: safeText(r.description, 80),
    quantity:    round2(r.quantity),
    unitCost:    money(r.bid_item_cost != null ? r.bid_item_cost : r.bidItemCost),
    status:      safeText(r.status, 20) || 'Active',
  }));
  return { count: rows.length, rows: capList(rows) };
}

// Each job division keeps its own roster blob — employees, equipment,
// suppliers. api/timesheet-entries.js writes the same map down.
const LISTS_KEYS = {
  turf:   'fct_lists',
  paving: 'fct_paving_lists',
  kiewit: 'fct_kiewit_lists',
  mansio: 'fct_mansio_lists',
};

/**
 * Equipment: the roster, what is assigned where, and what actually ran.
 *
 * Three different questions live under one word here and they have three
 * different answers. "What does a roller cost us" is the roster's unit cost.
 * "What is on Atwood" is the job's assignment list. "What did we actually run"
 * is the daily rows — and only that last one is a figure about money.
 *
 * The dollars are a BREAKDOWN of each job's actual cost, not an addition to
 * it: daily rows are what actual cost is made of. Saying so is the limit
 * below, and it is the same trap purchase orders set from the other side.
 */
async function equipment(c, division, projects) {
  const key = LISTS_KEYS[division];
  if (!key) return null;
  const r = await readBlob(c, key);
  if (r.status === 'denied' || r.status === 'error') return null;

  const lists   = r.value && typeof r.value === 'object' ? r.value : {};
  const roster  = asArray(lists.equipment).length ? asArray(lists.equipment)
                                                  : asArray(lists.equipmentList);
  const catalogue = roster.map(e => (typeof e === 'string'
    ? { name: safeText(e, 80), unitCost: null }
    : { name: safeText(e && e.name, 80),
        unitCost: money(e && (e.unit_cost != null ? e.unit_cost : e.unitCost)) }
  )).filter(e => e.name);

  const usage = dailyM.equipmentUsage(projects, report.projName);

  // What a PM assigned to the job, which is a plan and not a record: a machine
  // can be assigned and never turn up, and turn up without being assigned.
  const byJob = [];
  for (const proj of projects) {
    const assigned = asArray(proj && proj.assigned_equipment)
      .map(n => safeText(n, 80)).filter(Boolean);
    const job = report.projName(proj);
    const ran = usage.rows.filter(u => u.jobs.includes(job));
    if (!assigned.length && !ran.length) continue;
    byJob.push({
      job,
      assigned: capList(assigned),
      piecesRun: ran.length,
      hours: round2(ran.reduce((t, u) => t + u.hours, 0)),
      cost:  money(ran.reduce((t, u) => t + u.cost, 0)),
    });
  }

  return {
    count: catalogue.length,
    catalogue: capList(catalogue),
    usage: {
      totalHours: usage.totalHours,
      totalCost:  money(usage.totalCost),
      rows: capList(usage.rows.map(u => ({
        name: u.name, hours: u.hours, cost: money(u.cost),
        jobs: capList(u.jobs),
      }))),
    },
    byJob: capList(byJob),
  };
}

/**
 * Employees: the roster, who is on which job, and — for those allowed to see
 * it — what people are paid and the hours behind the labor cost.
 *
 * This is the one block here with a check inside it beyond "which division".
 * tracker.html shows pay rates only in the Manage Lists modal, and hides that
 * modal, the Daily tab and Labor Analytics below level3. A level2 foreman
 * therefore cannot see what his crew earns on his own page, and answering it
 * in a chat window would make this feature a permissions bypass. Names and
 * assignments stay open to everyone with the division, because the project
 * card already shows both.
 *
 * `payVisible` travels with the digest so the model can say WHY a rate is
 * missing. Without it the absence looks like no data, and "we have no rates on
 * file" is a wrong answer to a question that was really about permission.
 */
async function employees(c, division, projects) {
  const key = LISTS_KEYS[division];
  if (!key) return null;
  const r = await readBlob(c, key);
  if (r.status === 'denied' || r.status === 'error') return null;

  const payVisible = ctx.canSeePay(c.authz, division);
  const lists = r.value && typeof r.value === 'object' ? r.value : {};

  const roster = asArray(lists.employees).map(e => {
    const name = safeText(typeof e === 'string' ? e : (e && e.name), 80);
    if (!name) return null;
    if (!payVisible) return { name };
    const o = typeof e === 'object' && e ? e : {};
    return {
      name,
      jobClass: safeText(o.job_class || o.jobClass, 60),
      // Both rates, because which one applies is the JOB's prevailing-wage
      // flag and not the person's — reporting one as "their rate" is wrong
      // half the time.
      prevailingRate:    money(o.prevailing_rate    != null ? o.prevailing_rate    : o.pw_rate),
      nonPrevailingRate: money(o.non_prevailing_rate != null ? o.non_prevailing_rate : o.non_pw_rate),
    };
  }).filter(Boolean);

  // Assignment is a plan and visible to everyone; hours are the record and
  // are not. Keeping them in separate fields is what stops one being answered
  // with the other.
  const byJob = [];
  for (const proj of projects) {
    const assigned = asArray(proj && proj.assigned_employees)
      .map(n => safeText(n, 80)).filter(Boolean);
    if (!assigned.length) continue;
    byJob.push({ job: report.projName(proj), assigned: capList(assigned) });
  }

  let worked = null;
  if (payVisible) {
    const u = dailyM.laborUsage(projects, report.projName);
    worked = {
      totalHours: u.totalHours,
      totalLaborCost: money(u.totalCost),
      rows: capList(u.rows.map(x => ({
        name: x.name, hours: x.hours, laborCost: money(x.cost), jobs: capList(x.jobs),
      }))),
    };
  }

  return { count: roster.length, payVisible, roster: capList(roster), byJob: capList(byJob), worked };
}

// How far back a history read looks by default, and the ceiling on it.
const DEFAULT_HISTORY_DAYS = 90;
const MAX_HISTORY_DAYS     = 400;   // matches the cron's retention

const HISTORY_LIMITS = [
  'This series begins the day the nightly snapshot started running. There is NO data before `firstDay`, and a question about a period earlier than that has no answer here — say the history does not go back that far rather than describing the earliest point as if it were the start of the job.',
  'A row is the projection AS IT STOOD at the end of that day, not what was spent that day. actualCost is cost-to-date and climbs; the difference between two days is roughly what was booked between them, and only if nobody edited a bid item in between.',
  'Projected profit can move because cost was booked, because somebody changed the contract value, because a bid item was edited, or because a bid line became complete — marked so on the Schedule tab, or every Construction Schedule task on its sub code Complete — which settles that line at its actual cost. These rows cannot tell those apart. Describe WHAT changed; do not assert WHY unless the figures make it unambiguous.',
  'A missing day is a day the snapshot did not run — a deploy, an outage, a job that had not been created yet. It is not a day with no work. Do not read a gap as a pause.',
  'A job appearing part-way through the series entered the data then, which is not the same as the job starting then.',
  'With fewer than two distinct days there is no trend, only one point. Say so plainly instead of describing a direction.',
];

/**
 * How the jobs have moved, from the nightly snapshot.
 *
 * Everything else here is a picture of now. This is the only thing in the
 * system that knows what a job looked like last month, and it exists because
 * "how has profit trended" previously had no answer that was not invented.
 *
 * The figures are not recomputed and not re-derived: api/cron/job-snapshot.js
 * wrote them through the same rowsFor path the live digest uses, so a point on
 * this series and the number on the page today came from one piece of
 * arithmetic.
 */
async function jobHistory(c, division, opts = {}) {
  const div = jobFin.jobDivision(division);
  if (!div) return null;
  // Nothing in this series is anything but money — contract, cost, profit.
  if (auth.isSalesIn(c.authz, division)) {
    return {
      division, divisionName: div.name, kind: 'restricted',
      reason: 'Job history is contract, cost and profit over time, and this user\'s access level (sales) does not include job cost figures.',
      limits: SALES_JOB_LIMITS,
    };
  }

  const want = Number(opts.days);
  const days = Number.isFinite(want) && want > 0
    ? Math.min(Math.floor(want), MAX_HISTORY_DAYS)
    : DEFAULT_HISTORY_DAYS;

  let rows;
  try {
    rows = await c.sql`
      SELECT project_id, day::text AS day, job_name, job_number, status, complete,
             contract::float         AS contract,
             actual_cost::float      AS actual_cost,
             projected_cost::float   AS projected_cost,
             projected_profit::float AS projected_profit,
             gp_earned::float        AS gp_earned
        FROM mathis_job_facts
       WHERE company_code = ${c.companyCode}
         AND division     = ${division}
         AND day >= CURRENT_DATE - ${days}::integer
       ORDER BY day ASC
    `;
  } catch (err) {
    console.error('[mathis] job history read failed:', err.message);
    return null;
  }

  const list = Array.isArray(rows) ? rows : [];
  const dayKeys = [...new Set(list.map(r => r.day))].sort();

  // Said out loud rather than left for the reader to notice. On the first
  // night after deploy this branch is the whole answer, and a single point
  // described as a trend is exactly the invented answer the snapshot exists
  // to replace.
  if (dayKeys.length < 2) {
    return {
      division, divisionName: div.name, kind: 'job_history',
      covers: COVERS.job_history,
      windowDays: days, days: dayKeys.length,
      firstDay: dayKeys[0] || null, lastDay: dayKeys[dayKeys.length - 1] || null,
      enough: false,
      note: dayKeys.length === 0
        ? 'No snapshots have been taken for this division yet.'
        : 'Only one day has been captured so far, so there is nothing to compare it against.',
      totals: capList([]), rows: capList([]),
      limits: HISTORY_LIMITS,
    };
  }

  // Per-day division totals. Nulls stay out of the sums rather than counting
  // as zero — a job with no contract on file would otherwise drag the series
  // down on the day it was created.
  const byDay = new Map();
  for (const r of list) {
    let d = byDay.get(r.day);
    if (!d) byDay.set(r.day, (d = { day: r.day, jobs: 0, contract: 0, actualCost: 0, projectedCost: 0, projectedProfit: 0 }));
    d.jobs++;
    if (r.contract         != null) d.contract         += r.contract;
    if (r.actual_cost      != null) d.actualCost       += r.actual_cost;
    if (r.projected_cost   != null) d.projectedCost    += r.projected_cost;
    if (r.projected_profit != null) d.projectedProfit  += r.projected_profit;
  }
  const totals = [...byDay.values()]
    .sort((a, b) => (a.day < b.day ? -1 : 1))
    .map(d => ({
      day: d.day, jobs: d.jobs,
      contract: money(d.contract), actualCost: money(d.actualCost),
      projectedCost: money(d.projectedCost), projectedProfit: money(d.projectedProfit),
    }));

  // Per job: where it started in this window, where it is now, and the move.
  const byJob = new Map();
  for (const r of list) {
    const key = String(r.project_id);
    let j = byJob.get(key);
    if (!j) byJob.set(key, (j = { first: r, last: r }));
    if (r.day < j.first.day) j.first = r;
    if (r.day > j.last.day)  j.last  = r;
  }
  const delta = (a, b) => (a == null || b == null ? null : money(b - a));
  const jobs = [...byJob.values()].map(({ first, last }) => ({
    name:      safeText(last.job_name),
    jobNumber: safeText(last.job_number, 40),
    status:    safeText(last.status, 40),
    complete:  !!last.complete,
    firstSeen: first.day,
    from: {
      day: first.day,
      contract: money(first.contract), actualCost: money(first.actual_cost),
      projectedCost: money(first.projected_cost), projectedProfit: money(first.projected_profit),
    },
    to: {
      day: last.day,
      contract: money(last.contract), actualCost: money(last.actual_cost),
      projectedCost: money(last.projected_cost), projectedProfit: money(last.projected_profit),
    },
    change: {
      contract:         delta(first.contract, last.contract),
      actualCost:       delta(first.actual_cost, last.actual_cost),
      projectedCost:    delta(first.projected_cost, last.projected_cost),
      projectedProfit:  delta(first.projected_profit, last.projected_profit),
    },
    // A job whose window starts after the series does was not there on day
    // one, and the model has to be able to tell that apart from one that
    // simply did not move.
    partialWindow: first.day !== dayKeys[0],
  })).sort((a, b) => {
    const A = a.change.projectedProfit, B = b.change.projectedProfit;
    if (A == null) return 1;
    if (B == null) return -1;
    return Math.abs(B) - Math.abs(A);
  });

  return {
    division, divisionName: div.name, kind: 'job_history',
    covers: COVERS.job_history,
    windowDays: days,
    days: dayKeys.length,
    firstDay: dayKeys[0],
    lastDay: dayKeys[dayKeys.length - 1],
    enough: true,
    ordering: 'Jobs are ordered by how far projected profit moved across the window, biggest move first, regardless of direction.',
    totals: capList(totals, 60),
    rows: capList(jobs),
    limits: HISTORY_LIMITS,
  };
}

/**
 * The document vault: how much paperwork exists and where, never what is in it.
 *
 * project_documents carries company_code AND division as real columns, so this
 * is one of the few reads here that is a plain scoped query rather than a blob.
 * Three fields are left behind on purpose. storage_key and storage_url are the
 * object-store path — an access route, not an answer. `note` is free text a
 * colleague typed, same as a purchase order's.
 *
 * Soft-deleted rows are excluded. They sit in a 30-day trash window that only
 * an administrator can see through the documents page, and a digest that
 * counted them would answer a question the asker cannot verify.
 */
async function documents(c, division, projects) {
  let rows;
  try {
    rows = await c.sql`
      SELECT project_id, filename, content_type,
             size_bytes::float          AS size_bytes,
             uploaded_by,
             uploaded_at::text          AS uploaded_at
        FROM project_documents
       WHERE company_code = ${c.companyCode}
         AND division     = ${division}
         AND deleted_at IS NULL
       ORDER BY uploaded_at DESC
       LIMIT 500
    `;
  } catch (err) {
    console.error('[mathis] documents read failed:', err.message);
    return null;
  }

  const list = Array.isArray(rows) ? rows : [];
  const names = new Map(projects.map(p => [String(p.id || ''), report.projName(p)]));

  const byJob = new Map();
  let bytes = 0;
  for (const d of list) {
    const pid = String(d.project_id || '');
    // A null project_id is the division's General / Non-Job area, which is
    // where paperwork belonging to no job files. Naming it beats a blank.
    const job = pid ? (names.get(pid) || null) : 'General (no job)';
    const label = job || 'a job outside this list';
    byJob.set(label, (byJob.get(label) || 0) + 1);
    bytes += Number(d.size_bytes) || 0;
  }

  const withDocs = new Set(list.map(d => String(d.project_id || '')).filter(Boolean));

  return {
    count: list.length,
    truncated: list.length >= 500,
    totalMB: round2(bytes / 1048576),
    byJob: capList([...byJob.entries()].map(([job, count]) => ({ job, count }))
      .sort((a, b) => b.count - a.count)),
    recent: capList(list.slice(0, LIST_CAP).map(d => ({
      filename:   safeText(d.filename, 200),
      job:        d.project_id ? (names.get(String(d.project_id)) || null) : 'General (no job)',
      uploadedBy: safeText(d.uploaded_by, 60),
      uploadedAt: safeText(d.uploaded_at, 10),
      sizeMB:     round2((Number(d.size_bytes) || 0) / 1048576),
      kind:       safeText(d.content_type, 60),
    }))),
    // Which of the jobs in this digest have no paperwork at all. Answerable
    // precisely because the window is stated: it is these jobs, not every job.
    jobsWithNoDocuments: capList(projects
      .filter(p => !withDocs.has(String(p.id || '')))
      .map(p => report.projName(p))),
  };
}

/**
 * Rubber inventory, turf's own. This is what somebody asked about first and
 * got projected profit for instead, because the digest held nothing else.
 * buildRubberInventory (api/executive/report.js) is the server's reader of
 * it; this keeps no second one.
 */
async function rubberInventory(c) {
  try {
    const inv = await report.buildRubberInventory(c.sql, c.companyCode);
    return capList((Array.isArray(inv) ? inv : []).map(r => ({
      rubberType: safeText(r.rubber_type || r.type, 60),
      produced:   round2(r.produced),
      used:       round2(r.used),
      inStock:    round2(r.in_stock),
      poundsProduced: round2(r.lbs_total),
    })));
  } catch (err) {
    console.error('[mathis] rubber inventory failed:', err.message);
    return null;
  }
}

async function jobDigest(c, division, opts = {}) {
  const div = jobFin.jobDivision(division);
  if (!div) return null;

  const want  = Number(opts.limit);
  const limit = Number.isFinite(want) && want > 0 ? Math.min(Math.floor(want), MAX_JOB_ROWS) : DEFAULT_JOB_ROWS;

  const idx = await readBlob(c, report.PROJECT_KEYS[division].index);
  if (idx.status === 'denied') return { division, kind: 'denied' };
  const totalProjects = countIds(idx.value);

  // Read before the empty-projects branch: rubber stock, purchase orders and
  // the cost-code catalogue all exist whether or not a single job is open, and
  // returning early skipped them entirely.
  const inventory = division === 'turf' ? await rubberInventory(c) : null;

  // A job the user NAMED is searched for across the whole division, not hoped
  // for inside the window. This is what somebody asking "financials for
  // Franklin Regional Multi" means, and answering it out of a twelve-row slice
  // told them a real job was not a job.
  const wanted = safeText(opts.job, 80).trim();
  let searched = null;
  let projects;
  if (wanted) {
    const all = (await div.read(c.sql, c.companyCode)).filter(Boolean);
    const needle = wanted.toLowerCase();
    const hits = all.filter(p => {
      const name = String(report.projName(p) || '').toLowerCase();
      const job  = String(report.projJob(p)  || '').toLowerCase();
      return name.includes(needle) || (job && job.includes(needle));
    });
    projects = hits.slice(0, MAX_JOB_ROWS);
    searched = {
      // Echoed back so the answer can name what it looked for, and so a
      // mis-heard job name is visible rather than silently answered around.
      searchedFor: wanted,
      // The whole division was read, so "no such job" is a fact here rather
      // than an artefact of a window. This flag is what the limits key off.
      searchedEveryJob: true,
      matched: hits.length,
      truncatedMatches: hits.length > projects.length,
    };
  } else {
    projects = (await div.read(c.sql, c.companyCode, { limit })).filter(Boolean);
  }
  // Named so a PO can say which job it is against instead of an opaque id.
  const projectNames = new Map(projects.map(p => [String(p.id || ''), report.projName(p)]));

  // Sales sees purchase orders, documents and the crew on its own screen; the
  // cost-code catalogue (unit costs) and equipment (unit costs and hours) are
  // Cost Tracking and Analytics, which it does not. Pay is already withheld by
  // canSeePay, which sales does not pass.
  const sales = auth.isSalesIn(c.authz, division);
  const [pos, codes, equip, docs, crew] = await Promise.all([
    purchaseOrders(c, division, projectNames),
    sales ? null : costCodes(c, division),
    sales ? null : equipment(c, division, projects),
    documents(c, division, projects),
    employees(c, division, projects),
  ]);
  const covers = sales ? SALES_JOB_COVERS : COVERS.jobs;
  const limits = sales ? SALES_JOB_LIMITS.concat(JOB_LIMITS) : JOB_LIMITS;

  const extraCovers = [];
  if (inventory) extraCovers.push('rubber inventory by type: bags produced, used and in stock');
  if (pos)   extraCovers.push('purchase orders: value, supplier, status and which job each is against');
  if (codes) extraCovers.push('the cost-code catalogue: which codes this division uses, their quantities and unit costs');
  if (equip) extraCovers.push('equipment: the roster and its unit costs, what is assigned to each job, and the hours each machine ran');
  if (docs)  extraCovers.push('the document vault: how many files each job has, who uploaded them and when — file names only, never their contents');
  if (crew)  extraCovers.push(crew.payVisible
    ? 'employees: the roster with job classes and pay rates, who is assigned to each job, and the hours each person worked with the labor cost of those hours'
    : 'employees: the roster by NAME and who is assigned to each job — pay rates and worked hours are NOT here, because this user\'s access level does not include them');
  const extras = {
    ...(inventory ? { rubberInventory: inventory } : {}),
    ...(pos   ? { purchaseOrders: pos } : {}),
    ...(codes ? { costCodes: codes } : {}),
    ...(equip ? { equipment: equip } : {}),
    ...(docs  ? { documents: docs } : {}),
    ...(crew  ? { employees: crew } : {}),
  };
  if (!projects.length) {
    return {
      division, divisionName: div.name, kind: 'jobs',
      covers: covers.concat(extraCovers),
      ...extras,
      ...(searched || {}),
      totalProjects, includedProjects: 0, rows: [], summary: null,
      ordering: searched
        ? `No job in this division matches "${searched.searchedFor}". Every one of its ${totalProjects} jobs was checked by name and job number, so this is a real absence rather than a window.`
        : 'none — this division has no projects on file',
      limits,
    };
  }

  const fin  = await report.buildFinancials(c.sql, c.companyCode, division, projects, null);
  const rows = jobFin.rowsFor(div, projects, fin, false);

  return {
    division,
    divisionName: div.name,
    kind: 'jobs',
    covers: covers.concat(extraCovers),
    ...extras,
    ...(searched || {}),
    totalProjects,
    includedProjects: rows.length,
    truncated: searched ? !!searched.truncatedMatches : totalProjects > rows.length,
    ordering: searched
      ? `The jobs matching "${searched.searchedFor}" by name or job number, out of all ${totalProjects} in this division. Nothing was filtered by recency.`
      : 'The most recently created jobs, newest first, with any pinned ones among them moved to the front — the same order the division page shows. Projects carry no created-at date, so position in the index is the only notion of recency there is; say which ordering you used.',
    rows: rows.map(sales ? pickJobIdentity : pickJobRow),
    summary: sales ? null : jobFin.summarise(rows),
    limits,
  };
}

/**
 * A job division's totals for the executive rollup, over EVERY job on its job
 * list: the jobs its page lists and counts, archived ones left out as the page
 * leaves them. jobDigest's summary covers only the window of newest jobs it
 * lists, and the rollup used to take that with a window of 8, so a division
 * with twelve jobs in progress was rolled up as eight ($800,000 of contract
 * where there was $1,200,000) under a limit saying these were the division
 * pages' own figures.
 *
 * Totals only. The rollup carries no per-job row, purchase order, piece of
 * equipment, document or crew list, so none is read. Jobs set to Hide from
 * rollup are counted, as the division pages count them; only the Executive
 * Report leaves them out, which EXEC_LIMITS says.
 */
async function jobTotals(c, division) {
  const div = jobFin.jobDivision(division);
  if (!div) return null;

  // jobDigest's access check, made off the index's key.
  const idx = await readBlob(c, report.PROJECT_KEYS[division].index);
  if (idx.status === 'denied') return { division, kind: 'denied' };
  // Sales sees no job's money on its own page, so none is added up for it here.
  if (auth.isSalesIn(c.authz, division)) return { division, kind: 'jobs', summary: null };

  const projects = (await div.read(c.sql, c.companyCode)).filter(Boolean);
  const fin  = projects.length
    ? await report.buildFinancials(c.sql, c.companyCode, division, projects, null)
    : null;
  const rows = jobFin.rowsFor(div, projects, fin, false);
  return { division, kind: 'jobs', summary: jobFin.summarise(rows) };
}

// ── Quarry ─────────────────────────────────────────────────────────────────

const QUARRY_LIMITS = [
  'Quarry "margin" is a per-ton contribution — average price per ton minus variable cost and royalty per ton. It is NOT job profit and must never be described as profit on a project.',
  'Sales tax, net-of-tax sales and total-due are derived in the browser from the sales-tax period settings and exist in no figure here. If asked, say the figure is not available server-side.',
  'There is no month-by-month trend in this data beyond the flow figure for the cutoff month. Do not describe a trend across months.',
  'Break-even tons is null when there is not enough information to compute it. Null means unknown; it does not mean zero and it does not mean the pit breaks even.',
];

async function quarryDigest(c, opts = {}) {
  const B = report.QUARRY_BLOBS;
  const [sales, daily, crush, inventory, lossPct, monthlyFixed, royalty, lists] = await Promise.all([
    blobValue(c, B.sales), blobValue(c, B.daily), blobValue(c, B.crush), blobValue(c, B.inventory),
    blobValue(c, B.lossPct), blobValue(c, B.monthlyFixed), blobValue(c, B.royalty), blobValue(c, B.lists),
  ]);

  const m = quarryM.quarryMetrics({
    sales: asArray(sales), daily: asArray(daily), crush: asArray(crush),
    inventory, lossPct, monthlyFixed, royalty, lists,
    year: opts.year, cutoff: opts.cutoff,
  });

  const pit = e => ({
    name:        safeText(e.name, 60),
    totalSales:  money(e.totalSales),
    tonsSold:    round2(e.tonsSold),
    salesCount:  e.salesCount,
    dailyCost:   money(e.dailyCost),
    crushCost:   money(e.crushCost),
    tonsCrushed: round2(e.tonsCrushed),
  });

  const locations = capList((m.locations || []).map(pit));
  const onHand    = capList(((m.inventory && m.inventory.locations) || []).map(l => ({
    name:   safeText(l.name, 60),
    onHand: round2(l.onHand),
  })));

  return {
    division: 'quarry',
    divisionName: 'Quarry',
    kind: 'quarry',
    covers: COVERS.quarry,
    year: m.year,
    cutoff: m.cutoff,
    entryCount: m.entryCount,
    total: m.total ? pit(m.total) : null,
    locations,
    inventory: { onHand: round2(m.inventory && m.inventory.onHand), byLocation: onHand },
    monthFlow: m.flow || null,
    stockAlert: m.alert ? {
      pit:  safeText(m.alert.value, 60),
      note: safeText(m.alert.sub, 160),
      tone: safeText(m.alert.tone, 12),
    } : null,
    breakEven: m.breakEven ? {
      name:           safeText(m.breakEven.name, 60),
      avgPricePerTon: money(m.breakEven.avgPrice),
      varCostPerTon:  money(m.breakEven.varCostPerTon),
      royaltyPerTon:  money(m.breakEven.royaltyPerTon),
      contributionPerTon: money(m.breakEven.contribution),
      monthlyFixedCost:   money(m.breakEven.monthlyFixed),
      breakEvenTons:  m.breakEven.breakEvenTons === null ? null : round2(m.breakEven.breakEvenTons),
      // breakEvenStatus returns {tone, value, sub}, not a string. Passing the
      // object through safeText stringified it to "[object Object]" — which
      // the model would have read as the status and could have repeated.
      status: m.breakEven.status ? {
        state: safeText(m.breakEven.status.value, 40),
        note:  safeText(m.breakEven.status.sub, 120),
        tone:  safeText(m.breakEven.status.tone, 12),
      } : null,
    } : null,
    limits: QUARRY_LIMITS,
  };
}

// ── Dust control ───────────────────────────────────────────────────────────

const DUST_LIMITS = [
  'productMargin is a PRODUCT margin: what one sprayed gallon costs to make against what one gallon is charged. It is not a margin on a job, a customer or a season, and it must never be described as one.',
  'It is only as good as the batch entered on the Product Cost page. When productMargin.ready is false, marginPct and profitPerGal are null — that is unknown, not break-even. Say the batch has not been entered.',
  'Always state which charge basis it used. "invoice" is invoice total over gallons, "ub" is UB revenue over gallons, "custom" is a figure somebody typed in. The three give different margins on the same product and the division picks one.',
  'A book shown as unavailable could not be read. Its revenue is missing from the totals, so the totals are a floor, not the division\'s earnings. Say so rather than reporting the smaller figure as if it were complete.',
  'Revenue spans three books: pad Tracking, Other Billing and EES Other. "Jobs" counts pad visits only, so job counts and revenue are not two views of the same rows.',
];

async function dustDigest(c) {
  const yearStart = `${new Date().getUTCFullYear()}-01-01`;
  const eraStart  = `${dustM.INVOICE_ERA_START_YEAR}-01-01`;
  const from      = yearStart < eraStart ? yearStart : eraStart;

  // A book that could not be read must stay null. Collapsing it to [] reports
  // the division as billing less than it did, and the smaller figure looks
  // exactly like a real one — dustMetrics reads null as "unavailable".
  const bookOf = key => listOrNull(c, key);

  const [rows, companies, ubRate, obRows, eesRows] = await Promise.all([
    c.sql`
      SELECT date::text AS date, company, location, state,
             start_time, end_time,
             v1_rate::float AS v1_rate, v2_rate::float AS v2_rate,
             gallons_ub::float AS gallons_ub,
             inv_sent::text AS inv_sent, inv_received::text AS inv_received, inv_status
        FROM dust_control_entries
       WHERE company_code = ${c.companyCode}
         AND date IS NOT NULL
         AND date >= ${from}::date
    `.catch(err => { console.error('[mathis] dust rows failed:', err.message); return null; }),
    c.sql`SELECT name, ub_rate::float AS ub_rate FROM dust_companies WHERE company_code = ${c.companyCode}`
      .catch(() => []),
    c.sql`SELECT ub_rate::float AS v FROM dust_settings WHERE company_code = ${c.companyCode}`
      .then(r => (r[0] && r[0].v) || 0).catch(() => 0),
    bookOf('dust_other_billing_rows'),
    bookOf('dust_ees_other_rows'),
  ]);

  // profit_margin has no normalized column — api/dust-config.js says so — and
  // lives in the dust_settings blob. Read through readBlob, which prefixes the
  // company: dust-config.js also falls back to an UNPREFIXED 'dust_settings'
  // key, and that row belongs to whichever tenant wrote it last.
  const settings = await blobValue(c, 'dust_settings');
  const pm = (settings && typeof settings === 'object') ? settings.profit_margin : null;

  const m = dustM.dustMetrics({
    rows, obRows, eesRows,
    companies: companies || [],
    ubRate: ubRate || 0,
  });

  const unavailable = [];
  if (rows === null)    unavailable.push('Tracking');
  if (obRows === null)  unavailable.push('Other Billing');
  if (eesRows === null) unavailable.push('EES Other');

  // The panel narrows its charge to the year the user picked; the rest of this
  // digest is year-to-date, so the same year keeps the two consistent.
  const margin = dustProductMarginFor(pm, rows, ubRate, companies, m.year);

  return {
    division: 'dust',
    divisionName: 'Dust Control',
    kind: 'dust',
    covers: COVERS.dust,
    year: m.year,
    productMargin: margin,
    unavailableBooks: unavailable,
    revenue: m.revenue,
    revenueYtd: money(m.revenueYtd),
    jobsYtd: m.jobsYtd,
    jobsThisMonth: m.jobsThisMonth,
    gallonsYtd: round2(m.gallonsYtd),
    hoursYtd: round2(m.hoursYtd),
    activeCustomers: m.activeCustomers,
    avgRevenuePerJob: money(m.avgRevenuePerJob),
    invoices: m.invoices,
    customers: capList((m.customers || []).map(x => ({
      name:    safeText(x.name || x.customer, 60),
      revenue: money(x.revenue),
      jobs:    x.jobs,
    }))),
    limits: DUST_LIMITS,
  };
}

/**
 * The product-cost margin, or an explicit "nothing entered" rather than a
 * pile of zeros. `rows` may be null when the Tracking book could not be read,
 * in which case an invoice- or UB-based charge has nothing behind it.
 */
function dustProductMarginFor(pm, rows, ubRate, companies, year) {
  const out = dustCost.dustProductMargin({
    pm, rows: Array.isArray(rows) ? rows : [], ubRate: ubRate || 0,
    companies: companies || [], year,
  });
  return {
    ready:            out.ready,
    costToMakePerGal: out.costToMakePerGal || null,
    chargePerGal:     out.chargePerGal || null,
    chargeBasis:      out.chargeBasis,
    profitPerGal:     out.profitPerGal,
    marginPct:        out.marginPct,
    markupPct:        out.markupPct,
    mixParts:         out.mixParts || null,
    concentratePerGal: out.concentratePerGal || null,
    batchTotalCost:   out.batch.totalCost || null,
    batchGallons:     out.batch.totalGallons || null,
    fromTracking: {
      jobs:          out.tracking.jobs,
      gallons:       out.tracking.gallons,
      perGalInvoice: out.tracking.perGalInvoice,
      perGalUb:      out.tracking.perGalUb,
      year:          out.tracking.year,
    },
  };
}

// ── Trucking ───────────────────────────────────────────────────────────────

const TRUCKING_LIMITS = [
  'THERE IS NO TRUCKING COST ANYWHERE IN THIS SYSTEM. Trucking profit and trucking margin do not exist as numbers and cannot be computed from anything here. If asked for either, say that the system does not capture what a haul costs. Never offer revenue as the answer to a profit question, and never call revenue profit.',
  'Revenue is not a stored figure either. It is hours multiplied by the haul fee, worked out at read time, so it moves when a rate or an hour is edited.',
  'Only this company\'s own trucking blob is read. Figures cover the hauls recorded there and nothing else.',
];

// Put first, and only into a digest whose haul record could not be read. The
// failure it guards against is a confident zero, and with no figures in the
// digest nothing else in it would contradict one.
const TRUCKING_UNREADABLE_LIMITS = [
  'THE TRUCKING HAUL RECORD COULD NOT BE READ just now, so this digest carries no figures at all. That is not a quiet year and it is not zero: never say there were no hauls, that nothing is waiting to be invoiced, or quote $0 or zero hours. Tell the user the haul record could not be read and to ask again in a moment.',
];

async function truckingDigest(c) {
  // Only the company-scoped key, never the unprefixed 'fct_truck_division'
  // when this one is empty: app_data has no company_code column, so that row
  // belongs to whichever tenant wrote it last. A company with no hauls of its
  // own must read as having none.
  //
  // And a company whose hauls could not be read must not read as having none
  // either. listOrNull keeps the two apart: [] is no hauls, null is a failed
  // read, which used to come back as revenue $0 over 0 hours.
  const entries = await listOrNull(c, 'fct_truck_division');
  if (entries === null) {
    return {
      division: 'trucking',
      divisionName: 'Trucking',
      kind: 'trucking',
      covers: COVERS.trucking,
      error: true,
      unavailable: ['haul entries'],
      limits: TRUCKING_UNREADABLE_LIMITS.concat(TRUCKING_LIMITS),
    };
  }
  const m = truckM.truckingMetrics({ entries, fallbackYear: new Date().getUTCFullYear() });

  return {
    division: 'trucking',
    divisionName: 'Trucking',
    kind: 'trucking',
    covers: COVERS.trucking,
    year: m.year,
    entryCount: m.entryCount,
    revenue: money(m.revenue),
    hours: round2(m.hours),
    prevYear: m.prevYear,
    prevRevenue: money(m.prevRevenue),
    activeUnits: m.activeUnits,
    activeDrivers: m.activeDrivers,
    avgHaulFee: money(m.avgHaulFee),
    avgRevenuePerEntry: money(m.avgRevenuePerEntry),
    invoices: m.invoices,
    customers: capList((m.customers || []).map(x => ({
      name:    safeText(x.name || x.customer, 60),
      revenue: money(x.revenue),
      hours:   round2(x.hours),
      avgHaulFee: money(x.avgHaulFee),
    }))),
    cost: null,
    profit: null,
    limits: TRUCKING_LIMITS,
  };
}

// ── Intercompany ───────────────────────────────────────────────────────────

const IC_LIMITS = [
  'These figures come from the intercompany billing blob, which is the authoritative record. The mirrored table over-reports, so any figure a report drew from that table may be higher; this one is the correct one.',
  'Intercompany amounts are what one division bills another. They are not customer revenue and not profit.',
  'A duplicate count above zero means the same haul was posted more than once and has already been collapsed. Mention it if it is not zero.',
  'When unavailableRates names a rate, that rate could not be read just now, and every billed dollar figure that may depend on it is null: unknown, not zero, and not priced at a default rate, which could be wrong in either direction. Entry counts, hours and customer revenue use no rate and still stand. Say which rate could not be read rather than estimating a billed amount.',
];

// Put first, and only into a digest whose billing record could not be read —
// see TRUCKING_UNREADABLE_LIMITS.
const IC_UNREADABLE_LIMITS = [
  'THE INTERCOMPANY BILLING RECORD COULD NOT BE READ just now, so this digest carries no figures at all. That is not a quiet year and it is not zero: never say nothing was billed, that nothing is outstanding or aged, or quote $0 or no entries. Tell the user the billing record could not be read and to ask again in a moment.',
];

async function icDigest(c) {
  // Each source is read so that "could not be read" survives the read. A
  // failed read of the billing record used to become an empty list, and so a
  // year of $0. A failed read of a rate was quieter still: it priced every
  // entry at the default, so a stored $135 an hour came back as $121, a figure
  // that looks exactly like a real one. The two dust queries answer null when
  // they fail, which no successful read returns.
  const [entries, ratesRead, dustUbRate, dustCompanies] = await Promise.all([
    listOrNull(c, 'fct_intercompany_billing_entries'),
    readBlob(c, 'fct_intercompany_rates'),
    c.sql`SELECT ub_rate::float AS v FROM dust_settings WHERE company_code = ${c.companyCode}`
      .then(r => (r[0] && r[0].v) || 0)
      .catch(err => { console.error('[mathis] dust UB rate read failed:', err.message); return null; }),
    c.sql`SELECT name, ub_rate::float AS ub_rate FROM dust_companies WHERE company_code = ${c.companyCode}`
      .catch(err => { console.error('[mathis] dust customer UB rates read failed:', err.message); return null; }),
  ]);

  if (entries === null) {
    return {
      division: 'intercompany',
      divisionName: 'Intercompany',
      kind: 'intercompany',
      covers: COVERS.intercompany,
      error: true,
      unavailable: ['billing entries'],
      limits: IC_UNREADABLE_LIMITS.concat(IC_LIMITS),
    };
  }

  // A rate that could not be read is not the default rate. The page falls back
  // to whatever its own browser last saw and then to $121; the server has
  // neither, so its default is a guess that can be off either way. So a billed
  // amount that may depend on an unread rate is null, and unavailableRates
  // says why.
  //
  // Which rates price what: a trucking entry bills its hours at the saved
  // truck rate, and nothing else. A dust entry bills its gallons at its
  // customer's own UB rate, else the saved UB rate, else dust's shared one, so
  // the dust figure is null when any of the three is unread. That is decided
  // per figure, not per entry: working out which entries an unread rate would
  // have priced means re-deriving icRates' order here, and a failed read is
  // put right by asking again. Every other amount (the total, what is
  // outstanding, each company's) mixes the two. The counts, the hours and what
  // the customer was charged use no rate and stand.
  const savedRatesUnread = ratesRead.status === 'error' || ratesRead.status === 'denied';
  const unavailableRates = [];
  if (savedRatesUnread)       unavailableRates.push('the saved intercompany rates');
  if (dustUbRate === null)    unavailableRates.push('the dust UB rate');
  if (dustCompanies === null) unavailableRates.push('the dust customers\' own UB rates');
  const allPriced = unavailableRates.length === 0;
  const billedAmount = (v, priced = allPriced) => (priced ? money(v) : null);
  const unpriced = o => (allPriced || !o ? o : { ...o, amount: null });

  // The office's calendar, not the server's. Vercel runs on UTC, which turns
  // the year over at 7 PM Eastern on New Year's Eve and every evening ages an
  // invoice a day early. The Intercompany page opens on the whole calendar year
  // by its user's own clock, so the digest covers that year, and ages unpaid
  // invoices against the office's today.
  const asOfIso = officeTime.localDate(new Date(), officeTime.DEFAULT_TZ);

  // icMetrics dedupes internally, so raw entries go in.
  const m = icM.icMetrics({
    entries,
    ratesBlob: ratesRead.status === 'ok' ? ratesRead.value : null,
    dustUbRate: dustUbRate || 0,
    dustCompanies: dustCompanies || [],
    year: asOfIso.slice(0, 4),
    asOfIso,
  });

  return {
    division: 'intercompany',
    divisionName: 'Intercompany',
    kind: 'intercompany',
    covers: COVERS.intercompany,
    year: m.year,
    entryCount: m.entryCount,
    duplicatesCollapsed: m.duplicates,
    unavailableRates,
    billed: {
      total: billedAmount(m.totalIc),
      truck: billedAmount(m.truckIc, !savedRatesUnread),
      dust:  billedAmount(m.dustIc),
    },
    truckEntries: m.truckEntries,
    dustEntries: m.dustEntries,
    customerRevenue: money(m.customerRevenue),
    totalHours: round2(m.totalHours),
    outstanding: unpriced(m.outstanding),
    notInvoiced: unpriced(m.notInvoiced),
    awaitingPayment: unpriced(m.awaitingPayment),
    aged: unpriced(m.aged),
    companies: capList((m.companies || []).map(x => ({
      name:   safeText(x.name || x.company, 60),
      amount: billedAmount(x.ic),
    }))),
    limits: IC_LIMITS,
  };
}

// ── Payroll ────────────────────────────────────────────────────────────────

const PAYROLL_LIMITS = [
  'THIS DATA CARRIES NO PAY RATE AND NO DOLLAR FIGURE OF ANY KIND. Hours are hours. No question about pay, wages, labour cost or payroll spend can be answered from it — say the rates are not in this data rather than estimating from anything.',
  'Figures cover the current biweekly pay period only, and only entries that are submitted or approved. A draft an employee has not sent is not counted and must not be described as missing time.',
  'Prevailing-wage hours are split by a flag on the job, not by a rate. It says which work was prevailing-wage, not what any of it paid.',
  'Two things move hours OUT of prevailing even on a prevailing-wage job, and both are about where the person was, not what they were paid. Travel is never prevailing. Nor is an off-site haul: a truck driver running to and from the site never worked it. Hauling ON the site stays prevailing. So a driver can show 0 prevailing hours on a prevailing-wage job and that is correct, not a data gap — do not explain it from the job flag alone.',
  'haulHours is the off-site haul work reclassified by that rule, and it is already counted inside the standard hours — it is a note on the split, not a third bucket. Prevailing + standard is the whole day; do not add haulHours to them.',
  'truckHours is a DIFFERENT figure from haulHours and the two are never added together. It is how much of the work was spent driving — BOTH hauls, on site and off — and it is already inside workHours: workHours minus truckHours is labour on the job. It moves no hours between prevailing and standard and says nothing about pay. Use it when asked what a crew actually produced, or how much of someone\'s time was hauling; a man can be all prevailing hours and all truckHours at once, because hauling on the covered site is both.',
  'OVERTIME IS PER WEEK, NEVER PER PAY PERIOD. otHours counts the hours past 40 in each MONDAY-TO-SUNDAY week, the two weeks of the period added together afterwards. Never derive it by subtracting 40 from a period total — 60 hours over a fortnight can be no overtime at all. regHours + otHours is the period total.',
  'Work and travel both count toward the 40. Paid leave does not: a holiday or vacation day is not hours worked and never pushes a week into overtime.',
  'offHours is PAID LEAVE: every APPROVED day off, at the hours its own entry says — half days are real and are 4, and an entry that does not say how long it was reads as a full day of 8. It is hours paid, not hours worked, so it is in none of the other figures — not workHours, not travelHours, not prevailing or standard, and not the 40. pendingOffHours is what the unapproved requests would be worth and is owed to nobody yet; never add it to anything. totalHours is the hours WORKED (regHours + otHours); totalPaidHours is that plus offHours, and is the figure to use when asked what someone is paid for the period. Still no rates: these are hours. AND OFFHOURS OF 0.00 DOES NOT MEAN NO LEAVE: an approved entry of zero hours is a recorded UNPAID day off. approvedOff and pendingOff are the day counts — read those to answer whether someone took time off, and offHours only to answer what it paid.',
  'otPwHours is the part of otHours worked on a prevailing-wage job, and it is already inside otHours — not a separate bucket. It is called out because it is not the same money: prevailing-wage overtime pays 1.5x the BASE rate plus the FULL fringe, the fringe never multiplied. That is a rate statement, and the rates are not in this data.',
];

async function payrollDigest(c) {
  const { startIso, endIso } = report.biweeklyPayPeriod(new Date());

  // haul_type, haul_hours and haul_off_site_hours are in the column list on
  // purpose: payrollMetrics sends an off-site haul's work hours to standard
  // rather than prevailing, haul_hours says how many of the day's hours were in
  // the truck at all — the driver who hauled to the job and then worked the site
  // has some of each — and haul_off_site_hours says how many of THOSE were to
  // and from it, which on a day holding both kinds of haul is the smaller
  // figure and the only one that moves his pay. This SELECT is explicit.
  // Leave any of them out and every row reaches payrollMetrics looking un-split, so
  // Mathis keeps answering with the OLD split — silently, and in disagreement
  // with the Payroll page. Written out here
  // rather than inside the query: the sql tag only sees text, and a backtick in
  // it would close the template.
  let rows;
  try {
    rows = await c.sql`
      SELECT user_id, username, entry_type, status, division, job_id,
             work_date::text             AS work_date,
             computed_hours::float       AS computed_hours,
             travel_hours::float         AS travel_hours,
             travel_to_site_hours::float AS travel_to_site_hours,
             travel_to_shop_hours::float AS travel_to_shop_hours,
             haul_type,
             haul_hours::float           AS haul_hours,
             haul_off_site_hours::float  AS haul_off_site_hours,
             -- How long an approved day off was. Left out, every time-off row
             -- reads as "nobody said" and pays a full day, so a fortnight of
             -- half days is answered at twice the hours actually owed.
             time_off_hours::float       AS time_off_hours,
             -- For the ORDER the overtime walk needs, not for display: two
             -- entries on one date are counted in sequence, and the first keeps
             -- the regular hours while the second takes the overtime.
             id,
             -- ::text for the same reason work_date is: see stampKey in
             -- api/lib/payroll-metrics.js.
             created_at::text            AS created_at
        FROM timesheet_entries
       WHERE company_code = ${c.companyCode}
         AND status IN ('submitted', 'approved')
         AND work_date >= ${startIso}::date
         AND work_date <= ${endIso}::date
       ORDER BY work_date, created_at, id
    `;
  } catch (err) {
    console.error('[mathis] payroll entries failed:', err.message);
    return { division: 'payroll', kind: 'payroll', covers: COVERS.payroll, error: true, limits: PAYROLL_LIMITS };
  }

  const entries = rows || [];
  // Resolves one boolean per job — whether the work was prevailing-wage — from
  // the project blob, which is where that flag lives. It is company-scoped
  // (report.js keys it "{company}:{prefix}{job_id}"), and it reads no figure:
  // this is the one place a payroll caller touches a job blob, and it comes
  // back with a flag, never a dollar.
  try { await report.attachPrevailingWage(c.sql, c.companyCode, entries); }
  catch (err) { console.error('[mathis] prevailing-wage lookup failed:', err.message); }

  const m = payrollM.payrollMetrics({ entries, periodStart: startIso, periodEnd: endIso });

  return {
    division: 'payroll',
    divisionName: 'Payroll',
    kind: 'payroll',
    covers: COVERS.payroll,
    periodStart: m.periodStart,
    periodEnd: m.periodEnd,
    totals: m.totals,
    employees: capList((m.employees || []).map(e => ({
      name:          safeText(e.username || e.name, 60),
      workHours:     round2(e.workHours),
      travelHours:   round2(e.travelHours),
      pendingHours:  round2(e.pendingHours),
      approvedHours: round2(e.approvedHours),
      pwHours:       round2(e.pwHours),
      stdHours:      round2(e.stdHours),
      // Inside workHours, not beside it — see the limits above. Sent per person
      // because "how much of his fortnight was driving" is a question about one
      // man, and a crew total cannot answer it.
      truckHours:    round2(e.truckHours),
      // Overtime travels with the hours it splits. Without it the assistant
      // would be asked "who went into overtime" over a fortnight of totals and
      // have to guess, or worse, subtract 40 from a two-week figure.
      regHours:      round2(e.regHours),
      otHours:       round2(e.otHours),
      otPwHours:     round2(e.otPwHours),
      // Paid leave, per person, for the same reason overtime is: "what is he
      // paid for this fortnight" is a question about one man, and a crew total
      // cannot answer it. Held apart from the hours worked above — see the
      // limits.
      offHours:       round2(e.offHours),
      pendingOffHours: round2(e.pendingOffHours),
      totalPaidHours: round2(e.totalPaidHours),
      // The day COUNTS, not only the hours. While every day off paid eight,
      // offHours of 0 could only mean no approved leave — so the counts were
      // redundant and were left off. A zero-hour entry is an UNPAID day off,
      // and without these the assistant answered "no time off" for a man who
      // has one recorded and signed off. The crew totals carried the counts all
      // along; per person is where the question is actually asked.
      approvedOff:    e.approvedOff,
      pendingOff:     e.pendingOff,
      daysWorked:    e.daysWorked,
    }))),
    limits: PAYROLL_LIMITS,
  };
}

// ── Scheduler ──────────────────────────────────────────────────────────────

const SCHEDULER_LIMITS = [
  'A sub-code\'s status comes from its pace against its remaining working days. "no-data" means there is no bid quantity to measure against — it is not on track, it is unmeasured. Say so rather than counting it as either.',
  'A conflict is one person or machine booked on two different jobs on the SAME DAY. It is decided per day, not per hour, so a genuine morning-on-one-job, afternoon-on-another split appears here as a conflict. Say what it means before calling it a problem.',
  'This board carries the whole company, and its rows are not all the same kind of thing. activeJobs counts PROJECTS — turf, paving, kiewit and mansio work, which carries bid items and a pace to keep, and is the only work the sub-code figures describe. otherWorkRows counts the rest: dust customers, the two EES activities (Pre Loading and Washing) and trucking hauls, which have no bid items and nothing to pace. Never add the two together and call the result jobs, and never report a pace, a percentage or a status for anything in the second group — there is nothing to measure it against.',
  'Trucking hauls on this board are read through from the Trucking dispatch board; that board owns them and this one shows them so a driver is not scheduled twice. Their hours, trucks and loads are not here — only who is on what, and on which day.',
  'addlLaborersNeeded is arithmetic — the extra bodies the pace implies — not a decision about who is available. Never present it as a staffing instruction.',
  'These figures are the plan as it stands today. There is no history here, so nothing about how the schedule has moved over time can be answered.',
  'crewSize counts the people the Scheduler can book. keptOffScheduler counts people still on the roster whom an admin has kept off the Scheduler\'s crew list in Manage System (office staff, crew away at school): they are not idle and not spare capacity, so never count them as either.',
  'timeOff is one row per person per DAY, and two fields on it decide what may be said. status is "approved" or "requested" — a requested day is a form a supervisor has not answered yet, so never report it as time the person is taking. partial is true when the day off leaves part of the day standing (hours says how much): that person IS working that day and IS schedulable, so never describe a partial day as being out. Only an approved, non-partial row means away for the whole day. Zero hours is an unpaid day off — away all day, and a payroll fact, not an extra kind of absence.',
];

const SCHED_BAD = ['behind', 'at-risk'];

async function schedulerDigest(c, opts = {}) {
  const today = (opts && opts.today) || new Date().toISOString().slice(0, 10);

  let board;
  try {
    // The Scheduler page's own builder, not a second reading of the same
    // blobs — the assistant has to say what that page says.
    board = await schedBoard.buildBoard(c.sql, c.companyCode, today);
  } catch (err) {
    console.error('[mathis] scheduler board failed:', err.message);
    return { division: 'scheduler', kind: 'scheduler', covers: COVERS.scheduler, error: true, limits: SCHEDULER_LIMITS };
  }

  // The rows that are PROJECTS. The board also carries dust customers, the two
  // EES activities and trucking hauls; those are somewhere to send a man, not
  // work with a pace to keep, and every figure below that speaks of pace,
  // percentage or status is about the first group only. The board itself says
  // which divisions those are, so this cannot drift from what it draws.
  const paced = new Set(board.projectDivisions || []);
  const jobsPaced = (board.jobs || []).filter(j => paced.has(j.division));

  const counts = { behind: 0, atRisk: 0, onTrack: 0, complete: 0, noData: 0 };
  let addlLaborersNeeded = 0, unstaffed = 0;
  const problems = [];

  for (const j of board.jobs || []) {
    for (const sc of j.subCodes || []) {
      if (sc.status === 'behind')        counts.behind++;
      else if (sc.status === 'at-risk')  counts.atRisk++;
      else if (sc.status === 'on-track') counts.onTrack++;
      else if (sc.status === 'complete') counts.complete++;
      else                               counts.noData++;

      if (!SCHED_BAD.includes(sc.status)) continue;
      addlLaborersNeeded += Number(sc.addlLaborersNeeded) || 0;
      const crewSize = (sc.crew || []).length;
      if (!crewSize) unstaffed++;
      problems.push({
        job:        safeText(j.name),
        jobNumber:  safeText(j.jobNumber, 40),
        division:   j.division,
        costCode:   safeText(sc.costCode, 20),
        subCode:    safeText(sc.subCode, 20),
        status:     sc.status,
        pctComplete: round2(sc.pctComplete),
        daysLeft:   sc.effectiveDaysLeft === null || sc.effectiveDaysLeft === undefined ? null : Number(sc.effectiveDaysLeft),
        addlLaborersNeeded: Number(sc.addlLaborersNeeded) || 0,
        crewSize,
        deadline:   j.deadline || null,
      });
    }
  }
  // Worst first: behind before at-risk, then whatever needs the most bodies.
  problems.sort((a, b) =>
    (a.status === b.status ? 0 : a.status === 'behind' ? -1 : 1)
    || b.addlLaborersNeeded - a.addlLaborersNeeded);

  // Double-bookings, by the rule the Scheduler page itself uses
  // (scheduler.html conflictResourcesOn): one resource, two distinct jobs, one
  // day. Read from the dispatcher's own saved board rather than from the
  // planner-derived assignments, because what was actually placed is what a
  // dispatcher is asking about.
  const saved = await blobValue(c, 'fct_scheduler_assignments');
  const byDate = (saved && saved.assignments && typeof saved.assignments === 'object') ? saved.assignments : {};
  const conflicts = [];
  for (const date of Object.keys(byDate).sort()) {
    if (date < today) continue;                       // behind us is not a plan
    const byResource = new Map();
    for (const a of (Array.isArray(byDate[date]) ? byDate[date] : [])) {
      if (!a || !a.resource) continue;
      const key = String(a.resource);
      if (!byResource.has(key)) byResource.set(key, new Set());
      byResource.get(key).add(`${a.division}::${a.jobId}`);
    }
    for (const [resource, jobsOn] of byResource) {
      if (jobsOn.size > 1) {
        conflicts.push({ date, resource: safeText(resource, 60), jobs: jobsOn.size });
      }
    }
  }

  // Time off, one row per person per DAY — not a list of names.
  //
  // A bare name carries neither of the two things that decide what to say about
  // it. WHETHER IT IS APPROVED: readTimeOff selects submitted AND approved, so a
  // name alone made an unanswered request indistinguishable from a signed-off
  // one, and the assistant reported a man as out on the strength of a form his
  // supervisor had not looked at. HOW LONG: a half day is a man who is on the
  // job, and "Oakes is off Tuesday" is simply false about him.
  const offBoard = (board.timeOff && typeof board.timeOff === 'object') ? board.timeOff : {};
  const off = [];
  for (const name of Object.keys(offBoard)) {
    const byDate = offBoard[name] || {};
    for (const date of Object.keys(byDate).sort()) {
      const o = byDate[date] || {};
      off.push({
        name:    safeText(name, 60),
        date:    safeText(date, 10),
        status:  o.status === 'approved' ? 'approved' : 'requested',
        type:    safeText(o.type || 'time off', 20),
        hours:   round2(o.hours),
        // The word the board itself uses, so the assistant cannot invent a
        // third vocabulary for a fact two screens already agree on.
        partial: !!o.partial,
      });
    }
  }
  off.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0) || a.name.localeCompare(b.name));

  return {
    division: 'scheduler',
    divisionName: 'Scheduler',
    kind: 'scheduler',
    covers: COVERS.scheduler,
    today: board.today,
    sourceDivisions: board.sourceDivisions || [],
    // Projects only. The board also carries dust customers, the two EES
    // activities and trucking hauls, which carry no bid items — counting them
    // here would report a customer list as a project count, and they are
    // counted apart instead.
    activeJobs: jobsPaced.length,
    otherWorkRows: (board.jobs || []).length - jobsPaced.length,
    subCodes: counts,
    addlLaborersNeeded,
    unstaffedAtRisk: unstaffed,
    crewSize: (board.employees || []).length,
    keptOffScheduler: (board.offScheduler || []).length,
    equipmentCount: (board.equipment || []).length,
    problems: capList(problems),
    conflicts: capList(conflicts),
    timeOff: capList(off),
    limits: SCHEDULER_LIMITS,
  };
}

// ── Fuel administration ────────────────────────────────────────────────────

const FUEL_ADMIN_LIMITS = [
  'Miles per gallon here is total mileage over total gallons across the fill-ups in the window. It is a fleet average, not a per-truck reading unless the figure is under a truck number, and a fill-up with no mileage recorded contributes gallons but no miles — which drags the average down without being a truck that drank more.',
  'Approval and balancing are two separate axes and must not be merged. A fill-up is approved or not (the daily review), and separately balanced or not (the monthly reconciliation against the fuel account). "Approved but not yet balanced" is where most of a month sits and is not a problem.',
  'Statement variance is what a reconciliation recorded at the time. It is not recomputed here, so a period nobody reconciled has no variance rather than a variance of zero.',
];

async function fuelAdminDigest(c, opts = {}) {
  const days = Number.isFinite(Number(opts.days)) ? Math.min(Math.max(7, Number(opts.days)), 365) : 90;
  let rows = [], variance = [];
  try {
    [rows, variance] = await Promise.all([
      c.sql`
        SELECT status, balance_status, truck_number,
               COALESCE(gallons, 0)::float AS gallons,
               COALESCE(mileage, 0)::float AS mileage,
               work_date::text AS work_date
          FROM fuel_submissions
         WHERE company_code = ${c.companyCode}
           AND work_date >= CURRENT_DATE - (${days} || ' days')::interval
      `,
      c.sql`
        SELECT period_month, account,
               ours_total::float AS ours_total,
               statement_total::float AS statement_total,
               difference::float AS difference,
               variance_count, not_in_ours_count, not_on_statement_count
          FROM fuel_statement_matches
         WHERE company_code = ${c.companyCode}
         ORDER BY period_end DESC
         LIMIT 12
      `,
    ]);
  } catch (err) {
    console.error('[mathis] fuel admin digest failed:', err.message);
    return { division: 'fuel_admin', kind: 'fuel_admin', covers: COVERS.fuel_admin, error: true, limits: FUEL_ADMIN_LIMITS };
  }

  const byStatus = {}, byBalance = {};
  const perTruck = new Map();
  let gallons = 0, mileage = 0, noMileage = 0;
  for (const r of rows) {
    byStatus[r.status || 'draft'] = (byStatus[r.status || 'draft'] || 0) + 1;
    byBalance[r.balance_status || 'pending'] = (byBalance[r.balance_status || 'pending'] || 0) + 1;
    const g = Number(r.gallons) || 0, m = Number(r.mileage) || 0;
    gallons += g; mileage += m;
    if (g > 0 && m <= 0) noMileage++;
    const t = r.truck_number == null ? null : String(r.truck_number);
    if (!t) continue;
    if (!perTruck.has(t)) perTruck.set(t, { truck: t, gallons: 0, mileage: 0, fillUps: 0 });
    const e = perTruck.get(t);
    e.gallons += g; e.mileage += m; e.fillUps += 1;
  }

  const trucks = [...perTruck.values()]
    .map(e => ({
      truck: safeText(e.truck, 20),
      fillUps: e.fillUps,
      gallons: round2(e.gallons),
      mileage: round2(e.mileage),
      // Null, not zero: a truck whose fill-ups carry no odometer has no
      // economy to report, and 0 mpg reads as a truck in trouble.
      mpg: (e.gallons > 0 && e.mileage > 0) ? round2(e.mileage / e.gallons) : null,
    }))
    .sort((a, b) => (a.mpg === null ? 1 : b.mpg === null ? -1 : a.mpg - b.mpg));

  return {
    division: 'fuel_admin',
    divisionName: 'Fuel Administration',
    kind: 'fuel_admin',
    covers: COVERS.fuel_admin,
    windowDays: days,
    fillUps: rows.length,
    gallons: round2(gallons),
    mileage: round2(mileage),
    fleetMpg: (gallons > 0 && mileage > 0) ? round2(mileage / gallons) : null,
    fillUpsWithoutMileage: noMileage,
    byStatus,
    byBalanceStatus: byBalance,
    unbalanced: (byBalance.pending || 0) + (byBalance.issue || 0),
    trucks: capList(trucks),
    statementPeriods: capList(variance.map(v => ({
      period:   safeText(v.period_month, 20),
      account:  safeText(v.account, 40),
      ours:     money(v.ours_total),
      statement: money(v.statement_total),
      difference: money(v.difference),
      variances: v.variance_count,
      missingFromOurs: v.not_in_ours_count,
      missingFromStatement: v.not_on_statement_count,
    }))),
    limits: FUEL_ADMIN_LIMITS,
  };
}

// ── Executive rollup ───────────────────────────────────────────────────────

const EXEC_LIMITS = [
  'This rollup covers ONLY the divisions this user can reach. It is not every division the company runs, so never describe it as a company-wide total — say which divisions it covers.',
  'These are the same figures each division page shows. The Executive Report leaves out jobs set to Hide from rollup on their job cards, which this does NOT, and whoever reads it can narrow it to a year, quarter or month, so its totals are legitimately different. If the user cites a figure from that report, both can be right — say which one you are quoting.',
  'A job division\'s figures are taken from every job on its job list, not only the most recent: totalJobs is how many. activeProjects, contract, actualCost and projectedProfit are the jobs among them that are In Progress; gpEarnedToDate adds up every job with a contract and spend, whatever its status — gpEarnedJobs of them, completedJobs of those complete.',
  'Each division means something different by its headline figure: job divisions report profit, quarry a per-ton contribution, dust and trucking revenue only, payroll hours. They cannot be added together, and a total across them would be meaningless.',
  'Every division\'s own limits still apply inside its section. Trucking in particular has no cost and therefore no profit at all.',
  'A division marked available: false could not be read this time. Say that it could not be read; never describe it as zero, as a quiet period or as having no activity.',
  'A section that lists unavailableBooks or unavailableRates was read only in part. Dust revenue with an unavailable book is a floor, not the division\'s earnings. An intercompany figure that is null because a rate could not be read is unknown, not zero. Say which part could not be read.',
];

// What is worth carrying up from each division. Deliberately small: an
// executive summary that reproduced every digest would just be every digest.
//
// What could not be read travels up with the figures. A division digest that
// failed outright is { available: false }; one read only in part names the
// missing part, because the executive digest carries only EXEC_LIMITS, and
// without the name a floor or a null reaches the model looking complete.
const partlyRead = (key, list) => (Array.isArray(list) && list.length ? { [key]: list } : {});

function execSlice(d) {
  if (!d || d.error) return { available: false };
  if (d.kind === 'jobs') {
    const s = d.summary || {};
    return {
      measure: 'projected profit', totalJobs: s.totalProjects, activeProjects: s.activeProjects,
      contract: money(s.contract), actualCost: money(s.actual),
      projectedProfit: s.projProfit === null ? null : money(s.projProfit),
      gpEarnedToDate: s.gpEarned == null ? null : money(s.gpEarned),
      gpEarnedJobs: s.gpJobs, completedJobs: s.completedJobs,
    };
  }
  if (d.kind === 'quarry') return {
    measure: 'contribution per ton',
    sales: d.total && d.total.totalSales, tonsSold: d.total && d.total.tonsSold,
    contributionPerTon: d.breakEven && d.breakEven.contributionPerTon,
    breakEvenStatus: d.breakEven && d.breakEven.status && d.breakEven.status.state,
  };
  if (d.kind === 'dust') return {
    measure: 'revenue, plus a product margin',
    revenue: d.revenueYtd, gallons: d.gallonsYtd,
    marginPct: d.productMargin && d.productMargin.marginPct,
    ...partlyRead('unavailableBooks', d.unavailableBooks),
  };
  if (d.kind === 'trucking') return {
    measure: 'revenue only — no cost is captured, so no profit exists',
    revenue: d.revenue, hours: d.hours, cost: null, profit: null,
  };
  if (d.kind === 'intercompany') return {
    measure: 'billed between divisions',
    billed: d.billed && d.billed.total, notInvoiced: d.notInvoiced && d.notInvoiced.amount,
    ...partlyRead('unavailableRates', d.unavailableRates),
  };
  if (d.kind === 'payroll') return {
    measure: 'hours only — no rate exists in this data',
    totalHours: d.totals && d.totals.totalHours, employees: d.totals && d.totals.employees,
  };
  if (d.kind === 'scheduler') return {
    measure: 'schedule health',
    behind: d.subCodes && d.subCodes.behind, atRisk: d.subCodes && d.subCodes.atRisk,
    conflicts: d.conflicts && d.conflicts.total,
  };
  return { available: false };
}

const EXEC_DIVISIONS = ['turf', 'paving', 'kiewit', 'mansio', 'quarry', 'dust', 'trucking',
                        'intercompany', 'payroll', 'scheduler'];

async function executiveDigest(c, opts = {}) {
  // Built from the divisions this caller already has, so the rollup widens
  // nothing: holding 'executive' is not a key to divisions they were not
  // granted, and an executive who holds three divisions gets three.
  const scope = ctx.divisionScope(c.authz);
  const covered = EXEC_DIVISIONS.filter(d => scope.includes(d));

  const parts = await Promise.all(covered.map(async d => {
    try {
      // A job division's figures come from its whole job list (jobTotals), not
      // from the window of newest jobs its own digest lists.
      const digest = jobFin.jobDivision(d) ? await jobTotals(c, d) : await buildDigest(c, d);
      return { division: d, slice: execSlice(digest) };
    }
    catch (err) {
      console.error(`[mathis] exec rollup ${d} failed:`, err.message);
      return { division: d, slice: { available: false } };
    }
  }));

  return {
    division: 'executive',
    divisionName: 'Executive',
    kind: 'executive',
    covers: COVERS.executive,
    coversDivisions: covered,
    // Named so an answer cannot quietly present a partial view as the company.
    notCovered: EXEC_DIVISIONS.filter(d => !covered.includes(d)),
    divisions: parts,
    limits: EXEC_LIMITS,
  };
}

// ── The field queues: the asker's own records ──────────────────────────────

const OWN_LIMITS = [
  'These are ONLY the asking user\'s own records. Nobody else\'s are available through this or any other tool, and none should be described even in aggregate.',
];

async function fuelOwnDigest(c) {
  let rows = [];
  try {
    rows = await c.sql`
      SELECT work_date::text AS work_date, status, balance_status, truck_number,
             COALESCE(gallons, 0)::float AS gallons,
             COALESCE(mileage, 0)::float AS mileage,
             fueling_site, state
        FROM fuel_submissions
       WHERE company_code = ${c.companyCode} AND user_id = ${c.authz.userId}
         AND work_date >= CURRENT_DATE - INTERVAL '90 days'
       ORDER BY work_date DESC
       LIMIT 100
    `;
  } catch (err) {
    console.error('[mathis] own fuel digest failed:', err.message);
    return { division: 'fuel', kind: 'own_fuel', covers: COVERS.own_fuel, error: true, limits: OWN_LIMITS };
  }
  const byStatus = {};
  let gallons = 0;
  for (const r of rows) {
    byStatus[r.status || 'draft'] = (byStatus[r.status || 'draft'] || 0) + 1;
    gallons += Number(r.gallons) || 0;
  }
  return {
    division: 'fuel', kind: 'own_fuel', window: 'the last 90 days',
    covers: COVERS.own_fuel,
    fillUps: rows.length, gallons: round2(gallons), byStatus,
    rows: capList(rows.map(r => ({
      workDate: r.work_date, status: safeText(r.status, 20),
      balanceStatus: safeText(r.balance_status, 20),
      truck: r.truck_number == null ? null : String(r.truck_number),
      gallons: round2(r.gallons), mileage: round2(r.mileage),
      site: safeText(r.fueling_site, 60), state: safeText(r.state, 8),
    }))),
    limits: OWN_LIMITS.concat([
      'A draft is a fill-up the user has not sent yet. Saying how many are still in draft is useful; describing one as missing or late is not — it may simply be today\'s.',
    ]),
  };
}

async function driverOwnDigest(c) {
  const today = new Date().toISOString().slice(0, 10);
  const to = new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10);
  let byDate = {};
  try {
    // resolveDriver maps this login to the name on the board. Using the
    // username directly would either match nothing or, worse, match somebody
    // else's row — it is the check that keeps one driver out of another's work.
    const driver = await driverSched.resolveDriver(c.sql, c.companyCode, c.authz.username);
    if (!driver) {
      return { division: 'driver', kind: 'own_driver', covers: COVERS.own_driver, unlinked: true, assignments: capList([]),
        limits: OWN_LIMITS.concat(['This login is not linked to a driver on the board, so there are no hauls to show. Say that rather than saying they have none scheduled.']) };
    }
    byDate = await driverSched.assignmentsFor(c.sql, c.companyCode, driver, today, to);
  } catch (err) {
    console.error('[mathis] own driver digest failed:', err.message);
    return { division: 'driver', kind: 'own_driver', covers: COVERS.own_driver, error: true, limits: OWN_LIMITS };
  }

  const out = [];
  for (const date of Object.keys(byDate).sort()) {
    for (const a of byDate[date]) {
      out.push({
        date,
        board:    safeText(a.board, 20),
        unit:     safeText(a.unit || a.truck, 40),
        job:      safeText(a.job || a.jobName),
        customer: safeText(a.customer, 60),
        from:     safeText(a.from || a.origin, 60),
        to:       safeText(a.to || a.destination, 60),
        start:    safeText(a.start_time || a.start, 10),
      });
    }
  }
  return {
    division: 'driver', kind: 'own_driver',
    covers: COVERS.own_driver,
    window: 'today through the next 14 days',
    assignments: capList(out),
    limits: OWN_LIMITS.concat([
      'These are the hauls the dispatcher has put on the board for this driver. A day with nothing on it means nothing is assigned yet, not that the driver is off.',
    ]),
  };
}

async function quarrySalesOwnDigest(c) {
  let rows = [];
  try {
    rows = await c.sql`
      SELECT work_date::text AS work_date, status, location_name, customer_name, product_name,
             COALESCE(tons, 0)::float AS tons,
             COALESCE(amount_charged, 0)::float AS amount_charged,
             payment
        FROM quarry_sales_submissions
       WHERE company_code = ${c.companyCode} AND user_id = ${c.authz.userId}
         AND work_date >= CURRENT_DATE - INTERVAL '45 days'
       ORDER BY work_date DESC
       LIMIT 100
    `;
  } catch (err) {
    console.error('[mathis] own quarry sales digest failed:', err.message);
    return { division: 'quarry_sales', kind: 'own_quarry_sales', covers: COVERS.own_quarry_sales, error: true, limits: OWN_LIMITS };
  }
  const byStatus = {};
  let tons = 0, charged = 0;
  for (const r of rows) {
    byStatus[r.status || 'draft'] = (byStatus[r.status || 'draft'] || 0) + 1;
    tons += Number(r.tons) || 0;
    charged += Number(r.amount_charged) || 0;
  }
  return {
    division: 'quarry_sales', kind: 'own_quarry_sales', window: 'the last 45 days',
    covers: COVERS.own_quarry_sales,
    loads: rows.length, tons: round2(tons), charged: money(charged), byStatus,
    rows: capList(rows.map(r => ({
      workDate: r.work_date, status: safeText(r.status, 20),
      pit: safeText(r.location_name, 60), customer: safeText(r.customer_name, 60),
      product: safeText(r.product_name, 60),
      tons: round2(r.tons), charged: money(r.amount_charged),
      payment: safeText(r.payment, 20),
    }))),
    limits: OWN_LIMITS.concat([
      'Amount charged is what was recorded at the scale. Sales tax and net-of-tax figures are worked out elsewhere and are not here.',
    ]),
  };
}

/**
 * The asking user's own safety sign-offs.
 *
 * Every live document, with the one fact about each that belongs to this
 * caller: whether THEY signed it. Who else has, or has not, is the
 * supervisor's report and is deliberately not readable through here — a
 * laborer asking Mathis what they still owe must not get a roll-call of
 * everyone who is behind.
 */
async function safetyOwnDigest(c) {
  let rows = [];
  try {
    rows = await c.sql`
      SELECT d.id, d.title, d.week_of::text AS week_of, d.uploaded_by,
             s.signed_at, s.full_name
        FROM safety_documents d
        LEFT JOIN safety_signatures s
               ON s.document_id = d.id AND s.user_id = ${c.authz.userId}
       WHERE d.company_code = ${c.companyCode}
         AND d.archived_at IS NULL
       ORDER BY d.week_of DESC
       LIMIT 100
    `;
  } catch (err) {
    console.error('[mathis] own safety digest failed:', err.message);
    return { division: 'safety', kind: 'own_safety', covers: COVERS.own_safety, error: true, limits: OWN_LIMITS };
  }

  const out = rows.map(r => ({
    title:    safeText(r.title, 120),
    weekOf:   r.week_of,
    postedBy: safeText(r.uploaded_by, 60),
    signed:   Boolean(r.signed_at),
    signedAt: r.signed_at || null,
  }));
  const outstanding = out.filter(r => !r.signed);

  return {
    division: 'safety', kind: 'own_safety',
    covers: COVERS.own_safety,
    window: 'every document currently posted',
    documents: out.length, signed: out.length - outstanding.length,
    outstanding: outstanding.length,
    rows: capList(out),
    limits: OWN_LIMITS.concat([
      'Whether anyone ELSE has signed a document is not in this data. That is the supervisor\'s sign-off report, and it is not readable here.',
      'A document that has been archived is not listed, even if it was signed.',
    ]),
  };
}

// ── Personal mode ──────────────────────────────────────────────────────────

const PERSONAL_LIMITS = ctx.PERSONAL_LIMITS;

async function personalDigest(c) {
  let rows = [];
  try {
    rows = await c.sql`
      SELECT work_date, status, entry_type, time_off_type, job_label,
             COALESCE(computed_hours, 0)::float AS hours,
             COALESCE(travel_hours, 0)::float   AS travel_hours
      FROM   timesheet_entries
      WHERE  company_code = ${c.companyCode}
        AND  user_id      = ${c.authz.userId}
        AND  work_date   >= CURRENT_DATE - INTERVAL '45 days'
      ORDER  BY work_date DESC
      LIMIT  120
    `;
  } catch (err) {
    console.error('[mathis] personal digest failed:', err.message);
    return { division: null, kind: 'personal', covers: COVERS.personal, rows: [], byStatus: {}, error: true, limits: PERSONAL_LIMITS };
  }

  const byStatus = {};
  for (const r of rows) {
    const k = r.status || 'draft';
    byStatus[k] = byStatus[k] || { entries: 0, hours: 0, travelHours: 0 };
    byStatus[k].entries += 1;
    byStatus[k].hours   += Number(r.hours) || 0;
    byStatus[k].travelHours += Number(r.travel_hours) || 0;
  }
  for (const v of Object.values(byStatus)) {
    v.hours = round2(v.hours);
    v.travelHours = round2(v.travelHours);
  }

  return {
    division: null,
    kind: 'personal',
    window: 'the last 45 days',
    covers: COVERS.personal,
    rows: rows.map(r => ({
      workDate:  r.work_date instanceof Date ? r.work_date.toISOString().slice(0, 10) : String(r.work_date || ''),
      status:    safeText(r.status, 20),
      entryType: safeText(r.entry_type, 20),
      timeOffType: r.time_off_type ? safeText(r.time_off_type, 20) : null,
      job:       safeText(r.job_label),
      hours:     round2(r.hours),
      travelHours: round2(r.travel_hours),
    })),
    byStatus,
    limits: PERSONAL_LIMITS,
  };
}

// ── The router ─────────────────────────────────────────────────────────────

const PURCHASING_LIMITS = [
  'These are purchase orders across every division this user can reach, plus the general (non-job) list. An order tied to a division is stored in THAT division\'s own list, so what is counted here is the same order that division\'s own Purchase Orders tab shows — never a second copy, and never a total to add to that division\'s own. Quarry is the exception to the tab: it has no Purchase Orders tab of its own, so its orders are seen only here.',
  'A purchase order\'s value is what was ORDERED — quantity times unit cost, plus tax, across its delivery lines. It is not what has been spent, not what has been invoiced, and it must never be added to a job\'s actual cost, which already counts the delivered material.',
  'An order with no job is a general purchase and is a normal, finished state — not an incomplete order and not something to flag as missing a job.',
  'An order with no division is a company-level general purchase. It belongs to no job ledger at all.',
  'Quarry orders never carry a job — the quarry has no jobs to charge — so every one of them counts toward generalCount by design. They are still filed under Quarry (byDivision.quarry), not general no-division purchases, and they are not part of the quarry\'s own cost-per-ton or break-even figures, which never read purchase orders.',
  'byDivision counts where each order is FILED, which is the division whose books it lands in. It is not who raised it.',
  'Only the divisions this user can reach are here. A total described as company-wide would be wrong whenever their access is partial — say which divisions it covers.',
];

/**
 * Central purchasing.
 *
 * Every other digest answers for one division. This one is a roll-up across
 * several by design, because that is what the division IS: a buyer raising
 * orders against turf, paving, kiewit, mansio and quarry needs to see them side by side, and
 * seeing one at a time would be the same view their own tabs already give.
 *
 * It stays defensible because the widening is bounded by the same rule that
 * bounds the page — canAccessPODivision, which reaches the five source divisions
 * and the general list and nothing else — and because purchase orders are all
 * it ever reads. No bids, no daily rows, no pay.
 */
async function purchasingDigest(c) {
  const divisions = auth.PO_SOURCE_DIVISIONS
    .filter(d => auth.canAccessPODivision(c.authz, d))
    .concat(auth.canAccessPODivision(c.authz, auth.PO_GENERAL_DIVISION) ? [auth.PO_GENERAL_DIVISION] : []);

  const lists = await Promise.all(divisions.map(async division => {
    try {
      const rows = await c.sql`
        SELECT value FROM app_data
        WHERE key = ${`${c.companyCode}:fct_purchase_orders:${division}`}
      `;
      return { division, list: rows.length ? asArray(rows[0].value) : [] };
    } catch (err) {
      console.error(`[mathis] purchasing read failed for ${division}:`, err.message);
      return { division, list: [] };
    }
  }));

  const byDivision = {}, byStatus = {}, bySupplier = new Map();
  let total = 0, count = 0, general = 0, pending = 0;
  const rows = [];

  for (const { division, list } of lists) {
    let divTotal = 0, divCount = 0;
    for (const po of list) {
      if (!po || typeof po !== 'object') continue;
      const value = round2(poValue(po));
      const st  = safeText(po.status, 30) || 'Open';
      const sup = safeText(po.supplier, 60) || '(none)';

      total += value; count++; divTotal += value; divCount++;
      if (!po.project_id) general++;
      if (st === 'pending') pending++;
      byStatus[st] = (byStatus[st] || 0) + 1;
      bySupplier.set(sup, round2((bySupplier.get(sup) || 0) + value));

      rows.push({
        poNumber: safeText(po.po_number, 40),
        // Where the order is filed. 'purchase_orders' is the general list,
        // which is why it reads as a division here at all.
        division: division === auth.PO_GENERAL_DIVISION ? null : division,
        title:    safeText(po.title),
        supplier: sup,
        status:   st,
        // The job id, not its name: this digest never reads the job blobs, so
        // there is no name to give and inventing one would be worse than an id.
        jobId:    po.project_id ? safeText(po.project_id, 60) : null,
        costCode: safeText(po.cost_code, 20),
        subCode:  safeText(po.sub_code, 20),
        dated:    safeText(po.date_created, 20),
        raisedBy: po.origin === 'purchasing' ? 'purchasing' : 'division',
        value,
        lines:    Array.isArray(po.lines) ? po.lines.length : 0,
        // One order split between several jobs: each job (by id, as above),
        // its codes and its share.
        ...(() => {
          const jobs = poJobBreakdown(po, id => (id ? safeText(id, 60) : null));
          return jobs ? { jobs: jobs.map(j => ({ jobId: j.job, costCode: j.costCode, subCode: j.subCode, value: j.value })) } : {};
        })(),
      });
    }
    byDivision[division] = { count: divCount, value: round2(divTotal) };
  }

  rows.sort((a, b) => b.value - a.value);

  return {
    division: 'purchase_orders',
    kind: 'purchasing',
    covers: COVERS.purchasing,
    divisionsCovered: divisions,
    count,
    pending,
    generalCount: general,
    totalValue: round2(total),
    byDivision,
    byStatus,
    bySupplier: capList([...bySupplier.entries()]
      .map(([supplier, value]) => ({ supplier, value }))
      .sort((a, b) => b.value - a.value)),
    rows: capList(rows),
    limits: PURCHASING_LIMITS,
  };
}

const BUILDERS = {
  executive:    executiveDigest,
  fuel_admin:   fuelAdminDigest,
  scheduler:    schedulerDigest,
  quarry:       quarryDigest,
  dust:         dustDigest,
  trucking:     truckingDigest,
  intercompany: icDigest,
  payroll:      payrollDigest,
  purchase_orders: purchasingDigest,
};

/**
 * Assemble the one digest this turn may see. Exactly one division, already
 * resolved and authorised by the caller. Cross-division comparison is not a
 * feature left out — the single-division digest is what makes the whole thing
 * defensible, and widening it is a decision, not a tweak.
 */
async function buildDigest(c, division, opts = {}) {
  if (!division) return await personalDigest(c);
  // On the timesheet page the honest subject is the person, whoever is asking.
  // The review side of that queue is payroll, which has its own page and its
  // own digest, so answering here with anything but the asker's own entries
  // would be answering a different question. The other field-side keys (fuel,
  // driver, quarry sales) are NOT folded in: a driver asking what they are
  // hauling tomorrow would get timesheet hours, which is a wrong answer rather
  // than a missing one.
  if (division === 'timesheet')    return await personalDigest(c);
  if (division === 'fuel')         return await fuelOwnDigest(c);
  if (division === 'driver')       return await driverOwnDigest(c);
  if (division === 'quarry_sales') return await quarrySalesOwnDigest(c);
  if (division === 'safety')       return await safetyOwnDigest(c);
  if (jobFin.jobDivision(division)) return await jobDigest(c, division, opts);

  const builder = BUILDERS[division];
  if (builder) return await builder(c, opts);

  return {
    division,
    kind: 'unsupported',
    reason: ctx.NOT_YET[division] || 'This division is not wired into Mathis yet.',
    limits: ['Answer only that this division is not available yet, and say plainly what is missing. Do not substitute a figure from another division or from another metric.'],
  };
}

module.exports = {
  COVERS,
  DEFAULT_JOB_ROWS,
  MAX_JOB_ROWS,
  LIST_CAP,
  QUARRY_LIMITS,
  SCHEDULER_LIMITS,
  FUEL_ADMIN_LIMITS,
  EXEC_LIMITS,
  OWN_LIMITS,
  EXEC_DIVISIONS,
  DUST_LIMITS,
  TRUCKING_LIMITS,
  IC_LIMITS,
  PAYROLL_LIMITS,
  PURCHASING_LIMITS,
  capList,
  buildDigest,
  jobDigest,
  jobTotals,
  personalDigest,
  rubberInventory,
  purchaseOrders,
  costCodes,
  equipment,
  documents,
  employees,
  jobHistory,
  HISTORY_LIMITS,
  DEFAULT_HISTORY_DAYS,
  MAX_HISTORY_DAYS,
  readScopedBlob,
  quarryDigest,
  schedulerDigest,
  executiveDigest,
  fuelAdminDigest,
  fuelOwnDigest,
  driverOwnDigest,
  quarrySalesOwnDigest,
  dustDigest,
  truckingDigest,
  icDigest,
  payrollDigest,
};
